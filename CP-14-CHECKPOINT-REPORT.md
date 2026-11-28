# CP-14 Checkpoint Report — Admin Debit Account

**Checkpoint:** CP-14
**Date:** 2026-11-27
**Status:** Implemented, tested, documented. Not deployed.
**GitHub push:** Manual (not automatic)
**Vercel deploy:** N/A

---

## Overview

A secure Admin Debit Account feature that allows an authorized administrator
to debit (reduce) a customer's OceanSky account balance through an internal
simulated banking ledger operation. This mirrors the CP-12 credit-account
implementation with the key differences: subtraction instead of addition,
sufficient-balance validation, and prevention of negative balances.

This is a simulated internal ledger operation. No real money is moved.

---

## New Files (4)

| File | Purpose |
| --- | --- |
| worker/src/routes/debit-account.ts | POST /api/admin/debit-account — atomic Firestore transaction with idempotency, reference lock, audit, insufficient-balance check, negative-balance prevention |
| worker/test/debit-account.test.ts | 30 tests: successful debit, insufficient balance, negative balance prevention, account validation, self-debit prevention, idempotency, reference lock, conflict, recovery, atomicity, audit log |
| src/components/admin/admin/DebitAccount.tsx | Premium admin UI: 4-step flow (customer search → account selection → debit details → success/receipt) |
| worker/test/vitest.d.ts | TypeScript type declaration for Workers vitest pool (recreated) |

## Modified Files (5)

| File | Changes |
| --- | --- |
| worker/src/types.ts | Added INSUFFICIENT_BALANCE and SELF_DEBIT_FORBIDDEN error codes |
| worker/src/index.ts | Added POST /api/admin/debit-account to EXACT_ROUTES |
| src/lib/types/index.ts | Added DebitAccountPayload and DebitAccountResult types |
| src/lib/services/index.ts | Added adminService.debitAccount method — calls the Worker, no direct Firestore writes |
| src/components/admin/AdminApp.tsx | Added debit-account route to renderAdminView |
| src/components/admin/AdminSidebar.tsx | Added "Debit Account" nav item under Banking with ArrowDownToLine icon |

---

## Backend Implementation

### POST /api/admin/debit-account

Mirrors the CP-12 credit-account endpoint with these differences:

1. **Subtraction**: `newBalance = currentBalance - amount` (in integer minor units)
2. **Insufficient balance check**: rejects if `amount > currentBalance` or `amount > availableBalance` with `INSUFFICIENT_BALANCE` (422)
3. **Negative balance prevention**: safety net check `if (newBalanceMinor < 0)` — rejects even if the arithmetic somehow produces a negative
4. **Transaction type**: `"debit"`, direction `"out"`, category `"admin_debit"`
5. **Counterparty**: `"Admin debit — {admin.email}"`
6. **Audit action**: `"Debited customer account"`
7. **Self-debit prevention**: `SELF_DEBIT_FORBIDDEN` (403)

### Reused from CP-12 (imported, not duplicated):
- `verifyAdmin` — Firebase token verification + admin claim check
- `validateCreditRequest` — request body validation (operation-agnostic)
- `validateIdempotencyKey` — UUID v4 format validation
- `toMinorUnits` / `fromMinorUnits` — integer minor-unit conversion
- `sha256Hex` — SHA-256 hash for reference lock document ID

### Atomic commit (5 writes in a single Firestore transaction):
a. Update account balance (updateMask + updateTime precondition)
b. Create transaction record (exists:false)
c. Create audit log (exists:false)
d. Create reference lock (exists:false) — SHA-256(reference) as doc ID
e. Create idempotency key (exists:false) — stores request payload + response

---

## Test Results

### Worker
```
TypeScript: 0 errors (tsc --noEmit clean)
Tests: 30 passed (30)
  - debit-account.test.ts: 30 tests
Duration: ~0.4s
```

### Frontend
```
ESLint: 0 errors, 2 warnings (pre-existing in worker/)
```

### Test coverage:
- Successful debit (5 writes, correct preconditions, minor-unit arithmetic)
- Full balance debit (edge case: balance becomes zero)
- Insufficient balance (amount > balance, amount > available, balance = 0, sub-cent edge)
- Negative balance prevention
- Account not found, owner mismatch, frozen, currency mismatch, corrupted balance, NaN
- Self-debit prevention
- Idempotency cache hit (same key + same payload → cached response, no commit)
- Idempotency payload mismatch (same key, different amount/customer)
- Reference lock (duplicate reference)
- Transaction conflict (ABORTED propagation)
- Lost commit response recovery
- Atomicity (single commit, updateTime precondition, exists:false preconditions)
- Audit log creation (action, metadata fields verified)
- Validation helpers (INSUFFICIENT_BALANCE, SELF_DEBIT_FORBIDDEN messages + statuses)
- Handler auth gating (401 AUTH_NO_TOKEN)

---

## Security Controls

| Control | Status |
| --- | --- |
| No browser-side balance writes | Worker performs all writes |
| Admin auth via verified Firebase claims | Token verified cryptographically |
| Self-debit prevention | Server-side uid comparison + UI disable |
| Idempotency prevents double debits | Transactional read + exists:false write |
| Atomic reference uniqueness | SHA-256 lock document in same transaction |
| Integer monetary precision | Minor-unit arithmetic, no float errors |
| Insufficient balance check | Server-side, before any write |
| Negative balance prevention | Server-side safety net check |
| No fake success responses | Errors returned when service not configured |
| All paths within bank/data/ namespace | Verified |
| Audit trail preserved | Full audit record in every debit |

---

## Known Limitations

1. **End-to-end flow requires Firebase Auth (CP-3)** — the frontend still uses mock authentication. The Worker will reject mock tokens (correct behavior).
2. **Integration testing with real Firestore** is not performed in unit tests. Mock-based tests verify the transaction logic (read order, preconditions, write structure).
3. **Token revocation limitation (from CP-11)** — Firebase ID tokens are valid for 1 hour regardless of sign-out.

---

## Deployment Status

**Nothing was deployed.** No Git history modified. No commits or pushes.

Extract the ZIP into your existing local project, run `cd worker && npm test` to verify 30 tests pass, then commit when ready.
