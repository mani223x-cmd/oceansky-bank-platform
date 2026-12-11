// ============================================================================
// OceanSky Bank — Service Layer (Mock Implementation)
// ----------------------------------------------------------------------------
// This is a MOCK service layer. Every method simulates a backend call with a
// small artificial delay and operates on the in-memory mock dataset at
// /src/lib/mock.
//
// REPLACING WITH A REAL BACKEND:
//   Each exported function here corresponds to a future REST/GraphQL endpoint.
//   The function signatures are stable contracts — to swap in a real backend,
//   replace the body of each function with a `fetch("/api/...")` call without
//   touching the calling UI components. See ARCHITECTURE.md for the mapping.
// ============================================================================
import { v4 as uuid } from "uuid";
import { useAuthStore } from "@/lib/store/auth.store";
import { auth } from "@/lib/firebase";
import { getAuthToken } from "@/lib/auth-helpers";
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as firebaseSignOut,
  getIdTokenResult,
  reload as firebaseReload,
  getIdToken as firebaseGetIdToken,
} from "firebase/auth";
import {
  MOCK_ACCOUNTS,
  MOCK_ADMIN_USERS,
  MOCK_AUDIT_LOGS,
  MOCK_BANK_SETTINGS,
  MOCK_BENEFICIARIES,
  MOCK_BILL_PAYMENTS,
  MOCK_BILLERS,
  MOCK_CAMPAIGNS,
  MOCK_CARD_TXNS,
  MOCK_CARDS,
  MOCK_CHAT_MESSAGES,
  MOCK_FAQS,
  MOCK_NOTIFICATIONS,
  MOCK_NOTIFICATION_PREFS,
  MOCK_RISK_CASES,
  MOCK_STATEMENTS,
  MOCK_TICKETS,
  MOCK_TRANSACTIONS,
  MOCK_USER_SESSIONS,
  MOCK_USERS,
  nextId,
} from "@/lib/mock";
import type {
  Account,
  AdminUser,
  AppNotification,
  NotificationPreferences,
  NotificationType,
  AuditLogEntry,
  BankCard,
  BankSettings,
  Beneficiary,
  BillPayment,
  Biller,
  Campaign,
  CardTransaction,
  ChatMessage,
  CreditAccountPayload,
  CreditAccountResult,
  DebitAccountPayload,
  DebitAccountResult,
  AdminAccountSummary,
  LedgerTransactionListResponse,
  LedgerTransactionDetailResponse,
  FAQItem,
  RiskCase,
  RiskLevel,
  ServiceResult,
  Statement,
  SupportTicket,
  TicketPriority,
  Transaction,
  TransferRequest,
  TransferResult,
  User,
  UserSession,
} from "@/lib/types";

// In-memory mutable store (so customer/admin actions persist across screens)
const db = {
  users: [...MOCK_USERS],
  accounts: [...MOCK_ACCOUNTS],
  transactions: [...MOCK_TRANSACTIONS],
  beneficiaries: [...MOCK_BENEFICIARIES],
  cards: [...MOCK_CARDS],
  cardTxns: [...MOCK_CARD_TXNS],
  billers: [...MOCK_BILLERS],
  billPayments: [...MOCK_BILL_PAYMENTS],
  notifications: [...MOCK_NOTIFICATIONS],
  notificationPrefs: [...MOCK_NOTIFICATION_PREFS],
  tickets: [...MOCK_TICKETS],
  messages: [...MOCK_CHAT_MESSAGES],
  faqs: [...MOCK_FAQS],
  statements: [...MOCK_STATEMENTS],
  campaigns: [...MOCK_CAMPAIGNS],
  admins: [...MOCK_ADMIN_USERS],
  riskCases: [...MOCK_RISK_CASES],
  auditLogs: [...MOCK_AUDIT_LOGS],
  settings: { ...MOCK_BANK_SETTINGS },
  sessions: [...MOCK_USER_SESSIONS],
};

function delay<T>(value: T, ms: number = process.env.NODE_ENV === "production" ? 0 : 350): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

function ok<T>(data: T): ServiceResult<T> {
  return { ok: true, data };
}
function err<T>(error: string, code?: string): ServiceResult<T> {
  return { ok: false, error, code };
}

// ----------------------------------------------------------------------------
// AUTH SERVICE (Auth Infrastructure Upgrade — Resend + six-digit OTP)
// ----------------------------------------------------------------------------
// Uses the Firebase client SDK for email/password authentication ONLY.
// Email verification and password-reset delivery are handled by the
// Cloudflare Worker, which:
//   - generates cryptographically secure six-digit OTPs,
//   - stores HMAC-hashed OTP challenges in Firestore (atomic, single-use),
//   - delivers OceanSky-branded emails via Resend,
//   - marks Firebase emailVerified=true via Identity Toolkit after OTP success.
//
// The frontend NEVER independently declares an account verified. The Worker
// is the authority: verifyOtp() only returns success after the Worker has
// BOTH validated the OTP AND updated Firebase's emailVerified flag. The
// frontend then reloads the Firebase user + force-refreshes the ID token so
// onAuthStateChanged fires with emailVerified=true.
//
// VERIFICATION GATE:
//   Dashboard access requires emailVerified === true (enforced in OceanSkyApp).
//   Unverified users are routed to the OTP screen. Refresh / direct URL
//   navigation cannot bypass the gate — it is derived from Firebase state.
// ----------------------------------------------------------------------------

interface SendOtpResult {
  sent: boolean;
  cooldownSeconds?: number;
}

interface VerifyOtpSuccess {
  verified: boolean;
  sessionSecret?: string;
}

interface CheckSessionResult {
  authorized: boolean;
  purpose?: string | null;
}

type OtpPurpose = "registration" | "signin";

