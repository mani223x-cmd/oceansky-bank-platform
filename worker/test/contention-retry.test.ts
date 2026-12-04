// ============================================================================
// Regression Tests: Firestore 409 ABORTED Transaction Retries
// ----------------------------------------------------------------------------
// Covers:
//   1. A transaction that fails with 409 ABORTED and succeeds on a fresh retry.
//   2. Multiple consecutive contention failures followed by success.
//   3. Retry exhaustion returns a controlled error.
//   4. Non-contention errors (400, 500) are NOT retried.
//   5. An OTP cannot be consumed twice under concurrent verification.
//   6. Invalid and expired OTP behavior remains unchanged.
//   7. Rate limits and attempt limits remain enforced.
//
// The mock FirestoreClient simulates 409 ABORTED errors on commit and can
// change the document state between reads (simulating concurrent modifications).
// ============================================================================

import { describe, it, expect, vi } from "vitest";

// Mock google-auth so FirestoreClient can be constructed without a real key.
vi.mock("../src/google-auth", () => ({
  getAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  getFirebaseAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  clearAuthCache: vi.fn(),
}));

import { FirestoreClient } from "../src/firestore-rest";
import { issueChallenge as issueChallengeImpl, verifyChallenge as verifyChallengeImpl } from "../src/otp/challenge-store";
import { isContentionError, withRetry } from "../src/otp/retry";
import { hashOtp, OTP_CONFIG } from "../src/otp/otp";
import { consumeRateLimit, otpAccountKey, DEFAULT_LIMITS } from "../src/otp/rate-limit";

const SECRET = "test-secret-32-chars-min!!";

// ---------------------------------------------------------------------------
// Contention-aware mock FirestoreClient
// ---------------------------------------------------------------------------
// This mock simulates Firestore transaction behavior:
//   - beginTransaction returns a fresh transaction ID each call.
//   - getDocInTransaction returns the current document state (which can change
//     between reads to simulate concurrent modifications).
//   - commit throws a 409 error when configured to (simulating contention),
//     then optionally updates the document state (simulating the other
//     transaction's write landing).
// ---------------------------------------------------------------------------

interface MockDoc {
  data: Record<string, unknown>;
  updateTime: string;
}

class ContentionMockFirestore {
  docs = new Map<string, MockDoc>();
  private txCounter = 0;
  private commitCallCount = 0;

  // Configuration: how many times commit should fail with 409 before
  // succeeding. Set to 0 for no failures.
  failCommitsBeforeSuccess = 0;

  // Configuration: when a 409 occurs, optionally mutate the document to
  // simulate the other transaction's write landing. This is used to test
  // that the retry sees the updated state.
  onContention?: (path: string) => void;

  async beginTransaction(): Promise<string> {
    return `tx-${++this.txCounter}`;
  }

  async getDocInTransaction(
    path: string,
    _tx: string
  ): Promise<{ data: Record<string, unknown> | null; updateTime?: string }> {
    const doc = this.docs.get(path);
    return doc ? { data: doc.data, updateTime: doc.updateTime } : { data: null };
  }

  async commit(
    writes: Array<Record<string, unknown>>,
    _tx: string
  ): Promise<void> {
    this.commitCallCount++;

    if (this.commitCallCount <= this.failCommitsBeforeSuccess) {
      // Simulate the other transaction's write landing before our abort.
      if (this.onContention) {
        for (const write of writes) {
          const update = write.update as { name?: string } | undefined;
          if (update?.name) {
            const name = update.name;
            const idx = name.indexOf("/documents/");
            const relPath = idx >= 0 ? name.slice(idx + "/documents/".length) : name;
            this.onContention(relPath);
          }
        }
      }
      // Throw the 409 contention error (matches maskFirestoreError format).
      throw new Error("Firestore commit failed (HTTP 409).");
    }

    // Success — apply the writes.
    for (const write of writes) {
      const update = write.update as { name?: string; fields?: Record<string, unknown> } | undefined;
      if (update?.name && update.fields) {
        const name = update.name;
        const idx = name.indexOf("/documents/");
        const relPath = idx >= 0 ? name.slice(idx + "/documents/".length) : name;
        const data: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(update.fields)) {
          data[k] = decodeValue(v as Record<string, unknown>);
        }
        this.docs.set(relPath, { data, updateTime: `ut-${Date.now()}-${Math.random()}` });
      }
    }
  }

  docPath(relativePath: string): string {
    return `projects/test-project/databases/(default)/documents/${relativePath}`;
  }

  // Seed a challenge document for test setup.
  seedChallenge(uid: string, rec: Record<string, unknown>): void {
    const path = `bank/data/otp-challenges/${uid}`;
    this.docs.set(path, { data: rec, updateTime: `ut-seed-${Math.random()}` });
  }

  // Get the commit call count (for asserting retry behavior).
  getCommitCallCount(): number {
    return this.commitCallCount;
  }

  reset(): void {
    this.docs.clear();
    this.commitCallCount = 0;
    this.failCommitsBeforeSuccess = 0;
    this.onContention = undefined;
  }
}

