"use client";

import { useEffect, useState } from "react";
import { useRouterStore } from "@/lib/router";
import { useAuthStore } from "@/lib/store/auth.store";
import { auth } from "@/lib/firebase";
import { onAuthStateChanged } from "firebase/auth";
import { services } from "@/lib/services";
import { CustomerApp } from "@/components/customer/CustomerApp";
import { AdminApp } from "@/components/admin/AdminApp";
import { Login } from "@/components/customer/auth/Login";
import { Register } from "@/components/customer/auth/Register";
import { OTPVerify } from "@/components/customer/auth/OTPVerify";
import { ForgotPassword } from "@/components/customer/auth/ForgotPassword";
import { ResetPassword } from "@/components/customer/auth/ResetPassword";
import { VerifyEmail } from "@/components/customer/auth/VerifyEmail";
import { AdminLogin } from "@/components/admin/admin/AdminLogin";
import { getActionCodeFromUrl, type ParsedActionCode } from "@/lib/firebase-action-helpers";
import { resolveCustomerRoute, isAuthView } from "@/lib/auth/gate";

/**
 * Root component for the OceanSky Bank application.
 *
 * CP-16 Phase 1: Real Firebase Authentication
 * - onAuthStateChanged listener drives the auth state
 * - No mock tokens, no localStorage token persistence
 * - Email verification gate: unverified users CANNOT access the dashboard
 * - Admin authorization via Firebase custom claims (checked in AdminLogin)
 *
 * CP-16 Auth UX: Firebase action code detection
 * - Password reset and email verification links open in-app branded pages
 * - Action codes detected once on mount via state (not on every render)
 * - This prevents premature unmounting of action-code child components
 */
