"use client";
import { create } from "zustand";
import type { AdminUser, User } from "@/lib/types";

// ============================================================================
// Auth Store (CP-16 Phase 1 — Real Firebase Authentication)
// ----------------------------------------------------------------------------
// This store is NOT persisted to localStorage. Firebase Auth manages its own
// session persistence (via IndexedDB / httpOnly cookies internally).
//
// The store holds derived state from the Firebase Auth listener:
//   - firebaseUid: the Firebase Auth user's UID (source of truth for identity)
//   - email: the Firebase Auth user's email
//   - emailVerified: whether the user has verified their email
//   - user: the customer profile (fetched from Firestore or mock db)
//   - admin: the admin profile (fetched after claim check)
//   - isAdmin: whether the user has the admin custom claim
//   - authReady: whether the onAuthStateChanged listener has fired
//
// SESSION GATE (sign-in OTP):
//   Dashboard access requires BOTH emailVerified === true AND a valid OTP
//   session grant for the current Firebase authentication event.
//
//   - emailVerified: set by the Worker after the REGISTRATION OTP succeeds.
//   - sessionAuthorized: set by OceanSkyApp after calling
//     services.auth.checkSession() — the Worker checks that a session grant
//     bound to token.auth_time exists in Firestore. A fresh sign-in produces
//     a new auth_time, so the previous grant is invalidated and a fresh
//     SIGN-IN OTP is required.
//   - Browser refresh: same auth_time → grant still valid → no OTP needed.
//   - Sign-out + sign-in: new auth_time → grant mismatch → fresh OTP required.
//
//   The sessionAuthorized flag is NOT persisted. It's re-derived from the
//   Worker (check-session) every time the app boots and onAuthStateChanged
//   fires. The frontend cannot bypass the gate by setting it manually — the
//   Worker is the authority.
// ============================================================================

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

  // Setters
  setFirebaseAuth: (uid: string | null, email: string | null, emailVerified: boolean) => void;
  setUser: (user: User | null) => void;
  setAdmin: (admin: AdminUser | null) => void;
  setIsAdmin: (isAdmin: boolean) => void;
  setAuthReady: (ready: boolean) => void;
  setSessionAuthorized: (authorized: boolean) => void;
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

  setFirebaseAuth: (firebaseUid, email, emailVerified) =>
    set({ firebaseUid, email, emailVerified }),

  setUser: (user) => set({ user }),
  setAdmin: (admin) => set({ admin }),
  setIsAdmin: (isAdmin) => set({ isAdmin }),
  setAuthReady: (authReady) => set({ authReady }),
  setSessionAuthorized: (sessionAuthorized) => set({ sessionAuthorized }),

  clearAuth: () =>
    set({
      firebaseUid: null,
      email: null,
      emailVerified: false,
      user: null,
      admin: null,
      isAdmin: false,
      sessionAuthorized: false,
    }),
}));
