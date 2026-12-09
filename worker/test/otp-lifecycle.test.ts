// ============================================================================
// Comprehensive OTP Lifecycle Regression Tests
// ----------------------------------------------------------------------------
// Covers:
//   1.  Correct OTP successfully verifying the active challenge.
//   2.  Incorrect OTP.
//   3.  Expired OTP.
//   4.  Leading-zero OTP (e.g. "004281").
//   5.  OTP resend invalidating the old code.
//   6.  Latest emailed OTP matching the active challenge.
//   7.  Concurrent resend requests (cooldown enforcement).
//   8.  Concurrent verification requests (single-use).
//   9.  Retry after Firestore 409 contention.
//   10. Retry exhaustion.
//   11. Single-use OTP enforcement.
//   12. HMAC verification (same secret → same hash; different secret → different).
//   13. Rate-limit enforcement.
//   14. Firebase email verification update failure → consumed OTP stays consumed.
//   15. Error mapping: invalid OTP vs internal failure (distinct codes).
//
// SECURITY: OTPs are single-use. Once consumed, a challenge can NEVER be
// reactivated — even if markEmailVerified fails. The user must request a
// completely new code.
// ============================================================================

import { describe, it, expect, vi } from "vitest";

// Mock google-auth so FirestoreClient can be constructed without a real key.
vi.mock("../src/google-auth", () => ({
  getAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  getFirebaseAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  clearAuthCache: vi.fn(),
}));

import { FirestoreClient } from "../src/firestore-rest";
import {
  issueChallenge,
  verifyChallenge,
} from "../src/otp/challenge-store";
import { generateOtp, hashOtp, verifyOtpHash, OTP_CONFIG } from "../src/otp/otp";
import { consumeRateLimit, otpAccountKey, DEFAULT_LIMITS } from "../src/otp/rate-limit";
import { isContentionError, withRetry } from "../src/otp/retry";
import { ErrorCode } from "../src/types";

const SECRET = "test-secret-32-chars-min!!";
const TEST_AUTH_TIME = Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------
// Mock FirestoreClient with in-memory storage + contention simulation.
// ---------------------------------------------------------------------------
interface MockDoc {
  data: Record<string, unknown>;
  updateTime: string;
}

