// ============================================================================
// Regression: Firestore structuredQuery operator translation
// ----------------------------------------------------------------------------
// BUG: queryByField() and runStructuredQuery() forwarded the JavaScript-style
// operator "==" directly into the Firestore REST structuredQuery
// where.fieldFilter.op field. Firestore REST expects the enum value "EQUAL",
// not "==". This caused:
//   400 "Invalid value at 'structured_query.where.field_filter.op'"
//   → 500 FIRESTORE_ERROR on GET /api/customer/accounts
//
// FIX: normalizeOperator() maps "==" → "EQUAL", "!=" → "NOT_EQUAL", etc.
// Firestore-native enums pass through unchanged so existing callers
// (transactions.ts uses "EQUAL", "GREATER_THAN_OR_EQUAL") keep working.
//
// The existing test 8 in otp-session-grant.test.ts ("customer A cannot retrieve
// customer B's accounts") exercises the full handleCustomerAccountsList route
// handler end-to-end. With the operator fix, it now works against real Firestore
// (previously it only worked because the in-memory mock didn't validate the op).
// ============================================================================

import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock google-auth so FirestoreClient doesn't call Google's OAuth.
vi.mock("../src/google-auth", () => ({
  getAccessToken: vi.fn(async () => "fake-access-token"),
  getFirebaseAccessToken: vi.fn(async () => "fake-firebase-token"),
  clearAuthCache: vi.fn(),
}));

import { FirestoreClient } from "../src/firestore-rest";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const PROJECT_ID = "test-project";
const CLIENT_EMAIL = "test@test-project.iam.gserviceaccount.com";
const PRIVATE_KEY = "fake-private-key";

// ---------------------------------------------------------------------------
// Capturing fetch mock — records the request body so tests can assert on the
// structuredQuery's fieldFilter.op value. Returns an empty runQuery result
// array (no matching docs) for :runQuery calls.
// ---------------------------------------------------------------------------
let capturedBodies: Array<{ url: string; method: string; body: string }> = [];

function capturingFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
  const method = (init?.method || "GET").toUpperCase();
  const body = typeof init?.body === "string" ? init.body : "";
  capturedBodies.push({ url, method, body });

  if (url.endsWith(":runQuery")) {
    return Promise.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
  }
  return Promise.resolve(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
}