function decodeValue(v: Record<string, unknown>): unknown {
  if (v === null || v === undefined) return null;
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) {
    const raw = v.integerValue;
    return typeof raw === "string" ? Number(raw) : Number(raw);
  }
  if ("doubleValue" in v) return v.doubleValue;
  if ("stringValue" in v) return v.stringValue;
  if ("mapValue" in v) {
    const fields = (v.mapValue as { fields?: Record<string, unknown> }).fields;
    if (!fields) return {};
    const obj: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(fields)) {
      obj[k] = decodeValue(val as Record<string, unknown>);
    }
    return obj;
  }
  return undefined;
}

function makeMockClient(): ContentionMockFirestore {
  return new ContentionMockFirestore();
}

function asFirestoreClient(mock: ContentionMockFirestore): FirestoreClient {
  return mock as unknown as FirestoreClient;
}

// ---------------------------------------------------------------------------
// Helper: create a valid challenge record for seeding.
// ---------------------------------------------------------------------------
async function makeChallengeData(
  uid: string,
  otp: string,
  overrides?: Partial<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const otpHash = await hashOtp(otp, SECRET);
  const now = Date.now();
  return {
    uid,
    emailNormalized: "user@example.com",
    otpHash,
    createdAt: now,
    expiresAt: now + OTP_CONFIG.EXPIRY_MS,
    lastSentAt: now,
    attempts: 0,
    status: "active",
    purpose: TEST_PURPOSE,
    authTime: TEST_AUTH_TIME,
    ...overrides,
  };
}

// ===========================================================================
// 1. isContentionError
// ===========================================================================


// Test defaults for legacy lifecycle tests.
// Production OTP functions still require explicit purpose and authTime.
const TEST_PURPOSE = "registration" as const;
const TEST_AUTH_TIME = 1700000000;

function issueChallenge(
  firestore: Parameters<typeof issueChallengeImpl>[0],
  uid: string,
  email: string,
  secret: string,
  purpose: "registration" | "signin" = TEST_PURPOSE,
  authTime: number = TEST_AUTH_TIME
) {
  return issueChallengeImpl(firestore, uid, email, secret, purpose, authTime);
}

function verifyChallenge(
  firestore: Parameters<typeof verifyChallengeImpl>[0],
  uid: string,
  otp: string,
  secret: string,
  purpose: "registration" | "signin" = TEST_PURPOSE,
  authTime: number = TEST_AUTH_TIME
) {
  return verifyChallengeImpl(firestore, uid, otp, secret, purpose, authTime);
}

describe("isContentionError", () => {
  it("returns true for a 409 error (masked format)", () => {
    expect(isContentionError(new Error("Firestore commit failed (HTTP 409)."))).toBe(true);
  });

  it("returns true for a raw 409 ABORTED error", () => {
    expect(isContentionError(new Error("409 ABORTED: Too much contention"))).toBe(true);
  });

  it("returns false for a 400 error", () => {
    expect(isContentionError(new Error("Firestore commit failed (HTTP 400)."))).toBe(false);
  });

  it("returns false for a 500 error", () => {
    expect(isContentionError(new Error("Firestore commit failed (HTTP 500)."))).toBe(false);
  });

  it("returns false for a non-Firestore error", () => {
    expect(isContentionError(new Error("Something else went wrong."))).toBe(false);
  });

  it("returns false for null/undefined", () => {
    expect(isContentionError(null)).toBe(false);
    expect(isContentionError(undefined)).toBe(false);
  });
});

