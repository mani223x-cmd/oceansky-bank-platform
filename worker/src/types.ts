// ============================================================================
// OceanSky Bank Worker — Shared Types
// ============================================================================

/**
 * Environment bindings for the Worker.
 * Non-secret values come from [vars] in wrangler.toml.
 * Secret values are set via `wrangler secret put` and are NOT in the repo.
 */
export interface Env {
  // Non-secret (from wrangler.toml [vars])
  ALLOWED_ORIGIN: string;
  FIREBASE_PROJECT_ID: string;
  // The OceanSky app origin — used as the continueUrl for Firebase password
  // reset links so they redirect back into the app's ResetPassword page.
  // For local dev: http://localhost:3000 ; for prod: https://oceansky-bank-platform.vercel.app/
  APP_URL: string;
  // Resend sender address. Defaults to onboarding@resend.dev (Resend testing
  // sender) when empty. Switch to a verified OceanSky domain later.
  RESEND_FROM_EMAIL: string;

  // Secrets (set via `wrangler secret put`)
  FIREBASE_CLIENT_EMAIL: string;
  FIREBASE_PRIVATE_KEY: string;
  // Resend API key — never logged, never exposed to the frontend.
  RESEND_API_KEY: string;
  // High-entropy server secret used to HMAC-hash OTP codes before storage.
  // Never logged, never exposed to the frontend.
  OTP_HASH_SECRET: string;

  // Optional KV namespace for caching Firebase public keys
  FIREBASE_CERTS_CACHE?: KVNamespace;
}

/**
 * The decoded payload of a verified Firebase ID token.
 * Standard Firebase claims plus custom claims set via the Admin SDK.
 */
export interface VerifiedToken {
  uid: string;
  email: string;
  emailVerified: boolean;
  issuer: string;
  audience: string;
  issuedAt: number;
  expiresAt: number;
  // auth_time from the Firebase ID token — the time the user LAST
  // authenticated (signed in with password). Token refreshes do NOT
  // change auth_time. Only a fresh sign-in produces a new auth_time.
  // Used to bind OTP session grants to the actual authentication event,
  // so a stale grant from a previous session cannot authorize a new one.
  authTime: number;
  // Custom claims (set via setCustomUserClaims)
  admin: boolean;
  role?: string;
  department?: string;
}

/**
 * A verified admin user, extracted from a VerifiedToken where admin === true.
 */
export interface VerifiedAdmin {
  uid: string;
  email: string;
  admin: true;
  role?: string;
  department?: string;
}

/**
 * ServiceResult envelope — matches the frontend's service contract.
 * Every Worker endpoint returns this shape in the JSON body.
 */
export interface ServiceResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: string;
}

/**
 * Error codes used across the Worker. The frontend already handles
 * ServiceResult.code strings for routing and display.
 */
