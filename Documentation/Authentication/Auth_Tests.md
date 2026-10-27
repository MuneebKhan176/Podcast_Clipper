# Podcast Clipper — Authentication Test Guide

This document covers the authentication tests in `tests/auth.test.js`, plus the helper setup they depend on. It documents the tests, not the production authentication implementation; see `Auth_File_by_file.md` for production code.

## 1. What the suite checks

The suite sends real HTTP-style requests through the Express application using Supertest and checks both the responses and PostgreSQL state. It tests the main security promises: registration must wait for email verification, verification codes expire and cannot be reused, passwords and codes are not exposed, JWT cookies behave correctly, and hostile/malformed requests are rejected.

The test suite uses a dedicated PostgreSQL database. **Never point `TEST_DATABASE_URL` at a development or production database**: the setup truncates tables between tests.

## 2. Test setup and helpers

### `tests/auth.test.js`

- **`post(path)`** creates a POST request and attaches the configured frontend Origin.
- **`register(overrides = {})`** submits the standard registration payload, allowing a test to replace individual fields.
- **`lastCode()`** reads the most recent code captured by the fake email sender.
- **`wrongCode()`** returns a six-digit value different from the latest code.
- **`tokenCookie(res)`** extracts the `token` cookie from a response header.
- **`verifiedAgent()`** registers a user, verifies the email using the captured code, and returns a cookie-preserving Supertest agent and verification response.

The `before` hook runs migrations and replaces `sendVerificationEmail` with a mock that records the code rather than sending a real email. `beforeEach` clears captured mail and truncates `users` and `pending_users`. The `after` hook restores mocks and closes the database pool.

### `tests/helpers.js` and `tests/helpers/helpers.js`

These helpers set environment variables **before importing the app**, so the app loads with test configuration. They require `TEST_DATABASE_URL` and refuse to continue unless the database name contains “test”. They use test-only JWT/HMAC secrets, a local frontend origin, discard-email mode, a low bcrypt work factor, relaxed rate limits, and dummy storage credentials. The nested `tests/helpers/helpers.js` is used by other test suites; the authentication suite imports `tests/helpers.js`.

## 3. Registration tests — `POST /api/auth/register`

1. **Rejects missing fields.** An empty JSON object returns 400, indicates failure, and includes multiple field-level validation errors.
2. **Rejects invalid email, short password, and mismatched passwords.** Each invalid payload returns 400; mismatched confirmation gives the “Passwords do not match” message.
3. **Rejects passwords over 72 bytes.** A 73-character ASCII password is refused, preventing silent truncation by bcrypt.
4. **Creates only a pending user and emails a code.** A successful request returns 201, marks verification as required, normalizes the email, and triggers one fake email. The code is absent from the response, no token cookie is set, the permanent users table remains empty, and one pending row contains a bcrypt password hash and a 64-character code digest rather than the raw code. The row starts at zero attempts and has approximately the configured ten-minute expiry.
5. **Rejects an already-registered email.** After a user verifies successfully, a new registration using the same email in different letter case returns 409.
6. **Replaces a pending registration on retry.** Re-registering the same email leaves one pending row. If the generated codes differ, the earlier code no longer verifies; the latest one succeeds.
7. **Handles concurrent registrations.** Five simultaneous registrations for the same email may return 201 or the intended cooldown response 429, but none should return a server error, and only one pending row should remain.
8. **Cleans up if email delivery fails.** A mocked mail error produces 502 and the pending row is deleted. The test restores the capturing mail mock afterwards.

## 4. Email verification tests — `POST /api/auth/verify-email`

1. **Rejects malformed input.** A short code and an empty body each return 400.
2. **Returns 404 without a pending registration.** A valid-shaped email/code for an address with no pending row returns 404 with reason `not_found`.
3. **Counts an incorrect code.** A wrong code returns 400 with reason `invalid`, reports four attempts remaining after the first failure, increments the database counter to one, and does not create a permanent user.
4. **Locks out after five wrong attempts.** Four incorrect attempts return 400; the fifth returns 429 with reason `too_many_attempts`. The pending row is deleted, so supplying the correct code afterwards returns 404 and no account exists.
5. **Rejects expired codes and deletes the pending row.** The test manually moves the expiry into the past. Verification returns 400 with reason `expired`; neither a pending row nor permanent account remains.
6. **Creates the account and sets an HttpOnly cookie.** Correct verification returns 201 and a public user containing ID, username, and normalized email—but no password hash. The cookie is HttpOnly, SameSite=Lax, root-path scoped, and not Secure under the test configuration. The JWT claims match the returned user, its lifetime is 24 hours, the permanent row has a bcrypt hash, and the pending row is gone.
7. **Creates no unrelated account tables.** After verification, the public schema contains only the expected migration bookkeeping, authentication tables, and upload tables. No wallet or trading-account tables are introduced.
8. **Prevents code replay.** Once a code verifies and consumes the pending registration, sending it again returns 404.
9. **Creates exactly one account during concurrent verification.** Four simultaneous requests using the same correct code produce exactly one 201 response and exactly one permanent user.