export function OceanSkyApp() {
  const { portal, view, params, init, go } = useRouterStore();
  const firebaseUid = useAuthStore((s) => s.firebaseUid);
  const emailVerified = useAuthStore((s) => s.emailVerified);
  const user = useAuthStore((s) => s.user);
  const admin = useAuthStore((s) => s.admin);
  const isAdmin = useAuthStore((s) => s.isAdmin);
  const authReady = useAuthStore((s) => s.authReady);
  const sessionAuthorized = useAuthStore((s) => s.sessionAuthorized);
  const setFirebaseAuth = useAuthStore((s) => s.setFirebaseAuth);
  const setAuthReady = useAuthStore((s) => s.setAuthReady);
  const setSessionAuthorized = useAuthStore((s) => s.setSessionAuthorized);
  const clearAuth = useAuthStore((s) => s.clearAuth);
  const restoreSessionSecret = useAuthStore((s) => s.restoreSessionSecret);

  // sessionCheckInProgress prevents the OTP screen from flashing during
  // browser refresh. On refresh, authReady becomes true and firebaseUid is
  // set (from Firebase's IndexedDB persistence), but sessionAuthorized is
  // still false (Zustand is not persisted). Without this flag, OceanSkyApp
  // would render the OTP gate for one frame, causing OTPVerify to mount and
  // auto-request an OTP email — even though the session is still valid.
  //
  // The flag starts true (assume a check is needed on first load) and is
  // cleared only AFTER authReady is true, in one of four paths:
  //   - authReady && !firebaseUid             → clear (no session to check), OR
  //   - authReady && firebaseUid && authorized → clear (verifyOtp set it), OR
  //   - authReady && firebaseUid && Worker confirmed unauthorized → clear
  //     (proceed to OTP screen — genuine reauthentication needed), OR
  //   - authReady && firebaseUid && transient failures exhausted → set
  //     sessionCheckFailed=true + clear flag (show "connection problem"
  //     screen with a retry button — NOT the OTP screen, NOT the dashboard).
  //
  // CRITICAL: while !authReady, the effect returns WITHOUT clearing the flag.
  // If it were cleared here, the splash gate below would briefly fall through
  // to the OTP screen between authReady flipping true and the next effect run.
  //
  // TRANSIENT FAILURE HANDLING:
  //   A network error, Worker 5xx, or timeout during checkSession is NOT
  //   treated as proof that the session is invalid. The existing session may
  //   still be valid — the Worker was simply unavailable. OTPVerify is NOT
  //   mounted (no auto OTP request), and the CustomerApp dashboard is NOT
  //   rendered. The check is retried with bounded exponential backoff:
  //     attempt 0 → immediate
  //     attempt 1 → 1s delay
  //     attempt 2 → 2s delay
  //     attempt 3 → 4s delay
  //   After MAX_SESSION_RETRIES (3 retries = 4 total attempts), the progress
  //   flag is cleared and sessionCheckFailed is set, which renders a
  //   "Connection problem" screen with a "Try again" button. This avoids an
  //   endless invisible loading state while never exposing the OTP screen for
  //   a merely transient failure.
  const [sessionCheckInProgress, setSessionCheckInProgress] = useState(true);
  const [sessionCheckFailed, setSessionCheckFailed] = useState(false);
  // Incremented by the "Try again" button on the connection-problem screen.
  // Included in the session-check effect's deps so clicking it re-runs the
  // whole retry sequence from scratch.
  const [sessionRetryNonce, setSessionRetryNonce] = useState(0);

  // -------------------------------------------------------------------------
  // Firebase action code detection — detect ONCE on mount and store in state.
  // This prevents the action-code child components from being unmounted when
  // OceanSkyApp re-renders (e.g., from onAuthStateChanged) after the child
  // has called cleanActionCodeFromUrl().
  // The state is initialized lazily from the URL to avoid a synchronous
  // setState in an effect (React 19 lint rule).
  // -------------------------------------------------------------------------
  const [actionCode, setActionCode] = useState<ParsedActionCode | null>(() => {
    if (typeof window !== "undefined") {
      return getActionCodeFromUrl();
    }
    return null;
  });

  useEffect(() => {
    // No-op — the state is initialized lazily above.
    // This effect exists only to satisfy the exhaustive-deps rule if any
    // external dependency is added in the future.
  }, []);

  // -------------------------------------------------------------------------
  // onAuthStateChanged — the single source of truth for auth state.
  // When firebaseUid changes, reset sessionAuthorized and re-derive it from
  // the Worker (GET /api/auth/check-session). A fresh sign-in produces a new
  // auth_time, so the previous grant is invalidated and a fresh sign-in OTP
  // is required.
  // -------------------------------------------------------------------------
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
      if (fbUser) {
        setFirebaseAuth(fbUser.uid, fbUser.email, fbUser.emailVerified);
      } else {
        clearAuth();
      }
      setAuthReady(true);
    });

    return () => unsubscribe();
  }, [setFirebaseAuth, clearAuth, setAuthReady]);

  // -------------------------------------------------------------------------
  // After authReady becomes true AND a Firebase user is signed in, call the
  // Worker's check-session endpoint to determine sessionAuthorized. The
  // Worker checks whether a valid OTP session grant exists for the current
  // auth_time. This runs:
  //   - once on app boot (after onAuthStateChanged fires),
  //   - again whenever firebaseUid changes (e.g. after sign-in),
  //   - again whenever sessionRetryNonce changes (user clicked "Try again").
  //
  // THREE OUTCOMES from checkSession():
  //   - ok({ authorized: true })  → set sessionAuthorized, clear flag → dashboard.
  //   - ok({ authorized: false }) → Worker confirmed invalid/expired/revoked/
  //                                  missing. Clear flag → OTP screen (genuine
  //                                  reauthentication needed).
  //   - err(...)                  → transient failure (network, 5xx, timeout).
  //                                  Do NOT clear sessionAuthorized, do NOT
  //                                  clear sessionCheckInProgress yet. Retry
  //                                  with bounded backoff. After max retries,
  //                                  show "Connection problem" screen.
  //
  // BROWSER-REFRESH RACE PREVENTION:
  //   On refresh, Firebase restores the signed-in user from IndexedDB, but
  //   Zustand is not persisted — sessionAuthorized defaults to false. While
  //   !authReady (Firebase still restoring), the effect returns WITHOUT
  //   clearing sessionCheckInProgress. The flag remains true so the splash
  //   screen stays visible after authReady flips true, until the Worker
  //   confirms the session — preventing OTPVerify from mounting and
  //   auto-requesting an OTP email during browser refresh.
  //
  // The first `await` defers all setState — avoids the react-hooks/set-state-
  // in-effect rule (setSessionCheckInProgress is a useState setter, while
  // setSessionAuthorized is a Zustand setter and is not subject to the rule).
  // -------------------------------------------------------------------------
  const MAX_SESSION_RETRIES = 3;
  const RETRY_DELAYS_MS = [1000, 2000, 4000];

  useEffect(() => {
    // (1) Wait for Firebase to finish restoring the signed-in user. Do NOT
    //     clear sessionCheckInProgress here — keep the splash visible after
    //     authReady flips true, until either checkSession completes or
    //     sessionAuthorized is already true. Clearing the flag here would
    //     expose the OTP screen between authReady flipping true and the next
    //     effect run.
    if (!authReady) {
      return;
    }

    // (2) authReady is true but no signed-in Firebase user. No session check
    //     is needed. Clear sessionAuthorized, clear the failure flag, and
    //     clear the progress flag so the splash falls through to the login
    //     screen.
    if (!firebaseUid) {
      setSessionAuthorized(false);
      Promise.resolve().then(() => {
        setSessionCheckFailed(false);
        setSessionCheckInProgress(false);
      });
      return;
    }

    // (3) verifyOtp() already established an authorized session in this
    //     render cycle. Skip the redundant Worker round-trip, clear the
    //     failure flag, and clear the progress flag.
    if (sessionAuthorized) {
      Promise.resolve().then(() => {
        setSessionCheckFailed(false);
        setSessionCheckInProgress(false);
      });
      return;
    }

    // (4) Signed in but not yet authorized — run checkSession with bounded
    //     retry/backoff. The progress flag stays true (its initial value) so
    //     the splash screen remains visible throughout the retry sequence.
    //     OTPVerify is NOT mounted during retries — no auto OTP request.
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    (async () => {
      for (let attempt = 0; attempt <= MAX_SESSION_RETRIES; attempt++) {
        if (cancelled) return;

        // Restore the secret from sessionStorage before each attempt — it
        // may have been cleared by a previous failed run's cleanup.
        restoreSessionSecret();

        const res = await services.auth.checkSession();
        if (cancelled) return;

        // Worker gave a definitive answer (authorized or confirmed-
        // unauthorized). The service already updated sessionAuthorized +
        // the secret in the store. Clear the failure flag + progress flag.
        if (res.ok) {
          setSessionCheckFailed(false);
          Promise.resolve().then(() => setSessionCheckInProgress(false));
          return;
        }

        // Transient failure (res.ok === false). If retries remain, wait
        // with exponential backoff then loop. The progress flag stays
        // true — splash remains visible, OTPVerify is NOT mounted.
        if (attempt < MAX_SESSION_RETRIES) {
          const delayMs = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
          await new Promise<void>((resolve) => {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              resolve();
            }, delayMs);
          });
          if (cancelled) return;
          continue;
        }

        // Retries exhausted — show the connection-problem screen. Do NOT
        // set sessionAuthorized(false) (the session may still be valid —
        // the Worker was just unreachable). Do NOT mount OTPVerify. The
        // progress flag is cleared so the splash falls through to the
        // connection-problem screen below.
        setSessionCheckFailed(true);
        Promise.resolve().then(() => setSessionCheckInProgress(false));
        return;
      }
    })();

    return () => {
      cancelled = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
  }, [authReady, firebaseUid, sessionAuthorized, sessionRetryNonce, setSessionAuthorized, restoreSessionSecret]);

  // Initialize the hash router.
  useEffect(() => {
    const cleanup = init();
    return cleanup;
  }, [init]);

  // Default route when hash is empty — but only if there's no action code
  // (action code links may have no hash fragment).
  useEffect(() => {
    if (typeof window !== "undefined" && !window.location.hash && !getActionCodeFromUrl()) {
      window.location.hash = "#/login";
    }
  }, []);

  // -------------------------------------------------------------------------
  // Firebase action code pages — rendered BEFORE auth state check so they
  // work even when the user is not signed in (e.g., password reset).
  // The action code is stored in state, so it persists across re-renders
  // even after cleanActionCodeFromUrl() removes it from the URL.
  // -------------------------------------------------------------------------
  if (actionCode) {
    if (actionCode.mode === "resetPassword") {
      return <ResetPassword />;
    }
    if (actionCode.mode === "verifyEmail") {
      return <VerifyEmail />;
    }
  }

  // -------------------------------------------------------------------------
  // Loading state — show splash while auth state is being determined.
  // Also show splash while a session check is in progress (browser refresh
  // with a signed-in Firebase user but sessionAuthorized not yet confirmed,
  // or a retry/backoff sequence is running after a transient failure).
  // This prevents the OTP gate from flashing and auto-requesting an OTP.
  // -------------------------------------------------------------------------
  if (!authReady || (firebaseUid && !sessionAuthorized && sessionCheckInProgress)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center space-y-3">
          <div className="animate-pulse text-teal text-lg font-semibold">OceanSky Bank</div>
          <div className="text-sm text-muted-foreground">Loading…</div>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // Connection-problem screen — shown after the bounded retry/backoff
  // sequence exhausts all attempts (3 retries = 4 total) due to transient
  // failures (network error, Worker 5xx, timeout). This is NOT the OTP
  // screen and NOT the dashboard — the existing session may still be valid,
  // the Worker was simply unreachable. The user can click "Try again" to
  // re-run the entire retry sequence from scratch.
  //
  // This screen prevents:
  //   - An endless invisible loading state (the retry sequence is bounded).
  //   - OTPVerify mounting and auto-requesting an OTP for a session that
  //     doesn't need reauthentication.
  //   - The dashboard rendering before the Worker has validated the session.
  // -------------------------------------------------------------------------
  if (sessionCheckFailed && firebaseUid && !sessionAuthorized) {
    const handleRetry = () => {
      setSessionCheckFailed(false);
      Promise.resolve().then(() => setSessionCheckInProgress(true));
      setSessionRetryNonce((n) => n + 1);
    };
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center space-y-4 max-w-sm px-4">
          <div className="text-teal text-lg font-semibold">OceanSky Bank</div>
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">
              Connection problem
            </p>
            <p className="text-sm text-muted-foreground">
              We couldn&apos;t verify your session. This is usually temporary.
              Please check your connection and try again.
            </p>
          </div>
          <button
            type="button"
            onClick={handleRetry}
            className="inline-flex items-center justify-center rounded-lg bg-teal px-4 py-2 text-sm font-medium text-white hover:bg-teal-dark transition-colors"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // Public auth views (no session required).
  // The OTP view derives its `purpose` from the first route param:
  //   /otp/registration  → purpose "registration" (from Register flow)
  //   /otp/signin        → purpose "signin" (from Login flow)
  //   /otp (no param)    → default "signin" (session gate / unknown context)
  // -------------------------------------------------------------------------
  if (portal === "auth" || (portal === "customer" && isAuthView(view))) {
    if (portal === "auth") {
      return <Login />;
    }
    switch (view) {
      case "login":
        return <Login />;
      case "register":
        return <Register />;
      case "otp":
        return <OTPVerify purpose={params[0] === "registration" ? "registration" : "signin"} />;
      case "forgot-password":
        return <ForgotPassword />;
      default:
        return <Login />;
    }
  }

  // -------------------------------------------------------------------------
  // Admin portal.
  // -------------------------------------------------------------------------
  if (portal === "admin") {
    if (view === "login") {
      if (firebaseUid && isAdmin && emailVerified) {
        go("/admin/dashboard");
        return null;
      }
      return <AdminLogin />;
    }
    if (!firebaseUid || !isAdmin || !emailVerified) {
      return <AdminLogin />;
    }
    return <AdminApp />;
  }

  // -------------------------------------------------------------------------
  // Customer portal.
  // The session gate is implemented in resolveCustomerRoute (testable pure
  // function). The dashboard (CustomerApp) is ONLY reachable when both
  // firebaseUid AND sessionAuthorized are true. Signed-in users WITHOUT a
  // valid session grant are routed to the OTP verification screen for ANY
  // non-auth view — including direct navigation to /dashboard, /accounts,
  // /transfers, etc. Refresh / direct URL navigation cannot bypass the gate
  // because sessionAuthorized is re-derived from the Worker on every boot.
  // -------------------------------------------------------------------------
  if (portal === "customer") {
    const decision = resolveCustomerRoute({ firebaseUid, emailVerified, sessionAuthorized, view });
    switch (decision.render) {
      case "login":
        return <Login />;
      case "register":
        return <Register />;
      case "otp":
        return <OTPVerify purpose={params[0] === "registration" ? "registration" : "signin"} />;
      case "forgot-password":
        return <ForgotPassword />;
      case "gate":
        // Session gate — signed in but no valid session grant. The user must
        // complete a SIGN-IN OTP to authorize the current session.
        return <OTPVerify purpose="signin" />;
      case "dashboard":
        return <CustomerApp />;
    }
  }

  return <Login />;
}
