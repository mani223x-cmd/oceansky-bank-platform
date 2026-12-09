// ============================================================================
// Route: POST /api/auth/send-verification-otp
// ----------------------------------------------------------------------------
// Issues a new six-digit email-verification OTP for the authenticated customer
// and delivers it via Resend inside an OceanSky-branded email.
//
// This endpoint handles BOTH the initial "send" (right after registration) and
// the "resend" (when the user clicks Resend on the OTP screen). The 60-second
// cooldown is enforced server-side inside the challenge-store transaction, so
// a new OTP is only issued if the previous send is older than the cooldown.
//
// AUTHORIZATION:
//   - Authorization: Bearer <Firebase ID token> (required).
//   - The UID and email are derived from the VERIFIED token. The client CANNOT
//     supply a UID or email.
//   - No admin claim is required — any authenticated Firebase user can request
//     a verification OTP for THEIR OWN account.
//
// RATE LIMITING (Firestore-backed, atomic):
//   - Per-account: max 5 OTP sends per 10 minutes.
//   - Per-IP: max 10 OTP sends per 10 minutes.
//
// FLOW:
//   1. Verify the Firebase ID token → derive uid + email.
//   2. Rate-limit check (per-account + per-IP).
//   3. issueChallenge() — atomic Firestore transaction:
//        - If an active challenge was sent <60s ago, reject (cooldown).
//        - Otherwise generate a new 6-digit OTP, HMAC-hash it, overwrite the
//          challenge doc (invalidating any previous active OTP).
//   4. Render the OceanSky OTP email template.
//   5. Send via Resend with an idempotency key derived from the challenge so
//      a retried POST does not deliver a second email.
//   6. Return generic success. The OTP plaintext is NEVER returned to the
//      client, NEVER logged, and exists only transiently in memory.
//
// RESPONSES:
//   200 { ok: true, data: { sent: true } }
//   200 { ok: true, data: { sent: false, cooldownSeconds: N } }  (cooldown)
//   401 { ok: false, code: "AUTH_NO_TOKEN" | "AUTH_INVALID_TOKEN" }
//   429 { ok: false, code: "RATE_LIMITED" }
//   500 { ok: false, code: "OTP_NOT_SENT" | "EMAIL_SEND_FAILED" | ... }
// ============================================================================

import type { Env } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { verifyCustomer } from "../customer-auth";
import { FirestoreClient } from "../firestore-rest";
import { issueChallenge } from "../otp/challenge-store";
import type { SessionPurpose } from "../otp/session-grant";
import {
  consumeRateLimit,
  hashIp,
  extractClientIp,
  otpAccountKey,
  otpIpKey,
  DEFAULT_LIMITS,
} from "../otp/rate-limit";
import { sendEmail } from "../email/resend";
import { verificationOtpEmail } from "../email/templates";

/**
 * Parses and validates the `purpose` field from the request body.
 *
 * SECURITY: The purpose field is REQUIRED. Missing or invalid purpose is
 * rejected with HTTP 400 — never silently defaulted to "registration".
 * This prevents a client from accidentally using the wrong OTP flow.
 *
 * @returns The validated purpose, or a fail() Response on invalid input.
 */
async function parsePurpose(
  request: Request,
  env: Env
): Promise<SessionPurpose | Response> {
  let body: { purpose?: unknown };
  try {
    const raw = await request.text();
    if (!raw || !raw.trim()) {
      // No body at all — reject. Purpose is required.
      return fail(
        "Missing 'purpose' field. Must be 'registration' or 'signin'.",
        ErrorCode.OTP_PURPOSE_MISMATCH,
        400,
        env.ALLOWED_ORIGIN
      );
    }
    body = JSON.parse(raw);
  } catch {
    return fail(
      "Invalid request body. Must be JSON with a 'purpose' field.",
      ErrorCode.INVALID_BODY,
      400,
      env.ALLOWED_ORIGIN
    );
  }
  if (!body || typeof body !== "object") {
    return fail(
      "Invalid request body. Must be JSON with a 'purpose' field.",
      ErrorCode.INVALID_BODY,
      400,
      env.ALLOWED_ORIGIN
    );
  }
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
  return purposeRaw as SessionPurpose;
}

