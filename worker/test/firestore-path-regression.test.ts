// ============================================================================
// Regression Tests: Firestore Document Path Construction
// ----------------------------------------------------------------------------
// Regression for the production crash:
//   Firestore batchGet failed (400):
//   Document name "https://firestore.googleapis.com/v1/projects/.../documents/
//   bank/data/auth-rate-limits/otp%3Auid:..." lacks "projects" at index 0.
//
// Root cause:
//   1. FirestoreClient.docPath() and getDocInTransaction() constructed
//      document names as FULL URLs (https://...) instead of Firestore
//      resource names (projects/...). The batchGet `documents` field
//      requires resource names starting with "projects/".
//   2. rate-limit.ts used encodeURIComponent(key) which URL-encoded the
//      document ID (otp:uid:... → otp%3Auid%3A...). Document IDs in
//      resource names are raw values, not URL-encoded.
//
// These tests verify the fix by inspecting the actual document names passed
// to the Firestore REST API via a mock fetch.
// ============================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the Google auth module so FirestoreClient.authHeaders() returns a
// dummy token without trying to import a real PKCS8 key or calling the OAuth
// endpoint. This isolates the test to the Firestore REST path construction.
vi.mock("../src/google-auth", () => ({
  getAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  getFirebaseAccessToken: vi.fn().mockResolvedValue("mock-oauth-token"),
  clearAuthCache: vi.fn(),
}));

import { FirestoreClient } from "../src/firestore-rest";

const TEST_AUTH_TIME = Math.floor(Date.now() / 1000);
// ---------------------------------------------------------------------------
// Mock fetch — captures the request URL and body so tests can assert on the
// exact document names sent to Firestore.
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string;
  method: string;
  body: string;
}

let captured: CapturedRequest[] = [];

