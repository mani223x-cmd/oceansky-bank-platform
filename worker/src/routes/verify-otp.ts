// ============================================================================
// Route: POST /api/auth/verify-otp
// ----------------------------------------------------------------------------
// Verifies a six-digit email-verification OTP submitted by the authenticated
// customer. The `purpose` field ("registration" | "signin") selects the
// post-verification action:
//
//   purpose === "registration":
//     - Calls markEmailVerified(env, uid) via Identity Toolkit. The Firebase
//       user's emailVerified flag becomes true. No session grant is created.
//       The user then signs in (the sign-in flow will issue a sign-in OTP and
//       create the first session grant).
//     - On markEmailVerified failure → OTP_VERIFIED_UPDATE_FAILED.
//
//   purpose === "signin":
//     - Calls createSessionGrant(firestore, token). The grant is bound to the
//       Firebase auth_time from the verified token. It authorizes protected
//       customer endpoints (verifyCustomerWithSession) until either the user
//       signs out and signs back in (new auth_time → mismatch → fresh OTP), or
//       the 24h grant TTL elapses.
//     - Does NOT call markEmailVerified — sign-in OTP is an access-control
//       step, not an email-verification step. The email is already verified
//       (the user has to have registered first).
//     - On createSessionGrant failure → OTP_NOT_SENT 500.
//
// AUTHORIZATION:
//   - Authorization: Bearer <Firebase ID token> (required).
//   - The UID is derived from the VERIFIED token. The client CANNOT supply a UID.
//
// FLOW:
//   1. Verify the Firebase ID token → derive uid + token (kept in scope for
//      createSessionGrant — the grant needs token.authTime).
//   2. Parse + validate the request body: { otp: string, purpose?: string }.
//   3. verifyChallenge(firestore, uid, otp, secret, purpose) — atomic
//      Firestore transaction:
//        - Read the challenge doc.
//        - Purpose gate: reject if stored purpose != expected purpose.
//        - Status gate: consumed/locked/expired → reject.
//        - Expiry check → reject + mark expired.
//        - Compare the submitted OTP's HMAC to the stored hash (constant-time).
//        - Wrong → increment attempts (lock at MAX_ATTEMPTS). Reject.
//        - Correct → mark consumed. Success.
//   4. On success, branch by purpose:
//        registration → markEmailVerified(env, uid)
//        signin       → createSessionGrant(firestore, token)
//   5. Return success. The frontend reloads the Firebase user + force-refreshes
//      the ID token so the fresh token carries the same auth_time (for signin,
//      this matches the grant's authTime → the grant authorizes the session).
//
// SECURITY:
//   - OTPs are single-use. The challenge is consumed BEFORE markEmailVerified /
//     createSessionGrant runs. If the post-verification step fails, the OTP is
//     NOT reactivated — the user must request a new code. This is the correct
//     security trade-off: single-use enforcement outweighs convenience.
//   - The purpose gate prevents a registration OTP from being used to create a
//     sign-in session grant, and vice versa.
//
// RESPONSES:
//   200 { ok: true, data: { verified: true } }
//   200 { ok: false, code: "OTP_INVALID", error: "Incorrect code." }
//   200 { ok: false, code: "OTP_LOCKED", error: "Too many incorrect attempts." }
//   200 { ok: false, code: "OTP_EXPIRED", error: "This code has expired." }
//   200 { ok: false, code: "OTP_NO_ACTIVE", error: "No active code." }
//   400 { ok: false, code: "OTP_PURPOSE_MISMATCH" }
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
import { isContentionError } from "../otp/retry";
import { markEmailVerified } from "../firebase-admin";
import { createSessionGrant } from "../otp/session-grant";
import type { SessionPurpose } from "../otp/session-grant";

const OTP_REGEX = /^\d{6}$/;