export const authService = {
  async login(email: string, password: string): Promise<ServiceResult<{ userId: string; emailVerified: boolean; requiresOtp: boolean }>> {
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      // ALWAYS clear any previous session authorization and secret BEFORE
      // requesting a fresh signin OTP. This ensures that even if the previous
      // session's secret is still in sessionStorage (e.g. the user refreshed
      // after a previous login but before logging out), it cannot leak into
      // the new session. The new OTP verification will set a fresh secret.
      useAuthStore.getState().setSessionSecret(null);
      useAuthStore.getState().setSessionAuthorized(false);
      // ALWAYS require a sign-in OTP after a successful Firebase sign-in —
      // even if the user's email is already verified. The Worker creates a
      // session grant bound to the Firebase auth_time after the OTP succeeds.
      // A fresh sign-in produces a new auth_time, so any previous grant is
      // invalidated and a fresh OTP is required.
      //
      // The caller (Login.tsx) navigates to /otp with purpose "signin".
      // We do NOT navigate here — the caller decides the route.
      try {
        await this.requestVerificationOtp("signin");
      } catch {
        // Non-fatal — the OTP screen offers a resend. The user is signed in
        // to Firebase; the OTP screen will retry the send.
      }
      return ok({
        userId: cred.user.uid,
        emailVerified: cred.user.emailVerified,
        requiresOtp: true,
      });
    } catch (e) {
      const code = (e as { code?: string }).code || "";
      if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) {
        return err("Invalid email or password.", "AUTH_INVALID_CREDENTIALS");
      }
      if (code.includes("too-many-requests")) {
        return err("Too many attempts. Please try again later.", "AUTH_RATE_LIMITED");
      }
      if (code.includes("network-request-failed")) {
        return err("Network error. Please check your connection.", "AUTH_NETWORK");
      }
      return err("Sign in failed. Please try again.", "AUTH_FAILED");
    }
  },

  /**
   * Sends (or resends) a six-digit verification OTP to the authenticated
   * user's email via the Worker + Resend. The 60-second resend cooldown is
   * enforced server-side. Returns cooldownSeconds when a recent send is still
   * active so the UI can display a countdown.
   *
   * The `purpose` selects whether this OTP is for registration (marks
   * emailVerified) or signin (creates a session grant). Defaults to
   * "registration" for backwards-compat.
   */
  async sendVerificationEmail(purpose: OtpPurpose = "registration"): Promise<ServiceResult<SendOtpResult>> {
    return this.requestVerificationOtp(purpose);
  },

  /** Alias for sendVerificationEmail — same Worker endpoint. */
  async requestVerificationOtp(purpose: OtpPurpose = "registration"): Promise<ServiceResult<SendOtpResult>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "Verification service is not configured. Set NEXT_PUBLIC_WORKER_URL in your environment variables (Vercel Project Settings → Environment Variables) to the Cloudflare Worker URL.",
        "SERVICE_NOT_CONFIGURED"
      );
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("You must be signed in to request a verification code.", "AUTH_NOT_SIGNED_IN");
    }
    try {
      const res = await fetch(`${workerUrl}/api/auth/send-verification-otp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ purpose }),
      });
      const result = (await res.json()) as ServiceResult<SendOtpResult>;
      return result;
    } catch {
      return err("Unable to reach the verification service.", "NETWORK_ERROR");
    }
  },

  /** Alias for resend — same Worker endpoint (cooldown enforced server-side). */
  async resendVerificationOtp(purpose: OtpPurpose = "registration"): Promise<ServiceResult<SendOtpResult>> {
    return this.requestVerificationOtp(purpose);
  },

  /**
   * Verifies a six-digit OTP submitted by the authenticated user.
   *
   * For purpose "registration": the Worker validates the OTP AND marks the
   * Firebase user's email as verified.
   *
   * For purpose "signin": the Worker validates the OTP AND creates a session
   * grant bound to the Firebase auth_time. The grant authorizes protected
   * customer endpoints (GET /api/customer/accounts, etc.) until the user
   * signs out + back in (new auth_time → grant mismatch → fresh OTP) or the
   * 24h grant TTL elapses.
   *
   * In both cases, the frontend then reloads the Firebase user + force-
   * refreshes the ID token. For signin, the fresh token carries the SAME
   * auth_time (refresh doesn't change auth_time), so the grant remains
   * valid and the session is authorized.
   */
  async verifyOtp(payload: { userId: string; otpCode: string; purpose: OtpPurpose }): Promise<ServiceResult<{ userId: string; verified: boolean }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err("The secure verification service is not configured.", "SERVICE_NOT_CONFIGURED");
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("You must be signed in to verify a code.", "AUTH_NOT_SIGNED_IN");
    }
    const purpose: OtpPurpose = payload.purpose;
    try {
      const res = await fetch(`${workerUrl}/api/auth/verify-otp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ otp: payload.otpCode.trim(), purpose }),
      });
      const result = (await res.json()) as ServiceResult<VerifyOtpSuccess>;
      if (!result.ok || !result.data?.verified) {
        return err(result.error || "Verification failed.", result.code);
      }
      // Store the per-session secret returned by the Worker. It's kept in
      // memory only (via the auth store) and sent via the X-OceanSky-Session
      // header on every protected Worker request. Never persisted to localStorage.
      if (result.data.sessionSecret) {
        useAuthStore.getState().setSessionSecret(result.data.sessionSecret);
        useAuthStore.getState().setSessionAuthorized(true);
      }
      // Fire-and-forget: reload the Firebase user + force-refresh the ID token.
      // These are needed to sync emailVerified (registration) and get a fresh
      // ID token, but they do NOT need to block the success response — the
      // Worker has already verified the OTP, created the session grant, and
      // (for registration) marked emailVerified. The sessionAuthorized flag
      // is already set above, so the dashboard gate opens immediately.
      // onAuthStateChanged will fire when the reload completes and update
      // emailVerified in the auth store.
      const user = auth.currentUser;
      if (user) {
        firebaseReload(user)
          .then(() => firebaseGetIdToken(user, true))
          .catch(() => {
            // Non-fatal — the Worker already did its part. The next
            // onAuthStateChanged fire will pick it up.
          });
      }
      return ok({ userId: payload.userId, verified: true });
    } catch {
      return err("Unable to reach the verification service.", "NETWORK_ERROR");
    }
  },

  /**
   * Checks whether the authenticated user has a valid OTP session grant
   * for the current Firebase auth_time. Called by OceanSkyApp after
   * authReady becomes true to decide whether to render the customer
   * dashboard (authorized) or the OTP screen (not authorized).
   *
   * THREE OUTCOMES (distinguished by the ServiceResult envelope):
   *   - ok({ authorized: true })   — Worker confirmed the session is valid.
   *   - ok({ authorized: false })  — Worker confirmed the session is invalid,
   *                                  expired, revoked, or missing. Also
   *                                  returned when no Worker URL is configured
   *                                  or no Firebase token is available (no
   *                                  backend → no session). The stale session
   *                                  secret is cleared in these cases.
   *   - err("SESSION_CHECK_TRANSIENT" | "NETWORK_ERROR") — temporary failure
   *                                  (fetch threw, Worker returned 5xx, or the
   *                                  response body was malformed). The session
   *                                  secret is NOT cleared and sessionAuthorized
   *                                  is NOT flipped to false — the caller must
   *                                  retry, because the existing session may
   *                                  still be valid and the Worker was simply
   *                                  unavailable. Treating a transient failure
   *                                  as "unauthorized" would expose OTPVerify,
   *                                  which auto-requests an OTP email even
   *                                  though no reauthentication is needed.
   *
   * A 401 from the Worker (AUTH_NO_TOKEN / AUTH_INVALID_TOKEN) means the
   * Firebase ID token itself is rejected — this is a confirmed-unauthorized
   * outcome (the user must sign in again), NOT a transient failure.
   */
  async checkSession(): Promise<ServiceResult<CheckSessionResult>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      // No backend configured — confirmed unauthorized. No session is possible.
      useAuthStore.getState().setSessionAuthorized(false);
      return ok({ authorized: false, purpose: null });
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      // No Firebase token — confirmed unauthorized. The caller (OceanSkyApp)
      // would not normally reach here because firebaseUid gates the call, but
      // defend in depth.
      useAuthStore.getState().setSessionAuthorized(false);
      return ok({ authorized: false, purpose: null });
    }
    const sessionSecret = useAuthStore.getState().sessionSecret;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/auth/check-session`, {
        method: "GET",
        headers,
      });
      // 200 — Worker was reached and gave a definitive answer.
      if (res.ok) {
        const result = (await res.json()) as ServiceResult<CheckSessionResult>;
        if (result.ok && result.data) {
          const authorized = !!result.data.authorized;
          useAuthStore.getState().setSessionAuthorized(authorized);
          if (!authorized) {
            // Confirmed invalid/expired/revoked/missing — clear the stale
            // secret so it is not re-sent on a future attempt.
            useAuthStore.getState().setSessionSecret(null);
          }
          return ok({ authorized, purpose: result.data.purpose ?? null });
        }
        // 200 but malformed body (e.g. a proxy returned HTML). Transient —
        // do NOT clear the secret or mark unauthorized. Caller retries.
        return err(
          "Session validation returned an unexpected response.",
          "SESSION_CHECK_TRANSIENT"
        );
      }
      // 401 — Firebase ID token rejected by the Worker. This is a confirmed
      // unauthorized outcome (the token is invalid/expired/revoked). The user
      // must sign in again. NOT a transient failure.
      if (res.status === 401) {
        useAuthStore.getState().setSessionAuthorized(false);
        useAuthStore.getState().setSessionSecret(null);
        return ok({ authorized: false, purpose: null });
      }
      // 5xx or any other status — transient. The Worker may be temporarily
      // down, deploying, or behind a misconfigured proxy. Do NOT clear the
      // secret or mark unauthorized — the existing session may still be
      // valid. The caller retries with bounded backoff.
      return err(
        "The verification service is temporarily unavailable.",
        "SESSION_CHECK_TRANSIENT"
      );
    } catch {
      // Network error — fetch threw (DNS failure, connection refused, CORS,
      // timeout). Transient. Do NOT clear the secret or mark unauthorized.
      return err(
        "Unable to reach the verification service.",
        "NETWORK_ERROR"
      );
    }
  },

  /**
   * Creates the customer profile document + starter savings account via the
   * Worker. Called from the registration flow right after createUserWithEmail
   * and Password. Idempotent — a retried POST does not create duplicates.
   *
   * The Worker uses a Firestore transaction with exists:false precondition
   * for the profile, and a queryByField(ownerUid) check for the account.
   */
  async createCustomerProfile(payload: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
  }): Promise<ServiceResult<{ profile: unknown; account: unknown | null }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      // No Worker configured → return success with the payload as a mock
      // profile so the registration flow can proceed to the OTP screen.
      return ok({ profile: payload, account: null });
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("You must be signed in to create your profile.", "AUTH_NOT_SIGNED_IN");
    }
    try {
      const res = await fetch(`${workerUrl}/api/customer/create-profile`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          firstName: payload.firstName.trim(),
          lastName: payload.lastName.trim(),
          email: payload.email.trim().toLowerCase(),
          phone: payload.phone.trim(),
        }),
      });
      const result = (await res.json()) as ServiceResult<{ profile: unknown; account: unknown | null }>;
      return result;
    } catch {
      return err("Unable to reach the secure processing service.", "NETWORK_ERROR");
    }
  },

  async register(payload: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    password: string;
  }): Promise<ServiceResult<{ userId: string; emailVerified: boolean }>> {
    try {
      const cred = await createUserWithEmailAndPassword(auth, payload.email.trim(), payload.password);
      // Run profile creation and OTP send in parallel for speed. Profile
      // creation MUST succeed — otherwise the user could verify their email
      // via OTP and land on a dashboard with no profile or starter account,
      // leaving them in a broken state. OTP send failure is non-fatal (the
      // OTP screen offers a resend). The Worker's create-profile endpoint is
      // idempotent (exists:false precondition + ownerUid query), so a retried
      // registration POST does not create duplicate profiles or accounts.
      const [profileSettled] = await Promise.allSettled([
        this.createCustomerProfile({
          firstName: payload.firstName,
          lastName: payload.lastName,
          email: payload.email.trim(),
          phone: payload.phone,
        }),
        this.requestVerificationOtp("registration"),
      ]);
      // Profile creation is REQUIRED. If it rejected OR returned !ok, surface
      // the error so the user does NOT proceed to the OTP screen with a
      // half-created account (Firebase user exists, but no profile/accounts).
      const profileResult =
        profileSettled.status === "fulfilled" ? profileSettled.value : null;
      if (!profileResult || !profileResult.ok) {
        const errorMsg =
          (profileResult && profileResult.error) ||
          "We couldn't complete your account setup. Please sign in with your new credentials and try again.";
        const errorCode =
          (profileResult && profileResult.code) || "REGISTRATION_PROFILE_FAILED";
        return err(errorMsg, errorCode);
      }
      // OTP send failure is non-fatal — the OTP screen offers a resend.
      return ok({
        userId: cred.user.uid,
        emailVerified: false, // New users are never verified immediately
      });
    } catch (e) {
      const code = (e as { code?: string }).code || "";
      if (code.includes("email-already-in-use")) {
        return err("An account with this email already exists.", "AUTH_EMAIL_TAKEN");
      }
      if (code.includes("weak-password")) {
        return err("Password is too weak. Use at least 8 characters.", "AUTH_WEAK_PASSWORD");
      }
      return err("Registration failed. Please try again.", "AUTH_FAILED");
    }
  },

  /**
   * Requests a password-reset email. The Worker generates a legitimate
   * Firebase password-reset action link via Identity Toolkit (returnOobLink)
   * and delivers it via Resend in an OceanSky-branded template. The Worker
   * ALWAYS returns generic success so account enumeration is impossible.
   */
  async forgotPassword(email: string): Promise<ServiceResult<{ sent: boolean; destination: string }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err("The secure verification service is not configured.", "SERVICE_NOT_CONFIGURED");
    }
    const dest = email.replace(/^(.{2}).*(@.*)$/, "$1•••$2");
    try {
      const res = await fetch(`${workerUrl}/api/auth/request-password-reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase() }),
      });
      const result = (await res.json()) as ServiceResult<{ sent: boolean; destination: string }>;
      // The Worker always returns ok=true with a destination (enumeration-safe).
      // If the Worker returned an error (rare — only on misconfig), fall back to
      // the generic success shape so the caller never learns whether the account exists.
      if (result.ok && result.data) {
        return ok({ sent: true, destination: result.data.destination || dest });
      }
      return ok({ sent: false, destination: dest });
    } catch {
      // Network error — don't leak. Return generic success shape.
      return ok({ sent: false, destination: dest });
    }
  },

  async adminLogin(email: string, password: string): Promise<ServiceResult<{ adminId: string; isAdmin: boolean; emailVerified: boolean }>> {
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      // Check the admin custom claim from the ID token.
      const tokenResult = await getIdTokenResult(cred.user);
      const isAdmin = tokenResult.claims.admin === true;
      if (!isAdmin) {
        // Not an admin — sign out and reject.
        await firebaseSignOut(auth);
        return err("Not authorized. Admin access required.", "AUTH_NOT_ADMIN");
      }
      return ok({
        adminId: cred.user.uid,
        isAdmin: true,
        emailVerified: cred.user.emailVerified,
      });
    } catch (e) {
      const code = (e as { code?: string }).code || "";
      if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) {
        return err("Invalid email or password.", "AUTH_INVALID_CREDENTIALS");
      }
      return err("Sign in failed. Please try again.", "AUTH_FAILED");
    }
  },

  async logout(): Promise<ServiceResult<{ ok: true }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    const sessionSecret = useAuthStore.getState().sessionSecret;
    if (workerUrl) {
      try {
        const authToken = await getAuthToken();
        if (authToken) {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${authToken}`,
            "Content-Type": "application/json",
          };
          if (sessionSecret) {
            headers["X-OceanSky-Session"] = sessionSecret;
          }
          await fetch(`${workerUrl}/api/auth/sign-out`, {
            method: "POST",
            headers,
          });
        }
      } catch {
        // Network error — non-fatal. Firebase sign-out still proceeds.
        // The session grant has a 24h TTL and will expire on its own.
        // The next login's new session secret will overwrite the old grant.
      }
    }
    // Clear the session secret and authorization from the store BEFORE
    // Firebase sign-out so that even if sign-out fails, the frontend
    // does not retain an old authorization.
    useAuthStore.getState().setSessionSecret(null);
    useAuthStore.getState().setSessionAuthorized(false);
    try {
      await firebaseSignOut(auth);
      return ok({ ok: true as const });
    } catch {
      return ok({ ok: true as const });
    }
  },
};

// ----------------------------------------------------------------------------
// USER / PROFILE SERVICE
// ----------------------------------------------------------------------------
export const userService = {
  async getById(id: string): Promise<ServiceResult<User>> {
    const user = db.users.find((u) => u.id === id);
    if (!user) return err("User not found.");
    return delay(ok(user));
  },
  async update(id: string, patch: Partial<User>): Promise<ServiceResult<User>> {
    const user = db.users.find((u) => u.id === id);
    if (!user) return err("User not found.");
    Object.assign(user, patch);
    return delay(ok(user));
  },
  async getSessions(userId: string): Promise<ServiceResult<UserSession[]>> {
    return delay(ok(db.sessions.filter((s) => s.userId === userId)));
  },
  async revokeSession(sessionId: string): Promise<ServiceResult<{ ok: true }>> {
    const idx = db.sessions.findIndex((s) => s.id === sessionId);
    if (idx >= 0) db.sessions.splice(idx, 1);
    return delay(ok({ ok: true as const }));
  },
  async getNotificationPrefs(userId: string): Promise<ServiceResult<NotificationPreferences>> {
    const prefs = db.notificationPrefs.find((p) => p.userId === userId) ?? {
      userId,
      channels: { push: true, email: true, sms: false },
      categories: { transaction: true, security: true, promo: true, system: true, support: true },
    };
    return delay(ok(prefs));
  },
  async updateNotificationPrefs(userId: string, prefs: NotificationPreferences): Promise<ServiceResult<NotificationPreferences>> {
    const idx = db.notificationPrefs.findIndex((p) => p.userId === userId);
    if (idx >= 0) db.notificationPrefs[idx] = prefs;
    else db.notificationPrefs.push(prefs);
    return delay(ok(prefs));
  },
};

// ----------------------------------------------------------------------------
// ACCOUNTS SERVICE
// ----------------------------------------------------------------------------
// CP-16 Phase 2: listAccountsViaWorker calls the Cloudflare Worker
// GET /api/customer/accounts endpoint. The Worker uses the verified Firebase
// UID for ownership — no client-supplied customer ID is used.
// listByUser remains as a mock fallback for development without the Worker.
// ----------------------------------------------------------------------------
export const accountService = {
  async listByUser(userId: string): Promise<ServiceResult<Account[]>> {
    return delay(ok(db.accounts.filter((a) => a.userId === userId)));
  },
  async listAccountsViaWorker(): Promise<ServiceResult<Account[]>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "The secure processing service is not configured.",
        "SERVICE_NOT_CONFIGURED"
      );
    }

    const authToken = await getAuthToken();
    if (!authToken) {
      return err(
        "Authentication is required to view accounts.",
        "AUTH_NOT_READY"
      );
    }

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/accounts`, {
        method: "GET",
        headers,
      });

      const result = await res.json();
      return result as ServiceResult<Account[]>;
    } catch {
      return err(
        "Unable to reach the secure processing service.",
        "NETWORK_ERROR"
      );
    }
  },
  async getById(id: string): Promise<ServiceResult<Account>> {
    const acc = db.accounts.find((a) => a.id === id);
    if (!acc) return err("Account not found.");
    return delay(ok(acc));
  },
  async activity(accountId: string, limit = 8): Promise<ServiceResult<Transaction[]>> {
    return delay(ok(
      db.transactions
        .filter((t) => t.accountId === accountId)
        .slice(0, limit)
    ));
  },
};

