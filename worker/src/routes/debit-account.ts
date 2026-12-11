// ============================================================================
// Route: POST /api/admin/debit-account
// ----------------------------------------------------------------------------
// Debits a customer's account with a specified amount via an atomic Firestore
// transaction. This is an INTERNAL SIMULATED LEDGER operation — no real money
// is moved.
//
// This mirrors the CP-12 credit-account implementation with these differences:
//   - Subtracts the amount from the balance (instead of adding)
//   - Validates sufficient balance before debiting
//   - Never allows the balance to go negative
//   - Transaction type: "debit", direction: "out", category: "admin_debit"
//
// ATOMIC COMMIT (5 writes in a single transaction):
//   a. Update account balance (updateMask + updateTime precondition)
//   b. Create transaction record (exists:false)
//   c. Create audit log (exists:false)
//   d. Create reference lock (exists:false) — SHA-256(reference) as doc ID
//   e. Create idempotency key (exists:false) — stores request payload + response
//
// SECURITY: Same as credit-account — Firebase ID token verified
// cryptographically, admin claim checked from verified token, self-debit
// forbidden, idempotency + reference uniqueness enforced atomically.
// ============================================================================

import type { Env, VerifiedAdmin } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { FirestoreClient, toFirestoreValue } from "../firestore-rest";
import {
  verifyAdmin,
  validateCreditRequest,
  validateIdempotencyKey,
  toMinorUnits,
  fromMinorUnits,
  sha256Hex,
} from "./credit-account";