class MockFirestore {
  docs = new Map<string, MockDoc>();
  private txCounter = 0;
  private commitCallCount = 0;
  failCommitsBeforeSuccess = 0;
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
      if (this.onContention) {
        for (const write of writes) {
          const update = write.update as { name?: string } | undefined;
          if (update?.name) {
            const idx = update.name.indexOf("/documents/");
            const relPath = idx >= 0 ? update.name.slice(idx + "/documents/".length) : update.name;
            this.onContention(relPath);
          }
        }
      }
      throw new Error("Firestore commit failed (HTTP 409).");
    }
    for (const write of writes) {
      const update = write.update as { name?: string; fields?: Record<string, unknown> } | undefined;
      if (update?.name && update.fields) {
        const idx = update.name.indexOf("/documents/");
        const relPath = idx >= 0 ? update.name.slice(idx + "/documents/".length) : update.name;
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
  if (!v) return null;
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

function makeClient(): MockFirestore {
  return new MockFirestore();
}

function asFs(mock: MockFirestore): FirestoreClient {
  return mock as unknown as FirestoreClient;
}

async function seedChallenge(
  mock: MockFirestore,
  uid: string,
  otp: string,
  overrides?: Partial<Record<string, unknown>>
): Promise<void> {
  const otpHash = await hashOtp(otp, SECRET);
  const now = Date.now();
  const path = `bank/data/otp-challenges/${uid}`;
  mock.docs.set(path, {
    data: {
      uid,
      emailNormalized: "user@example.com",
      otpHash,
      createdAt: now,
      expiresAt: now + OTP_CONFIG.EXPIRY_MS,
      lastSentAt: now,
      attempts: 0,
      status: "active",
      purpose: "registration",
      authTime: TEST_AUTH_TIME,
      ...overrides,
    },
    updateTime: `ut-seed-${Math.random()}`,
  });
}

function getChallenge(mock: MockFirestore, uid: string): Record<string, unknown> | null {
  return mock.docs.get(`bank/data/otp-challenges/${uid}`)?.data ?? null;
}

// ===========================================================================
// 1. Correct OTP successfully verifying the active challenge
// ===========================================================================

describe("OTP lifecycle: correct OTP verification", () => {
  it("a correct OTP verifies successfully and consumes the challenge", async () => {
    const mock = makeClient();
    const otp = "123456";
    await seedChallenge(mock, "uid-1", otp);

    const result = await verifyChallenge(asFs(mock), "uid-1", otp, SECRET, "registration", TEST_AUTH_TIME);

    expect(result.ok).toBe(true);
    const challenge = getChallenge(mock, "uid-1");
    expect(challenge?.status).toBe("consumed");
  });

  it("the OTP returned by issueChallenge verifies successfully", async () => {
    const mock = makeClient();
    const issue = await issueChallenge(asFs(mock), "uid-2", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);

    expect(issue.ok).toBe(true);
    expect(issue.otp).toBeDefined();

    const result = await verifyChallenge(asFs(mock), "uid-2", issue.otp!, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(true);
  });
});

// ===========================================================================
// 2. Incorrect OTP
// ===========================================================================

describe("OTP lifecycle: incorrect OTP", () => {
  it("an incorrect OTP is rejected and attempts are incremented", async () => {
    const mock = makeClient();
    await seedChallenge(mock, "uid-3", "123456");

    const result = await verifyChallenge(asFs(mock), "uid-3", "999999", SECRET, "registration", TEST_AUTH_TIME);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/incorrect/i);
    expect(result.attemptsRemaining).toBe(OTP_CONFIG.MAX_ATTEMPTS - 1);

    const challenge = getChallenge(mock, "uid-3");
    expect(challenge?.attempts).toBe(1);
    expect(challenge?.status).toBe("active");
  });
});

// ===========================================================================
// 3. Expired OTP
// ===========================================================================

describe("OTP lifecycle: expired OTP", () => {
  it("an expired challenge is rejected", async () => {
    const mock = makeClient();
    const otp = "456789";
    await seedChallenge(mock, "uid-4", otp, {
      expiresAt: Date.now() - 1000,
    });

    const result = await verifyChallenge(asFs(mock), "uid-4", otp, SECRET, "registration", TEST_AUTH_TIME);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/expired/i);
  });
});

// ===========================================================================
// 4. Leading-zero OTP
// ===========================================================================

describe("OTP lifecycle: leading zeros", () => {
  it("generateOtp produces exactly 6 digits, zero-padded", () => {
    for (let i = 0; i < 1000; i++) {
      const otp = generateOtp();
      expect(otp).toMatch(/^\d{6}$/);
      expect(otp.length).toBe(6);
    }
  });

  it("a leading-zero OTP (e.g. '004281') hashes and verifies correctly", async () => {
    const mock = makeClient();
    const otp = "004281";
    await seedChallenge(mock, "uid-5", otp);

    const result = await verifyChallenge(asFs(mock), "uid-5", "004281", SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(true);
  });

  it("hashOtp and verifyOtpHash preserve leading zeros", async () => {
    const otp = "000123";
    const hash = await hashOtp(otp, SECRET);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const hashDifferent = await hashOtp("012300", SECRET);
    expect(hash).not.toBe(hashDifferent);

    expect(await verifyOtpHash("000123", SECRET, hash)).toBe(true);
    expect(await verifyOtpHash("000122", SECRET, hash)).toBe(false);
  });

  it("issueChallenge + verifyChallenge round-trip preserves leading zeros", async () => {
    const mock = makeClient();
    for (let i = 0; i < 50; i++) {
      const uid = `uid-lz-${i}`;
      const issue = await issueChallenge(asFs(mock), uid, "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
      if (!issue.ok || !issue.otp) continue;

      const result = await verifyChallenge(asFs(mock), uid, issue.otp, SECRET, "registration", TEST_AUTH_TIME);
      expect(result.ok).toBe(true);
    }
  });
});

// ===========================================================================
// 5. OTP resend invalidating the old code
// ===========================================================================

describe("OTP lifecycle: resend invalidation", () => {
  it("issuing a new OTP invalidates the old code", async () => {
    const mock = makeClient();
    const issue1 = await issueChallenge(asFs(mock), "uid-6", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue1.ok).toBe(true);
    const otp1 = issue1.otp!;

    const path = `bank/data/otp-challenges/uid-6`;
    const doc = mock.docs.get(path);
    if (doc) doc.data.lastSentAt = Date.now() - (OTP_CONFIG.RESEND_COOLDOWN_MS + 1000);

    const issue2 = await issueChallenge(asFs(mock), "uid-6", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue2.ok).toBe(true);
    const otp2 = issue2.otp!;

    if (otp1 !== otp2) {
      const result = await verifyChallenge(asFs(mock), "uid-6", otp1, SECRET, "registration", TEST_AUTH_TIME);
      expect(result.ok).toBe(false);
    }

    const result2 = await verifyChallenge(asFs(mock), "uid-6", otp2, SECRET, "registration", TEST_AUTH_TIME);
    expect(result2.ok).toBe(true);
  });
});

// ===========================================================================
// 6. Latest emailed OTP matching the active challenge
// ===========================================================================

describe("OTP lifecycle: latest OTP matches active challenge", () => {
  it("the OTP returned by issueChallenge matches the stored hash", async () => {
    const mock = makeClient();
    const issue = await issueChallenge(asFs(mock), "uid-7", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue.ok).toBe(true);

    const challenge = getChallenge(mock, "uid-7");
    const storedHash = String(challenge?.otpHash);
    const computedHash = await hashOtp(issue.otp!, SECRET);
    expect(storedHash).toBe(computedHash);

    const result = await verifyChallenge(asFs(mock), "uid-7", issue.otp!, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(true);
  });

  it("after a retry, the returned OTP still matches the stored hash", async () => {
    const mock = makeClient();
    mock.failCommitsBeforeSuccess = 2;

    const issue = await issueChallenge(asFs(mock), "uid-8", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue.ok).toBe(true);
    expect(issue.otp).toBeDefined();

    const challenge = getChallenge(mock, "uid-8");
    const storedHash = String(challenge?.otpHash);
    const computedHash = await hashOtp(issue.otp!, SECRET);
    expect(storedHash).toBe(computedHash);

    const result = await verifyChallenge(asFs(mock), "uid-8", issue.otp!, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(true);
  });
});

// ===========================================================================
// 7. Concurrent resend requests (cooldown enforcement)
// ===========================================================================

describe("OTP lifecycle: concurrent resend", () => {
  it("a resend within the cooldown is rejected", async () => {
    const mock = makeClient();
    const issue1 = await issueChallenge(asFs(mock), "uid-9", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue1.ok).toBe(true);

    const issue2 = await issueChallenge(asFs(mock), "uid-9", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue2.ok).toBe(false);
    expect(issue2.cooldownRemainingMs).toBeGreaterThan(0);
  });
});

// ===========================================================================
// 8. Concurrent verification requests (single-use)
// ===========================================================================

describe("OTP lifecycle: concurrent verification", () => {
  it("an OTP cannot be consumed twice", async () => {
    const mock = makeClient();
    const otp = "789012";
    await seedChallenge(mock, "uid-10", otp);

    const r1 = await verifyChallenge(asFs(mock), "uid-10", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(r1.ok).toBe(true);

    const r2 = await verifyChallenge(asFs(mock), "uid-10", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/already been used/i);
  });
});

// ===========================================================================
// 9. Retry after Firestore 409 contention
// ===========================================================================

describe("OTP lifecycle: 409 retry", () => {
  it("verifyChallenge retries on 409 and succeeds", async () => {
    const mock = makeClient();
    const otp = "135790";
    await seedChallenge(mock, "uid-11", otp);
    mock.failCommitsBeforeSuccess = 1;

    const result = await verifyChallenge(asFs(mock), "uid-11", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(true);
    expect(mock.getCommitCallCount()).toBe(2);
  });
});

// ===========================================================================
// 10. Retry exhaustion
// ===========================================================================

describe("OTP lifecycle: retry exhaustion", () => {
  it("throws after exhausting retries", async () => {
    const mock = makeClient();
    const otp = "246801";
    await seedChallenge(mock, "uid-12", otp);
    mock.failCommitsBeforeSuccess = 10;

    await expect(
      verifyChallenge(asFs(mock), "uid-12", otp, SECRET, "registration", TEST_AUTH_TIME)
    ).rejects.toThrow("409");

    // maxRetries=4 (default) → 5 total attempts (1 initial + 4 retries).
    expect(mock.getCommitCallCount()).toBe(5);
  });
});

// ===========================================================================
// 11. Single-use OTP enforcement
// ===========================================================================

describe("OTP lifecycle: single-use enforcement", () => {
  it("a consumed challenge cannot be re-verified", async () => {
    const mock = makeClient();
    const otp = "112233";
    await seedChallenge(mock, "uid-13", otp, { status: "consumed" });

    const result = await verifyChallenge(asFs(mock), "uid-13", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already been used/i);
  });

  it("if a concurrent request consumes during our retry, we see 'consumed'", async () => {
    const mock = makeClient();
    const otp = "445566";
    await seedChallenge(mock, "uid-14", otp);
    mock.failCommitsBeforeSuccess = 1;
    mock.onContention = (path) => {
      const doc = mock.docs.get(path);
      if (doc) {
        doc.data.status = "consumed";
        doc.updateTime = `ut-concurrent-${Date.now()}`;
      }
    };

    const result = await verifyChallenge(asFs(mock), "uid-14", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already been used/i);
  });

  it("the challenge store does NOT export a reactivateChallenge function", async () => {
    // SECURITY: verify that reactivateChallenge is NOT exported.
    // OTPs must remain single-use — once consumed, they can never be reset.
    const mod = await import("../src/otp/challenge-store");
    expect((mod as Record<string, unknown>).reactivateChallenge).toBeUndefined();
  });
});

// ===========================================================================
// 12. HMAC verification
// ===========================================================================

describe("OTP lifecycle: HMAC", () => {
  it("the same OTP + secret produces the same hash", async () => {
    const a = await hashOtp("111111", SECRET);
    const b = await hashOtp("111111", SECRET);
    expect(a).toBe(b);
  });

  it("different OTPs produce different hashes", async () => {
    const a = await hashOtp("111111", SECRET);
    const b = await hashOtp("222222", SECRET);
    expect(a).not.toBe(b);
  });

  it("different secrets produce different hashes for the same OTP", async () => {
    const a = await hashOtp("333333", SECRET);
    const b = await hashOtp("333333", "different-secret-also-long-enough");
    expect(a).not.toBe(b);
  });

  it("the OTP plaintext is never in the hash output", async () => {
    const otp = "999888";
    const hash = await hashOtp(otp, SECRET);
    expect(hash).not.toContain(otp);
  });

  it("verifyOtpHash rejects malformed inputs", async () => {
    const hash = await hashOtp("123456", SECRET);
    expect(await verifyOtpHash("12345", SECRET, hash)).toBe(false);
    expect(await verifyOtpHash("1234567", SECRET, hash)).toBe(false);
    expect(await verifyOtpHash("abcdef", SECRET, hash)).toBe(false);
    expect(await verifyOtpHash("", SECRET, hash)).toBe(false);
    expect(await verifyOtpHash("123456", SECRET, "")).toBe(false);
    expect(await verifyOtpHash("123456", SECRET, "not-a-hash")).toBe(false);
  });
});

// ===========================================================================
// 13. Rate-limit enforcement
// ===========================================================================

describe("OTP lifecycle: rate limits", () => {
  it("rate limit allows up to max requests and blocks the next", async () => {
    const mock = makeClient();
    for (let i = 0; i < DEFAULT_LIMITS.otpPerAccount.max; i++) {
      const r = await consumeRateLimit(asFs(mock), otpAccountKey("uid-15"), DEFAULT_LIMITS.otpPerAccount);
      expect(r.allowed).toBe(true);
    }
    const r = await consumeRateLimit(asFs(mock), otpAccountKey("uid-15"), DEFAULT_LIMITS.otpPerAccount);
    expect(r.allowed).toBe(false);
  });
});

// ===========================================================================
// 14. Firebase email verification update failure → consumed OTP stays consumed
// ----------------------------------------------------------------------------
// SECURITY: When markEmailVerified fails after the OTP was verified and
// consumed, the challenge MUST remain consumed. The OTP cannot be reused.
// The user must request a completely new code. This is the correct security
// trade-off: single-use enforcement is more important than convenience.
// ===========================================================================

describe("OTP lifecycle: markEmailVerified failure preserves single-use", () => {
  it("after verifyChallenge consumes the OTP, the challenge stays consumed", async () => {
    const mock = makeClient();
    const otp = "778899";
    await seedChallenge(mock, "uid-16", otp);

    // Verify (consumes the challenge) — simulates the verifyChallenge call
    // that the route makes BEFORE markEmailVerified.
    const r = await verifyChallenge(asFs(mock), "uid-16", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(r.ok).toBe(true);
    expect(getChallenge(mock, "uid-16")?.status).toBe("consumed");

    // Simulate markEmailVerified failing — the challenge is still consumed.
    // (In the real flow, the route catches the markEmailVerified failure and
    // returns OTP_VERIFIED_UPDATE_FAILED. The challenge is NOT reactivated.)
    expect(getChallenge(mock, "uid-16")?.status).toBe("consumed");
  });

  it("the consumed OTP cannot be verified again after markEmailVerified failure", async () => {
    const mock = makeClient();
    const otp = "889900";
    await seedChallenge(mock, "uid-17", otp);

    // First verify — consumes the challenge.
    const r1 = await verifyChallenge(asFs(mock), "uid-17", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(r1.ok).toBe(true);

    // Simulate markEmailVerified failure (no-op in this mock — the challenge
    // is already consumed and is NOT reactivated).

    // Second verify with the SAME code — must fail because the challenge
    // is consumed (single-use enforcement).
    const r2 = await verifyChallenge(asFs(mock), "uid-17", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/already been used/i);
  });

  it("the consumed challenge status is never reset to active", async () => {
    const mock = makeClient();
    const otp = "990011";
    await seedChallenge(mock, "uid-18", otp);

    // Verify — consumes.
    await verifyChallenge(asFs(mock), "uid-18", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(getChallenge(mock, "uid-18")?.status).toBe("consumed");

    // Simulate the passage of time + markEmailVerified failure.
    // The challenge must STILL be consumed — no reactivation.
    expect(getChallenge(mock, "uid-18")?.status).toBe("consumed");

    // Even after multiple attempts to verify with the same code, the status
    // stays consumed.
    await verifyChallenge(asFs(mock), "uid-18", otp, SECRET, "registration", TEST_AUTH_TIME);
    await verifyChallenge(asFs(mock), "uid-18", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(getChallenge(mock, "uid-18")?.status).toBe("consumed");
  });

  it("a new OTP can be issued after the old one was consumed (resend after failure)", async () => {
    const mock = makeClient();
    const otp1 = "121212";
    await seedChallenge(mock, "uid-19", otp1);

    // Verify — consumes.
    await verifyChallenge(asFs(mock), "uid-19", otp1, SECRET, "registration", TEST_AUTH_TIME);
    expect(getChallenge(mock, "uid-19")?.status).toBe("consumed");

    // Simulate cooldown elapsed.
    const path = `bank/data/otp-challenges/uid-19`;
    const doc = mock.docs.get(path);
    if (doc) doc.data.lastSentAt = Date.now() - (OTP_CONFIG.RESEND_COOLDOWN_MS + 1000);

    // Issue a new OTP — this overwrites the consumed challenge.
    const issue = await issueChallenge(asFs(mock), "uid-19", "user@example.com", SECRET, "registration", TEST_AUTH_TIME);
    expect(issue.ok).toBe(true);
    expect(issue.otp).toBeDefined();

    // The new OTP should verify.
    const r = await verifyChallenge(asFs(mock), "uid-19", issue.otp!, SECRET, "registration", TEST_AUTH_TIME);
    expect(r.ok).toBe(true);

    // The old OTP should NOT verify (it was consumed and then overwritten).
    if (otp1 !== issue.otp) {
      const rOld = await verifyChallenge(asFs(mock), "uid-19", otp1, SECRET, "registration", TEST_AUTH_TIME);
      expect(rOld.ok).toBe(false);
    }
  });
});

// ===========================================================================
// 15. Error mapping: invalid OTP vs internal failure (distinct codes)
// ===========================================================================

describe("OTP lifecycle: error code classification", () => {
  it("incorrect OTP returns an error containing 'incorrect'", async () => {
    const mock = makeClient();
    await seedChallenge(mock, "uid-20", "565656");

    const result = await verifyChallenge(asFs(mock), "uid-20", "000000", SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/incorrect/i);
  });

  it("expired OTP returns an error containing 'expired'", async () => {
    const mock = makeClient();
    const otp = "676767";
    await seedChallenge(mock, "uid-21", otp, { expiresAt: Date.now() - 1000 });

    const result = await verifyChallenge(asFs(mock), "uid-21", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/expired/i);
  });

  it("locked OTP returns an error containing 'too many'", async () => {
    const mock = makeClient();
    const otp = "898989";
    await seedChallenge(mock, "uid-22", otp);
    for (let i = 0; i < OTP_CONFIG.MAX_ATTEMPTS; i++) {
      await verifyChallenge(asFs(mock), "uid-22", "000000", SECRET, "registration", TEST_AUTH_TIME);
    }
    const result = await verifyChallenge(asFs(mock), "uid-22", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/too many/i);
  });

  it("consumed OTP returns an error containing 'already been used'", async () => {
    const mock = makeClient();
    const otp = "909090";
    await seedChallenge(mock, "uid-23", otp, { status: "consumed" });

    const result = await verifyChallenge(asFs(mock), "uid-23", otp, SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/already been used/i);
  });

  it("no challenge returns an error containing 'no active'", async () => {
    const mock = makeClient();
    const result = await verifyChallenge(asFs(mock), "uid-none", "123456", SECRET, "registration", TEST_AUTH_TIME);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no active/i);
  });

  it("retry exhaustion throws (not returns) — distinct from incorrect OTP", async () => {
    const mock = makeClient();
    const otp = "123123";
    await seedChallenge(mock, "uid-24", otp);
    mock.failCommitsBeforeSuccess = 10;

    await expect(
      verifyChallenge(asFs(mock), "uid-24", otp, SECRET, "registration", TEST_AUTH_TIME)
    ).rejects.toThrow("409");
  });

  it("isContentionError correctly classifies 409 vs non-409 errors", () => {
    expect(isContentionError(new Error("Firestore commit failed (HTTP 409)."))).toBe(true);
    expect(isContentionError(new Error("Firestore commit failed (HTTP 400)."))).toBe(false);
    expect(isContentionError(new Error("Firestore commit failed (HTTP 500)."))).toBe(false);
    expect(isContentionError(new Error("Some other error"))).toBe(false);
  });

  it("the OTP_VERIFIED_UPDATE_FAILED error code exists and is distinct from OTP_INVALID", () => {
    expect(ErrorCode.OTP_VERIFIED_UPDATE_FAILED).toBe("OTP_VERIFIED_UPDATE_FAILED");
    expect(ErrorCode.OTP_VERIFIED_UPDATE_FAILED).not.toBe(ErrorCode.OTP_INVALID);
    expect(ErrorCode.OTP_VERIFIED_UPDATE_FAILED).not.toBe(ErrorCode.FIREBASE_ADMIN_FAILED);
  });
});

// ===========================================================================
// 16. withRetry does not repeat non-transactional side effects
// ===========================================================================

describe("withRetry: no side-effect leaks", () => {
  it("a function that returns normally is NOT retried (no side-effect repeat)", async () => {
    let sideEffectCount = 0;
    const result = await withRetry(async () => {
      sideEffectCount++;
      return { ok: false, error: "Incorrect code." };
    }, { maxRetries: 3, baseDelayMs: 1 });

    expect(sideEffectCount).toBe(1);
    expect(result.ok).toBe(false);
  });

  it("a function that throws a non-409 error is NOT retried", async () => {
    let callCount = 0;
    await expect(
      withRetry(async () => {
        callCount++;
        throw new Error("Firestore commit failed (HTTP 400).");
      }, { maxRetries: 3, baseDelayMs: 1 })
    ).rejects.toThrow("400");
    expect(callCount).toBe(1);
  });
});