## 5. Login tests — `POST /api/auth/login`

1. **Accepts correct credentials with email normalization.** A verified account can log in using a mixed-case email with surrounding spaces. The response email is lowercase and a token cookie is set.
2. **Uses the same generic error for wrong password and unknown email.** Both cases return 401 with the exact same response body and message, “Invalid email or password”; no cookie is set for the failed login.
3. **Does not allow pending registrations to log in.** Registering but not verifying leaves no permanent account, so login returns 401.
4. **Rejects missing fields.** A login payload without a password returns 400.

## 6. Current-user endpoint and token middleware — `GET /api/auth/me`

1. **Returns JSON 401 when no token is provided.** It does not redirect the client to a login page.
2. **Returns the current user from the cookie without secrets.** A cookie-preserving agent gets 200 and exactly the public fields `createdAt`, `email`, `id`, and `username`. The response contains no bcrypt hash.
3. **Accepts Bearer authorization as a fallback.** A valid `Authorization: Bearer <token>` header works. A header containing only the raw token without the Bearer scheme returns 401.
4. **Rejects invalid and tampered tokens.** Garbage, a modified token, a token signed with another secret, and a token signed using HS512 are all rejected with 401 and “Invalid token”.
5. **Rejects expired JWTs.** An expired signed token returns 401 with “Session expired”.
6. **Rejects a token if its user has been deleted.** Even if the JWT itself is valid, clearing the users table causes `/me` to return 401 because the service rechecks the account in PostgreSQL.

## 7. Logout tests — `POST /api/auth/logout`

1. **Clears the cookie with matching attributes and works without a session.** After logout, the response cookie is empty and expired, with HttpOnly and root path attributes. The previous agent can no longer use the cookie to access `/me`. Calling logout without an existing session also returns 200.

## 8. CORS, CSRF guard, and request limits

1. **Allows preflight for the exact frontend origin.** An OPTIONS preflight for login returns 204 and includes the expected allow-origin value plus credentials support.
2. **Rejects state-changing requests from a foreign Origin.** A logout request from an untrusted origin returns 403 and leaves the existing session usable. An Origin of `null` is also rejected for login.
3. **Rejects non-JSON bodies.** A form-encoded login request returns 415.
4. **Rejects oversized bodies and malformed JSON.** A request with a very large username returns 413; malformed JSON returns 400.
5. **Returns JSON 404 for unknown routes and hides the framework header.** An unknown API path returns the standard failure shape and does not expose the `X-Powered-By` header.
6. **Uses the common response shape.** The health endpoint response has exactly `data`, `message`, and `success`, confirming the shared response convention is active.

## 9. Running the suite safely

From the repository root, create a dedicated database whose name includes `test`, then set `TEST_DATABASE_URL` in the terminal.

PowerShell example:

```powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:YOUR_PASSWORD@localhost:5432/podcast_clipper_test"
npm test
```

The command in `package.json` runs Node's built-in test runner with concurrency set to one across `tests/*.test.js`. For just authentication tests:

```powershell
node --test --test-concurrency=1 tests/auth.test.js
```

The test helper overrides `DATABASE_URL` with `TEST_DATABASE_URL` before loading the app. If the variable is missing or the database name does not contain “test”, setup stops intentionally.

## 10. What these tests do not prove

Passing tests are valuable evidence, not a guarantee of every production condition. The suite uses mocked email delivery and test secrets, and it does not prove that production SMTP credentials, deployment TLS, reverse-proxy settings, or a real browser's cookie policy are configured correctly. Those need separate deployment checks. The authentication tests also do not provide a server-side JWT revocation list; logout clears the client cookie, while token expiry remains the session's upper time limit.
