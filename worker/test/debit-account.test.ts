// ============================================================================
// Tests: Admin Debit Account — Validation + Mocked Transaction Flow
// ============================================================================
// Tests cover:
//   - Successful debit (5 atomic writes, correct preconditions)
//   - Insufficient balance rejection
//   - Negative balance prevention
//   - Account validation (not found, mismatch, inactive, corrupted)
//   - Self-debit prevention
//   - Idempotency cache hit + payload mismatch (including reason mismatch)
//   - Reference lock (duplicate reference)
//   - Transaction conflict + retry
//   - Lost commit response recovery (no double debit)
//   - Atomicity (single commit with 5 writes)
//   - Audit log creation
// ============================================================================

import { describe, it, expect, vi } from "vitest";
import {
  executeDebitTransaction,
  debitValidationMessage,
  debitValidationStatus,
} from "../src/routes/debit-account";
import { ErrorCode } from "../src/types";
import type { VerifiedAdmin } from "../src/types";
import type { FirestoreClient } from "../src/firestore-rest";

// ---------------------------------------------------------------------------
// Mock data
// ---------------------------------------------------------------------------

const admin: VerifiedAdmin = {
  uid: "adm_001",
  email: "daniel.okoro@oceansky.bank",
  admin: true,
  role: "super_admin",
  department: "executive",
};

const validBody = {
  customerId: "usr_001",
  accountId: "acc_001",
  amount: 500,
  currency: "USD",
  reason: "Service fee adjustment for disputed transaction",
  reference: "DB-20261127-0001",
};

const idempotencyKey = "550e8400-e29b-41d4-a716-446655440000";

const mockAccount = {
  ownerUid: "usr_001",
  status: "active",
  currency: "USD",
  balance: 10000,
  availableBalance: 10000,
};

// ---------------------------------------------------------------------------
// Mock FirestoreClient factory
// ---------------------------------------------------------------------------

interface MockState {
  idempotencyDoc: Record<string, unknown> | null;
  accountDoc: Record<string, unknown> | null;
  accountUpdateTime: string | undefined;
  referenceLockDoc: Record<string, unknown> | null;
  commitCalled: boolean;
  commitWrites: Array<Record<string, unknown>>;
}

function createMockFirestore(state: MockState): FirestoreClient {
  const mock = {
    beginTransaction: vi.fn().mockResolvedValue("mock-transaction-id"),
    getDocInTransaction: vi.fn().mockImplementation(async (path: string) => {
      if (path.includes("idempotency_keys")) {
        return { data: state.idempotencyDoc, updateTime: undefined };
      }
      if (path.includes("accounts")) {
        return { data: state.accountDoc, updateTime: state.accountUpdateTime };
      }
      if (path.includes("reference_locks")) {
        return { data: state.referenceLockDoc, updateTime: undefined };
      }
      return { data: null };
    }),
    commit: vi.fn().mockImplementation(async (writes: Array<Record<string, unknown>>) => {
      state.commitCalled = true;
      state.commitWrites = writes;
    }),
    docPath: vi.fn().mockImplementation((p: string) => `projects/proj/databases/(default)/documents/${p}`),
  };
  return mock as unknown as FirestoreClient;
}

function createMockState(overrides: Partial<MockState> = {}): MockState {
  return {
    idempotencyDoc: null,
    accountDoc: { ...mockAccount },
    accountUpdateTime: "2026-01-01T00:00:00.000Z",
    referenceLockDoc: null,
    commitCalled: false,
    commitWrites: [],
    ...overrides,
  };
}

// ===========================================================================
// 1. Successful debit
// ===========================================================================

