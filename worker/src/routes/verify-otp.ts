// ============================================================================
// Route: POST /api/auth/verify-otp
// ----------------------------------------------------------------------------
// Verifies a six-digit email-verification OTP submitted by the authenticated
// customer. On success, marks the Firebase user's email as verified via the
// Identity Toolkit REST API (the Admin SDK does not run in Workers).
//
// AUTHORIZATION:
//   - Authorization: Bearer <Firebase ID token> (required).
//   - The UID is derived from the VERIFIED token. The client CANNOT supply a UID.
//
// FLOW:
//   1. Verify the Firebase ID token → derive uid.
//   2. Parse + validate the request body: { otp: string }.
//   3. verifyChallenge() — atomic Firestore transaction:
//        - Read the challenge doc.
//        - Status gate: consumed/locked/expired → reject.
//        - Expiry check → reject + mark expired.
//        - Compare the submitted OTP's HMAC to the stored hash (constant-time).
//        - Wrong → increment attempts (lock at MAX_ATTEMPTS). Reject.
//        - Correct → mark consumed. Success.
//   4. On success, call markEmailVerified(env, uid) via Identity Toolkit.
//   5. Return success. The frontend then reloads the Firebase user + force-
//      refreshes the ID token so onAuthStateChanged fires with emailVerified=true.
//
// The frontend NEVER independently declares an account verified. The backend
// is the authority: the OTP is verified AND the Firebase emailVerified flag is
// set here, before success is returned.
//
// RESPONSES:
//   200 { ok: true, data: { verified: true } }
//   200 { ok: false, code: "OTP_INVALID", error: "Incorrect code." }
//   200 { ok: false, code: "OTP_LOCKED", error: "Too many incorrect attempts." }
//   200 { ok: false, code: "OTP_EXPIRED", error: "This code has expired." }
//   200 { ok: false, code: "OTP_NO_ACTIVE", error: "No active code." }
//   401 { ok: false, code: "AUTH_NO_TOKEN" | "AUTH_INVALID_TOKEN" }
//   400 { ok: false, code: "INVALID_BODY" }
//   500 { ok: false, code: "FIREBASE_ADMIN_FAILED" | "OTP_NOT_CONFIGURED" | ... }
// ============================================================================

import type { Env, ErrorCode as ErrorCodeType } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { verifyCustomer } from "../customer-auth";
import { FirestoreClient } from "../firestore-rest";
import { verifyChallenge } from "../otp/challenge-store";
import { markEmailVerified } from "../firebase-admin";

const OTP_REGEX = /^\d{6}$/;

export async function handleVerifyOtp(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify the Firebase ID token — identity comes ONLY from the token.
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;
  const uid = token.uid;

  if (!env.OTP_HASH_SECRET) {
    console.error("OTP_HASH_SECRET is not configured.");
    return fail(
      "Verification is not configured.",
      ErrorCode.OTP_NOT_CONFIGURED,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  // 2. Parse + validate the body.
  let body: { otp?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  if (!body || typeof body !== "object") {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  const otp = typeof body.otp === "string" ? body.otp.trim() : "";
  if (!OTP_REGEX.test(otp)) {
    return fail(
      "Enter the six-digit code exactly as it appears.",
      ErrorCode.INVALID_BODY,
      400,
      env.ALLOWED_ORIGIN
    );
  }

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 3. Verify the challenge (atomic).
  let result;
  try {
    result = await verifyChallenge(firestore, uid, otp, env.OTP_HASH_SECRET);
  } catch (err) {
    console.error("verifyChallenge failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to verify the code.",
      ErrorCode.OTP_NOT_SENT,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  if (!result.ok) {
    // Map the generic error to a specific code the frontend can branch on.
    let code: ErrorCodeType = ErrorCode.OTP_INVALID;
    if (result.error && /expired/i.test(result.error)) code = ErrorCode.OTP_EXPIRED;
    else if (result.error && /too many/i.test(result.error)) code = ErrorCode.OTP_LOCKED;
    else if (result.error && /already been used/i.test(result.error)) code = ErrorCode.OTP_NO_ACTIVE;
    else if (result.error && /no active/i.test(result.error)) code = ErrorCode.OTP_NO_ACTIVE;
    return fail(result.error || "Incorrect code.", code, 200, env.ALLOWED_ORIGIN);
  }

  // 4. Mark the Firebase user's email as verified via Identity Toolkit.
  //    This is the AUTHORITATIVE verification update — the frontend never sets
  //    this flag itself. If this call fails, we DO NOT tell the user they are
  //    verified.
  //
  //    SECURITY: The challenge was already consumed in step 3 and MUST remain
  //    consumed. OTPs are single-use — we never reactivate a consumed challenge.
  //    If markEmailVerified fails, the user must request a completely new code
  //    (subject to the 60s cooldown and rate limits). This is the correct
  //    security trade-off: single-use enforcement is more important than
  //    saving the user from requesting a new code.
  const marked = await markEmailVerified(env, uid);
  if (!marked.ok) {
    return fail(
      "Your code was verified, but we couldn't complete the verification. Please request a new code and try again.",
      ErrorCode.OTP_VERIFIED_UPDATE_FAILED,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  // 5. Success. The frontend will reload the Firebase user + force-refresh the
  //    ID token so the auth store picks up emailVerified=true.
  return ok({ verified: true }, 200, env.ALLOWED_ORIGIN);
}