describe("Firestore operator translation", () => {
  let fs: FirestoreClient;

  beforeEach(() => {
    capturedBodies = [];
    globalThis.fetch = capturingFetch as typeof fetch;
    fs = new FirestoreClient(PROJECT_ID, CLIENT_EMAIL, PRIVATE_KEY);
  });

  // =========================================================================
  // 1. queryByField translates "==" to "EQUAL" — the core bug fix
  // =========================================================================
  it("queryByField translates '==' to 'EQUAL' in the structuredQuery", async () => {
    await fs.queryByField("bank/data/accounts", "ownerUid", "==", "user-123");

    const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
    expect(queryBody).toBeDefined();

    const parsed = JSON.parse(queryBody!.body);
    expect(parsed.structuredQuery).toBeDefined();
    expect(parsed.structuredQuery.where).toBeDefined();
    expect(parsed.structuredQuery.where.fieldFilter).toBeDefined();
    // CRITICAL: the op must be "EQUAL", NOT "==".
    expect(parsed.structuredQuery.where.fieldFilter.op).toBe("EQUAL");
    expect(parsed.structuredQuery.where.fieldFilter.field.fieldPath).toBe("ownerUid");
  });

  // =========================================================================
  // 2. queryByField passes Firestore-native "EQUAL" through unchanged
  // =========================================================================
  it("queryByField passes Firestore-native 'EQUAL' through unchanged", async () => {
    await fs.queryByField("bank/data/accounts", "ownerUid", "EQUAL", "user-123");

    const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
    const parsed = JSON.parse(queryBody!.body);
    expect(parsed.structuredQuery.where.fieldFilter.op).toBe("EQUAL");
  });

  // =========================================================================
  // 3. All JavaScript-style operators are correctly translated
  // =========================================================================
  it("translates all JavaScript-style operators to Firestore enums", async () => {
    const cases: Array<{ js: string; firestore: string }> = [
      { js: "==", firestore: "EQUAL" },
      { js: "!=", firestore: "NOT_EQUAL" },
      { js: ">", firestore: "GREATER_THAN" },
      { js: ">=", firestore: "GREATER_THAN_OR_EQUAL" },
      { js: "<", firestore: "LESS_THAN" },
      { js: "<=", firestore: "LESS_THAN_OR_EQUAL" },
      { js: "array-contains", firestore: "ARRAY_CONTAINS" },
      { js: "array-contains-any", firestore: "ARRAY_CONTAINS_ANY" },
      { js: "in", firestore: "IN" },
      { js: "not-in", firestore: "NOT_IN" },
    ];

    for (const { js, firestore } of cases) {
      capturedBodies = [];
      await fs.queryByField("bank/data/test", "field", js, "value");
      const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
      const parsed = JSON.parse(queryBody!.body);
      expect(parsed.structuredQuery.where.fieldFilter.op).toBe(firestore);
    }
  });

  // =========================================================================
  // 4. Firestore-native enums pass through unchanged
  // =========================================================================
  it("passes Firestore-native enum operators through unchanged", async () => {
    const enums = [
      "EQUAL",
      "NOT_EQUAL",
      "GREATER_THAN",
      "GREATER_THAN_OR_EQUAL",
      "LESS_THAN",
      "LESS_THAN_OR_EQUAL",
      "ARRAY_CONTAINS",
      "ARRAY_CONTAINS_ANY",
      "IN",
      "NOT_IN",
    ];

    for (const op of enums) {
      capturedBodies = [];
      await fs.queryByField("bank/data/test", "field", op, "value");
      const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
      const parsed = JSON.parse(queryBody!.body);
      expect(parsed.structuredQuery.where.fieldFilter.op).toBe(op);
    }
  });

  // =========================================================================
  // 5. Unsupported operators throw (no silent pass-through)
  // =========================================================================
  it("throws on unsupported operators", async () => {
    await expect(fs.queryByField("bank/data/test", "field", "=~", "value")).rejects.toThrow(
      /Unsupported Firestore query operator/
    );
    await expect(fs.queryByField("bank/data/test", "field", "eq", "value")).rejects.toThrow(
      /Unsupported Firestore query operator/
    );
  });

  // =========================================================================
  // 6. runStructuredQuery translates "==" in single-filter queries
  // =========================================================================
  it("runStructuredQuery translates '==' in single-filter queries", async () => {
    await fs.runStructuredQuery("bank/data/accounts", {
      filters: [{ field: "ownerUid", op: "==", value: "user-123" }],
    });

    const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
    const parsed = JSON.parse(queryBody!.body);
    expect(parsed.structuredQuery.where.fieldFilter.op).toBe("EQUAL");
  });

  // =========================================================================
  // 7. runStructuredQuery translates operators in composite (multi-filter) queries
  // =========================================================================
  it("runStructuredQuery translates operators in composite queries", async () => {
    await fs.runStructuredQuery("bank/data/transactions", {
      filters: [
        { field: "type", op: "==", value: "transfer" },
        { field: "status", op: "!=", value: "failed" },
        { field: "createdAt", op: ">=", value: "2026-01-01T00:00:00.000Z" },
      ],
    });

    const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
    const parsed = JSON.parse(queryBody!.body);
    const filters = parsed.structuredQuery.where.compositeFilter.filters;
    expect(filters).toHaveLength(3);
    expect(filters[0].fieldFilter.op).toBe("EQUAL");
    expect(filters[1].fieldFilter.op).toBe("NOT_EQUAL");
    expect(filters[2].fieldFilter.op).toBe("GREATER_THAN_OR_EQUAL");
  });

  // =========================================================================
  // 8. runStructuredQuery passes Firestore-native enums through unchanged
  //    (existing transactions.ts callers use "EQUAL" and "GREATER_THAN_OR_EQUAL"
  //    — they must not break)
  // =========================================================================
  it("runStructuredQuery passes Firestore-native enums through unchanged", async () => {
    await fs.runStructuredQuery("bank/data/transactions", {
      filters: [
        { field: "reference", op: "EQUAL", value: "OSB-0000001" },
        { field: "createdAt", op: "GREATER_THAN_OR_EQUAL", value: "2026-01-01T00:00:00.000Z" },
      ],
    });

    const queryBody = capturedBodies.find((b) => b.url.endsWith(":runQuery"));
    const parsed = JSON.parse(queryBody!.body);
    const filters = parsed.structuredQuery.where.compositeFilter.filters;
    expect(filters[0].fieldFilter.op).toBe("EQUAL");
    expect(filters[1].fieldFilter.op).toBe("GREATER_THAN_OR_EQUAL");
  });
});
