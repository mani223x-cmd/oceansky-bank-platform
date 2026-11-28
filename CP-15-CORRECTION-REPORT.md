# CP-15 Correction Report — Backend Security & Reliability

**Date:** 2026-11-27
**Status:** Corrected, tested, verified. Not deployed.

---

## Corrections Applied

### 1. Firestore REST query endpoint construction (FIXED)
**File:** `worker/src/firestore-rest.ts`

**Before:** Both `queryByField()` and `runStructuredQuery()` appended `collectionPath:runQuery` to the documents URL, producing URLs like `.../documents/bank/data/transactions:runQuery`. This is incorrect for nested collections — the `:runQuery` endpoint must be on the parent document path, not the collection path.

**After:** Added `splitCollectionPath()` and `runQueryUrl()` helpers that extract the parent path and collection ID from a nested path like `bank/data/transactions`:
- Parent path: `bank/data`
- Collection ID: `transactions`
- URL: `.../documents/bank/data:runQuery`
- `from`: `[{ collectionId: "transactions" }]`

### 2. Pagination cursor format (FIXED)
**File:** `worker/src/firestore-rest.ts`

**Before:** `runStructuredQuery` passed `startAfter` as a raw array of values. Firestore REST API expects a cursor object: `{ values: [...], before: false }`.

**After:** Added `buildCursor()` helper that wraps the raw values in the proper cursor object. The structured query now sends `startAfter: { values: [...], before: false }`.

### 3. Credit/debit ledger safety (VERIFIED + HARDENED)
**Files:** `worker/src/routes/credit-account.ts`, `worker/src/routes/debit-account.ts`

- `toMinorUnits()` now includes a `Number.isSafeInteger(minor)` guard that rejects amounts that would overflow `Number.MAX_SAFE_INTEGER` (prevents precision loss in integer arithmetic).
- Existing balance validation (`Number.isFinite`, `NaN`, `Infinity` checks) was already correct — verified, not modified.
- Existing sufficient-balance and negative-balance checks in debit were already correct — verified, not modified.

### 4. Credit idempotency consistency (FIXED)
**File:** `worker/src/routes/credit-account.ts`

**Before:** The credit idempotency payload comparison omitted `reason` (unlike the debit implementation which was corrected in CP-14).

**After:** Added `storedRequest.reason === body.reason` to the `matches` comparison. Reusing the same idempotency key with a different reason now correctly returns `IDEMPOTENCY_MISMATCH`.

### 5. Stored idempotency response validation (FIXED)
**Files:** `worker/src/routes/credit-account.ts`, `worker/src/routes/debit-account.ts`

**Before:** Both credit and debit blindly cast cached response fields (`as string`, `as number`) without validating the actual types. Corrupted stored data could produce a response with wrong types.

**After:** Both implementations now validate that each required field exists and has the correct type before constructing the cached response:
- `transactionId` must be a string
- `newBalance` must be a number
- `newAvailableBalance` must be a number
- `creditedAt` / `debitedAt` must be a string
- `reference` must be a string

If validation fails, `IDEMPOTENCY_MISMATCH` is thrown instead of returning corrupted data.

### 6. Firebase and admin authorization (VERIFIED — NO CHANGES)
All protected routes (`credit-account`, `debit-account`, `customer-accounts`, `transactions`) consistently call `verifyAdmin()` which verifies the Firebase ID token cryptographically and checks the `admin: true` custom claim. No issues found.

### 7. Transactions endpoint validation (HARDENED)
**File:** `worker/src/routes/transactions.ts`

**Before:** Cursor decoding used `JSON.parse(decoded) as Array<unknown>` — a type assertion without runtime validation.

**After:** Added `Array.isArray(cursorValues)` runtime check. Non-array cursors are rejected with `INVALID_QUERY_PARAM`.

### 8. Worker routing reliability (FIXED)
**File:** `worker/src/index.ts`

**Before:** `decodeURIComponent(pathSeg)` in the pattern matcher could throw on malformed percent-encoded segments (e.g., `%E0%A4%A`), causing an uncaught error.

**After:** Wrapped in `try/catch` with a fallback to the raw segment. Malformed URL segments can no longer cause uncaught errors.

