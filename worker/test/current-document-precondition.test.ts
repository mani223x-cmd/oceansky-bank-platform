// ============================================================================
// Regression Tests: Firestore Commit Write Precondition (currentDocument)
// ----------------------------------------------------------------------------
// Regression for the production crash:
//   Firestore commit failed (400):
//   "Unknown name \"currentUpdate\" at 'writes[0]': Cannot find field."
//
// Root cause:
//   challenge-store.ts used `write.currentUpdate = { name, updateTime }` but
//   the Firestore REST API Write object field is `currentDocument` (a
//   Precondition), and the Precondition object contains only { updateTime } —
//   no `name` field. The document name is already in `update.name`.
//
// These tests verify that every write object produced by the OTP challenge
// store uses `currentDocument` (not `currentUpdate`) and that the
// Precondition contains only { updateTime } (no `name`).
// ============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock google-auth so FirestoreClient can be constructed without a real key.
vi.mock("../src/google-auth", () => ({
  getAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  getFirebaseAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  clearAuthCache: vi.fn(),
}));

import { FirestoreClient } from "../src/firestore-rest";
import { issueChallenge as issueChallengeImpl, verifyChallenge as verifyChallengeImpl } from "../src/otp/challenge-store";

// ---------------------------------------------------------------------------
// Mock fetch — captures commit payloads so tests can inspect the write objects.
// ---------------------------------------------------------------------------

interface CapturedCommit {
  url: string;
  body: string;
  parsed: { writes?: Array<Record<string, unknown>>; transaction?: string };
}

let capturedCommits: CapturedCommit[] = [];
let batchGetResponses: Array<{ found?: unknown; missing?: string }> = [];

beforeEach(() => {
  capturedCommits = [];
  batchGetResponses = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const urlStr = String(url);

      if (urlStr.includes(":beginTransaction")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ transaction: "mock-tx-id" }),
          text: async () => "",
        } as Response;
      }

      if (urlStr.includes(":batchGet")) {
        return {
          ok: true,
          status: 200,
          json: async () => batchGetResponses,
          text: async () => "",
        } as Response;
      }

      if (urlStr.includes(":commit")) {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        const parsed = JSON.parse(bodyStr);
        capturedCommits.push({ url: urlStr, body: bodyStr, parsed });
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => "",
        } as Response;
      }

      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "",
      } as Response;
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeClient(): FirestoreClient {
  return new FirestoreClient("test-project", "test@test.iam", "mock-key");
}

// ===========================================================================
// 1. The write object NEVER contains "currentUpdate" (the invalid field)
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

describe("commit write objects — never use currentUpdate", () => {
  it("issueChallenge: no write contains currentUpdate", async () => {
    const fs = makeClient();
    batchGetResponses = [{ missing: "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/test-uid" }];

    try {
      await issueChallenge(fs, "test-uid", "user@example.com", "test-secret-32-chars-min!!");
    } catch {
      // May throw if mock responses are incomplete — we only check writes.
    }

    for (const commit of capturedCommits) {
      const writes = commit.parsed.writes || [];
      for (const write of writes) {
        expect(write).not.toHaveProperty("currentUpdate");
      }
    }
  });

  it("verifyChallenge (wrong code): no write contains currentUpdate", async () => {
    const fs = makeClient();
    // Seed an existing challenge with a known hash.
    const { hashOtp } = await import("../src/otp/otp");
    const otp = "123456";
    const otpHash = await hashOtp(otp, "test-secret-32-chars-min!!");
    batchGetResponses = [
      {
        found: {
          name: "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/test-uid",
          updateTime: "2024-01-01T00:00:00.000Z",
          fields: {
            uid: { stringValue: "test-uid" },
            emailNormalized: { stringValue: "user@example.com" },
            otpHash: { stringValue: otpHash },
            createdAt: { integerValue: "1700000000000" },
            expiresAt: { integerValue: String(Date.now() + 300000) },
            lastSentAt: { integerValue: "1700000000000" },
            attempts: { integerValue: "0" },
            status: { stringValue: "active" },
          },
        },
      },
    ];

    try {
      await verifyChallenge(fs, "test-uid", "999999", "test-secret-32-chars-min!!");
    } catch {
      // Non-fatal — we only inspect the captured commits.
    }

    for (const commit of capturedCommits) {
      const writes = commit.parsed.writes || [];
      for (const write of writes) {
        expect(write).not.toHaveProperty("currentUpdate");
      }
    }
  });
});

// ===========================================================================
// 2. The write object uses "currentDocument" (the correct field) with { updateTime }
// ===========================================================================

describe("commit write objects — use currentDocument with { updateTime }", () => {
  it("verifyChallenge (wrong code): precondition uses currentDocument.updateTime", async () => {
    const fs = makeClient();
    const { hashOtp } = await import("../src/otp/otp");
    const otpHash = await hashOtp("123456", "test-secret-32-chars-min!!");
    const updateTime = "2024-01-01T00:00:00.000Z";
    batchGetResponses = [
      {
        found: {
          name: "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/test-uid",
          updateTime,
          fields: {
            uid: { stringValue: "test-uid" },
            emailNormalized: { stringValue: "user@example.com" },
            otpHash: { stringValue: otpHash },
            createdAt: { integerValue: "1700000000000" },
            expiresAt: { integerValue: String(Date.now() + 300000) },
            lastSentAt: { integerValue: "1700000000000" },
            attempts: { integerValue: "0" },
            status: { stringValue: "active" },
          },
        },
      },
    ];

    try {
      await verifyChallenge(fs, "test-uid", "999999", "test-secret-32-chars-min!!");
    } catch {
      // Non-fatal.
    }

    // Find the commit that has a precondition (currentDocument).
    const commitsWithPrecondition = capturedCommits.filter(
      (c) => (c.parsed.writes || []).some((w) => w.currentDocument)
    );
    expect(commitsWithPrecondition.length).toBeGreaterThan(0);

    for (const commit of commitsWithPrecondition) {
      for (const write of commit.parsed.writes || []) {
        if (write.currentDocument) {
          const cd = write.currentDocument as { updateTime?: string; name?: string };
          // currentDocument must be { updateTime } — no name field.
          expect(cd).toHaveProperty("updateTime");
          expect(cd).not.toHaveProperty("name");
          expect(typeof cd.updateTime).toBe("string");
        }
      }
    }
  });
});

