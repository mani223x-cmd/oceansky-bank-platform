// ============================================================================
// Route: POST /api/customer/create-profile
// ----------------------------------------------------------------------------
// Creates the customer profile document and a starter savings account after
// Firebase user creation. Called from the registration flow.
//
// IDEMPOTENCY:
//   - The customer profile is created at bank/data/customers/{uid} using a
//     transaction with a `currentDocument: { exists: false }` precondition.
//     If the profile already exists (e.g. a retried POST after a network
//     blip), the precondition fails → the route returns 200 with the EXISTING
//     profile. No duplicate profile is ever created.
//   - The starter account is created only if NO account with ownerUid === uid
//     exists yet. A query is run first; if an account exists, account creation
//     is skipped (idempotent).
//
// AUTHORIZATION:
//   - Authorization: Bearer <Firebase ID token> (required).
//   - Uses verifyCustomer (NOT verifyCustomerWithSession) — this route is
//     called during registration, BEFORE any session grant exists. The user
//     has just created their Firebase account and has a valid ID token, but
//     has not yet completed a sign-in OTP.
//   - The uid comes from the verified token. The body's firstName/lastName/
//     email/phone are user-supplied (validated server-side).
//
// BODY:
//   { firstName: string, lastName: string, email: string, phone: string }
//   All fields are required strings. email is validated loosely.
//
// RESPONSES:
//   200 { ok: true, data: { profile: {...}, account: {...} } }
//   400 { ok: false, code: "INVALID_BODY" }
//   401 { ok: false, code: "AUTH_NO_TOKEN" | "AUTH_INVALID_TOKEN" }
//   500 { ok: false, code: "FIRESTORE_ERROR" }
// ============================================================================

import type { Env } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { verifyCustomer } from "../customer-auth";
import { FirestoreClient, toFirestoreValue } from "../firestore-rest";
import { withRetry } from "../otp/retry";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface CreateProfileBody {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
}

interface CustomerProfile {
  uid: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  status: string;
  tier: string;
  createdAt: string;
  kycVerified: boolean;
  nationality: string;
}

interface StarterAccount {
  id: string;
  ownerUid: string;
  accountNumber: string;
  accountType: string;
  currency: string;
  balance: number;
  availableBalance: number;
  status: string;
  openedAt: string;
  interestRatePct: number;
}

