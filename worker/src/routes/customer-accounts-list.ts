// ============================================================================
// Route: GET /api/customer/accounts
// ----------------------------------------------------------------------------
// Returns all accounts owned by the authenticated customer.
//
// CP-16 Phase 2: Customer Read API Foundation
//
// SECURITY:
//   - Firebase ID token verified cryptographically (signature + iss + aud + exp).
//   - The customer's identity is derived from the VERIFIED Firebase UID in the
//     token. The client CANNOT supply a customer ID — the UID is the sole
//     source of identity.
//   - Ownership is enforced server-side: the query uses `ownerUid == verified.uid`
//     as the filter. No client-supplied ID is used for ownership.
//   - No admin claim is required — any authenticated Firebase user can read
//     their own accounts.
//
// COLLECTION NAMESPACE:
//   bank/data/accounts — the existing Firestore namespace from CP-12.
//   Account documents store `ownerUid` (set by the credit/debit operations
//   and the registration flow). The field name `ownerUid` is used in CP-12
//   credit-account.ts and CP-14 debit-account.ts for ownership checks.
//
// RESPONSE:
//   200 { ok: true, data: [{ id, accountNumber, accountType, ... }] }
//   401 { ok: false, error, code: "AUTH_NO_TOKEN" | "AUTH_INVALID_TOKEN" }
//   500 { ok: false, error, code: "FIRESTORE_ERROR" | "INTERNAL_ERROR" }
// ============================================================================

import type { Env } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { FirestoreClient } from "../firestore-rest";
import {
  verifyCustomer as verifyCustomerShared,
  verifyCustomerWithSession,
} from "../customer-auth";

// ---------------------------------------------------------------------------
// Response type — the account summary returned to the frontend.
// ---------------------------------------------------------------------------
interface CustomerAccount {
  id: string;
  accountNumber: string;
  accountType: string;
  currency: string;
  balance: number;
  availableBalance: number;
  status: string;
  nickname?: string;
  openedAt: string;
  interestRatePct?: number;
}

// ---------------------------------------------------------------------------
// Customer auth helper — verifies Firebase ID token WITHOUT requiring admin.
// The canonical implementation now lives in customer-auth.ts (shared by the
// new auth-infrastructure routes). We re-export it from here so existing
// tests that import { verifyCustomer } from this module keep working.
//
// NOTE: The actual route handler below uses verifyCustomerWithSession, which
// additionally enforces that a valid OTP session grant exists for the
// current Firebase auth_time. This is the protected-customer-endpoint gate.
// ---------------------------------------------------------------------------
export { verifyCustomerShared as verifyCustomer };

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export async function handleCustomerAccountsList(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify customer authentication + session grant.
  //    verifyCustomerWithSession enforces BOTH:
  //      a) A valid Firebase ID token (cryptographically verified).
  //      b) A valid OTP session grant for the current auth_time.
  //    If no grant exists (or it's stale/expired), returns 403
  //    OTP_SESSION_REQUIRED so the frontend can redirect to the OTP screen.
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  // The customer's identity is the verified Firebase UID.
  // No client-supplied customer ID is used — ownership comes from the token.
  const customerUid = token.uid;

  // 2. Initialize Firestore client.
  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  try {
    // 3. Query accounts where ownerUid == customerUid.
    // This enforces ownership server-side — a customer can only see their
    // own accounts. Another customer's UID cannot be injected.
    const accounts = await firestore.queryByField(
      "bank/data/accounts",
      "ownerUid",
      "==",
      customerUid
    );

    // 4. Map to the response shape.
    const summary: CustomerAccount[] = accounts.map((acc) => ({
      id: acc.id,
      accountNumber: (acc.data.accountNumber as string) || "",
      accountType: (acc.data.accountType as string) || "savings",
      currency: (acc.data.currency as string) || "USD",
      balance: (acc.data.balance as number) ?? 0,
      availableBalance: (acc.data.availableBalance as number) ?? 0,
      status: (acc.data.status as string) || "active",
      nickname: acc.data.nickname as string | undefined,
      openedAt: (acc.data.openedAt as string) || "",
      interestRatePct: acc.data.interestRatePct as number | undefined,
    }));

    return ok(summary, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Customer accounts query failed:", err);
    return fail(
      "Unable to retrieve accounts.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}
