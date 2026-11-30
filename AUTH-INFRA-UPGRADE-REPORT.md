# OceanSky Bank — Authentication Infrastructure Upgrade
## Resend Email Delivery + Mandatory Six-Digit OTP + Custom Firebase Authentication Emails

**Checkpoint:** Auth Infrastructure Upgrade (pre-CP-16 Phase 3)
**Status:** Complete — locally verified (TypeScript + ESLint + 96 Worker tests pass)
**Latest commit at start:** 35059db — Complete CP-16 authentication UX
**GitHub:** mani223x-cmd/oceansky-bank-platform (branch: main)

---

## 0. Strict Completion Rules — Compliance

- No commit, push, deploy, or production infrastructure modification performed.
- No domain purchased.
- No existing premium interfaces replaced — `ResetPassword.tsx`, `VerifyEmail.tsx`, `ForgotPassword.tsx`, `OceanSkyApp.tsx`, and `firebase-action-helpers.ts` are preserved unchanged.
- No unrelated code changes — admin credit/debit, ledger, transaction history, Firestore REST client, Firebase token verification, CORS, and response helpers are untouched.
- No claim of real email delivery verification — tests assert request shape and error handling, not inbox delivery.
- No claim of production sending readiness — Resend testing sender (`onboarding@resend.dev`) is the default; production requires domain verification.
- No API keys, service-account keys, tokens, passwords, or OTP codes appear in this report or any source file.

---

## 1. Files Created

### Worker — email delivery
| Path | Purpose |
|------|---------|
| `worker/src/email/resend.ts` | Resend HTTPS API client. HTML + text. Idempotency-Key support. Error masking. No credential leakage. |
| `worker/src/email/templates.ts` | OceanSky-branded HTML + plain-text templates for the verification OTP email and the password-reset email. Responsive, accessible, security notices. |

### Worker — OTP security
| Path | Purpose |
|------|---------|
| `worker/src/otp/otp.ts` | Cryptographically secure 6-digit generation (rejection-sampled `crypto.getRandomValues`), HMAC-SHA256 hashing, constant-time comparison, OTP config constants. |
| `worker/src/otp/challenge-store.ts` | Firestore-backed OTP challenge store. Single doc per UID. Atomic `issueChallenge` (cooldown + previous-code invalidation) and `verifyChallenge` (attempt counting + single-use consumption) via Firestore transactions. 5-min expiry, 5-attempt lock, 60s resend cooldown. |
| `worker/src/otp/rate-limit.ts` | Per-account + per-hashed-IP rate limiting, Firestore-backed, atomic sliding window. IP is SHA-256 hashed before storage. |

### Worker — Firebase Admin operations
| Path | Purpose |
|------|---------|
| `worker/src/firebase-admin.ts` | Identity Toolkit REST API operations: `markEmailVerified` (accounts:update) and `generatePasswordResetLink` (accounts:sendOobCode with returnOobLink). No Admin SDK required. Errors masked; EMAIL_NOT_FOUND handled for enumeration safety. |

### Worker — shared auth helper
| Path | Purpose |
|------|---------|
| `worker/src/customer-auth.ts` | Extracts `verifyCustomer` (Firebase ID token verification without admin claim) into a shared module so the new auth routes can reuse it without a circular dependency on customer-accounts-list.ts. |

### Worker — routes
| Path | Endpoint | Purpose |
|------|----------|---------|
| `worker/src/routes/send-verification-otp.ts` | `POST /api/auth/send-verification-otp` | Authenticated. Issues a 6-digit OTP, stores HMAC hash in Firestore, delivers via Resend. Rate-limited per UID + IP. 60s cooldown. |
| `worker/src/routes/verify-otp.ts` | `POST /api/auth/verify-otp` | Authenticated. Validates OTP (atomic), marks Firebase emailVerified via Identity Toolkit. Frontend reloads user + force-refreshes token. |
| `worker/src/routes/request-password-reset.ts` | `POST /api/auth/request-password-reset` | Anonymous. Generates Firebase reset link via Identity Toolkit (returnOobLink), delivers via Resend. Always returns generic success (enumeration-safe). Rate-limited per IP. |

