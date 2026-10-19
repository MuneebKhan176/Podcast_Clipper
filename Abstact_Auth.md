# Podcast Clipper — Authentication System Overview

> A simple map of the authentication system: which files take part, what each layer owns, and how the pieces work together. Test-case explanations live only in `Auth_Tests.md`.

## 1. The idea in one minute

Podcast Clipper uses **email verification + password login + a signed JWT session**. A new registration is stored temporarily in `pending_users`; only a correct, unexpired verification code creates a permanent row in `users`. After verification or login, the server puts a JWT in an **HttpOnly cookie**. Protected requests validate that token before loading account data.

The backend is Node.js/Express, PostgreSQL stores accounts, bcrypt hashes passwords, an HMAC protects verification codes at rest, Nodemailer sends email, and Zod validates incoming data.

## 2. Authentication files at a glance

Paths below are relative to the repository root. Upload-only files are intentionally excluded unless they are shared infrastructure used by the authentication service.

### Backend entry and shared infrastructure

| File | Purpose |
|---|---|
| `src/server.js` | Starts the HTTP server, runs periodic housekeeping (including expired pending-user cleanup), and closes the server/database cleanly. |
| `src/app.js` | Builds the Express application, installs common security/request middleware, and mounts API routes. |
| `src/config/env.js` | Loads and validates environment settings, secrets, session lifetime, email settings, database settings, and rate limits. |
| `src/config/db.js` | Creates the PostgreSQL pool and provides `withTransaction()` for atomic multi-step database work. |

### Authentication request path

| File | Purpose |
|---|---|
| `src/routes/authRoutes.js` | Declares the five authentication endpoints and attaches rate limits, validation, and authentication middleware. |
| `src/controllers/authController.js` | Translates HTTP requests into service calls and sends consistent JSON responses/cookies. |
| `src/services/authService.js` | Contains the actual registration, verification, login, and current-user business rules. |
| `src/middleware/authenticate.js` | Reads a JWT from the cookie (or Bearer header fallback), verifies it, and places trusted claims on `req.user`. |
| `src/middleware/validate.js` | Runs a Zod schema, returns structured validation errors, and replaces the body with normalized data. |
| `src/middleware/rateLimiters.js` | Limits repeated registration, verification, and failed-login attempts. |
| `src/middleware/requestGuard.js` | Checks request Origin and JSON content type on state-changing requests to reduce CSRF risk. |
| `src/middleware/errorHandler.js` | Converts application/unexpected errors into the shared JSON error format. |
| `src/validators/authValidators.js` | Defines accepted registration, verification, and login input, including email normalization and password rules. |

### Database access and security helpers

| File | Purpose |
|---|---|
| `src/repositories/userRepository.js` | Reads and creates permanent user records. |
| `src/repositories/pendingUserRepository.js` | Creates/replaces pending registrations, locks verification rows, tracks attempts, and deletes pending records. |
| `src/services/emailService.js` | Sends the six-digit verification code by SMTP; test mode uses a discard transport. |
| `src/utils/crypto.js` | Generates verification codes, HMAC-hashes them, and compares digests in constant time. |
| `src/utils/tokens.js` | Signs/verifies JWTs and sets/clears the session cookie using matching cookie attributes. |
| `src/utils/errors.js` | Defines `AppError`, the safe error type used to carry HTTP status and response data. |
| `src/utils/response.js` | Keeps success and error JSON responses in a consistent shape. |

### Database schema and configuration

| File | Purpose |
|---|---|
| `migrations/001_create_users.sql` | Creates permanent accounts, uniqueness/lowercase constraints, and the update timestamp trigger. |
| `migrations/002_create_pending_users.sql` | Creates temporary registrations, code-hash storage, expiry, attempt counter, and cleanup index. |
| `.env.example` | Documents the environment variables needed to configure the application. |
| `package.json` | Defines runtime dependencies and commands, including the Node test runner. |

### Frontend files that use authentication

