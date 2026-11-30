// ============================================================================
// OceanSky Bank — Six-Digit OTP Security Module
// ----------------------------------------------------------------------------
// Implements the cryptographic core of the email-verification OTP system.
//
// REQUIREMENTS (from the auth-infrastructure upgrade spec):
//   - Exactly six numeric digits.
//   - Cryptographically secure randomness.
//   - Never log OTP values.
//   - Never store plaintext OTP values — store an HMAC-SHA256 hash with a
//     server-side secret.
//   - Constant-time comparison where applicable.
//   - Single-use codes.
//
// WHY HMAC (not a plain hash):
//   A plain SHA-256 of a 6-digit code is brute-forceable in microseconds
//   (only 1,000,000 possibilities). HMAC-SHA256 with a high-entropy
//   server-side secret makes offline brute force infeasible even if the
//   Firestore challenge document is ever leaked. The secret is supplied via
//   the OTP_HASH_SECRET Cloudflare Worker secret and is NEVER logged, never
//   sent to the client, never exposed in error messages.
//
// WORKER RUNTIME NOTES:
//   - crypto.getRandomValues() is available in the Cloudflare Workers runtime
//     and is backed by a CSPRNG. This is the correct primitive for generating
//     the code.
//   - crypto.subtle.importKey() + sign() provide HMAC-SHA256 in the Workers
//     runtime (WebCrypto). No Node-only modules.
//   - The constant-time comparison is implemented manually (XOR over equal-
//     length strings, accumulating into a single integer) because the Workers
//     runtime does not expose crypto.timingSafeEqual().
// ============================================================================

const OTP_LENGTH = 6;
const OTP_MAX = 1_000_000; // exclusive upper bound for the 6-digit value

/**
 * Generates a cryptographically secure six-digit numeric OTP.
 *
 * Implementation:
 *   - Draws 32-bit unsigned ints from crypto.getRandomValues (CSPRNG).
 *   - Uses rejection sampling to eliminate modulo bias: a draw is only
 *     accepted if it is strictly less than the largest multiple of OTP_MAX
 *     that fits in a uint32. Otherwise we redraw. This guarantees a perfectly
 *     uniform distribution across 000000..999999.
 *
 * @returns A string of exactly 6 numeric digits, zero-padded (e.g. "004281").
 */
export function generateOtp(): string {
  // Largest multiple of OTP_MAX that fits in uint32.
  const limit = Math.floor(0x100000000 / OTP_MAX) * OTP_MAX;
  const buf = new Uint32Array(1);
  let n: number;
  for (;;) {
    crypto.getRandomValues(buf);
    n = buf[0];
    if (n < limit) break; // accepted — uniform
    // rejected — redraw to avoid modulo bias
  }
  const code = n % OTP_MAX;
  return code.toString().padStart(OTP_LENGTH, "0");
}

/**
 * Computes the HMAC-SHA256 hex hash of an OTP using the server-side secret.
 * The hash is what gets stored in Firestore — never the plaintext OTP.
 *
 * @param otp     The 6-digit plaintext OTP.
 * @param secret  The OTP_HASH_SECRET (server-side, never exposed).
 * @returns Lowercase hex string (64 chars).
 */
export async function hashOtp(otp: string, secret: string): Promise<string> {
  if (!secret || typeof secret !== "string") {
    throw new Error("OTP hashing secret is not configured.");
  }
  if (!/^\d{6}$/.test(otp)) {
    throw new Error("Invalid OTP format for hashing.");
  }
  const keyData = new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const data = new TextEncoder().encode(otp);
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return bufferToHex(sig);
}

/**
 * Verifies an OTP against a stored HMAC hash in constant time.
 *
 * The HMAC of the supplied OTP is computed first, then compared to the stored
 * hash using a constant-time string comparison. This avoids timing oracles
 * that would otherwise leak how much of the hash matches.
 *
 * @param suppliedOtp  The OTP the user entered.
 * @param secret       The OTP_HASH_SECRET.
 * @param storedHash   The hex HMAC hash stored in Firestore.
 * @returns true if the OTP matches the stored hash.
 */
export async function verifyOtpHash(
  suppliedOtp: string,
  secret: string,
  storedHash: string
): Promise<boolean> {
  if (!/^\d{6}$/.test(suppliedOtp || "")) return false;
  if (!storedHash || !/^[0-9a-f]{64}$/.test(storedHash)) return false;
  const computed = await hashOtp(suppliedOtp, secret);
  return constantTimeEqual(computed, storedHash);
}

/**
 * Constant-time string equality.
 *
 * Compares every character regardless of where the first difference appears,
 * so the running time does not depend on the position of the mismatch. The
 * return value is the XOR-folded difference: 0 means equal.
 *
 * This is the manual equivalent of Node's crypto.timingSafeEqual() — the
 * Workers WebCrypto runtime does not expose timingSafeEqual directly.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

// Expose constants for tests / route handlers.
export const OTP_CONFIG = {
  LENGTH: OTP_LENGTH,
  EXPIRY_MS: 5 * 60 * 1000, // 5 minutes
  MAX_ATTEMPTS: 5,
  RESEND_COOLDOWN_MS: 60 * 1000, // 60 seconds
} as const;
