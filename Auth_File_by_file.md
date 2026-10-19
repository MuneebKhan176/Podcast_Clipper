# Podcast Clipper — Authentication, File by File

This guide explains what each authentication file does, what its functions are responsible for, and how it connects to the rest of the code. Test-case explanations are deliberately kept in `Auth_Tests.md`.

## 1. Request routes

### `src/routes/authRoutes.js`

This file is the front door for authentication. It wires each URL to the middleware and controller that should handle it.

- **`POST /register`** — runs `registerLimiter`, validates with `registerSchema`, then calls `controller.register`.
- **`POST /verify-email`** — runs the verification limiter and `verifyEmailSchema`, then calls `controller.verifyEmail`.
- **`POST /login`** — runs the login limiter and `loginSchema`, then calls `controller.login`.
- **`GET /me`** — runs `authenticate` first, then calls `controller.me`.
- **`POST /logout`** — calls `controller.logout` to clear the cookie.

The limiter is intentionally placed before validation so malformed attempts also count toward the limit. The router is mounted by `src/app.js`.

## 2. HTTP controller

### `src/controllers/authController.js`

Controllers keep HTTP handling separate from business rules. They call `authService`, translate the result into a status/message/data response, and manage the cookie through `tokens.js`.

- **`register(req, res)`** calls `authService.register(req.body)`. It responds with HTTP 201 and a message that the verification email was sent, plus the normalized email and code expiry duration. It does not set a session cookie.
- **`verifyEmail(req, res)`** calls `authService.verifyEmail(req.body)`, sets the returned JWT cookie using `setAuthCookie`, and responds with HTTP 201 and the safe public user object.
- **`login(req, res)`** calls `authService.login(req.body)`, sets the JWT cookie, and responds with HTTP 200 and the user.
- **`me(req, res)`** calls `authService.getCurrentUser(req.user.id)`. The ID comes from the already-verified token attached by middleware, not from user-submitted body data.
- **`logout(req, res)`** calls `clearAuthCookie` and returns a successful logout response. It does not need to find a user or revoke a JWT in the database.

All five use `sendSuccess` from `src/utils/response.js` so their response structure stays consistent.

## 3. Business logic

### `src/services/authService.js`

This is the core of the authentication service. It coordinates the repositories, bcrypt, verification-code helpers, email delivery, database transactions, and JWT creation.

- **`basicUser(user)`** creates the public account shape `{ id, username, email }`. It deliberately omits `passwordHash` and database-only details before returning account data to the controller.
- **`register({ username, email, password })`** first checks `userRepository.findByEmail`. It hashes the password with bcrypt, generates a six-digit code, HMAC-hashes it, and calls `pendingUserRepository.upsert` with expiry/cooldown settings. If the cooldown prevents another send, it throws a 429 error. If email delivery fails, it attempts to delete the pending row and returns a safe 502 error. Success returns the email and expiry duration, not the code.
- **`verifyEmail({ email, code })`** uses `withTransaction` so the pending row can be locked and the attempt count, account creation, and pending-row deletion can be committed atomically. It checks that a pending row exists, has not expired, and has not exhausted attempts. The supplied code is HMAC-hashed and compared safely. Wrong codes increment attempts; an expired or exhausted registration is deleted. A correct code creates the permanent user and deletes the pending row. PostgreSQL unique violation `23505` is handled as a registration race and reported as “Email already registered”. After the transaction, an outcome is translated into a useful `AppError`; successful verification returns a public user and a newly signed JWT.
- **`login({ email, password })`** loads the user by normalized email and uses bcrypt to compare the submitted password with the stored hash. For an unknown email it compares against a precomputed dummy hash, reducing the timing difference between “unknown account” and “wrong password”. Both failures return the same generic 401 message. Success returns the public user and a JWT.
- **`getCurrentUser(userId)`** looks up the account by the trusted token ID. If the account has been deleted, it returns 401. Otherwise it returns ID, username, email, and creation time, without the password hash.

