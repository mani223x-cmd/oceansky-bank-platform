# CP-16 Phase 2 Report — Customer Read API Foundation

**Date:** 2026-11-28
**Status:** Implemented, tested, verified. Not deployed.

---

## Overview

Connected the customer dashboard and customer accounts view to real Firestore
data through an authenticated Cloudflare Worker read endpoint. The customer's
identity is established from the verified Firebase UID in the ID token — no
client-supplied customer ID is used for ownership, preventing IDOR attacks.

---

## Endpoint Implemented

### GET /api/customer/accounts

Returns all accounts owned by the authenticated customer.

**Authorization:** Firebase ID token (any authenticated user, no admin claim required).

**Ownership:** The customer's Firebase UID (from the verified token) is used as
the `ownerUid` filter in the Firestore query. The client CANNOT supply a
customer ID — the UID is the sole source of identity.

**Response:**
```json
{
  "ok": true,
  "data": [
    {
      "id": "acc_001",
      "accountNumber": "0123456789",
      "accountType": "savings",
      "currency": "USD",
      "balance": 24532.80,
      "availableBalance": 24482.80,
      "status": "active",
      "nickname": "Everyday Savings",
      "openedAt": "2025-09-...",
      "interestRatePct": 4.5
    }
  ]
}
```

**Error responses:**
- 401 `AUTH_NO_TOKEN` — no Authorization header
- 401 `AUTH_INVALID_TOKEN` — invalid/expired Firebase token
- 500 `FIRESTORE_ERROR` — Firestore query failure

---

## Authorization and Ownership Approach

1. **verifyCustomer** helper — verifies the Firebase ID token cryptographically
   (signature + issuer + audience + expiration) WITHOUT requiring the admin
   claim. This is the customer equivalent of `verifyAdmin` from credit-account.ts.

2. **UID-based ownership** — the Firestore query uses `ownerUid == token.uid`
   where `token.uid` is the verified Firebase UID. No client-supplied ID is
   used. This prevents IDOR attacks — a customer cannot read another customer's
   accounts by manipulating request parameters.

3. **No admin claim required** — any authenticated Firebase user can read their
   own accounts. Admin authorization is NOT weakened — admin endpoints still
   require `admin: true` and are separate from this endpoint.

4. **Collection namespace** — queries `bank/data/accounts` where `ownerUid`
   matches the verified UID. This is the same `ownerUid` field used by CP-12
   credit-account.ts and CP-14 debit-account.ts for ownership checks.

---

## Frontend Integration

### accountService.listAccountsViaWorker()
New service method that calls `GET /api/customer/accounts` with the Firebase ID
token from `getAuthToken()`. Falls back to the existing mock
`listByUser(user.id)` if the Worker is not configured or returns an error.

### Dashboard.tsx
Updated to try Worker-backed account data first, with mock fallback. The
dashboard's `useEffect` now depends on `firebaseUid` (from the auth store)
instead of the mock `user.id`. Transactions, cards, and campaigns still use
mock data (subsequent phases).

### Accounts.tsx
Updated to try Worker-backed account data first, with mock fallback. The
component's `useEffect` now depends on `firebaseUid`.

---

## Files Changed

### New Files (3)
| File | Purpose |
| --- | --- |
| `worker/src/routes/customer-accounts-list.ts` | GET /api/customer/accounts handler — verifyCustomer helper + UID-based ownership query |
| `worker/test/customer-accounts-list.test.ts` | 8 tests: handler existence, verifyCustomer export, auth gating (4 scenarios), security invariants |
| `worker/test/vitest.d.ts` | TypeScript type declaration (recreated) |

### Modified Files (4)
| File | Changes |
| --- | --- |
| `worker/src/index.ts` | Added `GET /api/customer/accounts` to EXACT_ROUTES + import |
| `src/lib/services/index.ts` | Added `accountService.listAccountsViaWorker()` method using `getAuthToken()` |
| `src/components/customer/dashboard/Dashboard.tsx` | Tries Worker accounts first, falls back to mock; depends on `firebaseUid` |
| `src/components/customer/accounts/Accounts.tsx` | Tries Worker accounts first, falls back to mock; depends on `firebaseUid` |

---

## Tests Performed and Exact Results

### Worker Tests
```
cd worker && npm install
cd worker && npx tsc --noEmit
cd worker && npx vitest run

Result:
  Test Files: 1 passed (1)
  Tests: 8 passed (8)
  TypeScript: 0 errors
  Duration: 0.32s
```

Test coverage:
- Handler existence and export
- verifyCustomer helper export
- 401 AUTH_NO_TOKEN when no Authorization header
- 401 when no Bearer prefix
- 401 when empty Authorization header
- 401 when empty Bearer token
- Security invariant: no customer ID in URL (IDOR prevention)
- Security invariant: ownership via verified UID, not client-supplied ID

### Frontend TypeScript
```
npx tsc --noEmit
Result: EXIT CODE 0 (0 errors)
```

### Frontend ESLint (modified files)
```
npx eslint src/lib/services/index.ts src/components/customer/dashboard/Dashboard.tsx src/components/customer/accounts/Accounts.tsx
Result: 0 errors, 0 warnings
```

---

## Limitations and Unresolved Issues

1. **Mock fallback** — if `NEXT_PUBLIC_WORKER_URL` is not set or the Worker is
   unreachable, the frontend falls back to mock data via `listByUser(user.id)`.
   This is intentional for development and ensures the UI degrades gracefully.

2. **Firestore data seeding** — for the Worker endpoint to return real data,
   the `bank/data/accounts` collection must contain documents with `ownerUid`
   matching the authenticated user's Firebase UID. Account creation via
   Firestore is a subsequent phase. The CP-12 credit/debit operations and
   the registration flow (CP-16 Phase 1) create accounts with the correct
   `ownerUid` field.

3. **Email verification gate** — unverified users cannot reach the dashboard
   (enforced by OceanSkyApp.tsx). This endpoint does not separately check
   `emailVerified` — the gate is at the routing level, not the API level.

4. **Other customer data (transactions, cards, etc.)** — still served from
   mock data. Subsequent phases will add Worker endpoints for these.

---

## Deployment Status

**Nothing was deployed.** No commits or pushes.

Extract the ZIP, run `cd worker && npm test` to verify 8 tests pass, then
commit when ready.