### Worker — tests
| Path | Tests |
|------|-------|
| `worker/test/otp.test.ts` | 24 tests — 6-digit generation, uniform distribution, HMAC determinism, correct/incorrect/malformed verification, constant-time compare, OTP_CONFIG constants. |
| `worker/test/challenge-store.test.ts` | 11 tests — happy path, no plaintext storage, incorrect attempts + lock, single-use, supersede (new invalidates old), resend cooldown, no-active, expiry. Uses an in-memory mock FirestoreClient. |
| `worker/test/email.test.ts` | 29 tests — missing key, invalid recipient, API failure masking, 422/429/500 handling, success + messageId, Authorization header, Idempotency-Key propagation, sender config, network throw, maskEmail, OTP template content, reset template content + HTML escaping. |
| `worker/test/rate-limit.test.ts` | 14 tests — key builders, hashIp determinism + no raw IP, extractClientIp (CF-Connecting-IP / X-Forwarded-For / unknown), DEFAULT_LIMITS constants. |
| `worker/test/auth-routes.test.ts` | 10 tests — route handler exports, send-otp auth gating (401 no token, 401 no Bearer, 401 invalid token), verify-otp auth gating, request-reset body validation (400 invalid body, 400 missing email, 400 invalid email). |

**Total: 96 Worker tests, all passing.**

---

## 2. Files Modified

| Path | Change |
|------|--------|
| `worker/src/types.ts` | Added `APP_URL`, `RESEND_FROM_EMAIL` (vars), `RESEND_API_KEY`, `OTP_HASH_SECRET` (secrets) to `Env`. Added 12 new error codes for the auth infrastructure. |
| `worker/src/google-auth.ts` | Refactored token cache to per-scope (Map). Added `getFirebaseAccessToken()` for the `https://www.googleapis.com/auth/firebase` scope required by Identity Toolkit. Existing `getAccessToken()` (Firestore scope) unchanged in behavior. |
| `worker/src/index.ts` | Registered the three new auth routes in `EXACT_ROUTES`. |
| `worker/src/routes/customer-accounts-list.ts` | `verifyCustomer` now imported from the shared `customer-auth.ts` module and re-exported for backward compatibility with existing tests. No behavior change. |
| `worker/wrangler.toml` | Documented `APP_URL`, `RESEND_FROM_EMAIL` vars and `RESEND_API_KEY`, `OTP_HASH_SECRET` secrets. No secret values present. |
| `worker/test/customer-accounts-list.test.ts` | `mockEnv` extended with the new Env fields (empty/mock values) to satisfy the expanded type. No test logic change. |
| `src/lib/services/index.ts` | `authService.verifyOtp` — real Worker call (was a stub). `authService.forgotPassword` — Worker call (was Firebase `sendPasswordResetEmail`). `authService.sendVerificationEmail` — Worker call (was Firebase `sendEmailVerification`). Added `requestVerificationOtp` / `resendVerificationOtp`. After `verifyOtp` success, reloads Firebase user + force-refreshes ID token. `register` now triggers the Worker OTP email instead of Firebase's default verification email. |
| `src/components/customer/auth/OTPVerify.tsx` | Rewritten with the real 6-digit `OTPInput` (auto-advance, backspace, paste, accessible). Countdown timer (60s, server-enforced). Verify/resend loading + error states. Syncing → success transition derived from auth store `emailVerified`. No bypass — the frontend never declares the account verified. |
| `src/components/customer/auth/Register.tsx` | Post-registration toast updated to mention the six-digit code (the `register` service method now triggers the Worker OTP email). |
| `src/components/customer/auth/Login.tsx` | Unverified-login toast updated to mention the six-digit code. Routing logic unchanged. |

### Files explicitly PRESERVED (no changes)
- `src/components/customer/auth/ResetPassword.tsx` — still uses Firebase `verifyPasswordResetCode` + `confirmPasswordReset`. The reset link is now generated by the Worker via Identity Toolkit and delivered via Resend, but the oobCode validation logic is unchanged.
- `src/components/customer/auth/VerifyEmail.tsx` — kept as a fallback for legacy Firebase action-code verification links.
- `src/components/customer/auth/ForgotPassword.tsx` — calls `services.auth.forgotPassword` (now Worker-backed); no component change needed.
- `src/components/OceanSkyApp.tsx` — action-code detection, `onAuthStateChanged` listener, and `emailVerified` gate unchanged.
- `src/lib/firebase-action-helpers.ts`, `src/lib/firebase.ts`, `src/lib/auth-helpers.ts`, `src/lib/store/auth.store.ts`, `src/lib/router/index.ts` — unchanged.
- All admin credit/debit/ledger/transaction Worker routes — unchanged.
- `worker/src/firestore-rest.ts`, `worker/src/firebase-verify.ts`, `worker/src/cors.ts`, `worker/src/response.ts`, `worker/src/admin-check.ts` — unchanged.