| File | Purpose |
|---|---|
| `frontend/src/api/authApi.js` | Wraps the register, verify, login, current-user, and logout API calls. |
| `frontend/src/api/httpClient.js` | Shared HTTP client; sends credentials/cookies and handles API errors consistently. |
| `frontend/src/context/AuthContext.jsx` | Keeps frontend login state and exposes authentication actions to components. |
| `frontend/src/components/AuthForm.jsx` | Reusable registration/login form UI and input submission. |
| `frontend/src/components/ProtectedRoute.jsx` | Prevents unauthenticated users from viewing protected frontend routes. |
| `frontend/src/pages/LoginPage.jsx` | Login screen. |
| `frontend/src/pages/RegisterPage.jsx` | Registration screen and transition to verification. |
| `frontend/src/pages/VerifyEmailPage.jsx` | Accepts the email/code and completes registration. |
| `frontend/src/main.jsx` | Mounts the React application and its providers/router. |
| `frontend/src/App.jsx` | Connects the page routes and the protected application area. |
| `frontend/src/config.js` | Holds the frontend API configuration. |
| `frontend/src/utils/validation.js` | Client-side input checks; server-side Zod validation remains authoritative. |

## 3. How the files connect

Think of the backend as a short chain:

**Route → middleware → controller → service → repository/helper → PostgreSQL or email provider**

- **Routes** decide which checks apply to each endpoint.
- **Middleware** rejects malformed, excessive, or untrusted requests before business logic runs.
- **Controllers** handle HTTP details: status codes, JSON, and cookies.
- **The auth service** decides whether an operation is allowed and in what order work must happen.
- **Repositories** own SQL. They do not decide the overall registration/login policy.
- **Helpers** handle focused jobs: hashing, tokens, email, errors, and response formatting.
- **Migrations** define the database constraints that back up the code's assumptions.

### Registration and verification

1. `POST /api/auth/register` passes through the registration limiter and `registerSchema`.
2. The controller calls `authService.register()`.
3. The service checks for an existing permanent account, bcrypt-hashes the password, generates a code, HMAC-hashes the code, and asks `pendingUserRepository` to create/replace a pending row.
4. `emailService` sends the raw code. The API does **not** return the code or create a session yet.
5. `POST /api/auth/verify-email` validates the email/code, then the service opens a database transaction and locks the pending row.
6. The code is checked against its HMAC. Wrong attempts are counted; expired or exhausted registrations are removed.
7. A correct code creates the permanent user and deletes the pending row in the same transaction. The controller sets the JWT cookie.

### Login and protected requests

1. `POST /api/auth/login` validates input and checks the password with bcrypt.
2. Unknown emails use a dummy bcrypt hash so the failure path is less revealing by timing.
3. A valid login gets a JWT in the same cookie format used after verification.
4. `GET /api/auth/me` runs `authenticate`. A valid cookie is preferred; a correctly formatted `Authorization: Bearer ...` header is a fallback.
5. The controller uses the verified token's user ID to fetch the current account from PostgreSQL. Password hashes are not returned.
6. `POST /api/auth/logout` clears the cookie using the same attributes used to create it.

## 4. Security decisions worth remembering

- Passwords are stored as **bcrypt hashes**, never plaintext.
- Verification codes are random six-digit values. Only an HMAC-SHA256 digest tied to the email is stored.
- Verification codes expire (default 10 minutes), have a limited attempt count (default five), and have a resend cooldown.
- The pending row is locked during verification. Creation and deletion happen in one transaction, helping prevent duplicate users during concurrent verification.
- JWTs use the configured secret and the HS256 algorithm; the JWT lifetime and cookie lifetime share one configuration value.
- The session cookie is HttpOnly, has configurable SameSite/Secure attributes, and is cleared with matching attributes.
- Rate limits, request-Origin checks, JSON-only body checks, body-size limits, and common error handling provide additional layers.
- The permanent user table enforces unique, lowercase email addresses even if an application-level check races.

## 5. Important boundaries

- The current implementation is a **JWT-cookie session**, not a database-backed refresh-token rotation system.
- Logout clears the browser cookie. It does not maintain a server-side JWT revocation list; a copied token remains cryptographically valid until it expires.
- Email verification is part of registration. This file set does not define password reset, MFA, or a separate email-change flow.
- `/api/auth/logout` clears the cookie and is intentionally safe to call without an active session.
- Frontend checks improve the experience, but backend validation and authentication are the security boundary.

For function-level explanations, read **[Auth_File_by_file.md](Auth_File_by_file.md)**. For the authentication test cases, read **[Auth_Tests.md](Auth_Tests.md)**.