beforeEach(() => {
  captured = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      captured.push({
        url,
        method: init?.method || "GET",
        body: typeof init?.body === "string" ? init.body : "",
      });

      // Return a minimal valid response for each Firestore operation.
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
          json: async () => [{ missing: "projects/test/databases/(default)/documents/bank/data/test/nonexistent" }],
          text: async () => "",
        } as Response;
      }
      if (urlStr.includes(":commit")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => "",
        } as Response;
      }
      // getDoc-style GET
      return {
        ok: true,
        status: 200,
        json: async () => ({ name: "projects/test/databases/(default)/documents/bank/data/test/doc", fields: {} }),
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
// 1. docPath — must return a resource name, NOT a full URL
// ===========================================================================

describe("FirestoreClient.docPath — resource name format", () => {
  it("returns a resource name starting with 'projects/', not a full URL", () => {
    const fs = makeClient();
    const name = fs.docPath("bank/data/accounts/acc-001");
    expect(name.startsWith("projects/")).toBe(true);
    expect(name.startsWith("http")).toBe(false);
  });

  it("includes the project ID, database, and documents prefix", () => {
    const fs = makeClient();
    const name = fs.docPath("bank/data/accounts/acc-001");
    expect(name).toBe("projects/test-project/databases/(default)/documents/bank/data/accounts/acc-001");
  });

  it("does NOT contain the Firestore REST base URL prefix", () => {
    const fs = makeClient();
    const name = fs.docPath("bank/data/otp-challenges/uid-123");
    expect(name).not.toContain("https://");
    expect(name).not.toContain("firestore.googleapis.com");
  });

  it("preserves colons in document IDs (rate-limit keys)", () => {
    const fs = makeClient();
    const name = fs.docPath("bank/data/auth-rate-limits/otp:uid:abc123");
    expect(name).toContain("otp:uid:abc123");
    expect(name).not.toContain("otp%3Auid");
  });
});

// ===========================================================================
// 2. getDocInTransaction — the documents[] array must use resource names
// ===========================================================================

describe("FirestoreClient.getDocInTransaction — batchGet document names", () => {
  it("passes resource names (not full URLs) in the batchGet documents array", async () => {
    const fs = makeClient();
    await fs.beginTransaction();
    await fs.getDocInTransaction("bank/data/accounts/acc-001", "mock-tx-id");

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    expect(batchGetRequest).toBeDefined();

    const body = JSON.parse(batchGetRequest!.body);
    expect(body.documents).toBeDefined();
    expect(Array.isArray(body.documents)).toBe(true);
    expect(body.documents.length).toBe(1);

    const docName = body.documents[0];
    expect(docName.startsWith("projects/")).toBe(true);
    expect(docName.startsWith("http")).toBe(false);
  });

  it("constructs the correct resource name for a nested collection path", async () => {
    const fs = makeClient();
    await fs.beginTransaction();
    await fs.getDocInTransaction("bank/data/otp-challenges/uid-123", "mock-tx-id");

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    const body = JSON.parse(batchGetRequest!.body);
    expect(body.documents[0]).toBe(
      "projects/test-project/databases/(default)/documents/bank/data/otp-challenges/uid-123"
    );
  });

  it("does NOT URL-encode colons in the document name for rate-limit keys", async () => {
    const fs = makeClient();
    await fs.beginTransaction();
    // This is the exact path that caused the production crash.
    await fs.getDocInTransaction("bank/data/auth-rate-limits/otp:uid:abc123", "mock-tx-id");

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    // The document name must contain raw colons, NOT %3A.
    expect(docName).toContain("otp:uid:abc123");
    expect(docName).not.toContain("otp%3Auid");
    expect(docName).not.toContain("%3A");
  });

  it("uses the correct resource name format (regression for 'lacks projects at index 0')", async () => {
    const fs = makeClient();
    await fs.beginTransaction();
    await fs.getDocInTransaction("bank/data/auth-rate-limits/reset:ip:deadbeef", "mock-tx-id");

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    // The exact error was: Document name "https://..." lacks "projects" at index 0.
    // The fix: the name must start with "projects/".
    expect(docName.indexOf("projects/")).toBe(0);
    expect(docName.startsWith("https://")).toBe(false);
  });
});

// ===========================================================================
// 3. commit — the update.name field must use resource names
// ===========================================================================

describe("FirestoreClient.commit — write update.name format", () => {
  it("uses resource names (not full URLs) for update.name in commit writes", async () => {
    const fs = makeClient();
    const tx = await fs.beginTransaction();
    const writes = [
      {
        update: {
          name: fs.docPath("bank/data/accounts/acc-001"),
          fields: { balance: { integerValue: "100" } },
        },
      },
    ];
    await fs.commit(writes, tx);

    const commitRequest = captured.find((r) => r.url.includes(":commit"));
    expect(commitRequest).toBeDefined();

    const body = JSON.parse(commitRequest!.body);
    expect(body.writes).toBeDefined();
    expect(body.writes[0].update.name.startsWith("projects/")).toBe(true);
    expect(body.writes[0].update.name.startsWith("http")).toBe(false);
  });
});

// ===========================================================================
// 4. rate-limit path construction — no encodeURIComponent on the key
// ===========================================================================

describe("rate-limit path construction", () => {
  it("does not URL-encode the rate-limit key in the document path", async () => {
    // Import the module under test.
    const { consumeRateLimit, otpAccountKey, DEFAULT_LIMITS } = await import("../src/otp/rate-limit");
    const fs = makeClient();

    const key = otpAccountKey("uid-abc-123"); // "otp:uid:uid-abc-123"
    expect(key).toContain(":"); // sanity — the key has colons

    await consumeRateLimit(fs, key, DEFAULT_LIMITS.otpPerAccount);

    // Find the batchGet request and verify the document name has raw colons.
    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    expect(batchGetRequest).toBeDefined();
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    expect(docName).toContain("otp:uid:uid-abc-123");
    expect(docName).not.toContain("%3A");
    expect(docName.startsWith("projects/")).toBe(true);
  });

  it("does not URL-encode the IP-based rate-limit key", async () => {
    const { consumeRateLimit, otpIpKey, DEFAULT_LIMITS } = await import("../src/otp/rate-limit");
    const fs = makeClient();

    const key = otpIpKey("abcdef1234567890"); // "otp:ip:abcdef..."
    await consumeRateLimit(fs, key, DEFAULT_LIMITS.otpPerIp);

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    expect(docName).toContain("otp:ip:abcdef1234567890");
    expect(docName).not.toContain("%3A");
  });

  it("does not URL-encode the reset rate-limit key", async () => {
    const { consumeRateLimit, resetIpKey, DEFAULT_LIMITS } = await import("../src/otp/rate-limit");
    const fs = makeClient();

    const key = resetIpKey("abcdef1234567890"); // "reset:ip:abcdef..."
    await consumeRateLimit(fs, key, DEFAULT_LIMITS.resetPerIp);

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    expect(docName).toContain("reset:ip:abcdef1234567890");
    expect(docName).not.toContain("%3A");
  });
});

// ===========================================================================
// 5. challenge-store path construction — UIDs are alphanumeric (safe)
// ===========================================================================

describe("challenge-store path construction", () => {
  it("constructs a correct resource name for OTP challenge documents", async () => {
    const { issueChallenge } = await import("../src/otp/challenge-store");
    const fs = makeClient();

    // issueChallenge will call beginTransaction + getDocInTransaction + commit.
    // The getDocInTransaction call must use a resource name.
    try {
      await issueChallenge(fs, "uid-alphanumeric-123", "user@example.com", "test-secret-32-chars-min!!", "registration", TEST_AUTH_TIME);
    } catch {
      // May throw due to mock — we only care about the captured requests.
    }

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    expect(batchGetRequest).toBeDefined();
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    expect(docName.startsWith("projects/")).toBe(true);
    expect(docName).toContain("bank/data/otp-challenges/uid-alphanumeric-123");
    expect(docName).not.toContain("https://");
  });
});

// ===========================================================================
// 6. Full integration — the exact production crash scenario
// ===========================================================================

describe("production crash regression: POST /api/auth/send-verification-otp", () => {
  it("the rate-limit batchGet document name is a valid resource name (not a URL)", async () => {
    // This replicates the exact path that caused the production 400 error.
    const { consumeRateLimit, otpAccountKey, DEFAULT_LIMITS } = await import("../src/otp/rate-limit");
    const fs = makeClient();

    const uid = "firebase-uid-from-token";
    const key = otpAccountKey(uid); // "otp:uid:firebase-uid-from-token"
    await consumeRateLimit(fs, key, DEFAULT_LIMITS.otpPerAccount);

    const batchGetRequest = captured.find((r) => r.url.includes(":batchGet"));
    const body = JSON.parse(batchGetRequest!.body);
    const docName = body.documents[0];

    // The production error was:
    //   Document name "https://firestore.googleapis.com/v1/projects/.../documents/
    //   bank/data/auth-rate-limits/otp%3Auid:..." lacks "projects" at index 0.
    //
    // The fix ensures:
    //   1. The name starts with "projects/" (not "https://")
    //   2. The key is NOT URL-encoded (no %3A)
    expect(docName.startsWith("projects/")).toBe(true);
    expect(docName.startsWith("https://")).toBe(false);
    expect(docName).not.toContain("%3A");
    expect(docName).toBe(
      "projects/test-project/databases/(default)/documents/bank/data/auth-rate-limits/otp:uid:firebase-uid-from-token"
    );
  });
});