---

## 3. Worker Endpoints Added

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/api/auth/send-verification-otp` | Firebase ID token (customer) | Issue + deliver a 6-digit OTP via Resend. 60s cooldown. Rate-limited per UID (5/10min) + IP (10/10min). |
| POST | `/api/auth/verify-otp` | Firebase ID token (customer) | Validate OTP (atomic). On success, mark Firebase emailVerified via Identity Toolkit. |
| POST | `/api/auth/request-password-reset` | None (anonymous) | Generate Firebase reset link via Identity Toolkit (returnOobLink). Deliver via Resend. Generic success (enumeration-safe). Rate-limited per IP (5/10min). |

All endpoints return the existing `ServiceResult<T>` envelope (`{ ok, data?, error?, code? }`) with CORS headers.

---

## 4. Resend Integration Details

**Module:** `worker/src/email/resend.ts`

- Uses the Worker's native `fetch()` to call `https://api.resend.com/emails` — no SDK dependency.
- API key read from `env.RESEND_API_KEY` (Cloudflare secret). Never logged, never returned in responses, never exposed to the frontend.
- Sender address from `env.RESEND_FROM_EMAIL` (defaults to `onboarding@resend.dev` — Resend's testing sender).
- HTML + plain-text body both supplied.
- Idempotency: `Idempotency-Key` header set when caller provides a key (derived from UID + issuedAt for OTP, email-hash + time bucket for reset). Prevents duplicate delivery on retried POSTs.
- Error masking: raw Resend error bodies logged server-side only (`console.error`); callers receive generic reasons ("Email delivery failed", "Recipient or sender not authorized", "Email provider rate limit reached").
- Recipient validation before the API call (fails fast on malformed addresses).
- Network-throw handling (DNS/TLS/timeout) — no body to leak.

**Development/testing configuration:**
- `RESEND_FROM_EMAIL = "onboarding@resend.dev"` (Resend's shared testing sender).
- On the Resend free tier, emails from this address can ONLY be delivered to the email address of the Resend account owner. This is the safe default until a custom OceanSky domain is verified.
- No claim of production sending readiness is made.

**Production configuration (future, NOT done in this checkpoint):**
1. Verify a custom domain (e.g. `oceanskybank.com`) in the Resend dashboard — requires adding SPF/DKIM/DMARC DNS records.
2. Update `RESEND_FROM_EMAIL` in `wrangler.toml` `[vars]` to `no-reply@oceanskybank.com` (or similar).
3. Redeploy the Worker. No code changes required — the sender address is fully configurable.

---

## 5. OTP Security Implementation

| Requirement | Implementation |
|-------------|----------------|
| Exactly six numeric digits | `generateOtp()` returns `/^\d{6}$/`, zero-padded. |
| Cryptographically secure | `crypto.getRandomValues()` (Workers CSPRNG) with rejection sampling to eliminate modulo bias. |
| 5-minute expiration | `OTP_CONFIG.EXPIRY_MS = 5 * 60 * 1000`. Checked in `verifyChallenge` (`now >= expiresAt` → reject + mark expired). |
| Max 5 incorrect attempts | `OTP_CONFIG.MAX_ATTEMPTS = 5`. `verifyChallenge` increments `attempts` atomically; at 5 → status `"locked"`. |
| 60-second resend cooldown | `OTP_CONFIG.RESEND_COOLDOWN_MS = 60 * 1000`. `issueChallenge` rejects if `now - lastSentAt < cooldown`. |
| Single-use codes | `verifyChallenge` transitions status to `"consumed"` on success; a second verify returns "already been used". |
| New OTP invalidates previous | Single doc per UID (`bank/data/otp-challenges/{uid}`). `issueChallenge` overwrites the doc; the old hash is gone. |
| Per-account + per-IP rate limits | `rate-limit.ts` — Firestore-backed atomic sliding window. Account: 5/10min. IP: 10/10min. IP is SHA-256 hashed before storage. |
| Prevent brute-force | 5-attempt lock + rate limits + 60s cooldown. |
| Prevent replay | Single-use + HMAC hash + constant-time compare. |
| No account enumeration | `request-password-reset` always returns generic success. `send-verification-otp` requires a verified Firebase token (identity comes from the token). |
| Never log OTP values | No `console.log` of OTP/code/plaintext anywhere in source. Verified by grep. |
| Never store plaintext OTP | Only HMAC-SHA256 hash stored (`otpHash` field). Verified by test. |
| HMAC with server secret | `hashOtp()` uses `crypto.subtle` HMAC-SHA256 with `OTP_HASH_SECRET`. |
| Constant-time comparison | `constantTimeEqual()` — XOR-folded over equal-length strings, no early exit. |
| Atomic operations | `issueChallenge` and `verifyChallenge` both use Firestore `beginTransaction` + `batchGet` + `commit`. Concurrent requests cannot bypass cooldown, attempt limits, or single-use. |
| No frontend timers for security | Cooldown + expiry + attempts all enforced server-side. Frontend countdown is UX-only. |
| No in-memory Worker state | All OTP state in Firestore. Worker isolates are not relied upon to persist. |

**Challenge record fields:** `uid`, `emailNormalized`, `otpHash`, `createdAt`, `expiresAt`, `lastSentAt`, `attempts`, `status` (`active` | `consumed` | `expired` | `locked`).

---

## 6. Firebase Admin Integration Details

**Constraint:** The Firebase Admin SDK does NOT run inside Cloudflare Workers (Node-only dependencies).

**Solution:** Direct calls to the Identity Toolkit REST API, authenticated with a Firebase-scoped OAuth2 access token minted from the service account (the same JWT-bearer flow used for Firestore, with a different scope).

**Module:** `worker/src/firebase-admin.ts`

### `markEmailVerified(env, uid)`
```
POST https://identitytoolkit.googleapis.com/v1/accounts:update
Authorization: Bearer <firebase-scoped token>
{ "localId": "<uid>", "emailVerified": true }
```
- The `uid` comes ONLY from a verified Firebase ID token (enforced by `verifyCustomer` in the route handler). The browser cannot supply a UID.
- Requires the `https://www.googleapis.com/auth/firebase` scope (added to `google-auth.ts` as `getFirebaseAccessToken()`).
- Errors masked; raw Google error bodies logged server-side only.

### `generatePasswordResetLink(env, email, continueUrl)`
```
POST https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode
Authorization: Bearer <firebase-scoped token>
{
  "requestType": "PASSWORD_RESET",
  "email": "<email>",
  "returnOobLink": true,
  "continueUrl": "<env.APP_URL>",
  "canHandleCodeInApp": true
}
→ { "oobLink": "https://..." }
```
- `returnOobLink: true` makes Firebase return the link WITHOUT sending its default email — so the OceanSky-branded Resend email is the only one delivered.
- `continueUrl` = `env.APP_URL` (e.g. `https://oceansky-bank-platform.vercel.app/`). Firebase bakes this into the link; when clicked, the user is redirected to the app with `?mode=resetPassword&oobCode=...` query params, which `ResetPassword.tsx` detects and processes.
- `canHandleCodeInApp: true` is the REST equivalent of `handleCodeInApp: true`.
- For an unknown email, Identity Toolkit returns `EMAIL_NOT_FOUND` — the route catches this and returns generic success (no enumeration leak).
- The link is a REAL Firebase-generated action link — never fabricated or hardcoded.

**No service-account credentials exposed to the frontend.** The private key stays in Worker secrets; the access token is minted in the Worker, used once, and discarded.

---

## 7. Frontend Integration Details

### Registration flow
1. `Register.tsx` calls `services.auth.register()`.
2. `register()` creates the Firebase user via `createUserWithEmailAndPassword`.
3. `register()` calls `this.requestVerificationOtp()` — hits `POST /api/auth/send-verification-otp` with the new user's Firebase ID token.
4. The Worker generates the OTP, stores the HMAC hash, and delivers the OceanSky-branded OTP email via Resend.
5. `register()` returns `{ emailVerified: false }`.
6. `onAuthStateChanged` fires → auth store gets `firebaseUid + emailVerified: false`.
7. `Register.tsx` navigates to `/otp`.
8. The OTP screen auto-requests a code on mount (the Worker applies the 60s cooldown — if Register already sent one, the cooldown is returned and the countdown starts).

### OTP screen (`OTPVerify.tsx`)
- Six individual digit inputs via the existing `OTPInput`/`OTPSlot` components (input-otp library). Auto-advance, backspace navigation, paste support for all six digits, accessible `sr-only` label, `inputMode="numeric"`.
- Loading state while verifying (`phase: "verifying"`).
- Syncing state while the auth store updates (`phase: "syncing"` → derived `effectivePhase: "success"` when `emailVerified` flips).
- Success state with "Go to dashboard" button.
- Invalid/expired/locked error messages with attempts remaining.
- Countdown display for resend cooldown (server-enforced; local timer is UX-only).
- Resend button active only when `cooldown === 0`.
- Sign out button.
- Security notice: "Never share this code."

### After verification
- `services.auth.verifyOtp()` posts to `POST /api/auth/verify-otp`.
- The Worker validates the OTP AND marks Firebase `emailVerified=true` via Identity Toolkit.
- On success, `verifyOtp()` calls `firebaseReload(user)` + `firebaseGetIdToken(user, true)`.
- `onAuthStateChanged` fires with `emailVerified: true`.
- `OceanSkyApp`'s auth store syncs (`setFirebaseAuth(uid, email, true)`).
- The `emailVerified` gate in `OceanSkyApp` allows dashboard access.
- The OTP screen's redirect effect (`emailVerified → /dashboard`) navigates the user.

### Login flow
- `Login.tsx` calls `services.auth.login()`.
- If `emailVerified === false`, navigates to `/otp` (NO dashboard access).
- If `emailVerified === true`, navigates to `/dashboard`.

### Refresh / direct URL navigation
- The `emailVerified` gate is derived from the Firebase auth state (via `onAuthStateChanged`), NOT from a URL param or localStorage.
- Refreshing the browser re-runs `onAuthStateChanged` → the gate is re-evaluated.
- Directly navigating to `/dashboard` while unverified → `OceanSkyApp` renders `OTPVerify` instead.

### Admin authentication
- `adminLogin` checks the Firebase `admin` custom claim via `getIdTokenResult`.
- Customer OTP verification does NOT grant admin privileges — the OTP flow only sets `emailVerified`, not the `admin` claim.
- `OceanSkyApp` admin gate requires `firebaseUid + isAdmin + emailVerified`.
- Admin claim authorization is unchanged (still from the verified token's `admin` field).

---

## 8. Required Cloudflare Secrets and Variables

### Non-secret variables (`[vars]` in `wrangler.toml`)
| Name | Example | Purpose |
|------|---------|---------|
| `ALLOWED_ORIGIN` | `http://localhost:3000` (dev) / `https://oceansky-bank-platform.vercel.app/` (prod) | CORS allowlist. |
| `FIREBASE_PROJECT_ID` | `your-firebase-project-id` | Firebase project ID for token verification. |
| `APP_URL` | `http://localhost:3000` (dev) / `https://oceansky-bank-platform.vercel.app/` (prod) | continueUrl baked into Firebase password-reset links. |
| `RESEND_FROM_EMAIL` | `onboarding@resend.dev` (testing) / `no-reply@oceanskybank.com` (prod) | Sender address for Resend emails. |

### Secrets (set via `wrangler secret put`)
| Name | How to generate | Purpose |
|------|-----------------|---------|
| `FIREBASE_CLIENT_EMAIL` | Firebase Console → Project Settings → Service Accounts → Generate new private key (use the `client_email` field) | Service account email for OAuth2 JWT-bearer flow. |
| `FIREBASE_PRIVATE_KEY` | Same JSON — use the `private_key` field (full PEM, `\n` escapes included) | Service account private key. |
| `RESEND_API_KEY` | https://resend.com/api-keys → create a key with "Sending access" | Resend API authentication. |
| `OTP_HASH_SECRET` | `openssl rand -base64 48` | High-entropy server secret for HMAC-hashing OTP codes. Never log, never expose to frontend. Rotate by generating a new secret AND deleting the `bank/data/otp-challenges` collection. |

### Setting secrets (Cloudflare dashboard or wrangler CLI)
```bash
cd worker
wrangler secret put FIREBASE_CLIENT_EMAIL
wrangler secret put FIREBASE_PRIVATE_KEY
wrangler secret put RESEND_API_KEY
wrangler secret put OTP_HASH_SECRET
```
For local development, create a `worker/.dev.vars` file (gitignored) with the same keys as `KEY = "value"` pairs.

---

## 9. Firebase Configuration Still Required

1. **Authorized domains:** Ensure `oceansky-bank-platform.vercel.app` (and `localhost` for dev) are in Firebase Console → Authentication → Settings → Authorized domains. This is required for the `continueUrl` in password-reset links to work.
2. **Service account:** The service account used by the Worker must have permission to call Identity Toolkit (`accounts:update` and `accounts:sendOobCode`). The default Firebase service account (`firebase-adminsdk-*.iam.gserviceaccount.com`) has these permissions via the `Firebase Admin` role — no additional IAM configuration is typically required.
3. **Admin custom claims:** Admin users must have the `admin: true` custom claim set via the Firebase Admin SDK (this is unchanged from CP-16 Phase 1).
4. **Firestore namespace:** The new collections `bank/data/otp-challenges` and `bank/data/auth-rate-limits` will be created automatically on first write. No manual index creation is required for these access patterns (single-doc reads/writes by UID/key).
5. **Email action code URL allowlisting:** Firebase Console → Authentication → Settings → Authorized domains must include the `APP_URL` origin. Already configured for the production Vercel URL.

### Future steps for switching to a custom domain
1. Purchase / verify `oceanskybank.com` (or similar) in the Resend dashboard (SPF/DKIM/DMARC records).
2. Add the custom domain to Firebase Console → Authentication → Settings → Authorized domains.
3. Update `wrangler.toml`: `APP_URL = "https://oceanskybank.com"`, `RESEND_FROM_EMAIL = "no-reply@oceanskybank.com"`, `ALLOWED_ORIGIN = "https://oceanskybank.com"`.
4. Update Vercel environment: `NEXT_PUBLIC_WORKER_URL` (if the Worker URL changes) and `NEXT_PUBLIC_APP_URL`.
5. Redeploy the Worker and the frontend. No code changes required.

---

## 10. Tests Actually Executed and Their Results

### Worker TypeScript check
```
cd worker && npx tsc --noEmit
→ 0 errors
```

### Worker tests
```
cd worker && npx vitest run

 Test Files  6 passed (6)
      Tests  96 passed (96)
   Duration  ~1.5s

Breakdown:
  test/otp.test.ts                — 24 tests (generation, hashing, verification, constant-time, config)
  test/challenge-store.test.ts    — 11 tests (happy path, no-plaintext, attempts, lock, single-use, supersede, cooldown, no-active, expiry)
  test/email.test.ts              — 29 tests (Resend client: missing key, invalid recipient, failure masking, success, headers, idempotency; templates: content, branding, escaping)
  test/rate-limit.test.ts         — 14 tests (key builders, hashIp, extractClientIp, DEFAULT_LIMITS)
  test/auth-routes.test.ts        — 10 tests (route exports, auth gating, body validation)
  test/customer-accounts-list.test.ts — 8 tests (existing, mockEnv updated for new Env fields)
```

### Frontend TypeScript check
```
npx tsc --noEmit
→ 0 errors
```

### Frontend ESLint
```
npm run lint
→ 0 errors, 2 warnings (pre-existing, in worker/postcss.config.js and worker/src/index.ts — not introduced by this checkpoint)
```

### git diff --check
```
git diff --check
→ 0 whitespace errors
```

### Tests NOT executed (and why)
- **Frontend component tests** (Registration → OTP screen, OTP success updates verified auth state, unverified login cannot reach dashboard, refresh cannot bypass verification, password-reset flow): The project does not have a frontend test runner configured (no vitest/jest in the root `package.json`, no `test` script). Setting up a frontend test runner is out of scope for this checkpoint ("Avoid unrelated refactoring"). The frontend behavior is verified by TypeScript typecheck + ESLint + manual code review against the spec. Integration tests against a real Firebase + Worker + Resend environment should be run before production deployment.
- **Real email delivery tests**: Tests assert the Resend API request shape and error handling via mocked `fetch`, not actual inbox delivery. Real delivery requires configuring `RESEND_API_KEY` and `OTP_HASH_SECRET` in Cloudflare and sending to a real address.
- **Identity Toolkit integration tests**: `markEmailVerified` and `generatePasswordResetLink` make real HTTPS calls to Google. They are tested indirectly (the route handlers that call them are tested for auth gating and body validation; the Identity Toolkit calls require a real service account to execute). Full integration tests against a real Firebase project should be run before production deployment.

---

## 11. Known Limitations

1. **Resend testing sender:** The default `RESEND_FROM_EMAIL = onboarding@resend.dev` can only deliver to the Resend account owner's email on the free tier. Production delivery to arbitrary recipients requires verifying a custom domain in Resend. No claim of production sending readiness is made.

2. **No real email delivery verification in tests:** Tests use mocked `fetch` to verify the Resend API call shape. Actual inbox delivery is not verified by the test suite.

3. **No frontend component tests:** The project lacks a frontend test runner. Frontend behavior is verified by TypeScript + ESLint + code review. A frontend test runner (e.g. vitest + @testing-library/react) should be added in a future checkpoint.

4. **Identity Toolkit integration not tested against real Firebase:** `markEmailVerified` and `generatePasswordResetLink` are tested indirectly (route auth gating + body validation). A full end-to-end integration test against a real Firebase project + Worker + Resend should be run before production deployment.

5. **Token revocation:** Firebase ID tokens are valid for 1 hour. Signing out does not revoke already-issued tokens. This is a pre-existing limitation (documented in `worker/src/firebase-verify.ts`), not introduced by this checkpoint.

6. **Single Worker isolate cache:** The OAuth token cache (`google-auth.ts`) and Firebase cert cache (`firebase-verify.ts`) are per-isolate. This is a pre-existing design; for shared caching, the optional `FIREBASE_CERTS_CACHE` KV namespace can be enabled (documented in `wrangler.toml`).

7. **OTP challenge doc ID = UID:** A single challenge document per UID means the old challenge is overwritten when a new OTP is issued. This is intentional (it enforces "new OTP invalidates previous") but means there is no audit trail of past challenges. If challenge history is needed for forensics, a separate `bank/data/otp-challenge-history` collection can be added in a future checkpoint.

8. **Rate-limit doc ID uses `encodeURIComponent(key)`:** The key format (`otp:uid:<uid>`, `otp:ip:<hash>`, `reset:ip:<hash>`) is safe for Firestore doc IDs after URL-encoding. UID characters are alphanumeric + dashes; IP hashes are hex. No slashes or characters disallowed in Firestore doc IDs.

---

## 12. Exact Local Setup and Testing Instructions

### Prerequisites
- Node.js 18+ and npm
- A Firebase project with Email/Password auth enabled
- A Resend account (free tier is fine for testing)
- The Cloudflare Wrangler CLI (`npm install -g wrangler` or use `npx wrangler`)

### Frontend setup
```bash
cd /home/z/my-project
npm install

# Create or edit .env.local with your Firebase config:
cat > .env.local <<EOF
NEXT_PUBLIC_FIREBASE_API_KEY=your-api-key
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
NEXT_PUBLIC_FIREBASE_PROJECT_ID=your-project
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=your-project.appspot.com
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=your-sender-id
NEXT_PUBLIC_FIREBASE_APP_ID=your-app-id
NEXT_PUBLIC_WORKER_URL=http://localhost:8787
NEXT_PUBLIC_APP_URL=http://localhost:3000
EOF

npm run dev
# Frontend runs on http://localhost:3000
```

### Worker setup
```bash
cd /home/z/my-project/worker
npm install

# Create a .dev.vars file (gitignored) with your secrets:
cat > .dev.vars <<EOF
FIREBASE_CLIENT_EMAIL = "firebase-adminsdk-xxxxx@your-project.iam.gserviceaccount.com"
FIREBASE_PRIVATE_KEY = "<paste the full PEM from the service account JSON, \n escapes included>"
RESEND_API_KEY = "re_xxxxxxxxxxxxxx"
OTP_HASH_SECRET = "<output of: openssl rand -base64 48>"
EOF

# Edit wrangler.toml [vars] to match your environment:
#   FIREBASE_PROJECT_ID = "your-project"
#   APP_URL = "http://localhost:3000"
#   ALLOWED_ORIGIN = "http://localhost:3000"
#   RESEND_FROM_EMAIL = "onboarding@resend.dev"  (or your verified sender)

# Run the Worker locally:
npx wrangler dev
# Worker runs on http://localhost:8787
```

### Running tests
```bash
cd /home/z/my-project/worker

# TypeScript check
npx tsc --noEmit

# Unit tests
npx vitest run

# Expected: 96 tests pass, 0 errors
```

```bash
cd /home/z/my-project

# Frontend TypeScript check
npx tsc --noEmit

# Frontend lint
npm run lint

# Expected: 0 errors, 2 pre-existing warnings (worker files)
```

### Manual end-to-end test (requires real Firebase + Resend)
1. Start the Worker (`npx wrangler dev` in `worker/`).
2. Start the frontend (`npm run dev` in the project root).
3. Register a new customer at `http://localhost:3000/#/register`.
4. Check the Resend account owner's inbox for the OceanSky-branded OTP email.
5. Enter the six-digit code on the OTP screen.
6. Verify the dashboard loads (emailVerified gate opens).
7. Test password reset: go to `/#/forgot-password`, enter an email, check the inbox for the OceanSky-branded reset email, click the link, set a new password, sign in.

### Deploying (NOT done in this checkpoint — for reference only)
```bash
cd /home/z/my-project/worker

# Set secrets in Cloudflare:
wrangler secret put FIREBASE_CLIENT_EMAIL
wrangler secret put FIREBASE_PRIVATE_KEY
wrangler secret put RESEND_API_KEY
wrangler secret put OTP_HASH_SECRET

# Update wrangler.toml [vars] for production:
#   ALLOWED_ORIGIN = "https://oceansky-bank-platform.vercel.app"
#   APP_URL = "https://oceansky-bank-platform.vercel.app"
#   RESEND_FROM_EMAIL = "onboarding@resend.dev"  (until custom domain is verified)

wrangler deploy
```

---

## 13. Security Checklist (final review)

- [x] Six-digit OTP generated with CSPRNG (`crypto.getRandomValues` + rejection sampling).
- [x] OTP plaintext NEVER stored — only HMAC-SHA256 hash with server secret.
- [x] OTP plaintext NEVER logged (verified by grep).
- [x] Constant-time comparison for hash verification.
- [x] 5-minute expiry, 5-attempt lock, 60s resend cooldown — all enforced server-side.
- [x] Single-use codes — consumed status prevents replay.
- [x] New OTP invalidates previous active challenge (single doc per UID, overwrite).
- [x] Per-account (5/10min) + per-hashed-IP (10/10min) rate limiting — Firestore-backed, atomic.
- [x] IP addresses SHA-256 hashed before storage (never raw IP in Firestore).
- [x] No account enumeration — password-reset returns generic success regardless of email existence.
- [x] Firebase `emailVerified` is the source of truth — frontend never sets it independently.
- [x] `setFirebaseAuth` called ONLY from `onAuthStateChanged` (verified by grep).
- [x] UID for `markEmailVerified` comes ONLY from verified Firebase token, never from client.
- [x] Service account private key never leaves Worker secrets.
- [x] Resend API key never logged, never in responses, never in frontend bundle.
- [x] Raw Resend / Google error bodies logged server-side only; generic messages to clients.
- [x] No hardcoded / fabricated password-reset links — link is Firebase-generated via Identity Toolkit.
- [x] `ResetPassword.tsx` still validates the oobCode via Firebase's `verifyPasswordResetCode` + `confirmPasswordReset`.
- [x] Admin authorization unchanged — customer OTP does not grant admin privileges.
- [x] No mock authentication or mock OTP success paths.
- [x] No changes to admin credit/debit, ledger, transaction history, Firestore ownership rules, idempotency, or audit logging.
- [x] `git diff --check` clean (no whitespace errors).
- [x] No secrets, API keys, tokens, or passwords in source files or this report.

---

## 14. Next Steps

This checkpoint is complete. The next project task is:

**CP-16 Phase 3 — Customer Transactions Read API**

Do NOT begin Phase 3 as part of this task. Before proceeding, the operator should:
1. Configure the four Cloudflare secrets (`FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`, `RESEND_API_KEY`, `OTP_HASH_SECRET`).
2. Run the manual end-to-end test (section 12) against a real Firebase + Resend environment.
3. Verify email delivery to the Resend account owner's inbox.
4. Verify the full OTP verification flow (register → OTP email → verify → dashboard).
5. Verify the password-reset flow (forgot password → email → reset link → new password → login).

Once the operator confirms the end-to-end flow works against real services, this checkpoint can be closed and Phase 3 started.
