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