// ===========================================================================
// 2. withRetry — retry on 409, succeed on fresh attempt
// ===========================================================================

describe("withRetry — contention retry behavior", () => {
  it("succeeds on the first attempt (no retry)", async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      return { ok: true, value: 42 };
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: true, value: 42 });
  });

  it("retries on 409 and succeeds on the second attempt", async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      if (calls === 1) throw new Error("Firestore commit failed (HTTP 409).");
      return { ok: true };
    }, { maxRetries: 3, baseDelayMs: 1 });
    expect(calls).toBe(2);
    expect(result).toEqual({ ok: true });
  });

  it("retries multiple times then succeeds", async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      if (calls < 4) throw new Error("Firestore commit failed (HTTP 409).");
      return { ok: true };
    }, { maxRetries: 5, baseDelayMs: 1 });
    expect(calls).toBe(4);
    expect(result).toEqual({ ok: true });
  });

  it("throws after exhausting retries", async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new Error("Firestore commit failed (HTTP 409).");
      }, { maxRetries: 2, baseDelayMs: 1 })
    ).rejects.toThrow("HTTP 409");
    // maxRetries=2 → 3 total attempts (initial + 2 retries).
    expect(calls).toBe(3);
  });

  it("does NOT retry non-contention errors (400)", async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new Error("Firestore commit failed (HTTP 400).");
      }, { maxRetries: 3, baseDelayMs: 1 })
    ).rejects.toThrow("HTTP 400");
    expect(calls).toBe(1);
  });

  it("does NOT retry non-contention errors (500)", async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new Error("Firestore commit failed (HTTP 500).");
      }, { maxRetries: 3, baseDelayMs: 1 })
    ).rejects.toThrow("HTTP 500");
    expect(calls).toBe(1);
  });

  it("does NOT retry a function that returns normally (even if { ok: false })", async () => {
    let calls = 0;
    const result = await withRetry(async () => {
      calls++;
      return { ok: false, error: "Incorrect code." };
    }, { maxRetries: 3, baseDelayMs: 1 });
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: false, error: "Incorrect code." });
  });
});

// ===========================================================================
// 3. verifyChallenge — 409 retry succeeds on fresh transaction
// ===========================================================================

describe("verifyChallenge — 409 contention retry", () => {
  it("retries on 409 and succeeds (the document state is unchanged)", async () => {
    const mock = makeMockClient();
    const otp = "123456";
    mock.seedChallenge("uid-1", await makeChallengeData("uid-1", otp));
    // Fail the first commit, succeed on the second.
    mock.failCommitsBeforeSuccess = 1;

    const result = await verifyChallenge(asFirestoreClient(mock), "uid-1", otp, SECRET);

    expect(result.ok).toBe(true);
    expect(mock.getCommitCallCount()).toBe(2); // 1 failed + 1 succeeded
  });

  it("retries multiple times then succeeds", async () => {
    const mock = makeMockClient();
    const otp = "654321";
    mock.seedChallenge("uid-2", await makeChallengeData("uid-2", otp));
    mock.failCommitsBeforeSuccess = 3;

    const result = await verifyChallenge(asFirestoreClient(mock), "uid-2", otp, SECRET);

    expect(result.ok).toBe(true);
    expect(mock.getCommitCallCount()).toBe(4); // 3 failed + 1 succeeded
  });

  it("throws a controlled error after exhausting retries", async () => {
    const mock = makeMockClient();
    const otp = "999999";
    mock.seedChallenge("uid-3", await makeChallengeData("uid-3", otp));
    // Fail more than the max retries (3 retries = 4 attempts).
    mock.failCommitsBeforeSuccess = 10;

    await expect(
      verifyChallenge(asFirestoreClient(mock), "uid-3", otp, SECRET)
    ).rejects.toThrow("409");

    // 4 total attempts (1 initial + 3 retries).
    expect(mock.getCommitCallCount()).toBe(4);
  });

  it("does NOT retry on a non-contention commit error (400)", async () => {
    const mock = makeMockClient();
    const otp = "111111";
    mock.seedChallenge("uid-4", await makeChallengeData("uid-4", otp));

    // Override commit to throw a 400 (not 409) and track calls.
    let commitCalls = 0;
    mock.commit = async function () {
      commitCalls++;
      throw new Error("Firestore commit failed (HTTP 400).");
    };

    await expect(
      verifyChallenge(asFirestoreClient(mock), "uid-4", otp, SECRET)
    ).rejects.toThrow("HTTP 400");

    // Only 1 attempt — no retry.
    expect(commitCalls).toBe(1);
  });
});

