"use client";
import { create } from "zustand";
import type { AdminUser, User } from "@/lib/types";

// ============================================================================
// Auth Store — Firebase Authentication + OTP Session Secret
// ----------------------------------------------------------------------------
// This store is NOT persisted to localStorage. Firebase Auth manages its own
// session persistence (via IndexedDB / httpOnly cookies internally).
//
// SESSION SECRET PERSISTENCE (browser refresh):
//   The raw per-session secret is persisted to browser `sessionStorage` so
//   that a browser refresh within the same tab preserves the secret. This
//   allows checkSession() to send the X-OceanSky-Session header after
//   refresh, and the Worker re-validates it server-side.
//
//   - sessionStorage is tab-scoped: closing the tab destroys it. A new tab
//     session cannot restore a previous tab's secret.
//   - The secret alone NEVER authorizes access — the Worker always verifies
//     it against the stored HMAC hash AND checks auth_time + expiry.
//   - On logout: sessionStorage is cleared + Zustand store is cleared.
//   - On new login: sessionStorage is cleared + sessionAuthorized is cleared
//     before requesting a fresh signin OTP.
//
// SECURITY:
//   - The sessionSecret is the raw 256-bit random value returned by the
//     Worker after OTP verification. It is NOT a Firebase credential.
//   - An attacker who steals sessionStorage but lacks the Firebase ID token
//     cannot use the secret (the Worker requires both).
//   - An attacker who steals the Firebase token but lacks the secret cannot
//     access protected endpoints (X-OceanSky-Session header required).
// ============================================================================

const SESSION_SECRET_KEY = "oceansky_session_secret";

function loadSessionSecretFromStorage(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return sessionStorage.getItem(SESSION_SECRET_KEY);
  } catch {
    return null;
  }
}

function saveSessionSecretToStorage(secret: string): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.setItem(SESSION_SECRET_KEY, secret);
  } catch {
    // Non-fatal — checkSession will return authorized: false if the secret
    // is missing, and the user will be redirected to the OTP screen.
  }
}

function clearSessionSecretFromStorage(): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.removeItem(SESSION_SECRET_KEY);
  } catch {
    // Non-fatal.
  }
}

interface AuthState {
  // Firebase Auth identity (from onAuthStateChanged)
  firebaseUid: string | null;
  email: string | null;
  emailVerified: boolean;

  // Derived profiles (fetched after auth state is established)
  user: User | null;
  admin: AdminUser | null;
  isAdmin: boolean;

  // Whether the onAuthStateChanged listener has fired at least once
  authReady: boolean;

  // Whether a valid OTP session grant exists for the current Firebase
  // auth_time. Re-derived from the Worker (GET /api/auth/check-session)
  // whenever firebaseUid changes. Default false (unknown / requires OTP).
  sessionAuthorized: boolean;

  // The raw per-session secret returned by the Worker after OTP verification.
  // Persisted to sessionStorage (tab-scoped) so browser refresh preserves it.
  // Cleared on logout and on new login. Sent via X-OceanSky-Session header.
  sessionSecret: string | null;

  // Setters
  setFirebaseAuth: (uid: string | null, email: string | null, emailVerified: boolean) => void;
  setUser: (user: User | null) => void;
  setAdmin: (admin: AdminUser | null) => void;
  setIsAdmin: (isAdmin: boolean) => void;
  setAuthReady: (ready: boolean) => void;
  setSessionAuthorized: (authorized: boolean) => void;
  setSessionSecret: (secret: string | null) => void;
  restoreSessionSecret: () => void;
  clearAuth: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  firebaseUid: null,
  email: null,
  emailVerified: false,
  user: null,
  admin: null,
  isAdmin: false,
  authReady: false,
  sessionAuthorized: false,
  // On store initialization, eagerly load the secret from sessionStorage so
  // it's available before OceanSkyApp's first render / checkSession call.
  sessionSecret: loadSessionSecretFromStorage(),

  setFirebaseAuth: (firebaseUid, email, emailVerified) =>
    set({ firebaseUid, email, emailVerified }),

  setUser: (user) => set({ user }),
  setAdmin: (admin) => set({ admin }),
  setIsAdmin: (isAdmin) => set({ isAdmin }),
  setAuthReady: (authReady) => set({ authReady }),
  setSessionAuthorized: (sessionAuthorized) => set({ sessionAuthorized }),

  setSessionSecret: (sessionSecret) => {
    if (sessionSecret) {
      saveSessionSecretToStorage(sessionSecret);
    } else {
      clearSessionSecretFromStorage();
    }
    set({ sessionSecret });
  },

  // Restore the secret from sessionStorage into the Zustand store.
  // Called by OceanSkyApp BEFORE checkSession() to avoid a race where
  // checkSession runs while the secret is still null.
  restoreSessionSecret: () => {
    const secret = loadSessionSecretFromStorage();
    set({ sessionSecret: secret });
  },

  clearAuth: () => {
    clearSessionSecretFromStorage();
    set({
      firebaseUid: null,
      email: null,
      emailVerified: false,
      user: null,
      admin: null,
      isAdmin: false,
      sessionAuthorized: false,
      sessionSecret: null,
    });
  },
}));