// ----------------------------------------------------------------------------
// TRANSACTIONS SERVICE
// ----------------------------------------------------------------------------
export const transactionService = {
  async listByUser(userId: string, filters?: {
    accountId?: string;
    type?: string;
    status?: string;
    search?: string;
    from?: string;
    to?: string;
  }): Promise<ServiceResult<Transaction[]>> {
    let items = db.transactions.filter((t) => t.userId === userId);
    if (filters?.accountId) items = items.filter((t) => t.accountId === filters.accountId);
    if (filters?.type && filters.type !== "all") items = items.filter((t) => t.type === filters.type);
    if (filters?.status && filters.status !== "all") items = items.filter((t) => t.status === filters.status);
    if (filters?.search) {
      const q = filters.search.toLowerCase();
      items = items.filter((t) =>
        t.description.toLowerCase().includes(q) ||
        t.reference.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q) ||
        (t.counterparty || "").toLowerCase().includes(q)
      );
    }
    if (filters?.from) items = items.filter((t) => new Date(t.createdAt) >= new Date(filters.from!));
    if (filters?.to) items = items.filter((t) => new Date(t.createdAt) <= new Date(filters.to!));
    return delay(ok(items));
  },
  async getById(id: string): Promise<ServiceResult<Transaction>> {
    const t = db.transactions.find((x) => x.id === id);
    if (!t) return err("Transaction not found.");
    return delay(ok(t));
  },
};