describe("executeDebitTransaction — successful debit", () => {
  it("commits 5 writes atomically (account, txn, audit, ref-lock, idempotency)", async () => {
    const state = createMockState();
    const firestore = createMockFirestore(state);

    const result = await executeDebitTransaction(firestore, admin, validBody, idempotencyKey);

    expect(result.transactionId).toBeTruthy();
    expect(result.reference).toBe(validBody.reference);
    expect(result.newBalance).toBe(9500); // 10000 - 500
    expect(result.newAvailableBalance).toBe(9500);

    expect(state.commitCalled).toBe(true);
    expect(state.commitWrites).toHaveLength(5);

    const accountWrite = state.commitWrites[0];
    expect(accountWrite.updateMask).toBeDefined();
    expect((accountWrite.updateMask as { fieldPaths: string[] }).fieldPaths).toEqual(["balance", "availableBalance"]);
    expect(accountWrite.currentDocument).toEqual({ updateTime: "2026-01-01T00:00:00.000Z" });

    expect(state.commitWrites[1].currentDocument).toEqual({ exists: false });
    expect(state.commitWrites[2].currentDocument).toEqual({ exists: false });
    expect(state.commitWrites[3].currentDocument).toEqual({ exists: false });
    expect(state.commitWrites[4].currentDocument).toEqual({ exists: false });
  });

  it("uses integer minor-unit arithmetic for the balance", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: 1000.50, availableBalance: 1000.50 },
    });
    const firestore = createMockFirestore(state);

    const result = await executeDebitTransaction(firestore, admin, {
      ...validBody,
      amount: 500.25,
    }, idempotencyKey);

    expect(result.newBalance).toBe(500.25);
    expect(result.newAvailableBalance).toBe(500.25);
  });

  it("debits the full balance (edge case: balance becomes zero)", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: 500, availableBalance: 500 },
    });
    const firestore = createMockFirestore(state);

    const result = await executeDebitTransaction(firestore, admin, {
      ...validBody,
      amount: 500,
    }, idempotencyKey);

    expect(result.newBalance).toBe(0);
    expect(result.newAvailableBalance).toBe(0);
    expect(state.commitCalled).toBe(true);
  });
});

// ===========================================================================
// 2. Insufficient balance
// ===========================================================================

describe("executeDebitTransaction — insufficient balance", () => {
  it("rejects when debit amount exceeds balance", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: 300, availableBalance: 300 },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, {
        ...validBody,
        amount: 500,
      }, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when debit amount exceeds available balance but not total balance", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: 1000, availableBalance: 300 },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, {
        ...validBody,
        amount: 500,
      }, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when balance is zero", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: 0, availableBalance: 0 },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);

    expect(state.commitCalled).toBe(false);
  });

  it("never allows the balance to go negative (integer check)", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: 0.01, availableBalance: 0.01 },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, {
        ...validBody,
        amount: 0.02,
      }, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);

    expect(state.commitCalled).toBe(false);
  });
});

// ===========================================================================
// 3. Account validation
// ===========================================================================

describe("executeDebitTransaction — account validation", () => {
  it("rejects when account does not exist", async () => {
    const state = createMockState({ accountDoc: null });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.ACCOUNT_NOT_FOUND);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when account owner does not match customer", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, ownerUid: "usr_999" },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.ACCOUNT_CUSTOMER_MISMATCH);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when account is frozen", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, status: "frozen" },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.ACCOUNT_NOT_ACTIVE);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when account currency does not match", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, currency: "EUR" },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.CURRENCY_MISMATCH);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when account balance is not a number (corrupted)", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: "corrupted" },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.ACCOUNT_CORRUPTED);

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when account balance is NaN", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, balance: NaN },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.ACCOUNT_CORRUPTED);

    expect(state.commitCalled).toBe(false);
  });
});

// ===========================================================================
// 4. Self-debit prevention
// ===========================================================================