The service uses `AppError` for expected client-facing failures and relies on `errorHandler.js` to format them.

## 4. Input validation

### `src/validators/authValidators.js`

This file defines Zod schemas. `validate.js` calls these schemas before the controller runs.

- **`text(label)`** creates a string schema with a readable “field is required” error.
- **`normalizedEmail`** trims whitespace, lowercases the address, checks length, and applies the current email pattern, which accepts `.com` addresses only.
- **`newPassword`** requires at least eight characters and refuses passwords longer than 72 UTF-8 bytes because bcrypt only processes the first 72 bytes.
- **`registerSchema`** validates username length/characters, email, password, and confirmation; its final refinement requires the two password values to match.
- **`verifyEmailSchema`** normalizes the email and requires exactly six numeric digits for the verification code.
- **`loginSchema`** trims/lowercases the email and requires non-empty email/password fields. Login intentionally returns a generic credential error for invalid credentials.
- **`EMAIL_REGEX`** is exported so the single email rule can be reused or changed centrally.

The validator middleware replaces `req.body` with the parsed result, so downstream code receives normalized values.

### `src/middleware/validate.js`

- **`validate(schema)`** returns Express middleware. It parses the body using `schema.safeParse`; if parsing fails, it converts Zod issues into `{ field, message }` objects and passes a 400 `AppError` to the error handler. If parsing succeeds, it stores the parsed/normalized data back in `req.body` and continues.

## 5. Password and verification-code helpers

### `src/utils/crypto.js`

- **`generateVerificationCode()`** uses Node's cryptographic random generator to create a six-digit string from 100000 through 999999.
- **`hashVerificationCode(email, code)`** computes an HMAC-SHA256 digest of `email:code` using `CODE_HMAC_SECRET`. Binding the digest to the email prevents the same code digest from being directly reusable for another address; the secret also prevents a database-only leak from trivially revealing a six-digit code.
- **`safeEqualHex(a, b)`** converts both hexadecimal digests to buffers, checks equal lengths, then compares with `crypto.timingSafeEqual` to reduce timing leakage.

The raw code is passed to the email service only; the database stores the digest.

### `src/utils/tokens.js`

- **`signAuthToken({ id, email, username })`** signs a JWT containing the account claims using HS256, `JWT_SECRET`, and the configured session lifetime.
- **`verifyAuthToken(token)`** verifies the signature and expiration and explicitly allows only HS256. It throws for invalid or expired tokens.
- **`baseCookieOptions()`** builds the common cookie attributes: HttpOnly, configured Secure/SameSite, root path, and optional domain.
- **`setAuthCookie(res, token)`** sets the `token` cookie and uses the configured session duration for `maxAge`.
- **`clearAuthCookie(res)`** clears that same cookie with matching attributes; matching matters because browsers identify cookies by their relevant scope/attributes.

The controller calls the cookie helpers; the authentication middleware calls `verifyAuthToken`.

## 6. Authentication middleware and request protection

### `src/middleware/authenticate.js`

- **`extractToken(req)`** checks for a non-empty `token` cookie first. If absent, it accepts an `Authorization: Bearer <token>` header. A raw token without the Bearer scheme is not accepted.
- **`authenticate(req, res, next)`** rejects missing tokens with 401, verifies a token, and attaches its claims to `req.user`. Expired tokens produce “Session expired”; other token failures produce “Invalid token”. Errors continue through the common handler as JSON rather than redirects.

### `src/middleware/requestGuard.js`

- **`requestGuard(req, res, next)`** allows safe methods (`GET`, `HEAD`, `OPTIONS`) through. For other methods, it rejects a supplied Origin that does not exactly match the configured frontend origin. If a request has a body, it also requires JSON content type. These checks add CSRF protection for cookie-authenticated browser requests; they complement, rather than replace, cookie SameSite settings.

### `src/middleware/rateLimiters.js`

