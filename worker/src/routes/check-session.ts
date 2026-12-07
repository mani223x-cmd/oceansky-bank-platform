// ============================================================================
// Route: GET /api/auth/check-session
// ----------------------------------------------------------------------------
// Checks whether the authenticated customer has a valid OTP session grant
// for the current Firebase authentication event (auth_time) AND that the
// X-OceanSky-Session header contains the correct per-session secret.
//
// This endpoint is called by the frontend after `authReady` becomes true
// (i.e. after onAuthStateChanged fires) to decide whether to render the
// customer dashboard (CustomerApp) or the OTP verification screen (OTPVerify).
//
// AUTHORIZATION:
//   - Authorization: Bearer <Firebase ID token> (required).
//   - X-OceanSky-Session: <raw session secret> (required for authorized: true).
//   - Uses verifyCustomer (NOT verifyCustomerWithSession) — this endpoint is
//     the gatekeeper that decides whether a session grant exists.
//
// RESPONSES:
//   200 { ok: true, data: { authorized: true,  purpose: "signin" } }
//   200 { ok: true, data: { authorized: false, purpose: null } }
//   401 { ok: false, code: "AUTH_NO_TOKEN" | "AUTH_INVALID_TOKEN" }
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
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const sessionSecret = request.headers.get("X-OceanSky-Session");

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  const grant = await verifySessionGrant(firestore, token, sessionSecret, env.OTP_HASH_SECRET);

  if (grant.authorized) {
    return ok({ authorized: true, purpose: "signin" }, 200, env.ALLOWED_ORIGIN);
  }

  return ok({ authorized: false, purpose: null }, 200, env.ALLOWED_ORIGIN);
}
