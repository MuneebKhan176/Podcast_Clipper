import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/httpClient.js';
import VideoUploader from '../components/VideoUploader.jsx';
import App from '../App.jsx';
import { AuthProvider } from '../context/AuthContext.jsx';
import { sha256Hex } from '../upload/sha256.js';

// ---- tiny fake of backend + storage (size 45, 10-byte parts => 5 parts) ----
const video = (name = 'talk.mp4') => new File([new Uint8Array(45)], name, { type: 'video/mp4', lastModified: 1 });
const partBlob = (n) => video().slice((n - 1) * 10, Math.min(n * 10, 45));

function createWorld({ stored = [] } = {}) {
  const world = {
    stored: new Set(stored), hashes: new Map(), puts: [], aborts: 0, failures: {}, gate: null, api: null, putPart: null,
    verifyScript: null, // when set, the server reports 'pending' after assembling and then these getUpload answers
  };
  world.api = {
    initiate: async () => {
      const completedParts = [...world.stored];
      for (const n of completedParts) if (!world.hashes.has(n)) world.hashes.set(n, await sha256Hex(partBlob(n)));
      return {
        upload: {
          id: 'up-1', status: 'uploading', sizeBytes: 45, partSizeBytes: 10, totalParts: 5, completedParts,
          partHashes: Object.fromEntries(completedParts.map((n) => [n, world.hashes.get(n)])),
        },
      };
    },
    signParts: async (id, parts) => {
      for (const p of parts) world.hashes.set(p.partNumber, p.sha256);
      return {
        parts: parts.map((p) => ({ partNumber: p.partNumber, url: `https://s.test/${p.partNumber}` })),
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      };
    },
    complete: async () => {
      const missing = [1, 2, 3, 4, 5].filter((n) => !world.stored.has(n));
      if (missing.length) throw new ApiError(409, 'incomplete', { reason: 'incomplete', missingParts: missing });
      return {
        id: 'up-1', status: 'completed', publicUrl: 'https://pub.test/talk.mp4',
        ...(world.verifyScript ? { integrity: { state: 'pending' } } : {}),
      };
    },
    getUpload: async () => ({ id: 'up-1', publicUrl: 'https://pub.test/talk.mp4', ...(world.verifyScript.shift() ?? { status: 'completed', integrity: { state: 'verified' } }) }),
    abort: async () => { world.aborts++; },
  };
  world.putPart = async (url, blob, { signal, onProgress }) => {
    const n = Number(url.split('/').pop());
    if (world.gate) await world.gate(n, signal);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const failure = world.failures[n]?.shift();
    if (failure) throw failure;
    onProgress?.(blob.size);
    world.puts.push(n);
    world.stored.add(n);
  };
  return world;
}

const opts = (world, extra = {}) => ({
  api: world.api, putPart: world.putPart, sleep: async () => {}, waitForOnline: async () => {},
  random: () => 1, baseDelayMs: 1, maxAttempts: 2, concurrency: 1, probeStorage: async () => false, verifyPollMs: 1, ...extra,
});
const pick = (file) => userEvent.upload(screen.getByLabelText('Video file'), file);

afterEach(() => vi.unstubAllGlobals());