- **`createLimiter({ windowMs, max, message, skipSuccessfulRequests })`** builds a rate-limit middleware with standard rate-limit headers and the project's JSON error response.
- **`registerLimiter`** limits repeated signup attempts.
- **`verifyEmailLimiter`** limits verification requests.
- **`loginLimiter`** counts failed login attempts while successful logins are skipped.
- **`uploadLimiter`** is a separate, generous limit for upload endpoints; it is shared infrastructure, not an authentication endpoint limiter.

Limits come from `src/config/env.js`.

## 7. Database access

### `src/repositories/userRepository.js`

This file contains SQL for permanent accounts. Its private mapper, **`toUser(row)`**, turns PostgreSQL column names into the JavaScript object shape used by the service and returns null for no row.

- **`findByEmail(email, executor = pool)`** fetches one account by email. The optional executor allows the query to run on either the normal pool or a transaction client.
- **`findById(id, executor = pool)`** fetches an account by ID, including the password hash for internal verification needs.
- **`create({ username, email, passwordHash }, executor = pool)`** inserts a permanent account and returns the mapped row. It uses parameterized SQL rather than string-concatenating user input.

The database's unique email constraint is the final protection against duplicate accounts.

### `src/repositories/pendingUserRepository.js`

This file owns SQL for temporary registrations.

- **`upsert(...)`** inserts a pending registration or replaces the existing pending record for that email. A SQL conflict-update condition enforces the resend cooldown. It resets the attempt counter and computes expiry using the database clock. It returns the pending row ID, or null when the cooldown blocks the resend.
- **`findByEmailForUpdate(client, email)`** selects the pending row with `FOR UPDATE`. This locks it until the surrounding transaction finishes, so two verification requests cannot both consume the same registration at once. It maps database columns to a JavaScript object.
- **`incrementAttempts(client, id)`** increments the wrong-code counter and returns the new count.
- **`deleteById(id, executor = pool)`** deletes one pending row by ID.
- **`deleteByEmail(email, executor = pool)`** deletes the pending row for an email; the service uses it when handling a concurrent unique-email conflict.
- **`deleteExpired(executor = pool)`** deletes all rows whose expiry has passed and returns the number removed. `server.js` invokes this during housekeeping.

### `src/config/db.js`

- **`withTransaction(fn)`** checks out one PostgreSQL connection, begins a transaction, awaits the supplied callback, and commits its result. If anything fails, it attempts a rollback and rethrows the original error. The connection is always released; if rollback itself fails, the pool is told to discard the potentially broken connection.

The transaction wrapper is essential to `verifyEmail()`: user creation and pending-registration deletion must succeed or fail together.

### Database migrations

- **`migrations/001_create_users.sql`** creates the permanent `users` table with UUID IDs, unique/lowercase email constraints, timestamps, and an update trigger.
- **`migrations/002_create_pending_users.sql`** creates `pending_users` with a unique normalized email, password hash, verification-code HMAC, expiry, attempt count, and an expiry index.

The migration runner in `scripts/migrate.js` applies these SQL files and records which migrations have run.

## 8. Email delivery and shared response/error helpers

### `src/services/emailService.js`

- **`sendVerificationEmail(toEmail, code)`** sends a text-and-HTML email with the code and its expiry. SMTP mode uses configured Gmail credentials; test mode uses Nodemailer's JSON transport, which formats but discards mail. The authentication service catches delivery failures and removes the pending registration so the user is not left waiting for a code that was never sent.

### `src/utils/errors.js`

- **`AppError(statusCode, message, data = null)`** creates a known, safe application error with an HTTP status and optional structured data. The error handler can distinguish these from unexpected programming/server errors.

### `src/utils/response.js`

- **`sendSuccess(res, statusCode, message, data = null)`** sends `{ success: true, message, data }`.
- **`sendError(res, statusCode, message, data = null)`** sends `{ success: false, message, data }`.

### `src/middleware/errorHandler.js`