// ----------------------------------------------------------------------------
// TRANSFERS SERVICE
// ----------------------------------------------------------------------------
export const transferService = {
  async preview(req: TransferRequest): Promise<ServiceResult<{ fee: number; totalDebit: number; estimatedArrival: string }>> {
    const fee = req.toBankName === "OceanSky Bank"
      ? 0
      : Math.max(52.5, req.amount * db.settings.transferFeePct);
    return delay(ok({
      fee,
      totalDebit: req.amount + fee,
      estimatedArrival: req.toBankName === "OceanSky Bank" ? "Instant" : "Within 10 minutes",
    }));
  },

  async execute(req: TransferRequest, userId: string): Promise<ServiceResult<TransferResult>> {
    const account = db.accounts.find((a) => a.id === req.fromAccountId);
    if (!account) return err("Source account not found.", "TR_NO_SOURCE");
    if (account.status !== "active") return err("Source account is not active.", "TR_ACCOUNT_INACTIVE");
    const fee = req.toBankName === "OceanSky Bank" ? 0 : Math.max(52.5, req.amount * db.settings.transferFeePct);
    const totalDebit = req.amount + fee;
    if (account.availableBalance < totalDebit) {
      return err("Insufficient available balance for this transfer.", "TR_INSUFFICIENT");
    }
    account.balance -= totalDebit;
    account.availableBalance -= totalDebit;

    const reference = `OSB-${String(db.transactions.length + 1).padStart(7, "0")}`;
    const txn: Transaction = {
      id: nextId("txn"),
      reference,
      accountId: account.id,
      userId,
      type: "transfer_out",
      direction: "out",
      amount: req.amount,
      currency: req.currency,
      description: req.description || `Transfer to ${req.toAccountName}`,
      counterparty: req.toAccountName,
      counterpartyAccount: req.toAccountNumber,
      counterpartyBank: req.toBankName,
      category: "transfer",
      status: "success",
      fee,
      createdAt: new Date().toISOString(),
    };
    db.transactions.unshift(txn);

    if (req.saveBeneficiary && req.beneficiaryNickname) {
      const beneficiary: Beneficiary = {
        id: nextId("ben"),
        userId,
        nickname: req.beneficiaryNickname,
        accountName: req.toAccountName,
        accountNumber: req.toAccountNumber,
        bankName: req.toBankName,
        type: req.toBankName === "OceanSky Bank" ? "internal" : "external",
        currency: req.currency,
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
        avatarColor: "teal",
      };
      db.beneficiaries.push(beneficiary);
    }

    return delay(ok({
      reference,
      status: "success",
      amount: req.amount,
      fee,
      totalDebit,
      createdAt: txn.createdAt,
      receiptId: `rct_${txn.id}`,
    }));
  },
};

// ----------------------------------------------------------------------------
// BENEFICIARIES SERVICE
// ----------------------------------------------------------------------------
export const beneficiaryService = {
  async listByUser(userId: string): Promise<ServiceResult<Beneficiary[]>> {
    return delay(ok(db.beneficiaries.filter((b) => b.userId === userId)));
  },
  async create(b: Omit<Beneficiary, "id" | "createdAt">): Promise<ServiceResult<Beneficiary>> {
    const ben: Beneficiary = { ...b, id: nextId("ben"), createdAt: new Date().toISOString() };
    db.beneficiaries.push(ben);
    return delay(ok(ben));
  },
  async remove(id: string): Promise<ServiceResult<{ ok: true }>> {
    const idx = db.beneficiaries.findIndex((b) => b.id === id);
    if (idx >= 0) db.beneficiaries.splice(idx, 1);
    return delay(ok({ ok: true as const }));
  },
};

// ----------------------------------------------------------------------------
// CARDS SERVICE
// ----------------------------------------------------------------------------
export const cardService = {
  async listByUser(userId: string): Promise<ServiceResult<BankCard[]>> {
    return delay(ok(db.cards.filter((c) => c.userId === userId)));
  },
  async getById(id: string): Promise<ServiceResult<BankCard>> {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return err("Card not found.");
    return delay(ok(c));
  },
  async toggleLock(id: string, lock: boolean): Promise<ServiceResult<BankCard>> {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return err("Card not found.");
    c.status = lock ? "locked" : "active";
    c.onlineEnabled = !lock;
    c.contactlessEnabled = !lock;
    c.atmEnabled = !lock;
    c.posEnabled = !lock;
    return delay(ok(c));
  },
  async updateLimits(id: string, daily: number, monthly: number): Promise<ServiceResult<BankCard>> {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return err("Card not found.");
    c.dailyLimit = daily;
    c.monthlyLimit = monthly;
    return delay(ok(c));
  },
  async toggleChannel(id: string, channel: "online" | "contactless" | "atm" | "pos", enabled: boolean): Promise<ServiceResult<BankCard>> {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return err("Card not found.");
    if (channel === "online") c.onlineEnabled = enabled;
    if (channel === "contactless") c.contactlessEnabled = enabled;
    if (channel === "atm") c.atmEnabled = enabled;
    if (channel === "pos") c.posEnabled = enabled;
    return delay(ok(c));
  },
  async transactions(cardId: string): Promise<ServiceResult<CardTransaction[]>> {
    return delay(ok(db.cardTxns.filter((t) => t.cardId === cardId)));
  },
};

