// ============================================================================
// OceanSky Bank — OTP Session Grant Store (Per-Session Secret Architecture)
// ----------------------------------------------------------------------------
// After a successful SIGN-IN OTP verification, the Worker creates a session
// grant with a cryptographically secure 256-bit per-session secret. Only the
// HMAC hash of the secret is stored in Firestore — the raw secret is returned
// to the frontend once and never persisted server-side.
//
// DATA MODEL:
//   Collection: bank/data/otp-session-grants
//   Document ID: the Firebase UID (one active grant per user).
//
//   Fields:
//     uid               string   — Firebase UID (matches doc ID).
//     authTime          number   — Firebase auth_time (seconds).
//     purpose           string   — "signin" or "registration".
//     sessionSecretHash string   — HMAC-SHA256 hex of the raw session secret.
//     createdAt         number   — epoch ms.
//     expiresAt         number   — epoch ms (24h).
//
// SECURITY:
//   - The raw session secret is 32 bytes (256 bits) of crypto.getRandomValues.
//   - Only the HMAC-SHA256 hash is stored in Firestore — never the plaintext.
//   - Protected endpoints verify BOTH the Firebase token AND the session
//     secret via constant-time HMAC comparison.
//   - Sign-out requires proof of possession (the raw secret) before revoking.
//   - An old logout request with a stale secret cannot revoke a newer grant.
//   - Same-second sign-ins produce different secrets → fully distinguishable.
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
  sessionSecretHash: string;
  createdAt: number;
  expiresAt: number;
}

export interface GrantCheckResult {
  authorized: boolean;
  expired?: boolean;
  mismatch?: boolean;
}

export interface CreateGrantResult {
  grant: SessionGrant;
  rawSecret: string; // returned to caller → frontend; NEVER stored in Firestore
}

export interface RevokeResult {
  revoked: boolean;
  notCurrent?: boolean;
}

// ---------------------------------------------------------------------------
// HMAC helpers — using the OTP_HASH_SECRET as the HMAC key for session secrets
// ---------------------------------------------------------------------------

async function hmacSha256Hex(data: string, key: string): Promise<string> {
  const keyData = new TextEncoder().encode(key);
  const cryptoKey = await crypto.subtle.importKey(
    "raw", keyData, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const msgData = new TextEncoder().encode(data);
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, msgData);
  const bytes = new Uint8Array(sig);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Generates a 256-bit (32-byte) cryptographically secure random secret.
 * Returns a hex string (64 chars).
 */
function generateSessionSecret(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, "0");
  return out;
}

// ---------------------------------------------------------------------------
// Create a session grant
// ---------------------------------------------------------------------------

export async function createSessionGrant(
  firestore: FirestoreClient,
  token: VerifiedToken,
  hmacKey: string
): Promise<CreateGrantResult> {
  const rawSecret = generateSessionSecret();
  const sessionSecretHash = await hmacSha256Hex(rawSecret, hmacKey);
  const now = Date.now();
  const grant: SessionGrant = {
    uid: token.uid,
    authTime: token.authTime,
    purpose: "signin",
    sessionSecretHash,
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
    };
    await firestore.commit([write], tx);
  });

  return { grant, rawSecret };
}

// ---------------------------------------------------------------------------
// Verify a session grant + session secret
// ---------------------------------------------------------------------------

export async function verifySessionGrant(
  firestore: FirestoreClient,
  token: VerifiedToken,
  sessionSecret: string | null,
  hmacKey: string
): Promise<GrantCheckResult> {
  if (!sessionSecret) {
    return { authorized: false };
  }

  const path = `${COLLECTION}/${token.uid}`;
  let data: Record<string, unknown> | null = null;

  try {
    data = await firestore.getDoc(path);
  } catch (err) {
    console.error("Session grant lookup failed:", err instanceof Error ? err.message : String(err));
    return { authorized: false };
  }

  if (!data) return { authorized: false };

  const grant = decodeGrant(data);
  if (!grant) return { authorized: false };

  if (grant.authTime !== token.authTime) {
    return { authorized: false, mismatch: true };
  }

  if (Date.now() >= grant.expiresAt) {
    return { authorized: false, expired: true };
  }

  // Verify the session secret via HMAC comparison (constant-time).
  const computedHash = await hmacSha256Hex(sessionSecret, hmacKey);
  if (!constantTimeEqual(computedHash, grant.sessionSecretHash)) {
    return { authorized: false, mismatch: true };
  }

  return { authorized: true };
}

// ---------------------------------------------------------------------------
// Revoke a session grant with proof of possession
// ---------------------------------------------------------------------------

export async function revokeSessionGrantWithProof(
  firestore: FirestoreClient,
  uid: string,
  sessionSecret: string,
  hmacKey: string
): Promise<RevokeResult> {
  try {
    return await withRetry(async () => {
      const tx = await firestore.beginTransaction();
      const path = `${COLLECTION}/${uid}`;
      const existing = await firestore.getDocInTransaction(path, tx);

      if (!existing.data) {
        // No grant → already revoked (idempotent).
        return { revoked: true };
      }

      const grant = decodeGrant(existing.data);
      if (!grant) {
        // Corrupted grant → delete it.
        const deleteWrite = {
          delete: firestore.docPath(path),
          currentDocument: existing.updateTime ? { updateTime: existing.updateTime } : undefined,
        };
        await firestore.commit([deleteWrite], tx);
        return { revoked: true };
      }

      // Verify the session secret matches the stored hash.
      const computedHash = await hmacSha256Hex(sessionSecret, hmacKey);
      if (!constantTimeEqual(computedHash, grant.sessionSecretHash)) {
        // The secret doesn't match — this is NOT the current session.
        // Do NOT delete. The caller must be told "not_current".
        return { revoked: false, notCurrent: true };
      }

      // Secret matches — delete with updateTime precondition.
      const deleteWrite = {
        delete: firestore.docPath(path),
        currentDocument: existing.updateTime ? { updateTime: existing.updateTime } : undefined,
      };
      await firestore.commit([deleteWrite], tx);
      return { revoked: true };
    });
  } catch (err) {
    console.error("Session grant revocation failed:", err instanceof Error ? err.message : String(err));
    return { revoked: false };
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
    sessionSecretHash: grant.sessionSecretHash,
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
    sessionSecretHash: String(data.sessionSecretHash ?? ""),
    createdAt: Number(data.createdAt ?? 0),
    expiresAt: Number(data.expiresAt ?? 0),
  };
}

export { GRANT_TTL_MS };