describe('VideoUploader', () => {
  it('uploads a chosen video, shows completion with a link, and notifies the parent', async () => {
    const world = createWorld();
    const onCompleted = vi.fn();
    render(<VideoUploader uploaderOptions={opts(world)} onCompleted={onCompleted} />);
    await pick(video());

    expect(await screen.findByText(/Upload complete/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByRole('link', { name: 'open file' })).toHaveAttribute('href', 'https://pub.test/talk.mp4');
    expect(world.puts.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(onCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(screen.getByRole('button', { name: 'Upload another video' })).toBeInTheDocument();
  });

  it('rejects non-video files before any network call', async () => {
    const world = createWorld();
    const initiate = vi.spyOn(world.api, 'initiate');
    render(<VideoUploader uploaderOptions={opts(world)} />);
    // applyAccept:false so the browser-level accept filter does not hide our own validation
    await userEvent.setup({ applyAccept: false }).upload(screen.getByLabelText('Video file'), new File(['x'], 'malware.exe', { type: 'application/x-msdownload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Please choose a video file');
    expect(initiate).not.toHaveBeenCalled();
  });

  it('shows a clear error when storage permanently rejects a part, and Resume upload continues from the checkpoint', async () => {
    const world = createWorld();
    world.failures[3] = [Object.assign(new Error('HTTP 400'), { name: 'PartUploadError', status: 400, sentBytes: 0 })];
    render(<VideoUploader uploaderOptions={opts(world)} />);
    await pick(video());

    expect(await screen.findByText('Upload stopped')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Storage rejected part 3/);
    expect(world.puts).toEqual([1, 2]);

    await userEvent.click(screen.getByRole('button', { name: 'Resume upload' }));
    expect(await screen.findByText(/Upload complete/)).toBeInTheDocument();
    expect(world.puts).toEqual([1, 2, 3, 4, 5]); // parts 1 and 2 were NOT sent a second time
  });

  it('a lost connection does NOT stop the upload: it says so, keeps retrying, and finishes by itself', async () => {
    const world = createWorld();
    const drop = () => Object.assign(new Error('Network error'), { name: 'PartUploadError', sentBytes: 500 });
    world.failures[2] = [drop(), drop(), drop(), drop(), drop(), drop(), drop(), drop()]; // far more than the old 6-attempt limit
    let release;
    const hold = new Promise((r) => { release = r; });
    let sleeps = 0;
    const sleep = async () => { if (++sleeps === 2) await hold; }; // the outage lasts until the test releases it
    render(<VideoUploader uploaderOptions={opts(world, { sleep })} />);
    await pick(video());

    expect(await screen.findByText(/Connection lost\. Reconnecting automatically/)).toBeInTheDocument();
    expect(screen.getByText(/Your progress is saved/, { selector: '.uploader-notice' })).toBeInTheDocument();
    expect(screen.queryByText('Upload stopped')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();

    release();
    expect(await screen.findByText(/Upload complete/)).toBeInTheDocument(); // no click needed
    expect(sleeps).toBe(8);
  });

  it('reports a missing storage CORS rule immediately, with the fix, instead of looping', async () => {
    const world = createWorld();
    world.failures[1] = Array.from({ length: 20 }, () => Object.assign(new Error('Network error'), { name: 'PartUploadError', sentBytes: 0 }));
    render(<VideoUploader uploaderOptions={opts(world, { probeStorage: async () => true, firstContactAttempts: 3 })} />);
    await pick(video());

    expect(await screen.findByText('Upload stopped')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/refusing to send the video there.*CORS/);
    expect(screen.getByRole('alert')).toHaveTextContent(/check:storage/);
    expect(screen.getByRole('button', { name: 'Resume upload' })).toBeInTheDocument();
    expect(world.puts).toEqual([]);
  });

  it('tells the user how much was already uploaded when an earlier attempt is resumed', async () => {
    const world = createWorld({ stored: [1, 2] });
    world.gate = () => new Promise(() => {}); // keep it uploading so the note stays visible (parts 1-2 verify, 3+ block)
    render(<VideoUploader uploaderOptions={opts(world)} />);
    await pick(video());
    expect(await screen.findByText(/Resuming: 20 B were already uploaded/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '44');
  });

  it('shows "Verifying…" after the last part, and reports success only once the server proved the file intact', async () => {
    const world = createWorld();
    world.verifyScript = [{ status: 'completed', integrity: { state: 'pending' } }, { status: 'completed', integrity: { state: 'verifying' } }];
    let release;
    const hold = new Promise((r) => { release = r; });
    let sleeps = 0;
    const sleep = async () => { if (++sleeps === 2) await hold; }; // the verification takes a while
    const onCompleted = vi.fn();
    render(<VideoUploader uploaderOptions={opts(world, { sleep })} onCompleted={onCompleted} />);
    await pick(video());

    expect(await screen.findByText(/Verifying that your file arrived intact/, { selector: '.uploader-status' })).toBeInTheDocument();
    expect(screen.queryByText(/Upload complete/)).not.toBeInTheDocument();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument(); // the file is already uploaded

    release();
    expect(await screen.findByText(/Upload complete/)).toBeInTheDocument();
    expect(onCompleted).toHaveBeenCalledWith(expect.objectContaining({ integrity: { state: 'verified' } }));
  });

  it('a failed verification is shown as an error and Resume upload sends the file again', async () => {
    const world = createWorld();
    world.verifyScript = [{ status: 'expired', integrity: { state: 'failed' } }];
    const onCompleted = vi.fn();
    render(<VideoUploader uploaderOptions={opts(world)} onCompleted={onCompleted} />);
    await pick(video());

    expect(await screen.findByText('Upload stopped')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/did not match your file, so it was discarded/);
    expect(onCompleted).not.toHaveBeenCalled();

    world.stored.clear(); world.hashes.clear(); world.puts.length = 0; world.verifyScript = null; // the server dropped the bad copy
    await userEvent.click(screen.getByRole('button', { name: 'Resume upload' }));
    expect(await screen.findByText(/Upload complete/)).toBeInTheDocument();
    expect(world.puts.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('pause and resume buttons control the upload', async () => {
    const world = createWorld();
    let release;
    const hold = new Promise((r) => { release = r; });
    world.gate = async (n, signal) => {
      if (n === 2) await new Promise((resolve) => { signal?.addEventListener('abort', resolve, { once: true }); hold.then(resolve); });
    };
    render(<VideoUploader uploaderOptions={opts(world)} />);
    await pick(video());

    await userEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    expect(await screen.findByText('Paused')).toBeInTheDocument();

    world.gate = null;
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(await screen.findByText(/Upload complete/)).toBeInTheDocument();
    expect(world.puts.filter((n) => n === 1)).toHaveLength(1);
    release();
  });

  it('cancel discards the upload on the server and offers to start over', async () => {
    const world = createWorld();
    world.gate = (n, signal) => new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
    render(<VideoUploader uploaderOptions={opts(world)} />);
    await pick(video());
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Upload cancelled')).toBeInTheDocument();
    await waitFor(() => expect(world.aborts).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: 'Upload another video' }));
    expect(screen.getByLabelText('Video file')).toBeInTheDocument();
  });

  it('warns before the tab is closed while an upload is running, and stops warning afterwards', async () => {
    const world = createWorld();
    let release;
    world.gate = () => new Promise((r) => { release = r; });
    const add = vi.spyOn(window, 'addEventListener');
    render(<VideoUploader uploaderOptions={opts(world)} />);
    await pick(video());
    await screen.findByText(/Uploading/);
    expect(add.mock.calls.some(([type]) => type === 'beforeunload')).toBe(true);
    world.gate = null;
    release();
    await screen.findByText(/Upload complete/);
    add.mockRestore();
  });
});

describe('dashboard upload list', () => {
  const ok = (data) => ({ status: 200, body: { success: true, message: 'ok', data } });
  function renderDashboard(uploadsResponse) {
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      const key = `${init.method || 'GET'} ${new URL(url).pathname}`;
      const res =
        key === 'GET /api/auth/me' ? ok({ user: { id: 'u1', username: 'Muneeb', email: 'm@example.com', createdAt: '2026-01-01T00:00:00Z' } })
        : key === 'GET /api/uploads' ? uploadsResponse
        : { status: 404, body: { success: false, message: 'nope', data: null } };
      if (res instanceof Error) throw res;
      return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }));
    return render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </MemoryRouter>
    );
  }

  it('lists finished and unfinished uploads', async () => {
    renderDashboard(ok({ uploads: [
      { id: 'a', filename: 'ep1.mp4', sizeBytes: 5 * 1024 ** 3, status: 'completed' },
      { id: 'b', filename: 'ep2.mp4', sizeBytes: 3 * 1024 ** 3, status: 'uploading' },
    ] }));
    expect(await screen.findByText('ep1.mp4')).toBeInTheDocument();
    expect(screen.getByText('5.0 GB')).toBeInTheDocument();
    expect(screen.getByText('Uploaded')).toBeInTheDocument();
    expect(screen.getByText(/choose the same file again to resume/)).toBeInTheDocument();
  });

  it('never shows an unverified upload as simply "Uploaded"', async () => {
    renderDashboard(ok({ uploads: [
      { id: 'a', filename: 'verified.mp4', sizeBytes: 1024, status: 'completed', integrity: { state: 'verified' } },
      { id: 'b', filename: 'checking.mp4', sizeBytes: 1024, status: 'completed', integrity: { state: 'pending' } },
      { id: 'c', filename: 'reading.mp4', sizeBytes: 1024, status: 'completed', integrity: { state: 'verifying' } },
      { id: 'd', filename: 'legacy.mp4', sizeBytes: 1024, status: 'completed', integrity: { state: 'unverifiable' } },
    ] }));
    await screen.findByText('verified.mp4');
    expect(screen.getAllByText('Uploaded')).toHaveLength(1);
    expect(screen.getAllByText('Verifying…')).toHaveLength(2);
    expect(screen.getByText('Uploaded (not verified)')).toBeInTheDocument();
  });

  it('shows an empty state, and a soft message (not a crash) if the list cannot be loaded', async () => {
    const { unmount } = renderDashboard(ok({ uploads: [] }));
    expect(await screen.findByText('No uploads yet.')).toBeInTheDocument();
    unmount();
    renderDashboard(new TypeError('Failed to fetch'));
    expect(await screen.findByText(/Couldn't load your uploads/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Welcome, Muneeb' })).toBeInTheDocument();
  });
});