// ----------------------------------------------------------------------------
// BILLS SERVICE
// ----------------------------------------------------------------------------
export const billService = {
  async listBillers(category?: string): Promise<ServiceResult<Biller[]>> {
    let list = db.billers;
    if (category && category !== "all") list = list.filter((b) => b.category === category);
    return delay(ok(list));
  },
  async getBiller(id: string): Promise<ServiceResult<Biller>> {
    const b = db.billers.find((x) => x.id === id);
    if (!b) return err("Biller not found.");
    return delay(ok(b));
  },
  async payBill(payload: {
    userId: string;
    accountId: string;
    billerId: string;
    amount: number;
    customerReference: string;
  }): Promise<ServiceResult<BillPayment>> {
    const account = db.accounts.find((a) => a.id === payload.accountId);
    if (!account) return err("Account not found.");
    if (account.availableBalance < payload.amount) return err("Insufficient balance.");
    const biller = db.billers.find((b) => b.id === payload.billerId)!;
    account.balance -= payload.amount;
    account.availableBalance -= payload.amount;
    const reference = `BLP-${String(700_000 + db.billPayments.length + 1)}`;
    const payment: BillPayment = {
      id: nextId("blp"),
      userId: payload.userId,
      accountId: payload.accountId,
      billerId: payload.billerId,
      billerName: biller.name,
      category: biller.category,
      amount: payload.amount,
      currency: account.currency,
      customerReference: payload.customerReference,
      status: "success",
      reference,
      createdAt: new Date().toISOString(),
    };
    db.billPayments.unshift(payment);
    db.transactions.unshift({
      id: nextId("txn"),
      reference,
      accountId: account.id,
      userId: payload.userId,
      type: biller.category === "airtime" ? "airtime" : biller.category === "data" ? "data" : "bill_payment",
      direction: "out",
      amount: payload.amount,
      currency: account.currency,
      description: `${biller.name} — ${payload.customerReference}`,
      counterparty: biller.name,
      category: biller.category,
      status: "success",
      fee: 0,
      createdAt: new Date().toISOString(),
    });
    return delay(ok(payment));
  },
  async listPayments(userId: string): Promise<ServiceResult<BillPayment[]>> {
    return delay(ok(db.billPayments.filter((p) => p.userId === userId)));
  },
};

// ----------------------------------------------------------------------------
// NOTIFICATIONS SERVICE
// ----------------------------------------------------------------------------
// Worker-backed notification service. Calls the Cloudflare Worker
// /api/customer/notifications endpoints with Firebase ID token + session
// grant. Falls back to mock data only when NEXT_PUBLIC_WORKER_URL is not
// configured (development without a backend).
// ----------------------------------------------------------------------------
export const notificationService = {
  async listByUser(_userId: string): Promise<ServiceResult<AppNotification[]>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      // Mock fallback for development without a backend.
      return delay(ok(db.notifications.filter((n) => n.userId === _userId)));
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required to view notifications.", "AUTH_NOT_READY");
    }
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/notifications?limit=50`, {
        method: "GET",
        headers,
      });
      const result = await res.json();
      if (result.ok && result.data) {
        const notifications = (result.data.notifications || []).map(mapWorkerNotification);
        return ok(notifications);
      }
      return err(result.error || "Unable to load notifications.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  async getUnreadCount(): Promise<ServiceResult<{ unreadCount: number }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      const count = db.notifications.filter((n) => n.userId === "usr_001" && !n.read).length;
      return ok({ unreadCount: count });
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return ok({ unreadCount: 0 });
    }
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/notifications/unread-count`, {
        method: "GET",
        headers,
      });
      const result = await res.json();
      if (result.ok && result.data) {
        return ok({ unreadCount: result.data.unreadCount ?? 0 });
      }
      return ok({ unreadCount: 0 });
    } catch {
      return ok({ unreadCount: 0 });
    }
  },

  async markRead(id: string): Promise<ServiceResult<{ ok: true }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      const n = db.notifications.find((x) => x.id === id);
      if (n) n.read = true;
      return delay(ok({ ok: true as const }), 80);
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/notifications/${encodeURIComponent(id)}/mark-read`, {
        method: "POST",
        headers,
      });
      const result = await res.json();
      if (result.ok) {
        return ok({ ok: true as const });
      }
      return err(result.error || "Unable to mark notification as read.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  async markAllRead(_userId: string): Promise<ServiceResult<{ ok: true }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      db.notifications.filter((n) => n.userId === _userId).forEach((n) => (n.read = true));
      return delay(ok({ ok: true as const }), 150);
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/notifications/mark-all-read`, {
        method: "POST",
        headers,
      });
      const result = await res.json();
      if (result.ok) {
        return ok({ ok: true as const });
      }
      return err(result.error || "Unable to mark notifications as read.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  async getPreferences(): Promise<ServiceResult<NotificationPreferences>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      const prefs = db.notificationPrefs.find((p) => p.userId === "usr_001") ?? {
        userId: "usr_001",
        channels: { push: true, email: true, sms: false },
        categories: { transaction: true, security: true, promo: false, system: true, support: true },
      };
      return delay(ok(prefs));
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/notifications/preferences`, {
        method: "GET",
        headers,
      });
      const result = await res.json();
      if (result.ok && result.data) {
        return ok(mapWorkerPreferences(result.data));
      }
      return err(result.error || "Unable to load preferences.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  async updatePreferences(prefs: Partial<NotificationPreferences>): Promise<ServiceResult<NotificationPreferences>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      const idx = db.notificationPrefs.findIndex((p) => p.userId === "usr_001");
      if (idx >= 0) {
        db.notificationPrefs[idx] = { ...db.notificationPrefs[idx], ...prefs };
        return delay(ok(db.notificationPrefs[idx]));
      }
      return delay(ok(prefs as NotificationPreferences));
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${authToken}`,
        "Content-Type": "application/json",
      };
      const sessionSecret = useAuthStore.getState().sessionSecret;
      if (sessionSecret) {
        headers["X-OceanSky-Session"] = sessionSecret;
      }
      const res = await fetch(`${workerUrl}/api/customer/notifications/preferences`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          channels: prefs.channels,
          categories: prefs.categories,
        }),
      });
      const result = await res.json();
      if (result.ok && result.data) {
        return ok(mapWorkerPreferences(result.data));
      }
      return err(result.error || "Unable to update preferences.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  // ---- Admin notification methods ----

  async listAdminNotifications(): Promise<ServiceResult<AppNotification[]>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return delay(ok([]));
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const res = await fetch(`${workerUrl}/api/admin/notifications?limit=50`, {
        method: "GET",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const result = await res.json();
      if (result.ok && result.data) {
        return ok((result.data.notifications || []).map(mapWorkerNotification));
      }
      return err(result.error || "Unable to load admin notifications.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  async adminUnreadCount(): Promise<ServiceResult<{ unreadCount: number }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return ok({ unreadCount: 0 });
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return ok({ unreadCount: 0 });
    }
    try {
      const res = await fetch(`${workerUrl}/api/admin/notifications/unread-count`, {
        method: "GET",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const result = await res.json();
      if (result.ok && result.data) {
        return ok({ unreadCount: result.data.unreadCount ?? 0 });
      }
      return ok({ unreadCount: 0 });
    } catch {
      return ok({ unreadCount: 0 });
    }
  },

  async adminMarkAllRead(): Promise<ServiceResult<{ ok: true }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return delay(ok({ ok: true as const }), 150);
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const res = await fetch(`${workerUrl}/api/admin/notifications/mark-all-read`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const result = await res.json();
      if (result.ok) {
        return ok({ ok: true as const });
      }
      return err(result.error || "Unable to mark notifications as read.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },

  async adminBroadcast(payload: {
    title: string;
    message: string;
    type: NotificationType;
    audience: "all" | "premium" | "standard" | "private";
  }): Promise<ServiceResult<{ sent: number }>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      // Mock fallback
      const targets = payload.audience === "all" ? db.users : db.users.filter((u) => u.tier === payload.audience);
      targets.forEach((u) => {
        db.notifications.unshift({
          id: nextId("ntf"),
          userId: u.id,
          type: payload.type,
          title: payload.title,
          body: payload.message,
          read: false,
          createdAt: new Date().toISOString(),
        });
      });
      return delay(ok({ sent: targets.length }));
    }
    const authToken = await getAuthToken();
    if (!authToken) {
      return err("Authentication is required.", "AUTH_NOT_READY");
    }
    try {
      const res = await fetch(`${workerUrl}/api/admin/notifications/broadcast`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: payload.title,
          message: payload.message,
          category: payload.type,
          audience: payload.audience,
        }),
      });
      const result = await res.json();
      if (result.ok && result.data) {
        return ok({ sent: result.data.sent ?? 0 });
      }
      return err(result.error || "Unable to send broadcast.", result.code);
    } catch {
      return err("Unable to reach the notification service.", "NETWORK_ERROR");
    }
  },
};

