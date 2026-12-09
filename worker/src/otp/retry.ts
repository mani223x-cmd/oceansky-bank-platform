// ============================================================================
// Transaction Retry Helper — bounded retries for Firestore 409 ABORTED
// ----------------------------------------------------------------------------
// Firestore transactions abort with HTTP 409 (status: ABORTED) when:
//   - Another transaction modified a document that this transaction read
//     (contention).
//   - A `currentDocument: { updateTime }` precondition doesn't match (the
//     document was modified between the read and the commit).
//   - The transaction ID expired (took too long).
//
// All three cases are safe to retry with a FRESH transaction — the retry
// re-reads the latest document state and re-validates all preconditions.
//
// This helper wraps a transactional function and retries it on 409 errors:
//   - Each retry starts a completely fresh transaction (the caller's function
//     calls beginTransaction + batchGet + commit again from scratch).
//   - Bounded retry count (default 4 = 5 total attempts).
//   - Exponential backoff with jitter (100ms, 200ms, 400ms, 800ms ± 25%).
//   - ONLY retries 409 contention errors. Invalid OTPs, expired codes,
//     permission errors (401/403), malformed requests (400), and other
//     failures are NOT retried — they either return normally (as { ok: false })
//     or throw non-409 errors that propagate immediately.
//
// The defaults (5 total attempts, max ~1.5s total backoff) are tuned for the
// OTP challenge-store workload where contention comes from concurrent send +
// verify operations on the same challenge document. This gives enough time
// for a concurrent operation to settle without excessive delay.
// ============================================================================

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const DEFAULTS: Required<RetryOptions> = {
  maxRetries: 4,
  baseDelayMs: 100,
  maxDelayMs: 800,
};

/**
 * Determines whether an error is a Firestore transaction contention error
 * (HTTP 409 ABORTED) that is safe to retry with a fresh transaction.
 *
 * The Firestore REST client (firestore-rest.ts) masks raw error bodies and
 * throws `Error("Firestore <op> failed (HTTP 409).")`. We check for "409" in
 * the message. This is reliable because:
 *   - The mask format is `Firestore {operation} failed (HTTP {status}).`
 *   - Only 409 errors produce "HTTP 409" in the message.
 *   - 400/401/403/404/500 produce their respective codes, not 409.
 *
 * Non-Error throws and errors without "409" are NOT contention errors.
 */
export function isContentionError(err: unknown): boolean {
  if (!err) return false;
  const message = err instanceof Error ? err.message : String(err);
  // Check for "HTTP 409" (the masked format) or "409" / "ABORTED" (raw).
  return message.includes("HTTP 409") || message.includes("409") && message.includes("ABORTED");
}

/**
 * Computes the backoff delay for a given retry attempt (0-indexed) using
 * exponential backoff with ±25% jitter.
 *
 *   attempt 0 → baseDelay * 1 ± 25%
 *   attempt 1 → baseDelay * 2 ± 25%
 *   attempt 2 → baseDelay * 4 ± 25%
 *
 * Capped at maxDelayMs.
 */
function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponential = baseDelayMs * Math.pow(2, attempt);
  const capped = Math.min(exponential, maxDelayMs);
  // Jitter: 75% – 125% of the capped delay.
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.round(capped * jitter);
}

/**
 * Sleeps for the given milliseconds. Uses setTimeout via a Promise.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wraps a transactional function with bounded retries on Firestore 409
 * contention errors.
 *
 * The function MUST be self-contained: it must call beginTransaction,
 * batchGet, and commit itself. Each retry calls the function again from
 * scratch, so the function starts a completely fresh transaction.
 *
 * If the function returns normally (success or { ok: false }), the result is
 * returned immediately — no retry. Only THROWN 409 errors trigger a retry.
 *
 * @param fn       The transactional function to wrap.
 * @param options  Retry options (maxRetries, baseDelayMs, maxDelayMs).
 * @returns        The result of the function (whatever it returns).
 * @throws         The last error if all retries are exhausted, or the first
 *                 non-contention error immediately.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options?: RetryOptions
): Promise<T> {
  const { maxRetries, baseDelayMs, maxDelayMs } = { ...DEFAULTS, ...options };
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // Each call to fn() starts a fresh transaction (beginTransaction +
      // batchGet + commit). On 409, the thrown error exits this try block
      // and the catch handles the retry.
      return await fn();
    } catch (err) {
      lastError = err;

      // If this is NOT a contention error, re-throw immediately — do not
      // retry invalid OTPs, expired codes, permission errors, malformed
      // requests, or unrelated failures.
      if (!isContentionError(err)) {
        throw err;
      }

      // If we've exhausted all retries, re-throw the last contention error.
      if (attempt >= maxRetries) {
        throw err;
      }

      // Wait with exponential backoff + jitter before the next attempt.
      const delay = backoffDelay(attempt, baseDelayMs, maxDelayMs);
      await sleep(delay);
    }
  }

  // Unreachable — the loop either returns or throws. But TypeScript needs this.
  throw lastError;
}