export async function handleVerifyOtp(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify the Firebase ID token — identity comes ONLY from the token.
  //    The token is kept in scope because createSessionGrant (signin purpose)
  //    needs token.authTime to bind the grant to this authentication event.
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

  // 2. Parse + validate the body: { otp: string, purpose?: "registration"|"signin" }.
  let body: { otp?: unknown; purpose?: unknown };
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

  // Parse + validate the purpose field. REQUIRED — never defaulted.
  // Rejects missing or invalid purpose with HTTP 400.
  const purposeRaw = typeof body.purpose === "string" ? body.purpose.trim() : "";
  if (!purposeRaw) {
    return fail(
      "Missing 'purpose' field. Must be 'registration' or 'signin'.",
      ErrorCode.OTP_PURPOSE_MISMATCH,
      400,
      env.ALLOWED_ORIGIN
    );
  }
  if (purposeRaw !== "registration" && purposeRaw !== "signin") {
    return fail(
      "Invalid verification purpose. Must be 'registration' or 'signin'.",
      ErrorCode.OTP_PURPOSE_MISMATCH,
      400,
      env.ALLOWED_ORIGIN
    );
  }
  const purpose: SessionPurpose = purposeRaw as SessionPurpose;

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 3. Verify the challenge (atomic). The expectedPurpose prevents a
  //    registration OTP from being used to authorize a sign-in (and vice versa).
  //
  //    verifyChallenge is wrapped in withRetry, which retries 409 ABORTED
  //    contention errors with fresh transactions + exponential backoff. If
  //    all retries are exhausted, the error propagates here. We distinguish
  //    contention exhaustion from other failures:
  //
  //    - Contention (409 exhausted): the challenge was NOT consumed (the
  //      transaction threw before committing). Return OTP_TRANSIENT_FAILURE
  //      (503) so the frontend can tell the user "try again" — NOT
  //      "incorrect code." The user can retry the SAME code without
  //      requesting a new one.
  //    - Other errors: unexpected Worker failure. Return OTP_NOT_SENT (500).
  let result;
  try {
    result = await verifyChallenge(firestore, uid, otp, env.OTP_HASH_SECRET, purpose, token.authTime);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("verifyChallenge failed:", message);
    if (isContentionError(err)) {
      // Transient Firestore contention — the challenge was NOT consumed.
      // The user can retry the same code.
      return fail(
        "A temporary issue occurred while verifying your code. Please try again.",
        ErrorCode.OTP_TRANSIENT_FAILURE,
        503,
        env.ALLOWED_ORIGIN
      );
    }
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
    else if (result.error && /not valid for the requested action/i.test(result.error)) code = ErrorCode.OTP_PURPOSE_MISMATCH;
    else if (result.error && /issued for a different session/i.test(result.error)) code = ErrorCode.OTP_PURPOSE_MISMATCH;
    return fail(result.error || "Incorrect code.", code, 200, env.ALLOWED_ORIGIN);
  }

  // 4. Branch by purpose.
  //
  //    The challenge was already consumed in step 3 and MUST remain consumed.
  //    OTPs are single-use — we never reactivate a consumed challenge. If the
  //    post-verification step (markEmailVerified / createSessionGrant) fails,
  //    the user must request a completely new code (subject to the 60s cooldown
  //    and rate limits). This is the correct security trade-off: single-use
  //    enforcement is more important than saving the user from requesting a
  //    new code.
  if (purpose === "registration") {
    // Registration OTP: mark email verified AND create a session grant.
    const marked = await markEmailVerified(env, uid);
    if (!marked.ok) {
      return fail(
        "Your code was verified, but we couldn't complete the verification. Please request a new code and try again.",
        ErrorCode.OTP_VERIFIED_UPDATE_FAILED,
        500,
        env.ALLOWED_ORIGIN
      );
    }
    try {
      const result = await createSessionGrant(firestore, token, env.OTP_HASH_SECRET);
      return ok({ verified: true, sessionSecret: result.rawSecret }, 200, env.ALLOWED_ORIGIN);
    } catch (err) {
      console.error("createSessionGrant (registration) failed:", err instanceof Error ? err.message : String(err));
      return fail(
        "Unable to authorize your session. Please sign in again.",
        ErrorCode.OTP_NOT_SENT,
        500,
        env.ALLOWED_ORIGIN
      );
    }
  } else {
    // purpose === "signin" — create the session grant with per-session secret.
    try {
      const result = await createSessionGrant(firestore, token, env.OTP_HASH_SECRET);

      // Send a security notification for the new sign-in (non-fatal).
      // Security notifications are always mandatory — they bypass preferences.
      try {
        const { notifySecurity } = await import("../notifications/engine");
        await notifySecurity(firestore, env, {
          recipientUid: uid,
          recipientEmail: token.email,
          eventType: "new_signin",
          title: "New sign-in to your account",
          message: "A new sign-in was completed for your OceanSky Bank account. If this was you, no action is needed.",
          actionUrl: "/profile/security",
        });
      } catch (notifErr) {
        console.error("Sign-in security notification failed (non-fatal):", notifErr instanceof Error ? notifErr.message : String(notifErr));
      }

      return ok({ verified: true, sessionSecret: result.rawSecret }, 200, env.ALLOWED_ORIGIN);
    } catch (err) {
      console.error("createSessionGrant failed:", err instanceof Error ? err.message : String(err));
      return fail(
        "Your code was verified, but we couldn't establish your session. Please request a new code and try again.",
        ErrorCode.OTP_NOT_SENT,
        500,
        env.ALLOWED_ORIGIN
      );
    }
  }
}