// ---------------------------------------------------------------------------
// Worker → Frontend notification mapping
// ---------------------------------------------------------------------------
function mapWorkerNotification(raw: Record<string, unknown>): AppNotification {
  return {
    id: String(raw.id ?? raw.notificationId ?? ""),
    userId: String(raw.recipientUid ?? ""),
    type: (String(raw.type ?? raw.category ?? "system") as NotificationType) || "system",
    title: String(raw.title ?? ""),
    body: String(raw.body ?? raw.message ?? ""),
    read: Boolean(raw.read ?? raw.isRead ?? false),
    createdAt: String(raw.createdAt ?? new Date().toISOString()),
    actionUrl: raw.actionUrl ? String(raw.actionUrl) : undefined,
    actionLabel: raw.actionLabel ? String(raw.actionLabel) : undefined,
  };
}

function mapWorkerPreferences(raw: Record<string, unknown>): NotificationPreferences {
  const channels = (raw.channels ?? {}) as Record<string, unknown>;
  const categories = (raw.categories ?? {}) as Record<string, unknown>;
  return {
    userId: String(raw.uid ?? ""),
    channels: {
      push: Boolean(channels.push ?? false),
      email: Boolean(channels.email ?? true),
      sms: false, // SMS not supported in this implementation
    },
    categories: {
      transaction: Boolean(categories.transaction ?? true),
      security: Boolean(categories.security ?? true),
      promo: Boolean(categories.promo ?? false),
      system: Boolean(categories.system ?? true),
      support: Boolean(categories.support ?? true),
    },
  };
}

// ----------------------------------------------------------------------------
// SUPPORT SERVICE
// ----------------------------------------------------------------------------
export const supportService = {
  async listTicketsByUser(userId: string): Promise<ServiceResult<SupportTicket[]>> {
    return delay(ok(db.tickets.filter((t) => t.userId === userId)));
  },
  async getTicket(id: string): Promise<ServiceResult<SupportTicket>> {
    const t = db.tickets.find((x) => x.id === id);
    if (!t) return err("Ticket not found.");
    return delay(ok(t));
  },
  async listMessages(ticketId: string): Promise<ServiceResult<ChatMessage[]>> {
    return delay(ok(db.messages.filter((m) => m.ticketId === ticketId)));
  },
  async sendMessage(ticketId: string, body: string, sender: "customer" | "agent" | "system", senderName: string): Promise<ServiceResult<ChatMessage>> {
    const msg: ChatMessage = {
      id: nextId("msg"),
      ticketId,
      sender,
      senderName,
      body,
      createdAt: new Date().toISOString(),
      status: "sent",
    };
    db.messages.push(msg);
    const ticket = db.tickets.find((t) => t.id === ticketId);
    if (ticket) {
      ticket.updatedAt = msg.createdAt;
      if (sender === "customer") {
        ticket.status = "pending_agent";
        ticket.unreadByAgent = true;
        ticket.unreadByCustomer = false;
      } else if (sender === "agent") {
        ticket.status = "pending_customer";
        ticket.unreadByCustomer = true;
        ticket.unreadByAgent = false;
      }
    }
    return delay(ok(msg), 200);
  },
  async createTicket(payload: { userId: string; subject: string; category: string; priority?: TicketPriority }): Promise<ServiceResult<SupportTicket>> {
    const ticket: SupportTicket = {
      id: nextId("tkt"),
      userId: payload.userId,
      subject: payload.subject,
      category: payload.category,
      status: "open",
      priority: payload.priority || "medium",
      assignedAgentId: db.admins.find((a) => a.role === "support_agent")?.id,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      unreadByAgent: true,
      unreadByCustomer: false,
    };
    db.tickets.unshift(ticket);
    // Auto greeting message
    db.messages.push({
      id: nextId("msg"),
      ticketId: ticket.id,
      sender: "system",
      senderName: "OceanSky Support",
      body: `Thank you for contacting OceanSky Support. Your ticket has been created. An agent will respond shortly.`,
      createdAt: new Date().toISOString(),
      status: "delivered",
    });
    return delay(ok(ticket));
  },
  async listFAQs(): Promise<ServiceResult<FAQItem[]>> {
    return delay(ok(db.faqs));
  },
  async escalate(ticketId: string, reason: string): Promise<ServiceResult<SupportTicket>> {
    const t = db.tickets.find((x) => x.id === ticketId);
    if (!t) return err("Ticket not found.");
    t.status = "escalated";
    t.priority = "high";
    t.updatedAt = new Date().toISOString();
    db.messages.push({
      id: nextId("msg"),
      ticketId,
      sender: "system",
      senderName: "OceanSky Support",
      body: `Ticket escalated. Reason: ${reason}. A senior agent will take over shortly.`,
      createdAt: new Date().toISOString(),
      status: "delivered",
    });
    return delay(ok(t));
  },
  // ---- Admin side ----
  async listAllTickets(): Promise<ServiceResult<SupportTicket[]>> {
    return delay(ok(db.tickets));
  },
  async assignTicket(ticketId: string, agentId: string): Promise<ServiceResult<SupportTicket>> {
    const t = db.tickets.find((x) => x.id === ticketId);
    if (!t) return err("Ticket not found.");
    t.assignedAgentId = agentId;
    t.status = "pending_agent";
    t.updatedAt = new Date().toISOString();
    return delay(ok(t));
  },
  async resolveTicket(ticketId: string): Promise<ServiceResult<SupportTicket>> {
    const t = db.tickets.find((x) => x.id === ticketId);
    if (!t) return err("Ticket not found.");
    t.status = "resolved";
    t.updatedAt = new Date().toISOString();
    t.unreadByCustomer = true;
    return delay(ok(t));
  },
};

// ----------------------------------------------------------------------------
// STATEMENTS SERVICE
// ----------------------------------------------------------------------------
export const statementService = {
  async listByUser(userId: string): Promise<ServiceResult<Statement[]>> {
    return delay(ok(db.statements.filter((s) => s.userId === userId)));
  },
  async generate(payload: {
    userId: string;
    accountId: string;
    startDate: string;
    endDate: string;
    format: "pdf" | "csv" | "excel";
  }): Promise<ServiceResult<Statement>> {
    const acc = db.accounts.find((a) => a.id === payload.accountId);
    if (!acc) return err("Account not found.");
    const txns = db.transactions.filter((t) => t.accountId === payload.accountId);
    const inRange = txns.filter((t) => {
      const d = new Date(t.createdAt);
      return d >= new Date(payload.startDate) && d <= new Date(payload.endDate);
    });
    const credits = inRange.filter((t) => t.direction === "in").reduce((s, t) => s + t.amount, 0);
    const debits = inRange.filter((t) => t.direction === "out").reduce((s, t) => s + t.amount, 0);
    const stmt: Statement = {
      id: nextId("stmt"),
      userId: payload.userId,
      accountId: payload.accountId,
      startDate: payload.startDate,
      endDate: payload.endDate,
      openingBalance: acc.balance - credits + debits,
      closingBalance: acc.balance,
      totalCredits: credits,
      totalDebits: debits,
      transactionCount: inRange.length,
      generatedAt: new Date().toISOString(),
      format: payload.format,
      downloadUrl: `mock://statements/${payload.format}`,
    };
    db.statements.unshift(stmt);
    return delay(ok(stmt), 700);
  },
};

