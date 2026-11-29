// ============================================================================
// Firebase Action Code Helpers (CP-16 Auth UX Upgrade)
// ----------------------------------------------------------------------------
// Firebase Auth actions (password reset, email verification) use "action codes"
// (oobCode) delivered via email links. With handleCodeInApp: true in
// ActionCodeSettings, the email link points to our app URL with query params:
//
//   https://oceansky.vercel.app/?mode=resetPassword&oobCode=ABC123...
//   https://oceansky.vercel.app/?mode=verifyEmail&oobCode=XYZ789...
//
// This module extracts and processes those action codes using the Firebase
// client SDK, so the user stays inside the OceanSky Bank UI — never on a
// generic Firebase-hosted page.
// ============================================================================

import {
  verifyPasswordResetCode,
  confirmPasswordReset,
  applyActionCode,
} from "firebase/auth";
import { auth } from "@/lib/firebase";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ActionMode = "resetPassword" | "verifyEmail" | "recoverEmail" | "unknown";

export interface ParsedActionCode {
  mode: ActionMode;
  oobCode: string | null;
  continueUrl: string | null;
  apiKey: string | null;
}

// ---------------------------------------------------------------------------
// URL parsing — extracts action code parameters from the URL query string.
// Firebase action links use standard query params, not hash fragments.
// ---------------------------------------------------------------------------

export function parseActionCodeUrl(url: string): ParsedActionCode {
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "https://oceansky.bank");
    const mode = parsed.searchParams.get("mode");
    const oobCode = parsed.searchParams.get("oobCode");
    const continueUrl = parsed.searchParams.get("continueUrl");
    const apiKey = parsed.searchParams.get("apiKey");

    let actionMode: ActionMode = "unknown";
    if (mode === "resetPassword") actionMode = "resetPassword";
    else if (mode === "verifyEmail") actionMode = "verifyEmail";
    else if (mode === "recoverEmail") actionMode = "recoverEmail";

    return {
      mode: actionMode,
      oobCode: oobCode || null,
      continueUrl: continueUrl || null,
      apiKey: apiKey || null,
    };
  } catch {
    return { mode: "unknown", oobCode: null, continueUrl: null, apiKey: null };
  }
}

/**
 * Checks the current window URL for Firebase action code parameters.
 * Returns null if no action code is present.
 */
export function getActionCodeFromUrl(): ParsedActionCode | null {
  if (typeof window === "undefined") return null;
  const url = window.location.href;
  const parsed = parseActionCodeUrl(url);
  if (parsed.mode === "unknown" || !parsed.oobCode) return null;
  return parsed;
}

/**
 * Removes action code query parameters from the current URL without
 * triggering a page navigation. This prevents the action code from
 * being re-processed on refresh or being exposed in the URL bar.
 */
export function cleanActionCodeFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("mode");
  url.searchParams.delete("oobCode");
  url.searchParams.delete("continueUrl");
  url.searchParams.delete("apiKey");
  // Use replaceState to avoid adding a history entry.
  window.history.replaceState({}, document.title, url.toString());
}

// ---------------------------------------------------------------------------
// Password reset action code operations
// ---------------------------------------------------------------------------

/**
 * Verifies a password reset code and returns the email address associated
 * with it. Throws if the code is invalid, expired, or already used.
 */
export async function verifyResetCode(oobCode: string): Promise<string> {
  return await verifyPasswordResetCode(auth, oobCode);
}

/**
 * Confirms a password reset by setting the new password.
 * Throws if the code is invalid, expired, or already used.
 */
export async function confirmReset(oobCode: string, newPassword: string): Promise<void> {
  await confirmPasswordReset(auth, oobCode, newPassword);
}

// ---------------------------------------------------------------------------
// Email verification action code operations
// ---------------------------------------------------------------------------

/**
 * Applies an email verification action code, completing the verification.
 * After this succeeds, the Firebase user's emailVerified flag becomes true
 * and onAuthStateChanged fires with the updated user object.
 * Throws if the code is invalid, expired, or already used.
 */
export async function verifyEmailCode(oobCode: string): Promise<void> {
  await applyActionCode(auth, oobCode);
}
