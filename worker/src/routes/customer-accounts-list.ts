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

import type { Env, VerifiedToken } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { verifyFirebaseToken, extractBearerToken } from "../firebase-verify";
import { FirestoreClient } from "../firestore-rest";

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
// This is the customer equivalent of verifyAdmin in credit-account.ts.
// Any authenticated Firebase user (not just admins) can call this.
// ---------------------------------------------------------------------------

async function verifyCustomer(
  request: Request,
  env: Env
): Promise<{ token: VerifiedToken } | { response: Response }> {
  const authHeader = request.headers.get("Authorization");
  const token = extractBearerToken(authHeader);

  if (!token) {
    return {
      response: fail("Authentication required.", ErrorCode.AUTH_NO_TOKEN, 401, env.ALLOWED_ORIGIN),
    };
  }

  const verified = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID);
  if (!verified) {
    return {
      response: fail("Invalid or expired authentication token.", ErrorCode.AUTH_INVALID_TOKEN, 401, env.ALLOWED_ORIGIN),
    };
  }

  return { token: verified };
}

// Export verifyCustomer for reuse by future customer routes.
export { verifyCustomer };

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export async function handleCustomerAccountsList(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify customer authentication (any Firebase user, no admin required).
  const authResult = await verifyCustomer(request, env);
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
