// ============================================================================
// OceanSky Bank — Auth Rate Limiting (Firestore-backed)
// ----------------------------------------------------------------------------
// Per-account and per-IP rate limiting for the auth OTP / password-reset
// endpoints. Worker in-memory state is NOT used (isolates are not persistent).
//
// DATA MODEL:
//   Collection: bank/data/auth-rate-limits
//   Document ID: a composite key, e.g. "otp:uid:<uid>" or "otp:ip:<ipHash>"
//   or "reset:ip:<ipHash>".
//
//   Fields:
//     key          string   — the composite key (denormalized for query).
//     count        integer  — requests in the current window.
//     windowStart  number   — epoch ms when the current window began.
//     lastRequestAt number  — epoch ms of the most recent request.
//
// ALGORITHM (sliding window with atomic reset):
//   - Window length: 10 minutes.
//   - On each request, read the doc inside a transaction.
//   - If the window has elapsed (now - windowStart >= WINDOW_MS), reset
//     count = 1, windowStart = now.
//   - Else, increment count.
//   - If count exceeds the limit for this key, reject.
//   - Commit.
//
// Because the read-modify-write is inside a Firestore transaction, two
// concurrent requests cannot both pass the limit check.
//
// IP HANDLING:
//   The raw client IP is NEVER stored. We store SHA-256(ip) so the rate limit
//   still works but the IP cannot be recovered from Firestore. (SHA-256 is
//   acceptable here because the IP space is not secret — the goal is to avoid
//   collecting raw IPs, not to make them unrecoverable against brute force.)
// ============================================================================

import { FirestoreClient, toFirestoreValue } from "../firestore-rest";
import { withRetry } from "./retry";

const COLLECTION = "bank/data/auth-rate-limits";
const WINDOW_MS = 10 * 60 * 1000; // 10 minutes

export interface RateLimitConfig {
  max: number;
  windowMs: number;
}

export const DEFAULT_LIMITS = {
  // Per-account: max 5 OTP sends per 10 minutes.
  otpPerAccount: { max: 5, windowMs: WINDOW_MS } satisfies RateLimitConfig,
  // Per-IP: max 10 OTP sends per 10 minutes.
  otpPerIp: { max: 10, windowMs: WINDOW_MS } satisfies RateLimitConfig,
  // Per-IP for password-reset requests: max 5 per 10 minutes.
  resetPerIp: { max: 5, windowMs: WINDOW_MS } satisfies RateLimitConfig,
} as const;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs?: number;
}

/**
 * Checks + consumes one unit of rate limit for a key, atomically.
 *
 * Returns { allowed: true } if the request is within the limit and the count
 * was incremented, or { allowed: false, retryAfterMs } if over the limit.
 */
export async function consumeRateLimit(
  firestore: FirestoreClient,
  key: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  // Wrapped with withRetry so that a 409 ABORTED (contention on the rate-limit
  // document from concurrent requests) triggers a fresh transaction that
  // re-reads the latest count. This does NOT weaken the rate limit — each
  // retry sees the latest count and re-validates the limit. If the retry
  // exhausts, the error propagates and the caller returns a controlled error.
  return withRetry(async () => {
    const tx = await firestore.beginTransaction();
    // The key (e.g. "otp:uid:{uid}") is used directly as the Firestore document
    // ID — NOT URL-encoded. Document IDs in Firestore resource names are raw
    // values in the JSON request body (batchGet documents[], commit update.name).
    // URL-encoding here would produce "otp%3Auid%3A..." which is a different
    // (and wrong) document ID. Colons are valid in Firestore document IDs.
    const path = `${COLLECTION}/${key}`;
    const existing = await firestore.getDocInTransaction(path, tx);
    const t = Date.now();

    let count: number;
    let windowStart: number;

    if (existing.data) {
      const prevCount = Number((existing.data as Record<string, unknown>).count ?? 0);
      const prevWindow = Number((existing.data as Record<string, unknown>).windowStart ?? 0);
      if (t - prevWindow >= config.windowMs) {
        // Window elapsed — reset.
        count = 1;
        windowStart = t;
      } else {
        count = prevCount + 1;
        windowStart = prevWindow;
      }
    } else {
      count = 1;
      windowStart = t;
    }

    if (count > config.max) {
      // Over the limit — do NOT commit a change. Reject.
      const retryAfterMs = Math.max(1000, windowStart + config.windowMs - t);
      return { allowed: false, remaining: 0, retryAfterMs };
    }

    const fields = {
      key,
      count,
      windowStart,
      lastRequestAt: t,
    };

    const write = {
      update: {
        name: firestore.docPath(path),
        fields: Object.fromEntries(
          Object.entries(fields).map(([k, v]) => [k, toFirestoreValue(v)])
        ),
      },
    };

    await firestore.commit([write], tx);

    return { allowed: true, remaining: Math.max(0, config.max - count) };
  });
}

/**
 * Hashes a raw IP address with SHA-256 for storage-safe rate-limit keys.
 * Returns a hex string. The raw IP is never stored in Firestore.
 *
 * In the Workers runtime, the client IP is available as request.headers.get("CF-Connecting-IP").
 */
export async function hashIp(rawIp: string): Promise<string> {
  const data = new TextEncoder().encode(rawIp);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/**
 * Extracts the client IP from a Worker request, preferring the standard
 * Cloudflare header. Falls back to the first IP in X-Forwarded-For.
 * Returns "unknown" if no IP can be determined (still rate-limited under
 * the shared "unknown" key, which is safer than skipping the limit).
 */
export function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

export function otpAccountKey(uid: string): string {
  return `otp:uid:${uid}`;
}
export function otpIpKey(ipHash: string): string {
  return `otp:ip:${ipHash}`;
}
export function resetIpKey(ipHash: string): string {
  return `reset:ip:${ipHash}`;
}
