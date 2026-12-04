// ============================================================================
// OceanSky Bank — OTP Challenge Store (Firestore-backed, atomic)
// ----------------------------------------------------------------------------
// Stores HMAC-hashed OTP challenges in Cloud Firestore using atomic
// transactions. This is the AUTHORITATIVE store — Worker in-memory state is
// never used, because Worker isolates are not guaranteed to persist between
// requests.
//
// DATA MODEL:
//   Collection: bank/data/otp-challenges
//   Document ID: the Firebase UID (one active challenge per user at a time).
//
//   Fields:
//     uid              string   — Firebase UID (matches doc ID, denormalized for query).
//     emailNormalized  string   — lowercased, trimmed email.
//     otpHash          string   — HMAC-SHA256 hex of the OTP (NEVER plaintext).
//     createdAt        number   — epoch ms when the challenge was issued.
//     expiresAt        number   — epoch ms when the challenge expires.
//     lastSentAt       number   — epoch ms of the most recent send (for cooldown).
//     attempts         integer  — wrong-code attempts so far.
//     status           string   — "active" | "consumed" | "expired" | "locked".
//
// INVARIANTS (enforced transactionally):
//   - Single-use:        a challenge transitions to "consumed" exactly once.
//   - Max attempts:      5 wrong attempts → status "locked", no further tries.
//   - Expiry:            after expiresAt, the challenge is dead.
//   - Resend cooldown:   a new OTP can only be issued if lastSentAt is older
//                        than RESEND_COOLDOWN_MS (60s). The first-ever issue
//                        for a UID (no existing doc) has no cooldown.
//   - New invalidates old: issuing a new OTP overwrites the previous challenge
//                        document (single doc per UID), so the old code can no
//                        longer be verified even if it had remaining attempts.
//
// WHY A SINGLE DOC PER UID (not one doc per challenge):
//   - "New OTP invalidates the previous active challenge" is enforced trivially
//     by overwriting the same document. A per-challenge design would require a
//     query + multi-doc transaction to mark all prior challenges invalid.
//   - One UID ↔ at most one active challenge is exactly the security property
//     we want.
//
// ALL mutations happen inside a Firestore transaction (beginTransaction +
// batchGet + commit). This guarantees that two concurrent verify-otp requests
// for the same user cannot both consume the challenge, and two concurrent
// send-otp requests cannot bypass the cooldown.
// ============================================================================

import { FirestoreClient, toFirestoreValue } from "../firestore-rest";
import { hashOtp, verifyOtpHash, OTP_CONFIG } from "./otp";
import { withRetry } from "./retry";
import type { SessionPurpose } from "./session-grant";

const COLLECTION = "bank/data/otp-challenges";

export type ChallengeStatus = "active" | "consumed" | "expired" | "locked";

export interface ChallengeRecord {
  uid: string;
  emailNormalized: string;
  otpHash: string;
  createdAt: number;
  expiresAt: number;
  lastSentAt: number;
  attempts: number;
  status: ChallengeStatus;
  purpose: SessionPurpose; // "registration" or "signin" — prevents cross-purpose reuse
  authTime: number; // Firebase auth_time from the verified token — binds the challenge to the authentication event
}

export interface IssueResult {
  ok: boolean;
  otp?: string; // plaintext — returned ONLY so the caller can email it; never logged
  issuedAt?: number; // epoch ms when the challenge was created (for idempotency keys)
  cooldownRemainingMs?: number;
  error?: string;
}