// ===========================================================================
// 4. verifyChallenge — concurrent consumption (single-use enforcement)
// ===========================================================================

describe("verifyChallenge — concurrent consumption (single-use)", () => {
  it("an OTP cannot be consumed twice: the second verify sees 'consumed' after the first succeeds", async () => {
    const mock = makeMockClient();
    const otp = "222222";
    mock.seedChallenge("uid-concurrent", await makeChallengeData("uid-concurrent", otp));

    // First verify succeeds.
    const r1 = await verifyChallenge(asFirestoreClient(mock), "uid-concurrent", otp, SECRET);
    expect(r1.ok).toBe(true);

    // Second verify with the same OTP must fail — the challenge is consumed.
    const r2 = await verifyChallenge(asFirestoreClient(mock), "uid-concurrent", otp, SECRET);
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/already been used/i);
  });

  it("if a concurrent request consumes the OTP during our retry, our retry sees 'consumed'", async () => {
    const mock = makeMockClient();
    const otp = "333333";
    mock.seedChallenge("uid-race", await makeChallengeData("uid-race", otp));

    // Simulate: our first commit aborts (409), and the concurrent transaction
    // consumes the OTP. On our retry, we re-read and see status "consumed".
    mock.failCommitsBeforeSuccess = 1;
    mock.onContention = (path) => {
      // Simulate the other transaction consuming the OTP.
      const doc = mock.docs.get(path);
      if (doc) {
        doc.data.status = "consumed";
        doc.updateTime = `ut-concurrent-${Date.now()}`;
      }
    };

    const result = await verifyChallenge(asFirestoreClient(mock), "uid-race", otp, SECRET);

    // Our retry re-reads, sees "consumed", and returns "already been used".
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already been used/i);
  });
});

// ===========================================================================
// 5. verifyChallenge — invalid and expired OTP (unchanged behavior)
// ===========================================================================

describe("verifyChallenge — invalid/expired OTP (no retry, unchanged)", () => {
  it("rejects an incorrect OTP and increments attempts", async () => {
    const mock = makeMockClient();
    const otp = "444444";
    mock.seedChallenge("uid-bad", await makeChallengeData("uid-bad", otp));

    const result = await verifyChallenge(asFirestoreClient(mock), "uid-bad", "000000", SECRET);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/incorrect/i);
    expect(result.attemptsRemaining).toBe(OTP_CONFIG.MAX_ATTEMPTS - 1);
    // No retry — only 1 commit.
    expect(mock.getCommitCallCount()).toBe(1);
  });

  it("locks the challenge after MAX_ATTEMPTS (5) wrong attempts", async () => {
    const mock = makeMockClient();
    const otp = "555555";
    mock.seedChallenge("uid-lock", await makeChallengeData("uid-lock", otp));

    for (let i = 0; i < OTP_CONFIG.MAX_ATTEMPTS; i++) {
      const r = await verifyChallenge(asFirestoreClient(mock), "uid-lock", "000000", SECRET);
      expect(r.ok).toBe(false);
    }

    // The 6th attempt must report locked.
    const r = await verifyChallenge(asFirestoreClient(mock), "uid-lock", otp, SECRET);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too many incorrect|locked/i);
  });

  it("rejects an expired OTP", async () => {
    const mock = makeMockClient();
    const otp = "666666";
    // Seed a challenge that has already expired.
    mock.seedChallenge("uid-exp", await makeChallengeData("uid-exp", otp, {
      expiresAt: Date.now() - 1000, // expired 1 second ago
    }));

    const result = await verifyChallenge(asFirestoreClient(mock), "uid-exp", otp, SECRET);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/expired/i);
  });

  it("rejects when no active challenge exists", async () => {
    const mock = makeMockClient();
    const result = await verifyChallenge(asFirestoreClient(mock), "uid-none", "123456", SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no active/i);
  });

  it("rejects a consumed challenge", async () => {
    const mock = makeMockClient();
    const otp = "777777";
    mock.seedChallenge("uid-consumed", await makeChallengeData("uid-consumed", otp, {
      status: "consumed",
    }));

    const result = await verifyChallenge(asFirestoreClient(mock), "uid-consumed", otp, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already been used/i);
  });
});