The central error middleware handles errors passed by controllers and middleware. It converts known `AppError` instances into the expected status and JSON shape, while unexpected failures are logged and returned as a generic server error so internal details are not exposed.

## 9. Environment and startup

### `src/config/env.js`

- **`required(name)`** returns a required environment value or stops startup with a clear configuration error.
- **`toInt(name, fallback)`** parses non-negative integer settings and rejects invalid values.
- **`toBool(name, fallback)`** accepts only the literal strings `true` or `false`.
- The module then checks secret length and separation, email mode, cookie settings, and builds one frozen configuration object. The session duration is used for both JWT expiry and cookie age, avoiding mismatched lifetimes.

### `src/server.js`

- **`runHousekeeping()`** removes expired pending registrations, runs upload maintenance, and logs noteworthy cleanup results.
- **`shutdown(signal)`** stops the cleanup timer, closes the HTTP server, closes the database pool, and has a timeout fallback if shutdown stalls.

Startup loads the Express app and configuration, listens on the configured port, performs housekeeping immediately, and schedules it for later. This is where the periodic pending-registration cleanup is connected to the authentication repository.

### `src/app.js`

This file assembles the Express middleware stack and mounts the authentication router under `/api/auth`. It also configures the health endpoint, body parsing/limits, cookie parsing, CORS, request guard, and common not-found/error handling. Middleware order matters: requests should be parsed and guarded before reaching routes, and errors should end at the common error handler.

## 10. Frontend connection points

The frontend does not verify JWT signatures itself; the backend does.

- **`frontend/src/api/authApi.js`** defines the API functions for register, verify, login, current-user lookup, and logout.
- **`frontend/src/api/httpClient.js`** centralizes HTTP configuration and includes browser credentials so the HttpOnly cookie is sent with API requests.
- **`frontend/src/context/AuthContext.jsx`** exposes current authentication state and actions to the React tree. It can ask the backend for the current user on startup and updates state after login/logout.
- **`frontend/src/components/AuthForm.jsx`** provides the form UI and submits credentials through the API/context layer.
- **`frontend/src/components/ProtectedRoute.jsx`** checks frontend auth state before rendering protected pages. This is navigation UX, not a substitute for backend `authenticate`.
- **`frontend/src/pages/LoginPage.jsx`**, **`RegisterPage.jsx`**, and **`VerifyEmailPage.jsx`** present the respective stages and call the shared auth layer.
- **`frontend/src/main.jsx`** mounts the React app/providers; **`App.jsx`** connects page routes; **`config.js`** supplies API configuration; **`utils/validation.js`** provides immediate client-side input feedback.

## 11. Configuration that most directly affects authentication

- `JWT_SECRET`: signs and verifies session JWTs; must be at least 32 characters.
- `CODE_HMAC_SECRET`: protects stored verification-code digests; must be at least 32 characters and differ from the JWT secret.
- `SESSION_HOURS`: controls JWT expiry and cookie lifetime (default 24 hours).
- `BCRYPT_ROUNDS`: password-hashing work factor (default 12).
- `VERIFICATION_EXPIRY_SECONDS`: code lifetime (default 600 seconds).
- `VERIFICATION_MAX_ATTEMPTS`: incorrect-code limit (default 5).
- `RESEND_COOLDOWN_SECONDS`: minimum time between issuing codes (default 60 seconds).
- `FRONTEND_ORIGIN`: exact origin allowed by CORS/request guard.
- `EMAIL_MODE`, `EMAIL_USER`, `EMAIL_PASS`: email transport configuration. Test mode is forbidden in production.
- `COOKIE_SECURE`, `COOKIE_SAMESITE`, `COOKIE_DOMAIN`: session-cookie behavior. Production requires Secure cookies.

## 12. Read next

**[Auth_Tests.md](Auth_Tests.md)** describes the test setup and each authentication test case. This file intentionally does not duplicate those case-by-case explanations.