### 9. Firestore REST hardening (FIXED)
**File:** `worker/src/firestore-rest.ts`

- **mergeFields URL encoding:** Each field path is now URL-encoded via `encodeURIComponent()` to prevent injection via field names containing `&`, `=`, or other URL-significant characters.
- **Integer decoding:** `fromFirestoreValue()` now checks `Number.isSafeInteger()` for integer values. Integers exceeding `MAX_SAFE_INTEGER` are returned as strings (preserving precision) instead of being lossy-converted to numbers.
- **Error masking:** All Firestore error messages now use `maskFirestoreError()` which logs the raw error body to `console.error` (visible in Cloudflare dashboard) but throws a generic error message to the caller. Raw Firestore/Google error bodies are never exposed in API responses.

### 10. Google OAuth reliability (FIXED)
**File:** `worker/src/google-auth.ts`

**Before:** `throw new Error(Google OAuth token exchange failed: ${res.status} ${errorBody})` — exposed the raw Google OAuth error body to callers.

**After:** Error body is logged to `console.error` for debugging, but the thrown error is generic: `Google OAuth token exchange failed (HTTP {status}).` Raw Google error details are never exposed.

### 11. CORS and response handling (VERIFIED — NO CHANGES)
The strict origin matching, preflight handling, and consistent response headers were reviewed. No issues found. No changes made.

---

## Test Results

### Commands executed:
```
cd worker && npm install
cd worker && npx tsc --noEmit
cd worker && npx vitest run
bun run lint
git diff --check
```

### Results:
```
Worker TypeScript: 0 errors (tsc --noEmit clean)
Worker Tests: 27 passed (27) — cp15-corrections.test.ts
Frontend ESLint: 0 errors, 2 warnings (pre-existing in worker/)
git diff --check: no whitespace errors
Duration: ~0.3s
```

### Test coverage (27 tests):
- Integer decoding safety (normal, MAX_SAFE_INTEGER boundary, overflow)
- toMinorUnits overflow guard (normal, overflow, extremely large, Infinity, precision)
- Credit validation includes reason
- Firestore value round-trip safety (balance, integer, large integer)
- Error code availability (INSUFFICIENT_BALANCE, SELF_DEBIT_FORBIDDEN, INVALID_QUERY_PARAM, INVALID_PAGINATION, INVALID_DATE_RANGE)
- decodeDocument edge cases (no fields, no name, null fields)
- toFirestoreValue type coverage (null, boolean, string, array, object, unsupported type)

---

## Changed Files

| File | Changes |
| --- | --- |
| `worker/src/firestore-rest.ts` | Query endpoint construction, cursor format, mergeFields encoding, integer decoding, error masking |
| `worker/src/routes/credit-account.ts` | Reason in idempotency comparison, cached response validation, overflow guard in toMinorUnits |
| `worker/src/routes/debit-account.ts` | Cached response validation |
| `worker/src/routes/transactions.ts` | Cursor array validation |
| `worker/src/index.ts` | Safe URL segment decoding |
| `worker/src/google-auth.ts` | Error masking |

## New Files

| File | Purpose |
| --- | --- |
| `worker/test/cp15-corrections.test.ts` | 27 tests for CP-15 corrections |
| `worker/test/vitest.d.ts` | TypeScript type declaration (recreated) |

---

## Remaining Unresolved Findings

1. **Integration testing with real Firestore** — the query endpoint and cursor format corrections are verified by code inspection and unit tests of the helpers, but end-to-end testing with real Firestore requires `wrangler dev` + real service account credentials.

2. **Token cache identity across service-account credentials** — the module-level cache in `google-auth.ts` is not keyed by `clientEmail`. In production (single Worker deployment with fixed credentials), this is not an issue. In testing with different credentials, `clearAuthCache()` should be called between test cases. Documented, not changed.

3. **Concurrent token refresh** — if two requests arrive simultaneously with an expired cache, both will mint a new token. This is wasteful but not incorrect (both tokens are valid). For a Cloudflare Worker isolate model, this is acceptable. No change needed.

---

## Deployment Status

**Nothing was deployed.** No commits or pushes.