// ===========================================================================
// 6. issueChallenge — 409 retry
// ===========================================================================

describe("issueChallenge — 409 contention retry", () => {
  it("retries on 409 and succeeds", async () => {
    const mock = makeMockClient();
    mock.failCommitsBeforeSuccess = 1;

    const result = await issueChallenge(asFirestoreClient(mock), "uid-issue", "user@example.com", SECRET);

    expect(result.ok).toBe(true);
    expect(result.otp).toMatch(/^\d{6}$/);
    expect(mock.getCommitCallCount()).toBe(2);
  });

  it("throws after exhausting retries", async () => {
    const mock = makeMockClient();
    mock.failCommitsBeforeSuccess = 10;

    await expect(
      issueChallenge(asFirestoreClient(mock), "uid-issue-exhaust", "user@example.com", SECRET)
    ).rejects.toThrow("409");

    expect(mock.getCommitCallCount()).toBe(4); // 1 + 3 retries
  });
});

// ===========================================================================
// 7. consumeRateLimit — 409 retry
// ===========================================================================

describe("consumeRateLimit — 409 contention retry", () => {
  it("retries on 409 and succeeds", async () => {
    const mock = makeMockClient();
    mock.failCommitsBeforeSuccess = 1;

    const result = await consumeRateLimit(
      asFirestoreClient(mock),
      otpAccountKey("uid-rl"),
      DEFAULT_LIMITS.otpPerAccount
    );

    expect(result.allowed).toBe(true);
    expect(mock.getCommitCallCount()).toBe(2);
  });

  it("still enforces the rate limit after retries", async () => {
    const mock = makeMockClient();

    // Consume up to the max.
    for (let i = 0; i < DEFAULT_LIMITS.otpPerAccount.max; i++) {
      const r = await consumeRateLimit(
        asFirestoreClient(mock),
        otpAccountKey("uid-rl-max"),
        DEFAULT_LIMITS.otpPerAccount
      );
      expect(r.allowed).toBe(true);
    }

    // The next request must be rejected.
    const r = await consumeRateLimit(
      asFirestoreClient(mock),
      otpAccountKey("uid-rl-max"),
      DEFAULT_LIMITS.otpPerAccount
    );
    expect(r.allowed).toBe(false);
  });
});

// ===========================================================================
// 8. Each retry starts a fresh transaction (no stale transaction IDs)
// ===========================================================================

describe("retry transaction freshness", () => {
  it("each retry calls beginTransaction again (fresh tx ID)", async () => {
    const mock = makeMockClient();
    const otp = "888888";
    mock.seedChallenge("uid-fresh", await makeChallengeData("uid-fresh", otp));
    mock.failCommitsBeforeSuccess = 2;

    // Track the transaction IDs used by beginTransaction.
    const txIds: string[] = [];
    const originalBegin = mock.beginTransaction.bind(mock);
    mock.beginTransaction = async function () {
      const tx = await originalBegin();
      txIds.push(tx);
      return tx;
    };

    await verifyChallenge(asFirestoreClient(mock), "uid-fresh", otp, SECRET);

    // 3 beginTransaction calls (1 initial + 2 retries) with 3 DIFFERENT tx IDs.
    expect(txIds.length).toBe(3);
    expect(new Set(txIds).size).toBe(3); // all unique
  });
});
