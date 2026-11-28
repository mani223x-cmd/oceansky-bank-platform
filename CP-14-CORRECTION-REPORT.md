# CP-14 Correction Report — Debit Idempotency and Retry Safety

**Date:** 2026-11-27
**Status:** Corrected, tested, verified. Not deployed.

---

## Corrections Applied

### 1. Service method accepts optional caller-supplied idempotency key

**File:** `src/lib/services/index.ts`

`adminService.debitAccount` now accepts an optional second parameter `idempotencyKey?: string`.
When the caller supplies a key, it is used in the `X-Idempotency-Key` header.
When no key is supplied, the service generates a new UUID (preserving backward compatibility).

This allows the frontend to retain and reuse the same key for retries of the same operation.

### 2. Frontend retains idempotency key per unique payload

**File:** `src/components/admin/admin/DebitAccount.tsx`

Added a `useRef<{ fingerprint: string; key: string } | null>` that stores the previous
payload fingerprint (JSON.stringify of the complete payload) and its corresponding UUID.

- When the user submits, the current payload is fingerprinted.
- If the fingerprint matches the previous attempt, the same key is reused (safe retry).
- If any field changes (customerId, accountId, amount, currency, reason, or reference),
  a new key is generated.
- The key is cleared after confirmed success (`idempotencyRef.current = null`).
- The key is cleared when the user starts over (`handleReset`).
- Duplicate simultaneous submissions are prevented (`if (submitting) return`).

### 3. Backend includes `reason` in idempotency payload comparison

**File:** `worker/src/routes/debit-account.ts`

Added `storedRequest.reason === body.reason` to the `matches` comparison in
`executeDebitTransaction`. Reusing the same idempotency key with a different reason
now correctly returns `IDEMPOTENCY_MISMATCH` instead of matching.

### 4. Tests added

**File:** `worker/test/debit-account.test.ts`

New tests added (32 total, up from 30):

1. **Same key + identical payload returns cached result without debiting twice** —
   verifies `IDEMPOTENCY_HIT` is thrown and `commitCalled === false`.

2. **Same key + different reason returns IDEMPOTENCY_PAYLOAD_MISMATCH** —
   verifies the `reason` field is now part of the comparison.

3. **Same key + different amount returns IDEMPOTENCY_MISMATCH** —
   existing test, preserved.

4. **Same key + different customer returns IDEMPOTENCY_MISMATCH** —
   existing test, preserved.

5. **Same key + different reference returns IDEMPOTENCY_MISMATCH** —
   new test for reference field mismatch.

6. **Retry after lost response does not debit twice** —
   verifies that when the idempotency doc exists from a previous successful commit,
   the transaction returns the cached response without calling commit.

---

## Verification Results

### Worker Tests
```
Test Files: 1 passed (1)
Tests: 32 passed (32)
Duration: 0.69s
```

### Worker TypeScript
```
tsc --noEmit: 0 errors
```

### Frontend ESLint (targeted)
```
src/lib/services/index.ts:           0 errors, 0 warnings
src/components/admin/admin/DebitAccount.tsx: 0 errors, 0 warnings
src/components/admin/AdminApp.tsx:   0 errors, 0 warnings
src/components/admin/AdminSidebar.tsx: 0 errors, 0 warnings
```

### git diff --check
```
No whitespace errors found.
```

---

## Files Modified

| File | Changes |
| --- | --- |
| `src/lib/services/index.ts` | `debitAccount` accepts optional `idempotencyKey` parameter; uses it when provided |
| `src/components/admin/admin/DebitAccount.tsx` | Added `useRef` for payload fingerprint + key retention; passes key to service; clears on success/reset; prevents duplicate submissions |
| `worker/src/routes/debit-account.ts` | Added `reason` to idempotency payload comparison |
| `worker/test/debit-account.test.ts` | 32 tests (2 new: reason mismatch, reference mismatch) |
| `worker/test/vitest.d.ts` | Recreated (was lost in sandbox recycle) |

---

## Deployment Status

Nothing was deployed. No commits or pushes.
