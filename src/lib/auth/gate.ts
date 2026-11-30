// ============================================================================
// Customer Route Gate — pure routing decision for the emailVerified gate.
// ----------------------------------------------------------------------------
// Extracted from OceanSkyApp.tsx so the verification gate can be unit-tested
// without a React test runner. The logic is identical to what OceanSkyApp
// uses inline; this module is the single source of truth for the decision.
//
// SECURITY:
//   The customer dashboard (CustomerApp) is ONLY reachable when both
//   firebaseUid AND emailVerified are true. Unverified signed-in users are
//   routed to the OTP verification screen for ANY non-auth view — including
//   direct navigation to /dashboard, /accounts, /transfers, etc.
//   Refresh and direct URL manipulation cannot bypass the gate because the
//   decision is derived from Firebase auth state (onAuthStateChanged), not
//   from the URL or localStorage.
// ============================================================================

export type CustomerRouteDecision =
  | { render: "login" }
  | { render: "register" }
  | { render: "otp" }
  | { render: "forgot-password" }
  | { render: "dashboard" }   // CustomerApp — verified users only
  | { render: "gate" };       // OTPVerify gate — unverified signed-in users

/**
 * The set of views that are allowed for unverified signed-in users.
 * Any other customer view triggers the verification gate.
 */
export function isAuthView(view: string): boolean {
  return ["login", "register", "otp", "forgot-password", ""].includes(view);
}

/**
 * Resolves what the customer portal should render, given the current auth
 * state and route. This is the verification gate.
 *
 * Rules:
 *   - No firebaseUid + auth view → render the auth view (login/register/etc.)
 *   - No firebaseUid + non-auth view → render login (forces auth)
 *   - firebaseUid + NOT emailVerified + auth view → render the auth view
 *     (e.g. /otp renders OTPVerify, /login renders Login)
 *   - firebaseUid + NOT emailVerified + non-auth view → render the OTP gate
 *     (OTPVerify). This is the hard gate: direct navigation to /dashboard,
 *     /accounts, /transfers, etc. is blocked.
 *   - firebaseUid + emailVerified → render the dashboard (CustomerApp).
 *
 * The dashboard is ONLY reachable when emailVerified is true. There is no
 * bypass — the URL view is ignored once the user is signed in and unverified.
 */
export function resolveCustomerRoute(input: {
  firebaseUid: string | null;
  emailVerified: boolean;
  view: string;
}): CustomerRouteDecision {
  const { firebaseUid, emailVerified, view } = input;

  // Not signed in.
  if (!firebaseUid) {
    if (isAuthView(view)) {
      return { render: mapAuthView(view) };
    }
    return { render: "login" };
  }

  // Signed in but NOT email-verified.
  if (!emailVerified) {
    if (isAuthView(view)) {
      return { render: mapAuthView(view) };
    }
    // Hard gate — ANY non-auth view (including /dashboard) shows the OTP gate.
    return { render: "gate" };
  }

  // Signed in AND verified — dashboard access.
  return { render: "dashboard" };
}

function mapAuthView(view: string): CustomerRouteDecision["render"] {
  switch (view) {
    case "register":
      return "register";
    case "otp":
      return "otp";
    case "forgot-password":
      return "forgot-password";
    case "login":
    case "":
    default:
      return "login";
  }
}
