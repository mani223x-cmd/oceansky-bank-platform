// ============================================================================
// Route: POST /api/auth/request-password-reset
// ----------------------------------------------------------------------------
// Generates a legitimate Firebase password-reset action link via the Identity
// Toolkit REST API and delivers it to the user inside an OceanSky-branded
// Resend email.
//
// This endpoint is ANONYMOUS (no Firebase ID token required) — the user has
// forgotten their password and therefore cannot authenticate. Account
// enumeration is prevented by ALWAYS returning the same generic success,
// whether or not the email belongs to a Firebase user.
//
// AUTHORIZATION:
//   - No Firebase ID token required.
//   - Rate-limited per IP (Firestore-backed).
//
// FLOW:
//   1. Parse + validate the body: { email: string }.
//   2. Rate-limit check (per-IP).
//   3. generatePasswordResetLink() via Identity Toolkit with returnOobLink:true
//      and continueUrl = env.APP_URL, canHandleCodeInApp = true.
//        - If the email is NOT a Firebase user, the API returns EMAIL_NOT_FOUND.
//          We catch this and return generic success (no enumeration leak).
//        - On success, we receive the oobLink.
//   4. Render the OceanSky password-reset email template with the link.
//   5. Send via Resend with an idempotency key derived from the email hash +
//      a coarse time bucket so a rapid double-submit does not send two emails
//      (but a genuinely new request an hour later does send a new one).
//   6. Return generic success.
//
// The link in the email is a REAL Firebase-generated action link (not
// fabricated). When clicked, it redirects to env.APP_URL with
// ?mode=resetPassword&oobCode=... query params, which the existing
// ResetPassword.tsx detects and processes in-app using Firebase's
// verifyPasswordResetCode + confirmPasswordReset.
//
// RESPONSES (always 200 + generic data to prevent enumeration):
//   200 { ok: true, data: { sent: true, destination: "o***@example.com" } }
//   400 { ok: false, code: "INVALID_BODY" | "INVALID_EMAIL" }
//   429 { ok: false, code: "RATE_LIMITED" }
//   500 { ok: false, code: "RESET_LINK_FAILED" }  (only on internal misconfig)
// ============================================================================

import type { Env } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { FirestoreClient } from "../firestore-rest";
import { generatePasswordResetLink } from "../firebase-admin";
import { sendEmail } from "../email/resend";
import { passwordResetEmail } from "../email/templates";
import {
  consumeRateLimit,
  hashIp,
  extractClientIp,
  resetIpKey,
  DEFAULT_LIMITS,
} from "../otp/rate-limit";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_DEDUP_WINDOW_MS = 5 * 60 * 1000; // 5-minute dedup window

export async function handleRequestPasswordReset(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Parse + validate the body.
  let body: { email?: unknown };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  if (!body || typeof body !== "object") {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || !EMAIL_REGEX.test(email)) {
    return fail("Enter a valid email address.", ErrorCode.INVALID_EMAIL, 400, env.ALLOWED_ORIGIN);
  }

  // Masked destination for the response — never reveal whether the account
  // exists. We return this SAME masked string whether or not the email is a
  // Firebase user.
  const destination = maskEmail(email);

  // 2. Rate-limit per IP (anonymous endpoint — no UID to limit by).
  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );
  const ip = extractClientIp(request);
  const ipHash = await hashIp(ip);
  const rl = await consumeRateLimit(firestore, resetIpKey(ipHash), DEFAULT_LIMITS.resetPerIp);
  if (!rl.allowed) {
    // Return the SAME generic success shape on rate-limit to avoid leaking
    // that this IP is being throttled (which could reveal probing behavior).
    // The HTTP status is 429 so the frontend can back off, but the body is
    // the generic success shape.
    return ok({ sent: true, destination }, 429, env.ALLOWED_ORIGIN);
  }

  // APP_URL must be configured — it is the continueUrl Firebase bakes into
  // the reset link so it redirects back into the OceanSky app. Workers have
  // no `window` global, so we require this as an explicit env var.
  const continueUrl = env.APP_URL || "";
  if (!continueUrl) {
    console.error("APP_URL is not configured for password-reset continueUrl.");
    return fail(
      "Password reset is not configured.",
      ErrorCode.RESET_LINK_FAILED,
      500,
      env.ALLOWED_ORIGIN
    );
  }

  // 3. Generate the Firebase password-reset link (NO email sent by Firebase).
  const linkResult = await generatePasswordResetLink(env, email, continueUrl);

  if (!linkResult.ok || !linkResult.oobLink) {
    // EMAIL_NOT_FOUND → linkResult.notFound === true. We return generic
    // success so the caller cannot tell whether the account exists.
    // Other errors → also return generic success to avoid leaking, but log
    // the real reason server-side.
    if (!linkResult.notFound) {
      console.error(
        "generatePasswordResetLink failed:",
        linkResult.error || "unknown"
      );
    }
    return ok({ sent: true, destination }, 200, env.ALLOWED_ORIGIN);
  }

  // 4. Render the OceanSky-branded password-reset email.
  const rendered = passwordResetEmail(linkResult.oobLink, email);

  // 5. Send via Resend. Idempotency key = email-hash + coarse time bucket
  //    (5-min granularity). A rapid double-submit produces the same key →
  //    deduplicated by Resend. A request an hour later produces a different
  //    bucket → not deduplicated → a fresh email (correct).
  const bucket = Math.floor(Date.now() / RESEND_DEDUP_WINDOW_MS);
  const idemKey = `reset:${await shortHash(email)}:${bucket}`;
  const sent = await sendEmail(env, { to: email, ...rendered }, idemKey);

  if (!sent.ok) {
    // Email delivery failed. We still return generic success to avoid leaking
    // whether the account exists, BUT we log the real error server-side so
    // the operator can see Resend is failing.
    console.error("Password-reset email delivery failed:", sent.error);
  }

  // 6. Generic success.
  return ok({ sent: true, destination }, 200, env.ALLOWED_ORIGIN);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "•••";
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const keep = local.slice(0, Math.min(2, local.length));
  return `${keep}•••${domain}`;
}

async function shortHash(s: string): Promise<string> {
  const data = new TextEncoder().encode(s);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest).slice(0, 8);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}