// ---------------------------------------------------------------------------
// Helper: converts a JS object to the flat Firestore fields format.
// (Same as in credit-account.ts — duplicated to avoid modifying that file.)
// ---------------------------------------------------------------------------
function toFirestoreFields(data: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface DebitAccountRequest {
  customerId: string;
  accountId: string;
  amount: number;
  currency: string;
  reason: string;
  reference: string;
}

interface DebitAccountResponse {
  transactionId: string;
  newBalance: number;
  newAvailableBalance: number;
  debitedAt: string;
  reference: string;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export async function handleDebitAccount(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify admin authorization.
  const authResult = await verifyAdmin(request, env);
  if ("response" in authResult) return authResult.response;
  const { admin } = authResult;

  // 2. Validate idempotency key (strict UUID format).
  const rawIdempotencyKey = request.headers.get("X-Idempotency-Key");
  if (!rawIdempotencyKey) {
    return fail(
      "Idempotency key required.",
      ErrorCode.NO_IDEMPOTENCY_KEY,
      400,
      env.ALLOWED_ORIGIN
    );
  }
  if (!validateIdempotencyKey(rawIdempotencyKey)) {
    return fail(
      "Invalid idempotency key format. A valid UUID v4 is required.",
      ErrorCode.INVALID_IDEMPOTENCY_KEY,
      400,
      env.ALLOWED_ORIGIN
    );
  }
  const idempotencyKey = rawIdempotencyKey;

  // 3. Parse the request body safely.
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return fail(
      "Invalid or missing JSON body.",
      ErrorCode.INVALID_BODY,
      400,
      env.ALLOWED_ORIGIN
    );
  }

  // 4. Validate the request (same field constraints as credit — the
  // validateCreditRequest function is operation-agnostic).
  const validationError = validateCreditRequest(rawBody);
  if (validationError) {
    return fail(
      debitValidationMessage(validationError),
      validationError,
      debitValidationStatus(validationError),
      env.ALLOWED_ORIGIN
    );
  }
  const body = rawBody as DebitAccountRequest;

  // 5. Initialize the Firestore client.
  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 6. Execute the atomic debit transaction (with one retry on conflict).
  try {
    const result = await executeDebitTransaction(firestore, admin, body, idempotencyKey);

    // 7. Send a transaction notification to the customer (non-fatal).
    //    This runs AFTER the transaction is committed — the notification
    //    never blocks or reverses the debit. Email is sent if the customer
    //    has email notifications enabled.
    try {
      const { notifyTransaction } = await import("../notifications/engine");
      const customerDoc = await firestore.getDoc(`bank/data/customers/${body.customerId}`);
      const customerEmail = customerDoc?.email as string | undefined;
      const accountDoc = await firestore.getDoc(`bank/data/accounts/${body.accountId}`);
      const accountNumber = accountDoc?.accountNumber as string | undefined;
      const accountLast4 = accountNumber ? accountNumber.slice(-4) : undefined;

      await notifyTransaction(firestore, env, {
        recipientUid: body.customerId,
        recipientEmail: customerEmail,
        direction: "out",
        type: "debit",
        amount: body.amount,
        currency: body.currency,
        reference: result.reference,
        description: body.reason || "Account debited",
        status: "success",
        accountLast4,
        balanceAfter: result.newAvailableBalance,
        transactionId: result.transactionId,
      });
    } catch (notifErr) {
      console.error("Debit notification failed (non-fatal):", notifErr instanceof Error ? notifErr.message : String(notifErr));
    }

    return ok(result, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    // Validation errors thrown from within the transaction.
    if (message.startsWith("VALIDATION:")) {
      const code = message.replace("VALIDATION:", "");
      return fail(
        debitValidationMessage(code),
        code,
        debitValidationStatus(code),
        env.ALLOWED_ORIGIN
      );
    }

    // Idempotency cache hit — return the cached successful response.
    if (message.startsWith("IDEMPOTENCY_HIT:")) {
      const cachedJson = message.replace("IDEMPOTENCY_HIT:", "");
      try {
        const cached = JSON.parse(cachedJson) as DebitAccountResponse;
        return ok(cached, 200, env.ALLOWED_ORIGIN);
      } catch {
        return fail(
          "Idempotency cache is corrupted.",
          ErrorCode.IDEMPOTENCY_CONFLICT,
          409,
          env.ALLOWED_ORIGIN
        );
      }
    }

    // Idempotency payload mismatch — same key, different request.
    if (message.startsWith("IDEMPOTENCY_MISMATCH")) {
      return fail(
        "This idempotency key was already used for a different request.",
        ErrorCode.IDEMPOTENCY_PAYLOAD_MISMATCH,
        409,
        env.ALLOWED_ORIGIN
      );
    }

    // Transaction conflict (ABORTED) — retry once.
    if (message.includes("ABORTED") || message.includes("409")) {
      try {
        const result = await executeDebitTransaction(firestore, admin, body, idempotencyKey);
        return ok(result, 200, env.ALLOWED_ORIGIN);
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);

        if (retryMsg.startsWith("IDEMPOTENCY_HIT:")) {
          const cachedJson = retryMsg.replace("IDEMPOTENCY_HIT:", "");
          try {
            const cached = JSON.parse(cachedJson) as DebitAccountResponse;
            return ok(cached, 200, env.ALLOWED_ORIGIN);
          } catch {
            return fail(
              "Idempotency cache is corrupted.",
              ErrorCode.IDEMPOTENCY_CONFLICT,
              409,
              env.ALLOWED_ORIGIN
            );
          }
        }

        if (retryMsg.startsWith("VALIDATION:")) {
          const code = retryMsg.replace("VALIDATION:", "");
          return fail(
            debitValidationMessage(code),
            code,
            debitValidationStatus(code),
            env.ALLOWED_ORIGIN
          );
        }

        console.error("Debit transaction retry failed:", retryErr);
        return fail(
          "Transaction conflict — please retry with a new idempotency key.",
          ErrorCode.TXN_CONFLICT,
          409,
          env.ALLOWED_ORIGIN
        );
      }
    }

    console.error("Debit transaction failed:", err);
    return fail(
      "Unable to process the debit operation.",
      ErrorCode.INTERNAL_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Atomic transaction execution — exported for testing with a mock client
// ---------------------------------------------------------------------------

export async function executeDebitTransaction(
  firestore: FirestoreClient,
  admin: VerifiedAdmin,
  body: DebitAccountRequest,
  idempotencyKey: string
): Promise<DebitAccountResponse> {
  // Compute the reference lock document ID (SHA-256 hash of the reference).
  const referenceLockId = await sha256Hex(body.reference);

  // Begin the Firestore transaction.
  const transaction = await firestore.beginTransaction();

  // -----------------------------------------------------------------------
  // READ 1: Idempotency document (within the transaction).
  // -----------------------------------------------------------------------
  const idemDocPath = `bank/data/idempotency_keys/${idempotencyKey}`;
  const { data: existingIdem } = await firestore.getDocInTransaction(
    idemDocPath,
    transaction
  );

  if (existingIdem) {
    const storedRequest = existingIdem.request as Record<string, unknown> | undefined;
    const storedResponse = existingIdem.response as Record<string, unknown> | undefined;

    if (storedRequest && storedResponse) {
      const matches =
        storedRequest.customerId === body.customerId &&
        storedRequest.accountId === body.accountId &&
        storedRequest.amount === body.amount &&
        storedRequest.currency === body.currency &&
        storedRequest.reason === body.reason &&
        storedRequest.reference === body.reference;

      if (matches && storedResponse.ok === true) {
        // CP-15: validate the cached response data before returning it.
        const cachedData = storedResponse.data as Record<string, unknown> | undefined;
        if (!cachedData) {
          throw new Error("IDEMPOTENCY_MISMATCH");
        }
        if (
          typeof cachedData.transactionId !== "string" ||
          typeof cachedData.newBalance !== "number" ||
          typeof cachedData.newAvailableBalance !== "number" ||
          typeof cachedData.debitedAt !== "string" ||
          typeof cachedData.reference !== "string"
        ) {
          throw new Error("IDEMPOTENCY_MISMATCH");
        }
        const cachedResponse: DebitAccountResponse = {
          transactionId: cachedData.transactionId,
          newBalance: cachedData.newBalance,
          newAvailableBalance: cachedData.newAvailableBalance,
          debitedAt: cachedData.debitedAt,
          reference: cachedData.reference,
        };
        throw new Error("IDEMPOTENCY_HIT:" + JSON.stringify(cachedResponse));
      } else {
        throw new Error("IDEMPOTENCY_MISMATCH");
      }
    } else {
      throw new Error("IDEMPOTENCY_MISMATCH");
    }
  }

  // -----------------------------------------------------------------------
  // READ 2: Account document (within the transaction).
  // -----------------------------------------------------------------------
  const accountPath = `bank/data/accounts/${body.accountId}`;
  const { data: accountData, updateTime } = await firestore.getDocInTransaction(
    accountPath,
    transaction
  );

  if (!accountData) {
    throw new Error("VALIDATION:" + ErrorCode.ACCOUNT_NOT_FOUND);
  }

  const accountOwnerUid = accountData.ownerUid as string;
  if (typeof accountOwnerUid !== "string" || accountOwnerUid !== body.customerId) {
    throw new Error("VALIDATION:" + ErrorCode.ACCOUNT_CUSTOMER_MISMATCH);
  }

  const accountStatus = accountData.status as string;
  if (accountStatus !== "active") {
    throw new Error("VALIDATION:" + ErrorCode.ACCOUNT_NOT_ACTIVE);
  }

  const accountCurrency = accountData.currency as string;
  if (typeof accountCurrency !== "string" || accountCurrency !== body.currency) {
    throw new Error("VALIDATION:" + ErrorCode.CURRENCY_MISMATCH);
  }

  // Prevent self-debit.
  if (admin.uid === body.customerId) {
    throw new Error("VALIDATION:" + ErrorCode.SELF_DEBIT_FORBIDDEN);
  }

  // -----------------------------------------------------------------------
  // READ 3: Reference lock document (within the transaction).
  // -----------------------------------------------------------------------
  const refLockPath = `bank/data/reference_locks/${referenceLockId}`;
  const { data: existingRefLock } = await firestore.getDocInTransaction(
    refLockPath,
    transaction
  );

  if (existingRefLock) {
    throw new Error("VALIDATION:" + ErrorCode.DUPLICATE_REFERENCE);
  }

  // -----------------------------------------------------------------------
  // VALIDATE + COMPUTE: Monetary precision via integer minor units.
  // KEY DIFFERENCE FROM CREDIT: check for sufficient balance and prevent
  // negative balances.
  // -----------------------------------------------------------------------
  const currentBalanceRaw = accountData.balance;
  const currentAvailableRaw = accountData.availableBalance;

  // Validate account balances are finite numbers.
  if (typeof currentBalanceRaw !== "number" || !Number.isFinite(currentBalanceRaw)) {
    throw new Error("VALIDATION:" + ErrorCode.ACCOUNT_CORRUPTED);
  }
  if (typeof currentAvailableRaw !== "number" || !Number.isFinite(currentAvailableRaw)) {
    throw new Error("VALIDATION:" + ErrorCode.ACCOUNT_CORRUPTED);
  }

  // Convert to integer minor units for safe arithmetic.
  const currentBalanceMinor = toMinorUnits(currentBalanceRaw, body.currency);
  const currentAvailableMinor = toMinorUnits(currentAvailableRaw, body.currency);
  const amountMinor = toMinorUnits(body.amount, body.currency);

  if (currentBalanceMinor === null || currentAvailableMinor === null || amountMinor === null) {
    throw new Error("VALIDATION:" + ErrorCode.AMOUNT_PRECISION_EXCEEDED);
  }

  // SUFFICIENT BALANCE CHECK — reject if the debit would exceed the balance.
  // This prevents negative balances at the server level.
  if (amountMinor > currentBalanceMinor) {
    throw new Error("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);
  }
  if (amountMinor > currentAvailableMinor) {
    throw new Error("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);
  }

  // Compute new balances: SUBTRACT the amount (integer arithmetic).
  const newBalanceMinor = currentBalanceMinor - amountMinor;
  const newAvailableMinor = currentAvailableMinor - amountMinor;

  // Safety net: new balances must never be negative.
  if (newBalanceMinor < 0 || newAvailableMinor < 0) {
    throw new Error("VALIDATION:" + ErrorCode.INSUFFICIENT_BALANCE);
  }

  // Convert back to float for storage.
  const newBalance = fromMinorUnits(newBalanceMinor, body.currency);
  const newAvailable = fromMinorUnits(newAvailableMinor, body.currency);

  const now = new Date().toISOString();

  // Generate IDs for new documents.
  const transactionId = crypto.randomUUID();
  const auditLogId = crypto.randomUUID();

  // -----------------------------------------------------------------------
  // BUILD WRITES: 5 atomic writes in a single commit.
  // -----------------------------------------------------------------------
  const writes: Array<Record<string, unknown>> = [
    // (a) Update account balance — field-level update with updateTime precondition.
    {
      update: {
        name: firestore.docPath(accountPath),
        fields: {
          balance: toFirestoreValue(newBalance),
          availableBalance: toFirestoreValue(newAvailable),
        },
      },
      updateMask: { fieldPaths: ["balance", "availableBalance"] },
      currentDocument: updateTime ? { updateTime } : undefined,
    },
    // (b) Create transaction record — debit, direction "out".
    {
      update: {
        name: firestore.docPath(`bank/data/transactions/${transactionId}`),
        fields: toFirestoreFields({
          ownerUid: body.customerId,
          accountId: body.accountId,
          reference: body.reference,
          type: "debit",
          direction: "out",
          amount: body.amount,
          currency: body.currency,
          description: body.reason,
          counterparty: `Admin debit — ${admin.email}`,
          category: "admin_debit",
          status: "success",
          fee: 0,
          createdAt: now,
          metadata: {
            adminUid: admin.uid,
            adminEmail: admin.email,
            adminRole: admin.role || "",
            reason: body.reason,
            reference: body.reference,
            idempotencyKey,
            referenceLockId,
          },
        }),
      },
      currentDocument: { exists: false },
    },
    // (c) Create audit log — identifies admin, customer, account, amount, etc.
    {
      update: {
        name: firestore.docPath(`bank/data/audit_logs/${auditLogId}`),
        fields: toFirestoreFields({
          actorType: "admin",
          actorId: admin.uid,
          actorName: admin.email,
          action: "Debited customer account",
          resource: "account",
          resourceId: body.accountId,
          metadata: {
            customerId: body.customerId,
            accountId: body.accountId,
            amount: body.amount,
            currency: body.currency,
            reason: body.reason,
            reference: body.reference,
            transactionId,
            previousBalance: currentBalanceRaw,
            newBalance,
            referenceLockId,
          },
          ipAddress: "",
          createdAt: now,
        }),
      },
      currentDocument: { exists: false },
    },
    // (d) Create reference lock — SHA-256(reference) as doc ID, exists:false.
    {
      update: {
        name: firestore.docPath(`bank/data/reference_locks/${referenceLockId}`),
        fields: toFirestoreFields({
          reference: body.reference,
          transactionId,
          createdAt: now,
          createdBy: admin.uid,
        }),
      },
      currentDocument: { exists: false },
    },
    // (e) Create idempotency key — stores the full request + response.
    {
      update: {
        name: firestore.docPath(idemDocPath),
        fields: toFirestoreFields({
          processedAt: now,
          adminUid: admin.uid,
          request: {
            customerId: body.customerId,
            accountId: body.accountId,
            amount: body.amount,
            currency: body.currency,
            reason: body.reason,
            reference: body.reference,
          },
          response: {
            ok: true,
            data: {
              transactionId,
              newBalance,
              newAvailableBalance: newAvailable,
              debitedAt: now,
              reference: body.reference,
            },
          },
        }),
      },
      currentDocument: { exists: false },
    },
  ];

  // Commit all 5 writes atomically.
  await firestore.commit(writes, transaction);

  return {
    transactionId,
    newBalance,
    newAvailableBalance: newAvailable,
    debitedAt: now,
    reference: body.reference,
  };
}

// ---------------------------------------------------------------------------
// Validation helpers — debit-specific error messages + statuses.
// Includes the new INSUFFICIENT_BALANCE and SELF_DEBIT_FORBIDDEN codes.
// ---------------------------------------------------------------------------

export function debitValidationMessage(code: string): string {
  const messages: Record<string, string> = {
    [ErrorCode.INVALID_BODY]: "Invalid request body.",
    [ErrorCode.INVALID_CUSTOMER]: "A valid customer ID is required (alphanumeric, max 128 characters).",
    [ErrorCode.INVALID_ACCOUNT]: "A valid account ID is required (alphanumeric, max 128 characters).",
    [ErrorCode.INVALID_AMOUNT]: "Amount must be a finite number greater than zero.",
    [ErrorCode.INVALID_CURRENCY]: "Currency must be one of: USD, EUR.",
    [ErrorCode.INVALID_REASON]: "Reason must be 5–200 characters.",
    [ErrorCode.INVALID_REFERENCE]: "A transaction reference is required.",
    [ErrorCode.INVALID_REFERENCE_FORMAT]: "Reference must be alphanumeric with dashes/underscores, max 100 characters.",
    [ErrorCode.AMOUNT_PRECISION_EXCEEDED]: "Amount has more decimal places than the currency supports (max 2 for USD/EUR).",
    [ErrorCode.ACCOUNT_NOT_FOUND]: "Account not found.",
    [ErrorCode.ACCOUNT_CUSTOMER_MISMATCH]: "This account does not belong to the selected customer.",
    [ErrorCode.ACCOUNT_NOT_ACTIVE]: "Only active accounts can be debited.",
    [ErrorCode.ACCOUNT_CORRUPTED]: "Account balance is corrupted (not a valid number).",
    [ErrorCode.CURRENCY_MISMATCH]: "The debit currency does not match the account currency.",
    [ErrorCode.SELF_DEBIT_FORBIDDEN]: "Administrators cannot debit their own accounts.",
    [ErrorCode.INSUFFICIENT_BALANCE]: "Insufficient account balance for this debit.",
    [ErrorCode.DUPLICATE_REFERENCE]: "A transaction with this reference already exists.",
  };
  return messages[code] || "Validation failed.";
}

export function debitValidationStatus(code: string): number {
  const statuses: Record<string, number> = {
    [ErrorCode.INVALID_BODY]: 400,
    [ErrorCode.INVALID_CUSTOMER]: 422,
    [ErrorCode.INVALID_ACCOUNT]: 422,
    [ErrorCode.INVALID_AMOUNT]: 422,
    [ErrorCode.INVALID_CURRENCY]: 422,
    [ErrorCode.INVALID_REASON]: 422,
    [ErrorCode.INVALID_REFERENCE]: 422,
    [ErrorCode.INVALID_REFERENCE_FORMAT]: 422,
    [ErrorCode.AMOUNT_PRECISION_EXCEEDED]: 422,
    [ErrorCode.ACCOUNT_NOT_FOUND]: 404,
    [ErrorCode.ACCOUNT_CUSTOMER_MISMATCH]: 422,
    [ErrorCode.ACCOUNT_NOT_ACTIVE]: 422,
    [ErrorCode.ACCOUNT_CORRUPTED]: 500,
    [ErrorCode.CURRENCY_MISMATCH]: 422,
    [ErrorCode.SELF_DEBIT_FORBIDDEN]: 403,
    [ErrorCode.INSUFFICIENT_BALANCE]: 422,
    [ErrorCode.DUPLICATE_REFERENCE]: 409,
  };
  return statuses[code] || 422;
}
