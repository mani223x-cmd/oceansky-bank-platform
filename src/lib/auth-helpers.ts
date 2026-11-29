// ============================================================================
// Auth Helpers — Firebase ID token retrieval for Worker requests (CP-16)
// ----------------------------------------------------------------------------
// The Worker endpoints require a Firebase ID token in the Authorization
// header. This helper retrieves the current user's ID token via the Firebase
// client SDK. If no user is signed in, it returns null.
//
// This replaces the old mock token system (adminToken / token in localStorage).
// ============================================================================

import { auth } from "@/lib/firebase";
import { getIdToken } from "firebase/auth";

/**
 * Returns the current Firebase user's ID token, or null if not signed in.
 * The token is a JWT signed by Firebase — the Worker verifies it
 * cryptographically via Google's public x509 certificates.
 */
export async function getAuthToken(): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await getIdToken(user);
  } catch {
    return null;
  }
}

/**
 * Returns the current Firebase user's ID token result, including custom claims.
 * Used by the admin login flow to check the `admin: true` custom claim.
 */
export async function getAuthTokenResult(): Promise<{ token: string; claims: Record<string, unknown> } | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    const result = await user.getIdTokenResult();
    return { token: result.token, claims: result.claims };
  } catch {
    return null;
  }
}