// ===========================================================================
// 3. The write object has the correct structure overall
// ===========================================================================

describe("commit write object structure", () => {
  it("each write has update.name (resource name) and update.fields", async () => {
    const fs = makeClient();
    batchGetResponses = [{ missing: "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/test-uid" }];

    try {
      await issueChallenge(fs, "test-uid", "user@example.com", "test-secret-32-chars-min!!");
    } catch {
      // Non-fatal.
    }

    for (const commit of capturedCommits) {
      for (const write of commit.parsed.writes || []) {
        const update = write.update as { name?: string; fields?: Record<string, unknown> };
        expect(update).toBeDefined();
        expect(update.name).toBeDefined();
        expect(typeof update.name).toBe("string");
        expect(update.name!.startsWith("projects/")).toBe(true);
        expect(update.fields).toBeDefined();
        expect(typeof update.fields).toBe("object");
      }
    }
  });
});

// ===========================================================================
// 4. Regression: the exact production error scenario
// ===========================================================================

describe("production regression: currentUpdate field rejection", () => {
  it("the commit JSON payload does NOT contain the string 'currentUpdate' anywhere", async () => {
    const fs = makeClient();
    const { hashOtp } = await import("../src/otp/otp");
    const otpHash = await hashOtp("123456", "test-secret-32-chars-min!!");
    batchGetResponses = [
      {
        found: {
          name: "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/test-uid",
          updateTime: "2024-01-01T00:00:00.000Z",
          fields: {
            uid: { stringValue: "test-uid" },
            emailNormalized: { stringValue: "user@example.com" },
            otpHash: { stringValue: otpHash },
            createdAt: { integerValue: "1700000000000" },
            expiresAt: { integerValue: String(Date.now() + 300000) },
            lastSentAt: { integerValue: "1700000000000" },
            attempts: { integerValue: "0" },
            status: { stringValue: "active" },
          },
        },
      },
    ];

    try {
      await verifyChallenge(fs, "test-uid", "999999", "test-secret-32-chars-min!!");
    } catch {
      // Non-fatal.
    }

    // The raw JSON body of every commit must NOT contain "currentUpdate".
    for (const commit of capturedCommits) {
      expect(commit.body).not.toContain("currentUpdate");
    }
  });

  it("the commit JSON payload DOES contain 'currentDocument' when updateTime is present", async () => {
    const fs = makeClient();
    const { hashOtp } = await import("../src/otp/otp");
    const otpHash = await hashOtp("123456", "test-secret-32-chars-min!!");
    batchGetResponses = [
      {
        found: {
          name: "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/test-uid",
          updateTime: "2024-01-01T00:00:00.000Z",
          fields: {
            uid: { stringValue: "test-uid" },
            emailNormalized: { stringValue: "user@example.com" },
            otpHash: { stringValue: otpHash },
            createdAt: { integerValue: "1700000000000" },
            expiresAt: { integerValue: String(Date.now() + 300000) },
            lastSentAt: { integerValue: "1700000000000" },
            attempts: { integerValue: "0" },
            status: { stringValue: "active" },
          },
        },
      },
    ];

    try {
      await verifyChallenge(fs, "test-uid", "999999", "test-secret-32-chars-min!!");
    } catch {
      // Non-fatal.
    }

    // At least one commit must contain "currentDocument" in the raw body.
    const hasCurrentDocument = capturedCommits.some((c) => c.body.includes("currentDocument"));
    expect(hasCurrentDocument).toBe(true);
  });
});

// ===========================================================================
// 5. credit-account / debit-account also use currentDocument (not currentUpdate)
//    — confirms consistency across the codebase.
// ===========================================================================

describe("codebase consistency: no currentUpdate anywhere in worker source", () => {
  it("grep confirms no source file in src/ uses currentUpdate as a property assignment", async () => {
    const { readFileSync } = await import("node:fs");
    const { readdirSync } = await import("node:fs");
    const { join } = await import("node:path");

    function walk(dir: string): string[] {
      const entries = readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory() && entry.name !== "node_modules") {
          files.push(...walk(full));
        } else if (entry.name.endsWith(".ts")) {
          files.push(full);
        }
      }
      return files;
    }

    // Only scan src/ (production source). We check for the property ASSIGNMENT
    // pattern (.currentUpdate = or "currentUpdate":), NOT bare mentions in
    // comments (the fix includes explanatory comments that reference the old
    // field name to document why it was changed).
    const assignmentPattern = /\.currentUpdate\s*=|["']currentUpdate["']\s*:/;
    const srcFiles = walk("src");
    for (const file of srcFiles) {
      const content = readFileSync(file, "utf-8");
      // Strip comments before checking — only flag actual code usage.
      const stripped = content.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(stripped).not.toMatch(assignmentPattern);
    }
  });
});