export async function handleSendVerificationOtp(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify the Firebase ID token — identity comes ONLY from the token.
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const uid = token.uid;
  const email = token.email;

  if (!email) {
    return fail(
      "Account email is not available.",
      ErrorCode.INVALID_EMAIL,
      400,
      env.ALLOWED_ORIGIN
    );
  }

  // OTP_HASH_SECRET and RESEND_API_KEY must be configured.
  if (!env.OTP_HASH_SECRET) {
    console.error("OTP_HASH_SECRET is not configured.");
    return fail(
      "Verification is not configured.",
      ErrorCode.OTP_NOT_CONFIGURED,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  // Parse the `purpose` field. The body may be empty (default "registration").
  const purposeOrResponse = await parsePurpose(request, env);
  if (purposeOrResponse instanceof Response) return purposeOrResponse;
  const purpose: SessionPurpose = purposeOrResponse;

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 2. Rate limit — per-account FIRST, then per-IP. Sequential, NOT parallel.
  //    If the account limit rejects, the IP-limit allowance must NOT be
  //    consumed — otherwise an attacker whose account is rate-limited could
  //    burn through the shared IP allowance (e.g. for a NAT/proxy) with
  //    rejected requests, denying service to other users on the same IP.
  //    The extra Firestore round-trip in the rejection case is the correct
  //    tradeoff: accuracy of the IP limit matters more than one extra read.
  const ip = extractClientIp(request);
  const ipHash = await hashIp(ip);

  // Account limit first.
  const accountRl = await consumeRateLimit(
    firestore,
    otpAccountKey(uid),
    DEFAULT_LIMITS.otpPerAccount
  );
  if (!accountRl.allowed) {
    return fail(
      "Too many verification requests. Please try again later.",
      ErrorCode.RATE_LIMITED,
      429,
      env.ALLOWED_ORIGIN
    );
  }

  // Account passed — now consume the IP allowance.
  const ipRl = await consumeRateLimit(
    firestore,
    otpIpKey(ipHash),
    DEFAULT_LIMITS.otpPerIp
  );
  if (!ipRl.allowed) {
    return fail(
      "Too many verification requests from this network. Please try again later.",
      ErrorCode.RATE_LIMITED,
      429,
      env.ALLOWED_ORIGIN
    );
  }

  // 3. Issue the challenge (atomic, with cooldown + previous-code invalidation).
  //    The `purpose` binds the challenge to either "registration" or "signin"
  //    so a registration OTP cannot be submitted at verify-otp with purpose
  //    "signin" and vice versa.
  let issue;
  try {
    issue = await issueChallenge(firestore, uid, email, env.OTP_HASH_SECRET, purpose, token.authTime);
  } catch (err) {
    console.error("issueChallenge failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to issue a verification code.",
      ErrorCode.OTP_NOT_SENT,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  if (!issue.ok || !issue.otp) {
    if (issue.cooldownRemainingMs && issue.cooldownRemainingMs > 0) {
      const cooldownSeconds = Math.ceil(issue.cooldownRemainingMs / 1000);
      return ok(
        { sent: false, cooldownSeconds },
        200,
        env.ALLOWED_ORIGIN
      );
    }
    return fail(
      issue.error || "Unable to issue a verification code.",
      ErrorCode.OTP_NOT_SENT,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  // 4. Render the OceanSky-branded OTP email.
  const rendered = verificationOtpEmail(issue.otp, email);

  // 5. Send via Resend. Idempotency key = uid + issuedAt so a retried POST for
  //    the SAME challenge is deduplicated by Resend (a new challenge issued
  //    after the cooldown has a different issuedAt → different key → not
  //    deduplicated, which is correct).
  const idemKey = `otp:${uid}:${issue.issuedAt}`;
  const sent = await sendEmail(env, { to: email, ...rendered }, idemKey);

  if (!sent.ok) {
    // The challenge was already stored with the new OTP, so the user can still
    // request a resend after the cooldown. We surface a generic failure.
    return fail(
      sent.error || "Unable to send verification email.",
      ErrorCode.EMAIL_SEND_FAILED,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  // 6. Generic success — the OTP plaintext is never returned to the client.
  return ok({ sent: true }, 200, env.ALLOWED_ORIGIN);
}