export interface VerifyResult {
  ok: boolean;
  error?: string;
  attemptsRemaining?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowMs(): number {
  return Date.now();
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function docPath(uid: string): string {
  return `${COLLECTION}/${uid}`;
}

function decodeChallenge(data: Record<string, unknown> | null): ChallengeRecord | null {
  if (!data) return null;
  const purpose = String(data.purpose ?? "registration");
  return {
    uid: String(data.uid ?? ""),
    emailNormalized: String(data.emailNormalized ?? ""),
    otpHash: String(data.otpHash ?? ""),
    createdAt: Number(data.createdAt ?? 0),
    expiresAt: Number(data.expiresAt ?? 0),
    lastSentAt: Number(data.lastSentAt ?? 0),
    attempts: Number(data.attempts ?? 0),
    status: (data.status as ChallengeStatus) ?? "active",
    purpose: (purpose === "signin" ? "signin" : "registration") as SessionPurpose,
    authTime: Number(data.authTime ?? 0),
  };
}

function encodeChallenge(rec: ChallengeRecord): Record<string, unknown> {
  return {
    uid: rec.uid,
    emailNormalized: rec.emailNormalized,
    otpHash: rec.otpHash,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    lastSentAt: rec.lastSentAt,
    attempts: rec.attempts,
    status: rec.status,
    purpose: rec.purpose,
    authTime: rec.authTime,
  };
}

// ---------------------------------------------------------------------------
// Issue a new challenge (atomic, with cooldown + previous-challenge invalidation)
// ---------------------------------------------------------------------------

/**
 * Atomically issues a new OTP challenge for a UID.
 *
 * Rules enforced inside the transaction:
 *   - If an active challenge exists and was sent less than RESEND_COOLDOWN_MS
 *     ago, the request is rejected (cooldown). The previous OTP stays valid.
 *   - Otherwise a new challenge is generated and OVERWRITES the existing doc,
 *     invalidating any previous active OTP (single-use-by-supersede).
 *
 * @returns The plaintext OTP on success, so the caller can deliver it via
 *          Resend. The plaintext is NEVER stored and NEVER logged by this module.
 */
export async function issueChallenge(
  firestore: FirestoreClient,
  uid: string,
  email: string,
  secret: string,
  purpose: SessionPurpose,
  authTime: number
): Promise<IssueResult> {
  // The transactional body is wrapped with withRetry so that a 409 ABORTED
  // (contention with a concurrent verify/send for the same UID) triggers a
  // fresh transaction that re-reads the latest challenge state. This does NOT
  // weaken the cooldown or single-use protection — each retry sees the
  // latest document and re-validates all preconditions.
  //
  // SECURITY: The `authTime` parameter is derived from the verified Firebase
  // token's auth_time claim. It binds this challenge to the specific
  // authentication event, so a challenge issued during one sign-in cannot be
  // verified using a token from a different sign-in (different auth_time).
  return withRetry(async () => {
    const normalized = normalizeEmail(email);
    const tx = await firestore.beginTransaction();
    const path = docPath(uid);

    const existing = await firestore.getDocInTransaction(path, tx);
    const existingRec = decodeChallenge(existing.data ?? null);

    const t = nowMs();
    if (existingRec && existingRec.status === "active" && existingRec.purpose === purpose && existingRec.authTime === authTime && t - existingRec.lastSentAt < OTP_CONFIG.RESEND_COOLDOWN_MS) {
      // Cooldown — do not issue a new code. The previous one is still valid.
      return {
        ok: false,
        cooldownRemainingMs: OTP_CONFIG.RESEND_COOLDOWN_MS - (t - existingRec.lastSentAt),
        error: "A code was recently sent. Please wait before requesting another.",
      };
    }

    const otp = generateOtpInternal();
    const otpHash = await hashOtp(otp, secret);

    const rec: ChallengeRecord = {
      uid,
      emailNormalized: normalized,
      otpHash,
      createdAt: t,
      expiresAt: t + OTP_CONFIG.EXPIRY_MS,
      lastSentAt: t,
      attempts: 0,
      status: "active",
      purpose,
      authTime,
    };

    // overwrite == create-or-replace; a previous active challenge is implicitly
    // invalidated because its hash no longer matches any stored document.
    const write = {
      update: {
        name: firestore.docPath(path),
        fields: Object.fromEntries(
          Object.entries(encodeChallenge(rec)).map(([k, v]) => [k, toFirestoreValue(v)])
        ),
      },
      // No precondition — we intentionally allow overwrite.
    };

    await firestore.commit([write], tx);

    return { ok: true, otp, issuedAt: t };
  });
}

// ---------------------------------------------------------------------------
// Verify a challenge (atomic, with attempt counting + single-use consumption)
// ---------------------------------------------------------------------------

/**
 * Atomically verifies a submitted OTP against the stored challenge.
 *
 * Rules enforced inside the transaction:
 *   - No active challenge → reject.
 *   - Expired → mark expired, reject.
 *   - Already consumed / locked / expired → reject.
 *   - Wrong code → increment attempts atomically. If attempts reach MAX_ATTEMPTS,
 *     mark locked. Reject.
 *   - Correct code → mark consumed. Success.
 *
 * The whole read-modify-write happens in a single Firestore transaction, so
 * two concurrent verify requests for the same UID cannot both succeed and
 * cannot race on the attempt counter.
 */
export async function verifyChallenge(
  firestore: FirestoreClient,
  uid: string,
  submittedOtp: string,
  secret: string,
  expectedPurpose: SessionPurpose,
  expectedAuthTime: number
): Promise<VerifyResult> {
  // The transactional body is wrapped with withRetry so that a 409 ABORTED
  // (contention with a concurrent verify/send for the same UID) triggers a
  // fresh transaction that re-reads the latest challenge state and
  // re-validates all preconditions.
  //
  // SECURITY:
  //   - The `expectedPurpose` parameter prevents a registration OTP from being
  //     accepted as a sign-in OTP and vice versa.
  //   - The `expectedAuthTime` parameter binds verification to the same
  //     authentication event that issued the challenge. If the challenge was
  //     issued during a different sign-in (different auth_time), verification
  //     is rejected WITHOUT consuming the challenge — the challenge remains
  //     valid for its original auth_time.
  return withRetry(async () => {
    const tx = await firestore.beginTransaction();
    const path = docPath(uid);
    const existing = await firestore.getDocInTransaction(path, tx);
    const rec = decodeChallenge(existing.data ?? null);

    if (!rec) {
      return { ok: false, error: "No active verification code. Request a new one." };
    }

    // PURPOSE GATE: reject if the challenge purpose doesn't match the expected
    // purpose. A registration OTP cannot authorize a sign-in and vice versa.
    // This check does NOT consume the challenge — it returns before the OTP
    // hash is verified.
    if (rec.purpose !== expectedPurpose) {
      return { ok: false, error: "This verification code is not valid for the requested action. Please request a new code." };
    }

    // AUTH_TIME GATE: reject if the challenge's authTime doesn't match the
    // verified token's auth_time. This prevents a challenge issued during one
    // sign-in from being verified with a token from a different sign-in.
    // This check does NOT consume the challenge — it returns before the OTP
    // hash is verified, so the challenge remains valid for its original
    // authentication event.
    if (rec.authTime !== expectedAuthTime) {
      return { ok: false, error: "This verification code was issued for a different session. Please request a new code." };
    }

    const t = nowMs();

    // Status gate — once consumed/locked/expired, the challenge is dead.
    if (rec.status === "consumed") {
      return { ok: false, error: "This code has already been used. Request a new one." };
    }
    if (rec.status === "locked") {
      return { ok: false, error: "Too many incorrect attempts. Request a new code." };
    }
    if (rec.status === "expired" || t >= rec.expiresAt) {
      // Persist the expired status (best-effort; still rejected below).
      await commitStatus(firestore, path, rec, "expired", tx, existing.updateTime);
      return { ok: false, error: "This code has expired. Request a new one." };
    }

    const matches = await verifyOtpHash(submittedOtp, secret, rec.otpHash);

    if (!matches) {
      const newAttempts = rec.attempts + 1;
      const locked = newAttempts >= OTP_CONFIG.MAX_ATTEMPTS;
      const updated: ChallengeRecord = {
        ...rec,
        attempts: newAttempts,
        status: locked ? "locked" : "active",
      };
      await commitRecord(firestore, path, updated, tx, existing.updateTime);
      return {
        ok: false,
        error: locked
          ? "Too many incorrect attempts. Request a new code."
          : "Incorrect code.",
        attemptsRemaining: Math.max(0, OTP_CONFIG.MAX_ATTEMPTS - newAttempts),
      };
    }

    // Correct — consume the challenge.
    const consumed: ChallengeRecord = { ...rec, status: "consumed" };
    await commitRecord(firestore, path, consumed, tx, existing.updateTime);
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Internal commit helpers (kept inside the same transaction)
// ---------------------------------------------------------------------------

async function commitRecord(
  firestore: FirestoreClient,
  path: string,
  rec: ChallengeRecord,
  tx: string,
  updateTime?: string
): Promise<void> {
  const write: Record<string, unknown> = {
    update: {
      name: firestore.docPath(path),
      fields: Object.fromEntries(
        Object.entries(encodeChallenge(rec)).map(([k, v]) => [k, toFirestoreValue(v)])
      ),
    },
  };
  // updateTime precondition prevents a lost-update race where another request
  // modified the doc between our read and our commit. If the precondition
  // fails, Firestore rejects the commit and the caller will retry / re-read.
  //
  // The Firestore REST API Write object field is "currentDocument" (a
  // Precondition), NOT "currentUpdate". The Precondition object contains
  // only { updateTime } — it does NOT have a "name" field (the document name
  // is already in update.name). Using "currentUpdate" or adding a "name"
  // causes Firestore to reject the commit with:
  //   "Unknown name \"currentUpdate\" at 'writes[0]': Cannot find field."
  if (updateTime) {
    write.currentDocument = { updateTime };
  }
  await firestore.commit([write], tx);
}

async function commitStatus(
  firestore: FirestoreClient,
  path: string,
  rec: ChallengeRecord,
  status: ChallengeStatus,
  tx: string,
  updateTime?: string
): Promise<void> {
  await commitRecord(firestore, path, { ...rec, status }, tx, updateTime);
}

// Imported here (not at top) to keep generateOtp test-mockable independently
// of this module's import graph. Implemented as a thin wrapper so the OTP
// module remains the single source of the generation algorithm.
import { generateOtp } from "./otp";
function generateOtpInternal(): string {
  return generateOtp();
}

export { OTP_CONFIG };