export const ErrorCode = {
  AUTH_NO_TOKEN: "AUTH_NO_TOKEN",
  AUTH_INVALID_TOKEN: "AUTH_INVALID_TOKEN",
  AUTH_TOKEN_EXPIRED: "AUTH_TOKEN_EXPIRED",
  AUTH_WRONG_PROJECT: "AUTH_WRONG_PROJECT",
  AUTH_NOT_ADMIN: "AUTH_NOT_ADMIN",
  NO_IDEMPOTENCY_KEY: "NO_IDEMPOTENCY_KEY",
  INVALID_IDEMPOTENCY_KEY: "INVALID_IDEMPOTENCY_KEY",
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  IDEMPOTENCY_PAYLOAD_MISMATCH: "IDEMPOTENCY_PAYLOAD_MISMATCH",
  ACCOUNT_NOT_FOUND: "ACCOUNT_NOT_FOUND",
  ACCOUNT_CUSTOMER_MISMATCH: "ACCOUNT_CUSTOMER_MISMATCH",
  ACCOUNT_NOT_ACTIVE: "ACCOUNT_NOT_ACTIVE",
  ACCOUNT_CORRUPTED: "ACCOUNT_CORRUPTED",
  CURRENCY_MISMATCH: "CURRENCY_MISMATCH",
  SELF_CREDIT_FORBIDDEN: "SELF_CREDIT_FORBIDDEN",
  SELF_DEBIT_FORBIDDEN: "SELF_DEBIT_FORBIDDEN",
  INSUFFICIENT_BALANCE: "INSUFFICIENT_BALANCE",
  INVALID_AMOUNT: "INVALID_AMOUNT",
  INVALID_CURRENCY: "INVALID_CURRENCY",
  INVALID_REASON: "INVALID_REASON",
  INVALID_CUSTOMER: "INVALID_CUSTOMER",
  INVALID_ACCOUNT: "INVALID_ACCOUNT",
  INVALID_REFERENCE: "INVALID_REFERENCE",
  INVALID_REFERENCE_FORMAT: "INVALID_REFERENCE_FORMAT",
  INVALID_BODY: "INVALID_BODY",
  AMOUNT_PRECISION_EXCEEDED: "AMOUNT_PRECISION_EXCEEDED",
  DUPLICATE_REFERENCE: "DUPLICATE_REFERENCE",
  TXN_CONFLICT: "TXN_CONFLICT",
  FIRESTORE_ERROR: "FIRESTORE_ERROR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  NOT_FOUND: "NOT_FOUND",
  FORBIDDEN_ORIGIN: "FORBIDDEN_ORIGIN",
  INVALID_QUERY_PARAM: "INVALID_QUERY_PARAM",
  INVALID_PAGINATION: "INVALID_PAGINATION",
  INVALID_DATE_RANGE: "INVALID_DATE_RANGE",
  // Auth infrastructure upgrade (Resend + OTP)
  OTP_NOT_CONFIGURED: "OTP_NOT_CONFIGURED",
  OTP_COOLDOWN: "OTP_COOLDOWN",
  OTP_EXPIRED: "OTP_EXPIRED",
  OTP_INVALID: "OTP_INVALID",
  OTP_LOCKED: "OTP_LOCKED",
  OTP_NO_ACTIVE: "OTP_NO_ACTIVE",
  OTP_NOT_SENT: "OTP_NOT_SENT",
  RATE_LIMITED: "RATE_LIMITED",
  EMAIL_SEND_FAILED: "EMAIL_SEND_FAILED",
  RESET_LINK_FAILED: "RESET_LINK_FAILED",
  INVALID_EMAIL: "INVALID_EMAIL",
  FIREBASE_ADMIN_FAILED: "FIREBASE_ADMIN_FAILED",
  // The OTP was verified correctly, but the Firebase emailVerified update
  // failed (transient Identity Toolkit error). The challenge was reactivated
  // so the user can retry with the same code. The frontend should tell the
  // user "code was correct, please try again" — NOT "incorrect code."
  OTP_VERIFIED_UPDATE_FAILED: "OTP_VERIFIED_UPDATE_FAILED",
  // The verify-otp Worker endpoint exhausted all Firestore transaction
  // retries (409 ABORTED contention). This is a TRANSIENT failure — the
  // challenge was NOT consumed (the verifyChallenge transaction threw
  // before committing). The user should retry the SAME code; no new OTP
  // request is needed. The frontend must NOT show "Incorrect code."
  OTP_TRANSIENT_FAILURE: "OTP_TRANSIENT_FAILURE",
  // Session grant errors
  OTP_SESSION_REQUIRED: "OTP_SESSION_REQUIRED",
  OTP_SESSION_EXPIRED: "OTP_SESSION_EXPIRED",
  OTP_PURPOSE_MISMATCH: "OTP_PURPOSE_MISMATCH",
  CUSTOMER_PROFILE_EXISTS: "CUSTOMER_PROFILE_EXISTS",
  CUSTOMER_PROFILE_NOT_FOUND: "CUSTOMER_PROFILE_NOT_FOUND",
} as const;

export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];
