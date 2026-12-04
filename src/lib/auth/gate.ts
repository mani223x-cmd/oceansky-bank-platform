// ============================================================================
// Customer Route Gate — pure routing decision for the OTP session gate.
// ----------------------------------------------------------------------------
// Extracted from OceanSkyApp.tsx so the session gate can be unit-tested
// without a React test runner. The logic is identical to what OceanSkyApp
// uses inline; this module is the single source of truth for the decision.
//
// SECURITY:
//   The customer dashboard (CustomerApp) is ONLY reachable when BOTH:
//     1. firebaseUid is set (user signed into Firebase), AND
//     2. sessionAuthorized is true (a valid OTP session grant exists in
//        Firestore, bound to the current Firebase auth_time).
//
//   Users who are signed in but lack a valid session grant are routed to the
//   OTP verification screen for ANY non-auth view — including direct
//   navigation to /dashboard, /accounts, /transfers, etc. Refresh and direct
//   URL manipulation cannot bypass the gate because the decision is derived
//   from Firebase auth state + the Worker-side session grant, not from the
//   URL or localStorage.
//
//   sessionAuthorized is re-derived from the Worker (GET /api/auth/check-session)
//   every time firebaseUid changes. A fresh sign-in produces a new auth_time,
//   invalidating the previous grant and forcing a fresh sign-in OTP.
// ============================================================================

export type CustomerRouteDecision =
  | { render: "login" }
  | { render: "register" }
  | { render: "otp" }
  | { render: "forgot-password" }
  | { render: "dashboard" }   // CustomerApp — authorized users only
  | { render: "gate" };       // OTPVerify gate — signed-in, no valid session grant

/**
 * The set of views that are allowed for signed-in users without a session
 * grant (the auth views: login, register, otp, forgot-password).
 */
export function isAuthView(view: string): boolean {
  return ["login", "register", "otp", "forgot-password", ""].includes(view);
}

/**
 * Resolves what the customer portal should render, given the current auth
 * state and route. This is the session gate.
 *
 * Rules:
 *   - No firebaseUid + auth view → render the auth view (login/register/etc.)
 *   - No firebaseUid + non-auth view → render login (forces auth)
 *   - firebaseUid + NOT sessionAuthorized + auth view → render the auth view
 *     (e.g. /otp renders OTPVerify, /login renders Login)
 *   - firebaseUid + NOT sessionAuthorized + non-auth view → render the OTP
 *     gate (OTPVerify). This is the hard gate: direct navigation to
 *     /dashboard, /accounts, /transfers, etc. is blocked.
 *   - firebaseUid + sessionAuthorized → render the dashboard (CustomerApp).
 *
 * The dashboard is ONLY reachable when a valid session grant exists. There
 * is no bypass — the URL view is ignored once the user is signed in and
 * lacks a session grant.
 */
export function resolveCustomerRoute(input: {
  firebaseUid: string | null;
  emailVerified: boolean;
  sessionAuthorized: boolean;
  view: string;
}): CustomerRouteDecision {
  const { firebaseUid, sessionAuthorized, view } = input;

  // Not signed in.
  if (!firebaseUid) {
    if (isAuthView(view)) {
      return { render: mapAuthView(view) };
    }
    return { render: "login" };
  }

  // Signed in but NO valid session grant (no OTP done, or stale grant from
  // a previous session, or grant expired).
  if (!sessionAuthorized) {
    if (isAuthView(view)) {
      return { render: mapAuthView(view) };
    }
    // Hard gate — ANY non-auth view (including /dashboard) shows the OTP gate.
    return { render: "gate" };
  }

  // Signed in AND authorized — dashboard access.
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
