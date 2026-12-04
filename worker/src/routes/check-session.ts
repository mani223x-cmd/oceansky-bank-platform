// ============================================================================
// Route: GET /api/auth/check-session
// ----------------------------------------------------------------------------
// Checks whether the authenticated customer has a valid OTP session grant
// for the current Firebase authentication event (auth_time).
//
// This endpoint is called by the frontend after `authReady` becomes true
// (i.e. after onAuthStateChanged fires) to decide whether to render the
// customer dashboard (CustomerApp) or the OTP verification screen (OTPVerify).
//
// AUTHORIZATION:
//   - Authorization: Bearer <Firebase ID token> (required).
//   - Uses verifyCustomer (NOT verifyCustomerWithSession) — this endpoint is
//     the gatekeeper that decides whether a session grant exists, so it must
//     NOT itself require one.
//
// RESPONSES:
//   200 { ok: true, data: { authorized: true,  purpose: "signin" } }
//   200 { ok: true, data: { authorized: false, purpose: null } }
//   401 { ok: false, code: "AUTH_NO_TOKEN" | "AUTH_INVALID_TOKEN" }
//
// SECURITY:
//   - The grant check is server-side. The frontend cannot bypass the gate by
//     setting a boolean or modifying localStorage. The grant is bound to the
//     Firebase auth_time, which only changes on a fresh sign-in.
//   - A user with a stale grant from a previous session (different auth_time)
//     gets authorized: false — they must do OTP again. A user who simply
//     refreshed the page (same auth_time) gets authorized: true.
// ============================================================================

import type { Env } from "../types";
import { ok } from "../response";
import { verifyCustomer } from "../customer-auth";
import { FirestoreClient } from "../firestore-rest";
import { verifySessionGrant } from "../otp/session-grant";

export async function handleCheckSession(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify the Firebase ID token. This does NOT check the session grant —
  //    this endpoint is what decides whether a grant exists.
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 2. Check the session grant for the current auth_time.
  const grant = await verifySessionGrant(firestore, token);

  if (grant.authorized) {
    return ok(
      { authorized: true, purpose: "signin" },
      200,
      env.ALLOWED_ORIGIN
    );
  }

  // No grant, stale grant (auth_time mismatch), or expired grant.
  // The frontend will route to the OTP screen.
  return ok(
    { authorized: false, purpose: null },
    200,
    env.ALLOWED_ORIGIN
  );
}
