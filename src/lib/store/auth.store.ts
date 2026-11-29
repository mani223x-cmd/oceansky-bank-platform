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
// VERIFICATION GATE:
//   Dashboard access requires emailVerified === true.
//   The 6-digit OTP system is NOT yet implemented. Until it is,
//   unverified users are blocked from the dashboard.
//   Firebase's emailVerified flag (set when the user clicks the verification
//   link) serves as the interim verification mechanism.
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

  // Setters
  setFirebaseAuth: (uid: string | null, email: string | null, emailVerified: boolean) => void;
  setUser: (user: User | null) => void;
  setAdmin: (admin: AdminUser | null) => void;
  setIsAdmin: (isAdmin: boolean) => void;
  setAuthReady: (ready: boolean) => void;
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

  setFirebaseAuth: (firebaseUid, email, emailVerified) =>
    set({ firebaseUid, email, emailVerified }),

  setUser: (user) => set({ user }),
  setAdmin: (admin) => set({ admin }),
  setIsAdmin: (isAdmin) => set({ isAdmin }),
  setAuthReady: (authReady) => set({ authReady }),

  clearAuth: () =>
    set({
      firebaseUid: null,
      email: null,
      emailVerified: false,
      user: null,
      admin: null,
      isAdmin: false,
    }),
}));
