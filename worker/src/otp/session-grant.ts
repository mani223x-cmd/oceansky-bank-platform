// ============================================================================
// OceanSky Bank — OTP Session Grant Store
// ----------------------------------------------------------------------------
// After a successful SIGN-IN OTP verification, the Worker creates a session
// grant in Firestore. The grant binds the OTP authorization to the actual
// Firebase authentication event (auth_time), NOT to a frontend boolean or
// localStorage flag.
//
// DATA MODEL:
//   Collection: bank/data/otp-session-grants
//   Document ID: the Firebase UID (one active grant per user).
//
//   Fields:
//     uid          string   — Firebase UID (matches doc ID).
//     authTime     number   — the auth_time claim from the verified Firebase
//                             ID token (seconds since epoch). This is the time
//                             the user LAST signed in with their password.
//                             Token refreshes do NOT change auth_time.
//     purpose      string   — "signin" (registration grants are NOT created —
//                             registration marks emailVerified instead).
//     createdAt    number   — epoch ms when the grant was created.
//     expiresAt    number   — epoch ms when the grant expires (24h).
//
// SECURITY MODEL:
//   - A grant is ONLY valid if grant.authTime === token.auth_time.
//     When a user signs out and signs back in, Firebase creates a new
//     authentication event with a NEW auth_time. The old grant's authTime
//     no longer matches → the grant is invalid → a fresh OTP is required.
//   - Browser refresh: the Firebase ID token carries the SAME auth_time
//     (token refresh doesn't change auth_time) → the grant is still valid
//     → no new OTP required.
//   - The grant has its own 24h expiry. After 24h, the user must do OTP
//     again even if the Firebase session is still alive.
//   - The grant is stored in Firestore (durable), not in Worker memory.
//
// PROTECTED ENDPOINTS:
//   Customer-facing endpoints (e.g. GET /api/customer/accounts) call
//   `verifySessionGrant(firestore, verifiedToken)` to check that a valid
//   grant exists for the current auth_time. If not, the endpoint returns
//   403 OTP_SESSION_REQUIRED, and the frontend redirects to the OTP screen.
// ============================================================================

import { FirestoreClient, toFirestoreValue } from "../firestore-rest";
import { withRetry } from "./retry";
import type { VerifiedToken } from "../types";

const COLLECTION = "bank/data/otp-session-grants";
const GRANT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export type SessionPurpose = "registration" | "signin";

export interface SessionGrant {
  uid: string;
  authTime: number;
  purpose: SessionPurpose;
  createdAt: number;
  expiresAt: number;
}

export interface GrantCheckResult {
  authorized: boolean;
  expired?: boolean;
  mismatch?: boolean; // authTime doesn't match (stale grant from old session)
}

/**
 * Creates a session grant after successful sign-in OTP verification.
 * The grant is bound to the Firebase auth_time from the verified token.
 *
 * This OVERWRITES any existing grant for the UID — only one active grant
 * per user. If the user had a grant from a previous session, it's replaced.
 *
 * NOTE: Registration OTP verification does NOT create a session grant.
 * Registration marks emailVerified instead. The first sign-in after
 * registration will require a sign-in OTP (which creates the first grant).
 */
export async function createSessionGrant(
  firestore: FirestoreClient,
  token: VerifiedToken
): Promise<void> {
  const now = Date.now();
  const grant: SessionGrant = {
    uid: token.uid,
    authTime: token.authTime,
    purpose: "signin",
    createdAt: now,
    expiresAt: now + GRANT_TTL_MS,
  };

  await withRetry(async () => {
    const tx = await firestore.beginTransaction();
    const path = `${COLLECTION}/${token.uid}`;
    const write = {
      update: {
        name: firestore.docPath(path),
        fields: Object.fromEntries(
          Object.entries(encodeGrant(grant)).map(([k, v]) => [k, toFirestoreValue(v)])
        ),
      },
      // No precondition — we intentionally allow overwrite.
    };
    await firestore.commit([write], tx);
  });
}

/**
 * Verifies that a valid session grant exists for the Firebase auth_time
 * in the verified token. Called by protected customer endpoints.
 *
 * Returns { authorized: true } if:
 *   - A grant exists for the UID.
 *   - grant.authTime === token.authTime (same authentication event).
 *   - grant.expiresAt > now (not expired).
 *
 * Returns { authorized: false, expired/mismatch } otherwise. The caller
 * returns 403 OTP_SESSION_REQUIRED so the frontend can redirect to OTP.
 */
export async function verifySessionGrant(
  firestore: FirestoreClient,
  token: VerifiedToken
): Promise<GrantCheckResult> {
  const path = `${COLLECTION}/${token.uid}`;
  let data: Record<string, unknown> | null = null;

  try {
    data = await firestore.getDoc(path);
  } catch (err) {
    console.error("Session grant lookup failed:", err instanceof Error ? err.message : String(err));
    return { authorized: false };
  }

  if (!data) {
    return { authorized: false };
  }

  const grant = decodeGrant(data);
  if (!grant) {
    return { authorized: false };
  }

  // CRITICAL: the auth_time must match. If the user signed out and signed
  // back in, their new Firebase token has a different auth_time. The old
  // grant's authTime won't match → unauthorized → fresh OTP required.
  if (grant.authTime !== token.authTime) {
    return { authorized: false, mismatch: true };
  }

  // Check the grant's own expiry.
  if (Date.now() >= grant.expiresAt) {
    return { authorized: false, expired: true };
  }

  return { authorized: true };
}

/**
 * Deletes the session grant for a UID (used on sign-out).
 * Best-effort — if the delete fails, the grant will eventually expire.
 */
export async function revokeSessionGrant(
  firestore: FirestoreClient,
  uid: string
): Promise<void> {
  const path = `${COLLECTION}/${uid}`;
  try {
    await firestore.deleteDoc(path);
  } catch {
    // Best-effort — the grant will expire on its own.
  }
}

// ---------------------------------------------------------------------------
// Encoding / decoding
// ---------------------------------------------------------------------------

function encodeGrant(grant: SessionGrant): Record<string, unknown> {
  return {
    uid: grant.uid,
    authTime: grant.authTime,
    purpose: grant.purpose,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
  };
}

function decodeGrant(data: Record<string, unknown>): SessionGrant | null {
  if (!data) return null;
  const authTime = Number(data.authTime ?? 0);
  const purpose = String(data.purpose ?? "signin");
  if (purpose !== "signin" && purpose !== "registration") return null;
  return {
    uid: String(data.uid ?? ""),
    authTime,
    purpose: purpose as SessionPurpose,
    createdAt: Number(data.createdAt ?? 0),
    expiresAt: Number(data.expiresAt ?? 0),
  };
}

export { GRANT_TTL_MS };
