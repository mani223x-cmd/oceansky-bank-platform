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
  //   - again whenever firebaseUid changes (e.g. after sign-in).
  // The result drives the customer dashboard gate: authorized → CustomerApp,
  // not authorized → OTPVerify (sign-in OTP required).
  //
  // The first `await` defers all setState — avoids the react-hooks/set-state-
  // in-effect rule.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!authReady || !firebaseUid) {
      setSessionAuthorized(false);
      return;
    }
    let cancelled = false;
    (async () => {
      // Restore the session secret from sessionStorage BEFORE calling
      // checkSession. This ensures the X-OceanSky-Session header is sent
      // on the checkSession request so the Worker can verify it. Without
      // this, a browser refresh would lose the in-memory secret and
      // checkSession would return authorized: false even though the grant
      // is still valid in Firestore.
      restoreSessionSecret();
      const res = await services.auth.checkSession();
      if (cancelled) return;
      const authorized = !!(res.ok && res.data?.authorized);
      setSessionAuthorized(authorized);
    })();
    return () => { cancelled = true; };
  }, [authReady, firebaseUid, setSessionAuthorized, restoreSessionSecret]);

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
  // -------------------------------------------------------------------------
  if (!authReady) {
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