// ----------------------------------------------------------------------------
// CAMPAIGNS SERVICE (customer-facing)
// ----------------------------------------------------------------------------
export const campaignService = {
  async listForUser(userTier: "standard" | "premium" | "private"): Promise<ServiceResult<Campaign[]>> {
    const now = new Date();
    const list = db.campaigns.filter((c) => {
      if (c.status !== "active" && c.status !== "scheduled") return false;
      if (c.audience !== "all" && c.audience !== userTier) return false;
      return new Date(c.startsAt) <= now && new Date(c.endsAt) >= now;
    });
    return delay(ok(list));
  },
};

// ----------------------------------------------------------------------------
// ADMIN SERVICES
// ----------------------------------------------------------------------------
export const adminService = {
  async dashboardStats(): Promise<ServiceResult<{
    totalCustomers: number;
    activeAccounts: number;
    totalTransactions: number;
    transactionVolume: number;
    openTickets: number;
    openRiskCases: number;
    newSignups7d: number;
    netVolume7d: { date: string; volume: number; txns: number }[];
    customerGrowth: { date: string; count: number }[];
    accountDistribution: { type: string; count: number; value: number }[];
  }>> {
    const totalCustomers = db.users.length;
    const activeAccounts = db.accounts.filter((a) => a.status === "active").length;
    const totalTransactions = db.transactions.length;
    const transactionVolume = db.transactions
      .filter((t) => t.status === "success")
      .reduce((s, t) => s + t.amount, 0);
    const openTickets = db.tickets.filter((t) => ["open", "pending_agent", "pending_customer", "escalated"].includes(t.status)).length;
    const openRiskCases = db.riskCases.filter((r) => ["open", "reviewing", "escalated"].includes(r.status)).length;
    const netVolume7d = Array.from({ length: 7 }).map((_, i) => {
      const date = new Date(Date.now() - (6 - i) * 86400_000);
      return {
        date: date.toISOString().slice(0, 10),
        volume: 4_000_000 + Math.floor(Math.random() * 3_500_000),
        txns: 180 + Math.floor(Math.random() * 80),
      };
    });
    const customerGrowth = Array.from({ length: 7 }).map((_, i) => {
      const date = new Date(Date.now() - (6 - i) * 86400_000);
      return {
        date: date.toISOString().slice(0, 10),
        count: totalCustomers - (6 - i) + Math.floor(Math.random() * 4),
      };
    });
    const accountDistribution = ["savings", "current", "fixed_deposit", "domiciliary"].map((type) => {
      const accs = db.accounts.filter((a) => a.accountType === type);
      return { type, count: accs.length, value: accs.reduce((s, a) => s + a.balance, 0) };
    });
    return delay(ok({
      totalCustomers,
      activeAccounts,
      totalTransactions,
      transactionVolume,
      openTickets,
      openRiskCases,
      newSignups7d: 12,
      netVolume7d,
      customerGrowth,
      accountDistribution,
    }));
  },
  async listCustomers(): Promise<ServiceResult<Array<User & { accountCount: number; totalBalance: number; lastLoginAt?: string }>>> {
    const rows = db.users.map((u) => {
      const accs = db.accounts.filter((a) => a.userId === u.id);
      return {
        ...u,
        accountCount: accs.length,
        totalBalance: accs.reduce((s, a) => s + a.balance, 0),
        lastLoginAt: u.lastLoginAt,
      };
    });
    return delay(ok(rows));
  },
  async getCustomer(id: string): Promise<ServiceResult<{
    user: User;
    accounts: Account[];
    recentTransactions: Transaction[];
    cards: BankCard[];
    tickets: SupportTicket[];
  }>> {
    const user = db.users.find((u) => u.id === id);
    if (!user) return err("Customer not found.");
    const accounts = db.accounts.filter((a) => a.userId === id);
    const recentTransactions = db.transactions.filter((t) => t.userId === id).slice(0, 10);
    const cards = db.cards.filter((c) => c.userId === id);
    const tickets = db.tickets.filter((t) => t.userId === id);
    return delay(ok({ user, accounts, recentTransactions, cards, tickets }));
  },
  async toggleCustomerStatus(id: string, status: User["status"]): Promise<ServiceResult<User>> {
    const u = db.users.find((x) => x.id === id);
    if (!u) return err("Customer not found.");
    u.status = status;
    return delay(ok(u));
  },
  async listAccounts(): Promise<ServiceResult<Array<Account & { userName: string }>>> {
    return delay(ok(db.accounts.map((a) => ({
      ...a,
      userName: db.users.find((u) => u.id === a.userId)?.lastName + " " + db.users.find((u) => u.id === a.userId)?.firstName,
    }))));
  },
  async listTransactions(): Promise<ServiceResult<Array<Transaction & { userName: string }>>> {
    return delay(ok(db.transactions.slice(0, 60).map((t) => ({
      ...t,
      userName: (() => {
        const u = db.users.find((x) => x.id === t.userId);
        return u ? `${u.firstName} ${u.lastName}` : "Unknown";
      })(),
    }))));
  },
  async listCards(): Promise<ServiceResult<Array<BankCard & { userName: string; accountNumber: string }>>> {
    return delay(ok(db.cards.map((c) => ({
      ...c,
      userName: (() => {
        const u = db.users.find((x) => x.id === c.userId);
        return u ? `${u.firstName} ${u.lastName}` : "Unknown";
      })(),
      accountNumber: db.accounts.find((a) => a.id === c.accountId)?.accountNumber || "—",
    }))));
  },
  async listRiskCases(): Promise<ServiceResult<RiskCase[]>> {
    return delay(ok(db.riskCases));
  },
  async resolveRiskCase(id: string, action: "approved" | "blocked", note?: string): Promise<ServiceResult<RiskCase>> {
    const r = db.riskCases.find((x) => x.id === id);
    if (!r) return err("Risk case not found.");
    r.status = action;
    if (note) r.notes = [...(r.notes || []), note];
    db.auditLogs.unshift({
      id: nextId("aud"),
      actorType: "admin",
      actorId: "adm_001",
      actorName: "Daniel Okoro",
      action: action === "approved" ? "Approved risk-flagged transaction" : "Blocked risk-flagged transaction",
      resource: "risk_case",
      resourceId: id,
      metadata: { note, riskScore: r.riskScore },
      ipAddress: "10.20.30.40",
      createdAt: new Date().toISOString(),
    });
    return delay(ok(r));
  },
  async listAuditLogs(): Promise<ServiceResult<AuditLogEntry[]>> {
    return delay(ok(db.auditLogs));
  },
  async listStaff(): Promise<ServiceResult<AdminUser[]>> {
    return delay(ok(db.admins));
  },
  async createCampaign(payload: Omit<Campaign, "id">): Promise<ServiceResult<Campaign>> {
    const c: Campaign = { ...payload, id: nextId("cmp") };
    db.campaigns.unshift(c);
    db.auditLogs.unshift({
      id: nextId("aud"),
      actorType: "admin",
      actorId: "adm_001",
      actorName: "Daniel Okoro",
      action: "Created campaign",
      resource: "campaign",
      resourceId: c.id,
      metadata: { title: c.title },
      ipAddress: "10.20.30.40",
      createdAt: new Date().toISOString(),
    });
    return delay(ok(c));
  },
  async updateCampaign(id: string, patch: Partial<Campaign>): Promise<ServiceResult<Campaign>> {
    const c = db.campaigns.find((x) => x.id === id);
    if (!c) return err("Campaign not found.");
    Object.assign(c, patch);
    return delay(ok(c));
  },
  async listCampaigns(): Promise<ServiceResult<Campaign[]>> {
    return delay(ok(db.campaigns));
  },
  async deleteCampaign(id: string): Promise<ServiceResult<{ ok: true }>> {
    const idx = db.campaigns.findIndex((x) => x.id === id);
    if (idx >= 0) db.campaigns.splice(idx, 1);
    return delay(ok({ ok: true as const }));
  },
  async broadcastNotification(payload: { title: string; body: string; type: "transaction" | "security" | "promo" | "system" | "support" | "card" | "transfer"; audience: "all" | "premium" | "standard" | "private" }): Promise<ServiceResult<{ sent: number }>> {
    const targets = payload.audience === "all" ? db.users : db.users.filter((u) => u.tier === payload.audience);
    targets.forEach((u) => {
      db.notifications.unshift({
        id: nextId("ntf"),
        userId: u.id,
        type: payload.type,
        title: payload.title,
        body: payload.body,
        read: false,
        createdAt: new Date().toISOString(),
      });
    });
    db.auditLogs.unshift({
      id: nextId("aud"),
      actorType: "admin",
      actorId: "adm_001",
      actorName: "Daniel Okoro",
      action: "Broadcast notification",
      resource: "notifications",
      metadata: { audience: payload.audience, count: targets.length },
      ipAddress: "10.20.30.40",
      createdAt: new Date().toISOString(),
    });
    return delay(ok({ sent: targets.length }));
  },
  async getBankSettings(): Promise<ServiceResult<BankSettings>> {
    return delay(ok(db.settings));
  },
  async updateBankSettings(patch: Partial<BankSettings>): Promise<ServiceResult<BankSettings>> {
    Object.assign(db.settings, patch);
    db.auditLogs.unshift({
      id: nextId("aud"),
      actorType: "admin",
      actorId: "adm_001",
      actorName: "Daniel Okoro",
      action: "Updated bank settings",
      resource: "bank_settings",
      metadata: patch,
      ipAddress: "10.20.30.40",
      createdAt: new Date().toISOString(),
    });
    return delay(ok(db.settings));
  },

  // --------------------------------------------------------------------------
  // CP-12: Admin Credit Account
  // --------------------------------------------------------------------------
  // These methods call the Cloudflare Worker (POST /api/admin/credit-account
  // and GET /api/admin/customers/:id/accounts). The Worker verifies the
  // Firebase ID token, checks the admin custom claim, and performs the atomic
  // Firestore transaction server-side.
  //
  // DEPENDENCY: These methods require:
  //   1. NEXT_PUBLIC_WORKER_URL to be set in Vercel env vars.
  //   2. A real Firebase ID token in useAuthStore.adminToken (set by CP-3
  //      Firebase Auth integration — not yet implemented in the frontend).
  //
  // If either is missing, the methods return a clear error. No fake success.
  // --------------------------------------------------------------------------

  async creditAccount(payload: CreditAccountPayload): Promise<ServiceResult<CreditAccountResult>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "The secure processing service is not configured. Set NEXT_PUBLIC_WORKER_URL in the environment variables.",
        "SERVICE_NOT_CONFIGURED"
      );
    }

    // The admin token must be a real Firebase ID token. Currently the auth
    // store holds a mock token — the Worker will reject it. This is the
    // correct behavior: the Worker is the security boundary.
    const adminToken = await getAuthToken();
    if (!adminToken) {
      return err(
        "Administrator authentication is required for this operation.",
        "AUTH_NOT_READY"
      );
    }

    const idempotencyKey = crypto.randomUUID();

    try {
      const res = await fetch(`${workerUrl}/api/admin/credit-account`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      const result = await res.json();
      return result as ServiceResult<CreditAccountResult>;
    } catch {
      return err(
        "Unable to reach the secure processing service. Please try again.",
        "NETWORK_ERROR"
      );
    }
  },

  // --------------------------------------------------------------------------
  // CP-14: Admin Debit Account (Worker-backed)
  // --------------------------------------------------------------------------

  async debitAccount(
    payload: DebitAccountPayload,
    idempotencyKey?: string
  ): Promise<ServiceResult<DebitAccountResult>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "The secure processing service is not configured. Set NEXT_PUBLIC_WORKER_URL in the environment variables.",
        "SERVICE_NOT_CONFIGURED"
      );
    }

    const adminToken = await getAuthToken();
    if (!adminToken) {
      return err(
        "Administrator authentication is required for this operation.",
        "AUTH_NOT_READY"
      );
    }

    // Use the caller-supplied key if provided; otherwise generate a new one.
    // The frontend retains a key per unique payload so that retries after
    // network errors reuse the same key (safe idempotent retry).
    const key = idempotencyKey || crypto.randomUUID();

    try {
      const res = await fetch(`${workerUrl}/api/admin/debit-account`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": key,
        },
        body: JSON.stringify(payload),
      });

      const result = await res.json();
      return result as ServiceResult<DebitAccountResult>;
    } catch {
      return err(
        "Unable to reach the secure processing service. Please try again.",
        "NETWORK_ERROR"
      );
    }
  },

  async listCustomerAccounts(customerId: string): Promise<ServiceResult<AdminAccountSummary[]>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "The secure processing service is not configured.",
        "SERVICE_NOT_CONFIGURED"
      );
    }

    const adminToken = await getAuthToken();
    if (!adminToken) {
      return err(
        "Administrator authentication is required.",
        "AUTH_NOT_READY"
      );
    }

    try {
      const res = await fetch(
        `${workerUrl}/api/admin/customers/${encodeURIComponent(customerId)}/accounts`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${adminToken}`,
          },
        }
      );

      const result = await res.json();
      return result as ServiceResult<AdminAccountSummary[]>;
    } catch {
      return err(
        "Unable to reach the secure processing service.",
        "NETWORK_ERROR"
      );
    }
  },

  // --------------------------------------------------------------------------
  // CP-13: Admin Transaction History (Worker-backed, READ-ONLY)
  // --------------------------------------------------------------------------
  // These methods call the Cloudflare Worker's transaction list and detail
  // endpoints. All data comes from real Firestore via the Worker — no mock
  // data is presented as real.
  // --------------------------------------------------------------------------

  async listLedgerTransactions(params: {
    page?: number;
    pageSize?: number;
    cursor?: string | null;
    search?: string;
    type?: string;
    status?: string;
    fromDate?: string;
    toDate?: string;
  }): Promise<ServiceResult<LedgerTransactionListResponse>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "The secure processing service is not configured. Set NEXT_PUBLIC_WORKER_URL in the environment variables.",
        "SERVICE_NOT_CONFIGURED"
      );
    }

    const adminToken = await getAuthToken();
    if (!adminToken) {
      return err(
        "Administrator authentication is required for this operation.",
        "AUTH_NOT_READY"
      );
    }

    // Build query string
    const searchParams = new URLSearchParams();
    if (params.page) searchParams.set("page", String(params.page));
    if (params.pageSize) searchParams.set("pageSize", String(params.pageSize));
    if (params.cursor) searchParams.set("cursor", params.cursor);
    if (params.search) searchParams.set("search", params.search);
    if (params.type && params.type !== "all") searchParams.set("type", params.type);
    if (params.status && params.status !== "all") searchParams.set("status", params.status);
    if (params.fromDate) searchParams.set("fromDate", params.fromDate);
    if (params.toDate) searchParams.set("toDate", params.toDate);

    try {
      const res = await fetch(
        `${workerUrl}/api/admin/transactions?${searchParams.toString()}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${adminToken}`,
          },
        }
      );

      const result = await res.json();
      return result as ServiceResult<LedgerTransactionListResponse>;
    } catch {
      return err(
        "Unable to reach the secure processing service. Please try again.",
        "NETWORK_ERROR"
      );
    }
  },

  async getLedgerTransactionDetail(transactionId: string): Promise<ServiceResult<LedgerTransactionDetailResponse>> {
    const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!workerUrl) {
      return err(
        "The secure processing service is not configured.",
        "SERVICE_NOT_CONFIGURED"
      );
    }

    const adminToken = await getAuthToken();
    if (!adminToken) {
      return err(
        "Administrator authentication is required.",
        "AUTH_NOT_READY"
      );
    }

    try {
      const res = await fetch(
        `${workerUrl}/api/admin/transactions/${encodeURIComponent(transactionId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${adminToken}`,
          },
        }
      );

      const result = await res.json();
      return result as ServiceResult<LedgerTransactionDetailResponse>;
    } catch {
      return err(
        "Unable to reach the secure processing service.",
        "NETWORK_ERROR"
      );
    }
  },
};

// Aggregate export
export const services = {
  auth: authService,
  user: userService,
  account: accountService,
  transaction: transactionService,
  transfer: transferService,
  beneficiary: beneficiaryService,
  card: cardService,
  bill: billService,
  notification: notificationService,
  support: supportService,
  statement: statementService,
  campaign: campaignService,
  admin: adminService,
};

export type { RiskLevel };
