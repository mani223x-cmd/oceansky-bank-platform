"use client";

import { useEffect } from "react";
import { useRouterStore } from "@/lib/router";
import { useAuthStore } from "@/lib/store/auth.store";
import { auth } from "@/lib/firebase";
import { onAuthStateChanged } from "firebase/auth";
import { CustomerApp } from "@/components/customer/CustomerApp";
import { AdminApp } from "@/components/admin/AdminApp";
import { Login } from "@/components/customer/auth/Login";
import { Register } from "@/components/customer/auth/Register";
import { OTPVerify } from "@/components/customer/auth/OTPVerify";
import { ForgotPassword } from "@/components/customer/auth/ForgotPassword";
import { AdminLogin } from "@/components/admin/admin/AdminLogin";

/**
 * Root component for the OceanSky Bank application.
 *
 * CP-16 Phase 1: Real Firebase Authentication
 * - onAuthStateChanged listener drives the auth state
 * - No mock tokens, no localStorage token persistence
 * - Email verification gate: unverified users CANNOT access the dashboard
 * - Admin authorization via Firebase custom claims (checked in AdminLogin)
 */
export function OceanSkyApp() {
  const { portal, view, init, go } = useRouterStore();
  const firebaseUid = useAuthStore((s) => s.firebaseUid);
  const emailVerified = useAuthStore((s) => s.emailVerified);
  const user = useAuthStore((s) => s.user);
  const admin = useAuthStore((s) => s.admin);
  const isAdmin = useAuthStore((s) => s.isAdmin);
  const authReady = useAuthStore((s) => s.authReady);
  const setFirebaseAuth = useAuthStore((s) => s.setFirebaseAuth);
  const setAuthReady = useAuthStore((s) => s.setAuthReady);
  const clearAuth = useAuthStore((s) => s.clearAuth);

  // -------------------------------------------------------------------------
  // onAuthStateChanged — the single source of truth for auth state.
  // Replaces the old mock token check. No localStorage tokens.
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

  // Initialize the hash router.
  useEffect(() => {
    const cleanup = init();
    return cleanup;
  }, [init]);

  // Default route when hash is empty.
  useEffect(() => {
    if (typeof window !== "undefined" && !window.location.hash) {
      window.location.hash = "#/login";
    }
  }, []);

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
        return <OTPVerify />;
      case "forgot-password":
        return <ForgotPassword />;
      default:
        return <Login />;
    }
  }

  // -------------------------------------------------------------------------
  // Admin portal.
  // Admin login uses Firebase Auth + custom claim check.
  // Admin dashboard requires: firebaseUid + isAdmin + emailVerified.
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
  // Dashboard requires: firebaseUid + emailVerified.
  // Unverified users are shown the verification gate (OTPVerify screen).
  // -------------------------------------------------------------------------
  if (portal === "customer") {
    if (!firebaseUid) {
      if (!isAuthView(view)) {
        return <Login />;
      }
      // Fall through to auth view rendering above.
    } else if (!emailVerified) {
      // VERIFICATION GATE — unverified users cannot access the dashboard.
      // The OTPVerify screen shows a "verification required" message.
      // No bypass. The 6-digit OTP system will be implemented in a later phase.
      if (!isAuthView(view)) {
        return <OTPVerify />;
      }
    } else {
      // Authenticated AND verified — render the customer app.
      return <CustomerApp />;
    }
  }

  // Fallback.
  return <Login />;
}

function isAuthView(view: string): boolean {
  return ["login", "register", "otp", "forgot-password", ""].includes(view);
}