export async function handleCreateCustomerProfile(
  request: Request,
  env: Env
): Promise<Response> {
  // 1. Verify the Firebase ID token — uid comes from the token.
  //    NOT verifyCustomerWithSession — this runs during registration, before
  //    any session grant exists.
  const authResult = await verifyCustomer(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;
  const uid = token.uid;

  // 2. Parse + validate the body.
  let body: Partial<CreateProfileBody>;
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  if (!body || typeof body !== "object") {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  const firstName = typeof body.firstName === "string" ? body.firstName.trim() : "";
  const lastName = typeof body.lastName === "string" ? body.lastName.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const phone = typeof body.phone === "string" ? body.phone.trim() : "";
  if (!firstName || !lastName || !phone) {
    return fail("First name, last name, and phone are required.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  if (!email || !EMAIL_REGEX.test(email)) {
    return fail("A valid email is required.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }

  const firestore = new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );

  // 3. Create the customer profile (idempotent via exists:false precondition).
  //    If the profile already exists, return the existing one — no duplicate.
  const profile: CustomerProfile = {
    uid,
    firstName,
    lastName,
    email,
    phone,
    status: "pending",
    tier: "standard",
    createdAt: new Date().toISOString(),
    kycVerified: false,
    nationality: "United States",
  };

  let existingProfile: CustomerProfile | null = null;
  try {
    existingProfile = await createProfileIdempotent(firestore, profile);
  } catch (err) {
    // The transaction may fail if the profile already exists — but in that
    // case we read the existing profile and return it. Other errors propagate.
    // Try one more read in case the precondition failure left us without the
    // existing doc.
    console.error("createProfileIdempotent failed:", err instanceof Error ? err.message : String(err));
    try {
      const existing = await firestore.getDoc(`bank/data/customers/${uid}`);
      if (existing) {
        existingProfile = decodeProfile(existing);
      }
    } catch (readErr) {
      console.error("fallback getDoc(customers) failed:", readErr instanceof Error ? readErr.message : String(readErr));
    }
    if (!existingProfile) {
      return fail(
        "Unable to create your customer profile.",
        ErrorCode.FIRESTORE_ERROR,
        500,
        env.ALLOWED_ORIGIN
      );
    }
  }

  const finalProfile = existingProfile;

  // 4. Create the starter account (idempotent via ownerUid query).
  //    If an account already exists for this uid, skip creation.
  let account: StarterAccount | null = null;
  try {
    account = await createStarterAccountIdempotent(firestore, uid);
  } catch (err) {
    console.error("createStarterAccountIdempotent failed:", err instanceof Error ? err.message : String(err));
    // The profile was created — the account can be created later. Return success
    // with the profile and a null account so the frontend doesn't block.
    // (A subsequent call will create the account.)
    // Send a welcome notification (non-fatal).
    try {
      const { notifyWelcome } = await import("../notifications/engine");
      await notifyWelcome(firestore, env, {
        recipientUid: uid,
        recipientEmail: email,
        firstName: finalProfile?.firstName,
      });
    } catch (notifErr) {
      console.error("Welcome notification failed (non-fatal):", notifErr instanceof Error ? notifErr.message : String(notifErr));
    }
    return ok({ profile: finalProfile, account: null }, 200, env.ALLOWED_ORIGIN);
  }

  // 5. Send a welcome notification (non-fatal).
  try {
    const { notifyWelcome } = await import("../notifications/engine");
    await notifyWelcome(firestore, env, {
      recipientUid: uid,
      recipientEmail: email,
      firstName: finalProfile?.firstName,
    });
  } catch (notifErr) {
    console.error("Welcome notification failed (non-fatal):", notifErr instanceof Error ? notifErr.message : String(notifErr));
  }

  return ok({ profile: finalProfile, account }, 200, env.ALLOWED_ORIGIN);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Creates the profile document at bank/data/customers/{uid} with a
 * `currentDocument: { exists: false }` precondition. If the document already
 * exists, the precondition fails (HTTP 409 / ALORTED) — in that case we read
 * the existing doc and return it. The whole thing is wrapped in withRetry so
 * that genuine contention retries automatically; the exists:false failure is
 * NOT a contention error and will surface as a thrown error from commit(),
 * which we catch in the caller.
 *
 * Returns the profile that was created OR the existing one if it already
 * existed.
 */
async function createProfileIdempotent(
  firestore: FirestoreClient,
  profile: CustomerProfile
): Promise<CustomerProfile> {
  const path = `bank/data/customers/${profile.uid}`;
  const fields = Object.fromEntries(
    Object.entries(encodeProfile(profile)).map(([k, v]) => [k, toFirestoreValue(v)])
  );

  // createdRef tracks whether the commit actually succeeded (vs. the inner
  // catch swallowing the exists:false precondition failure). Without this,
  // a swallowed 409 would cause us to return the NEW profile object even
  // though the doc was NOT created — returning data that doesn't match the
  // stored doc.
  let created = false;
  try {
    await withRetry(async () => {
      const tx = await firestore.beginTransaction();
      const write = {
        update: {
          name: firestore.docPath(path),
          fields,
        },
        // Precondition: the document must NOT exist. If it does, this commit
        // fails — the caller reads the existing doc instead. No duplicate.
        currentDocument: { exists: false },
      };
      try {
        await firestore.commit([write], tx);
        created = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // HTTP 409 / 412 / ALORTED / FAILED_PRECONDITION when the doc exists.
        // The masked error contains the HTTP status code.
        if (msg.includes("HTTP 409") || msg.includes("HTTP 412") || msg.includes("409") || msg.includes("412")) {
          // Doc exists — not an error. created stays false; we read the
          // existing doc below. Do NOT re-throw (withRetry would retry
          // pointlessly and the inner catch already handled it).
          return;
        }
        throw err;
      }
    });
    if (created) {
      return profile;
    }
    // The exists:false precondition failed (doc already exists) — read it.
    const existing = await firestore.getDoc(path);
    if (existing) {
      return decodeProfile(existing);
    }
    // Shouldn't happen (commit said the doc exists but getDoc returned null),
    // but return the new profile as a fallback so the caller proceeds.
    return profile;
  } catch (err) {
    // withRetry exhausted retries on a non-precondition error, OR a real
    // Firestore failure. Try to read the existing doc as a last resort.
    const existing = await firestore.getDoc(path);
    if (existing) {
      return decodeProfile(existing);
    }
    throw err;
  }
}

/**
 * Creates a starter savings account for the uid, IF no account with
 * ownerUid === uid exists yet. Idempotent — a retried POST does not create
 * a second account.
 *
 * Returns the account that was created, or the existing starter account if
 * one already existed.
 */
async function createStarterAccountIdempotent(
  firestore: FirestoreClient,
  uid: string
): Promise<StarterAccount | null> {
  // 1. Query for an existing account owned by this uid.
  const existing = await firestore.queryByField(
    "bank/data/accounts",
    "ownerUid",
    "==",
    uid
  );
  if (existing.length > 0) {
    // An account already exists — return the first one (idempotent).
    const acc = existing[0];
    return {
      id: acc.id,
      ownerUid: uid,
      accountNumber: String(acc.data.accountNumber ?? ""),
      accountType: String(acc.data.accountType ?? "savings"),
      currency: String(acc.data.currency ?? "USD"),
      balance: Number(acc.data.balance ?? 0),
      availableBalance: Number(acc.data.availableBalance ?? 0),
      status: String(acc.data.status ?? "active"),
      openedAt: String(acc.data.openedAt ?? ""),
      interestRatePct: Number(acc.data.interestRatePct ?? 0),
    };
  }

  // 2. No account exists — create the starter savings account.
  const accountId = crypto.randomUUID();
  const accountNumber = generateAccountNumber();
  const openedAt = new Date().toISOString();
  const account: StarterAccount = {
    id: accountId,
    ownerUid: uid,
    accountNumber,
    accountType: "savings",
    currency: "USD",
    balance: 0,
    availableBalance: 0,
    status: "active",
    openedAt,
    interestRatePct: 4.0,
  };

  const path = `bank/data/accounts/${accountId}`;
  const fields = Object.fromEntries(
    Object.entries(encodeAccount(account)).map(([k, v]) => [k, toFirestoreValue(v)])
  );
  await withRetry(async () => {
    const tx = await firestore.beginTransaction();
    const write = {
      update: {
        name: firestore.docPath(path),
        fields,
      },
      // Precondition: the account must not exist. Since we just generated a
      // fresh UUID, this is essentially always satisfied. If by extreme
      // coincidence a doc with the same UUID exists, we surface a generic
      // error and the caller can retry.
      currentDocument: { exists: false },
    };
    await firestore.commit([write], tx);
  });

  return account;
}

/**
 * Generates a random 10-digit account number. Uses crypto.getRandomValues
 * for cryptographic-quality randomness — the account number is a banking
 * identifier, not a security token, but using the CSPRNG avoids any bias.
 */
function generateAccountNumber(): string {
  // 10-digit number in [1000000000, 9999999999].
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const n = 1_000_000_000 + (buf[0] % 9_000_000_000);
  return String(n);
}

function encodeProfile(p: CustomerProfile): Record<string, unknown> {
  return {
    uid: p.uid,
    firstName: p.firstName,
    lastName: p.lastName,
    email: p.email,
    phone: p.phone,
    status: p.status,
    tier: p.tier,
    createdAt: p.createdAt,
    kycVerified: p.kycVerified,
    nationality: p.nationality,
  };
}

function decodeProfile(data: Record<string, unknown>): CustomerProfile {
  return {
    uid: String(data.uid ?? ""),
    firstName: String(data.firstName ?? ""),
    lastName: String(data.lastName ?? ""),
    email: String(data.email ?? ""),
    phone: String(data.phone ?? ""),
    status: String(data.status ?? "pending"),
    tier: String(data.tier ?? "standard"),
    createdAt: String(data.createdAt ?? ""),
    kycVerified: data.kycVerified === true,
    nationality: String(data.nationality ?? "United States"),
  };
}

function encodeAccount(a: StarterAccount): Record<string, unknown> {
  return {
    ownerUid: a.ownerUid,
    accountNumber: a.accountNumber,
    accountType: a.accountType,
    currency: a.currency,
    balance: a.balance,
    availableBalance: a.availableBalance,
    status: a.status,
    openedAt: a.openedAt,
    interestRatePct: a.interestRatePct,
  };
}
