// ============================================================================
// Customer Authentication Helper (shared)
// ----------------------------------------------------------------------------
// Verifies a Firebase ID token WITHOUT requiring the admin custom claim.
// Any authenticated Firebase user (customer or admin) can pass this check.
//
// This is the customer-facing equivalent of `requireAdmin` in admin-check.ts.
// It is shared by:
//   - GET  /api/customer/accounts            (CP-16 Phase 2)
//   - POST /api/auth/send-verification-otp   (auth infrastructure upgrade)
//   - POST /api/auth/verify-otp              (auth infrastructure upgrade)
//
// The caller receives either { token: VerifiedToken } (proceed) or
// { response: Response } (send this error back — already shaped as a
// ServiceResult with the correct CORS headers and HTTP status).
//
// SECURITY:
//   - The token is verified cryptographically (signature + issuer + audience
//     + expiration) via Google's public x509 certs.
//   - The UID and email returned in VerifiedToken come ONLY from the verified
//     token. The browser CANNOT supply a UID or email — they are not trusted.
//   - No admin claim is required here. Admin authorization is enforced
//     separately by `requireAdmin` on the routes that need it.
// ============================================================================

import type { Env, VerifiedToken } from "./types";
import { ErrorCode } from "./types";
import { fail } from "./response";
import { verifyFirebaseToken, extractBearerToken } from "./firebase-verify";
import { FirestoreClient } from "./firestore-rest";
import { verifySessionGrant } from "./otp/session-grant";

/**
 * Verifies a Firebase ID token WITHOUT requiring the admin custom claim
 * or a session grant. Used by auth routes (send-otp, verify-otp) that
 * need to authenticate the user but don't yet have (or are creating) a
 * session grant.
 */
export async function verifyCustomer(
  request: Request,
  env: Env
): Promise<{ token: VerifiedToken } | { response: Response }> {
  const authHeader = request.headers.get("Authorization");
  const token = extractBearerToken(authHeader);

  if (!token) {
    return {
      response: fail("Authentication required.", ErrorCode.AUTH_NO_TOKEN, 401, env.ALLOWED_ORIGIN),
    };
  }

  const verified = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID);
  if (!verified) {
    return {
      response: fail("Invalid or expired authentication token.", ErrorCode.AUTH_INVALID_TOKEN, 401, env.ALLOWED_ORIGIN),
    };
  }

  return { token: verified };
}

/**
 * Verifies a Firebase ID token AND checks that a valid OTP session grant
 * exists for the current auth_time AND that the X-OceanSky-Session header
 * contains the correct per-session secret. Used by protected customer
 * endpoints (e.g. GET /api/customer/accounts).
 *
 * SECURITY: The session secret is verified server-side via HMAC comparison.
 * The frontend cannot bypass it — the raw secret is never stored in Firestore,
 * only its HMAC hash. An attacker who steals the Firebase token but not the
 * session secret cannot access protected endpoints.
 */
export async function verifyCustomerWithSession(
  request: Request,
  env: Env
): Promise<{ token: VerifiedToken } | { response: Response }> {
  // 1. Verify the Firebase token.
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult;
  const { token } = authResult;

  // 2. Read the X-OceanSky-Session header (the raw per-session secret).
  const sessionSecret = request.headers.get("X-OceanSky-Session");

  // 3. Check the session grant + session secret.
  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  const grant = await verifySessionGrant(firestore, token, sessionSecret, env.OTP_HASH_SECRET);

  if (!grant.authorized) {
    return {
      response: fail(
        "OTP verification required. Please verify your identity to access this resource.",
        ErrorCode.OTP_SESSION_REQUIRED,
        403,
        env.ALLOWED_ORIGIN
      ),
    };
  }

  return { token };
}
