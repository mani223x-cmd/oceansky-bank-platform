// ============================================================================
// Route: POST /api/auth/sign-out
// ----------------------------------------------------------------------------
// Revokes the customer's OTP session grant using proof of possession.
//
// The request must include:
//   - Authorization: Bearer <Firebase ID token>
//   - X-OceanSky-Session: <raw session secret>
//
// FLOW:
//   1. Verify the Firebase ID token → derive uid.
//   2. Read the X-OceanSky-Session header (the raw per-session secret).
//   3. Use a Firestore transaction to:
//      a. Read the grant document.
//      b. HMAC-hash the supplied secret and compare with the stored hash
//         (constant-time comparison).
//      c. If the secret matches → delete the grant with updateTime precondition.
//      d. If the secret doesn't match → do NOT delete (return "not_current").
//   4. Return the outcome:
//      - { revoked: true } — grant was deleted.
//      - { revoked: false, notCurrent: true } — secret didn't match; nothing deleted.
//      - { revoked: false } — server error (Firestore, network); nothing deleted.
//
// SECURITY:
//   - An old logout request with a stale secret cannot revoke a newer grant.
//   - The secret is verified via HMAC, never stored in plaintext.
//   - The delete uses updateTime precondition to prevent concurrent races.
// ============================================================================

import type { Env } from "../types";
import { ok } from "../response";
import { verifyCustomer } from "../customer-auth";
import { FirestoreClient } from "../firestore-rest";
import { revokeSessionGrantWithProof } from "../otp/session-grant";

export async function handleSignOut(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify the Firebase ID token.
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;
  const uid = token.uid;

  // 2. Read the X-OceanSky-Session header.
  const sessionSecret = request.headers.get("X-OceanSky-Session");

  if (!sessionSecret) {
    // No session secret → nothing to revoke. Return "skipped".
    return ok({ revoked: false, skipped: true }, 200, env.ALLOWED_ORIGIN);
  }

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 3. Revoke with proof of possession.
  const result = await revokeSessionGrantWithProof(
    firestore, uid, sessionSecret, env.OTP_HASH_SECRET
  );

  if (result.revoked) {
    return ok({ revoked: true }, 200, env.ALLOWED_ORIGIN);
  } else if (result.notCurrent) {
    // The secret didn't match the active grant — this is NOT the current session.
    // Nothing was deleted. The frontend must treat this distinctly from "revoked".
    return ok({ revoked: false, notCurrent: true }, 200, env.ALLOWED_ORIGIN);
  } else {
    // Server error (Firestore, network). Nothing was deleted.
    // The frontend must treat this as "unconfirmed".
    return ok({ revoked: false, unconfirmed: true }, 200, env.ALLOWED_ORIGIN);
  }
}
