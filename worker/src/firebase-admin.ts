// ============================================================================
// OceanSky Bank — Firebase Admin Operations via Identity Toolkit REST API
// ----------------------------------------------------------------------------
// The Firebase Admin SDK does NOT run inside Cloudflare Workers (it depends on
// Node-only modules). To perform privileged admin operations — marking a
// user's email as verified and generating a password-reset action link — we
// use Google's Identity Toolkit REST API directly, authenticated with a
// Firebase-scoped OAuth2 access token minted from the service account.
//
// This is the SAME mechanism the Firebase Admin SDK uses internally; we are
// simply calling the underlying REST endpoints ourselves.
//
// ENDPOINTS USED:
//
//   1. Mark email verified:
//      POST https://identitytoolkit.googleapis.com/v1/accounts:update
//      Authorization: Bearer <firebase-scoped token>
//      Body: { "localId": "<uid>", "emailVerified": true }
//      → 200 { localId, emailVerified, ... }
//
//   2. Generate a password-reset link WITHOUT sending Firebase's default email:
//      POST https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode
//      Authorization: Bearer <firebase-scoped token>
//      Body: {
//        "requestType": "PASSWORD_RESET",
//        "email": "<email>",
//        "returnOobLink": true,            ← returns the link instead of emailing
//        "continueUrl": "<app url>",       ← where the link redirects in-app
//        "canHandleCodeInApp": true        ← handleCodeInApp equivalent
//      }
//      → 200 { oobLink: "https://..." }
//
//      For an UNKNOWN email, this endpoint returns an error
//      ("EMAIL_NOT_FOUND"). The caller (password-reset route) catches this
//      and returns a GENERIC success to the client so account enumeration is
//      impossible.
//
// SECURITY:
//   - The service account private key NEVER leaves the Worker secrets.
//   - The access token is minted in the Worker, used once, and discarded.
//   - The uid passed to markEmailVerified comes ONLY from a verified Firebase
//     ID token (the auth route enforces this). We never trust a uid supplied
//     by the browser.
//   - Errors are masked: raw Google error bodies are logged server-side only.
// ============================================================================

import { getFirebaseAccessToken } from "./google-auth";

const IDENTITY_TOOLKIT_BASE = "https://identitytoolkit.googleapis.com/v1";

export interface AdminEnv {
  FIREBASE_PROJECT_ID: string;
  FIREBASE_CLIENT_EMAIL: string;
  FIREBASE_PRIVATE_KEY: string;
}

export interface MarkVerifiedResult {
  ok: boolean;
  error?: string;
}

export interface GenerateResetLinkResult {
  ok: boolean;
  oobLink?: string;
  // "not_found" means the email is not a Firebase user. The caller returns a
  // generic success to the client to avoid enumeration.
  notFound?: boolean;
  error?: string;
}

/**
 * Marks a Firebase user's email as verified using the Identity Toolkit REST API.
 *
 * Includes a bounded retry (2 additional attempts = 3 total) for transient
 * failures (network errors, 5xx responses). This is NOT a Firestore
 * transaction retry — it's a simple HTTP retry. 4xx responses (permission
 * errors, invalid UIDs) are NOT retried.
 *
 * @param env   Worker env with service-account credentials.
 * @param uid   The Firebase UID (MUST come from a verified ID token).
 */
export async function markEmailVerified(env: AdminEnv, uid: string): Promise<MarkVerifiedResult> {
  if (!uid || typeof uid !== "string") {
    return { ok: false, error: "Invalid UID." };
  }

  const MAX_RETRIES = 2; // 3 total attempts
  let lastError = "Unable to update verification status.";

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const token = await getFirebaseAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
      const res = await fetch(`${IDENTITY_TOOLKIT_BASE}/accounts:update`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ localId: uid, emailVerified: true }),
      });

      if (res.ok) {
        return { ok: true };
      }

      // Read the error body for logging.
      const raw = await res.text().catch(() => "");
      console.error(`Identity Toolkit accounts:update failed (HTTP ${res.status}) for uid=${redact(uid)}:`, raw);
      lastError = "Unable to update verification status.";

      // 4xx errors (except 429) are NOT retried — they indicate permission
      // issues, invalid UIDs, or malformed requests that won't succeed on retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return { ok: false, error: lastError };
      }

      // 5xx and 429 (rate limit) are retried with a short backoff.
      if (attempt < MAX_RETRIES) {
        const delay = 300 * Math.pow(2, attempt) + Math.random() * 100;
        await new Promise((r) => setTimeout(r, delay));
      }
    } catch (err) {
      // Network-level failure (DNS, TLS, timeout). Retry.
      console.error(`markEmailVerified attempt ${attempt + 1} threw:`, err instanceof Error ? err.message : String(err));
      lastError = "Unable to update verification status.";
      if (attempt < MAX_RETRIES) {
        const delay = 300 * Math.pow(2, attempt) + Math.random() * 100;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  return { ok: false, error: lastError };
}

/**
 * Generates a legitimate Firebase password-reset action link via Identity
 * Toolkit, WITHOUT triggering Firebase's default email. The returned link is
 * delivered to the user inside a custom OceanSky-branded Resend email.
 *
 * @param env          Worker env.
 * @param email        The recipient email.
 * @param continueUrl  The in-app URL the link should redirect to (the OceanSky
 *                     app origin, with no hash fragment).
 * @returns { oobLink } on success; { notFound: true } if the email is not a
 *          Firebase user; { error } on other failures.
 */
export async function generatePasswordResetLink(
  env: AdminEnv,
  email: string,
  continueUrl: string
): Promise<GenerateResetLinkResult> {
  if (!email || typeof email !== "string") {
    return { ok: false, error: "Invalid email." };
  }
  if (!continueUrl || typeof continueUrl !== "string") {
    return { ok: false, error: "Invalid continue URL." };
  }

  try {
    const token = await getFirebaseAccessToken(env.FIREBASE_CLIENT_EMAIL, env.FIREBASE_PRIVATE_KEY);
    const res = await fetch(`${IDENTITY_TOOLKIT_BASE}/accounts:sendOobCode`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestType: "PASSWORD_RESET",
        email,
        returnOobLink: true,
        continueUrl,
        canHandleCodeInApp: true,
      }),
    });

    if (!res.ok) {
      const raw = await res.text().catch(() => "");
      // Detect the "no such user" case so the caller can return a generic
      // success without revealing whether the account exists.
      const isNotFound = raw.includes("EMAIL_NOT_FOUND") || raw.includes("USER_NOT_FOUND");
      if (isNotFound) {
        // Not an error to surface — the caller returns generic success.
        return { ok: false, notFound: true };
      }
      console.error(`Identity Toolkit sendOobCode failed (HTTP ${res.status}):`, raw);
      return { ok: false, error: "Unable to generate reset link." };
    }

    const body = (await res.json().catch(() => ({}))) as { oobLink?: string };
    if (!body.oobLink || typeof body.oobLink !== "string") {
      console.error("Identity Toolkit sendOobCode returned no oobLink.");
      return { ok: false, error: "Unable to generate reset link." };
    }
    return { ok: true, oobLink: body.oobLink };
  } catch (err) {
    console.error("generatePasswordResetLink threw:", err instanceof Error ? err.message : String(err));
    return { ok: false, error: "Unable to generate reset link." };
  }
}

// Redact a UID for server-side logging: keep first 4 + last 4 chars.
function redact(uid: string): string {
  if (uid.length <= 8) return "***";
  return `${uid.slice(0, 4)}…${uid.slice(-4)}`;
}