describe("executeDebitTransaction — self-debit prevention", () => {
  it("rejects when admin tries to debit their own account", async () => {
    const state = createMockState({
      accountDoc: { ...mockAccount, ownerUid: admin.uid },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, {
        ...validBody,
        customerId: admin.uid,
      }, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.SELF_DEBIT_FORBIDDEN);

    expect(state.commitCalled).toBe(false);
  });
});

// ===========================================================================
// 5. Idempotency — cache hit, payload mismatch (including reason)
// ===========================================================================

describe("executeDebitTransaction — idempotency", () => {
  it("returns cached response when same key + identical payload (no double debit)", async () => {
    const cachedResponse = {
      ok: true,
      data: {
        transactionId: "txn_cached",
        newBalance: 9500,
        newAvailableBalance: 9500,
        debitedAt: "2026-11-27T10:00:00.000Z",
        reference: validBody.reference,
      },
    };

    const state = createMockState({
      idempotencyDoc: {
        request: {
          customerId: validBody.customerId,
          accountId: validBody.accountId,
          amount: validBody.amount,
          currency: validBody.currency,
          reason: validBody.reason,
          reference: validBody.reference,
        },
        response: cachedResponse,
      },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("IDEMPOTENCY_HIT:");

    // No commit — cached response returned without re-debiting.
    expect(state.commitCalled).toBe(false);
  });

  it("rejects when same key is reused with a different reason", async () => {
    const state = createMockState({
      idempotencyDoc: {
        request: {
          customerId: validBody.customerId,
          accountId: validBody.accountId,
          amount: validBody.amount,
          currency: validBody.currency,
          reason: "Different reason for this operation", // DIFFERENT
          reference: validBody.reference,
        },
        response: { ok: true, data: {} },
      },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("IDEMPOTENCY_MISMATCH");

    // No commit — mismatched payload must not debit.
    expect(state.commitCalled).toBe(false);
  });

  it("rejects when same key is reused with a different amount", async () => {
    const state = createMockState({
      idempotencyDoc: {
        request: {
          customerId: validBody.customerId,
          accountId: validBody.accountId,
          amount: 999, // DIFFERENT
          currency: validBody.currency,
          reason: validBody.reason,
          reference: validBody.reference,
        },
        response: { ok: true, data: {} },
      },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("IDEMPOTENCY_MISMATCH");

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when same key is reused with a different customer", async () => {
    const state = createMockState({
      idempotencyDoc: {
        request: {
          customerId: "usr_999", // DIFFERENT
          accountId: validBody.accountId,
          amount: validBody.amount,
          currency: validBody.currency,
          reason: validBody.reason,
          reference: validBody.reference,
        },
        response: { ok: true, data: {} },
      },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("IDEMPOTENCY_MISMATCH");

    expect(state.commitCalled).toBe(false);
  });

  it("rejects when same key is reused with a different reference", async () => {
    const state = createMockState({
      idempotencyDoc: {
        request: {
          customerId: validBody.customerId,
          accountId: validBody.accountId,
          amount: validBody.amount,
          currency: validBody.currency,
          reason: validBody.reason,
          reference: "DB-DIFFERENT-REF", // DIFFERENT
        },
        response: { ok: true, data: {} },
      },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("IDEMPOTENCY_MISMATCH");

    expect(state.commitCalled).toBe(false);
  });
});

// ===========================================================================
// 6. Reference lock (duplicate reference)
// ===========================================================================

describe("executeDebitTransaction — reference lock", () => {
  it("rejects when reference lock already exists", async () => {
    const state = createMockState({
      referenceLockDoc: { reference: validBody.reference, transactionId: "txn_old" },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("VALIDATION:" + ErrorCode.DUPLICATE_REFERENCE);

    expect(state.commitCalled).toBe(false);
  });
});

// ===========================================================================
// 7. Transaction conflict + retry
// ===========================================================================

describe("executeDebitTransaction — transaction conflict", () => {
  it("propagates ABORTED errors for retry handling", async () => {
    const state = createMockState();
    const firestore = createMockFirestore(state);

    (firestore as unknown as { commit: { mockImplementation: (fn: () => Promise<void>) => void } })
      .commit.mockImplementation(async () => {
        throw new Error("Firestore commit failed (409): ABORTED");
      });

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow("ABORTED");
  });
});

// ===========================================================================
// 8. Lost commit response recovery — retry does not debit twice
// ===========================================================================

describe("executeDebitTransaction — lost commit response recovery", () => {
  it("on retry after lost response, returns cached response without debiting again", async () => {
    // Scenario: the first commit succeeded (creating the idempotency doc),
    // but the HTTP response was lost (network error). The client retries
    // with the same key. The transaction reads the idempotency doc (which
    // now exists from the successful commit), finds the payload matches,
    // and returns the cached response — no new debit is applied.
    const cachedResponse = {
      ok: true,
      data: {
        transactionId: "txn_original",
        newBalance: 9500,
        newAvailableBalance: 9500,
        debitedAt: "2026-11-27T10:00:00.000Z",
        reference: validBody.reference,
      },
    };

    const state = createMockState({
      idempotencyDoc: {
        request: {
          customerId: validBody.customerId,
          accountId: validBody.accountId,
          amount: validBody.amount,
          currency: validBody.currency,
          reason: validBody.reason,
          reference: validBody.reference,
        },
        response: cachedResponse,
      },
    });
    const firestore = createMockFirestore(state);

    await expect(
      executeDebitTransaction(firestore, admin, validBody, idempotencyKey)
    ).rejects.toThrow(/IDEMPOTENCY_HIT:/);

    // No commit — the cached response is returned without re-debiting.
    expect(state.commitCalled).toBe(false);
  });
});

// ===========================================================================
// 9. Atomicity
// ===========================================================================

describe("executeDebitTransaction — atomicity", () => {
  it("all 5 writes are in a single commit call", async () => {
    const state = createMockState();
    const firestore = createMockFirestore(state);

    await executeDebitTransaction(firestore, admin, validBody, idempotencyKey);

    expect(state.commitCalled).toBe(true);
    expect(state.commitWrites).toHaveLength(5);
  });

  it("the account update uses the updateTime precondition from the read", async () => {
    const state = createMockState({
      accountUpdateTime: "2026-11-27T12:00:00.000Z",
    });
    const firestore = createMockFirestore(state);

    await executeDebitTransaction(firestore, admin, validBody, idempotencyKey);

    const accountWrite = state.commitWrites[0];
    expect(accountWrite.currentDocument).toEqual({
      updateTime: "2026-11-27T12:00:00.000Z",
    });
  });

  it("the reference lock and idempotency writes use exists:false precondition", async () => {
    const state = createMockState();
    const firestore = createMockFirestore(state);

    await executeDebitTransaction(firestore, admin, validBody, idempotencyKey);

    expect(state.commitWrites[3].currentDocument).toEqual({ exists: false });
    expect(state.commitWrites[4].currentDocument).toEqual({ exists: false });
  });
});

// ===========================================================================
// 10. Audit log creation
// ===========================================================================

describe("executeDebitTransaction — audit log", () => {
  it("creates an audit log entry identifying admin, customer, account, amount", async () => {
    const state = createMockState();
    const firestore = createMockFirestore(state);

    await executeDebitTransaction(firestore, admin, validBody, idempotencyKey);

    const auditWrite = state.commitWrites[2];
    const fields = (auditWrite.update as { fields: Record<string, unknown> }).fields;
    const actionValue = (fields.action as { stringValue: string }).stringValue;
    expect(actionValue).toBe("Debited customer account");

    const metadataMap = (fields.metadata as { mapValue: { fields: Record<string, unknown> } }).mapValue.fields;
    expect(metadataMap.customerId).toBeDefined();
    expect(metadataMap.accountId).toBeDefined();
    expect(metadataMap.amount).toBeDefined();
    expect(metadataMap.currency).toBeDefined();
    expect(metadataMap.reason).toBeDefined();
    expect(metadataMap.reference).toBeDefined();
    expect(metadataMap.transactionId).toBeDefined();
    expect(metadataMap.previousBalance).toBeDefined();
    expect(metadataMap.newBalance).toBeDefined();
  });
});

// ===========================================================================
// 11. Validation helpers
// ===========================================================================

describe("debitValidationMessage + debitValidationStatus", () => {
  it("returns correct message for INSUFFICIENT_BALANCE", () => {
    expect(debitValidationMessage(ErrorCode.INSUFFICIENT_BALANCE)).toBe(
      "Insufficient account balance for this debit."
    );
    expect(debitValidationStatus(ErrorCode.INSUFFICIENT_BALANCE)).toBe(422);
  });

  it("returns correct message for SELF_DEBIT_FORBIDDEN", () => {
    expect(debitValidationMessage(ErrorCode.SELF_DEBIT_FORBIDDEN)).toBe(
      "Administrators cannot debit their own accounts."
    );
    expect(debitValidationStatus(ErrorCode.SELF_DEBIT_FORBIDDEN)).toBe(403);
  });

  it("returns correct message for ACCOUNT_NOT_FOUND", () => {
    expect(debitValidationMessage(ErrorCode.ACCOUNT_NOT_FOUND)).toBe("Account not found.");
    expect(debitValidationStatus(ErrorCode.ACCOUNT_NOT_FOUND)).toBe(404);
  });

  it("returns correct message for DUPLICATE_REFERENCE", () => {
    expect(debitValidationMessage(ErrorCode.DUPLICATE_REFERENCE)).toBe(
      "A transaction with this reference already exists."
    );
    expect(debitValidationStatus(ErrorCode.DUPLICATE_REFERENCE)).toBe(409);
  });

  it("returns a default for unknown codes", () => {
    expect(debitValidationMessage("UNKNOWN")).toBe("Validation failed.");
    expect(debitValidationStatus("UNKNOWN")).toBe(422);
  });
});

// ===========================================================================
// 12. Handler auth gating
// ===========================================================================

describe("handleDebitAccount — auth gating", () => {
  it("returns 401 AUTH_NO_TOKEN when no Authorization header is present", async () => {
    const { handleDebitAccount } = await import("../src/routes/debit-account");

    const request = new Request("https://worker.example.com/api/admin/debit-account", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validBody),
    });

    const mockEnv = {
      ALLOWED_ORIGIN: "https://oceansky.vercel.app",
      FIREBASE_PROJECT_ID: "test-project",
      APP_URL: "https://oceansky.vercel.app",
      RESEND_FROM_EMAIL: "onboarding@resend.dev",
      FIREBASE_CLIENT_EMAIL: "test@test.iam.gserviceaccount.com",
      FIREBASE_PRIVATE_KEY: "mock-key",
      RESEND_API_KEY: "mock-resend-key",
      OTP_HASH_SECRET: "mock-otp-secret",
    };

    const response = await handleDebitAccount(request, mockEnv);
    expect(response.status).toBe(401);

    const body = await response.json() as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe(ErrorCode.AUTH_NO_TOKEN);
  });
});
