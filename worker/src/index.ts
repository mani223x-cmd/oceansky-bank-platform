// ============================================================================
// OceanSky Bank Worker — Entry Point
// ----------------------------------------------------------------------------
// This Worker hosts all server-side privileged banking operations for
// OceanSky Bank. It is deployed to Cloudflare's edge network (free tier:
// 100K requests/day) and communicates with the existing Firebase project's
// Firestore via the REST API.
//
// CP-11 (this checkpoint) implements the FOUNDATION only:
//   - CORS enforcement
//   - Firebase ID token verification (cryptographic)
//   - Admin custom claim enforcement
//   - Firestore REST API client (ready for CP-12 to use)
//   - Two endpoints: /api/health and /api/admin/verify
//
// CP-12 will add: POST /api/admin/credit-account (Admin Credit feature)
//
// SECURITY MODEL:
//   1. Every privileged endpoint requires a Firebase ID token in the
//      Authorization: Bearer header.
//   2. The token is verified by SIGNATURE (Google's public x509 certs),
//      ISSUER (https://securetoken.google.com/{projectId}),
//      AUDIENCE (the project ID), and EXPIRATION (jose checks `exp`).
//   3. Admin authorization comes ONLY from the `admin: true` custom claim
//      in the verified token. It NEVER comes from localStorage, URL params,
//      request body, or any client-side flag.
//   4. Firestore writes go through the REST API with a service account
//      access token. Firestore security rules still apply, but the service
//      account bypasses them — the Worker's own auth logic is the
//      enforcement layer for admin operations.
//
// TOKEN REVOCATION LIMITATION:
//   Firebase ID tokens are JWTs valid for 1 hour. Signing out of the Firebase
//   client does NOT revoke already-issued tokens. A token remains valid until
//   its `exp` time regardless of sign-out. True revocation requires the
//   Firebase Admin SDK's revokeRefreshTokens() + verifyIdTokenAndCheckRevoked(),
//   which is not available in Workers. This Worker relies on expiration only.
//   If immediate revocation is needed, a separate Admin SDK script or Cloud
//   Function must be used to revoke refresh tokens (future hardening).
// ============================================================================

import type { Env } from "./types";
import { handleCors, parseAllowedOrigins, matchAllowedOrigin } from "./cors";
import { fail, notFound } from "./response";
import { handleHealth } from "./routes/health";
import { handleVerify } from "./routes/verify";
import { handleCreditAccount } from "./routes/credit-account";
import { handleDebitAccount } from "./routes/debit-account";
import { handleCustomerAccounts } from "./routes/customer-accounts";
import { handleCustomerAccountsList } from "./routes/customer-accounts-list";
import { handleListTransactions, handleTransactionDetail } from "./routes/transactions";
import { handleSendVerificationOtp } from "./routes/send-verification-otp";
import { handleVerifyOtp } from "./routes/verify-otp";
import { handleRequestPasswordReset } from "./routes/request-password-reset";
import { handleCheckSession } from "./routes/check-session";
import { handleCreateCustomerProfile } from "./routes/create-customer-profile";
import { handleSignOut } from "./routes/sign-out";
import {
  handleListNotifications,
  handleUnreadCount,
  handleMarkNotificationRead,
  handleMarkAllRead,
  handleGetPreferences,
  handleUpdatePreferences,
  handleAdminListNotifications,
  handleAdminUnreadCount,
  handleAdminMarkAllRead,
  handleAdminBroadcast,
} from "./routes/notifications";

// Exact-match routes — "METHOD /path" → handler.
const EXACT_ROUTES: Record<string, (request: Request, env: Env) => Promise<Response>> = {
  "GET /api/health": handleHealth,
  "GET /api/admin/verify": handleVerify,
  "POST /api/admin/credit-account": handleCreditAccount,
  "POST /api/admin/debit-account": handleDebitAccount,
  "GET /api/admin/transactions": handleListTransactions,
  "GET /api/customer/accounts": handleCustomerAccountsList,
  // Auth infrastructure upgrade (Resend + six-digit OTP):
  "POST /api/auth/send-verification-otp": handleSendVerificationOtp,
  "POST /api/auth/verify-otp": handleVerifyOtp,
  "POST /api/auth/request-password-reset": handleRequestPasswordReset,
  // OTP session grant (sign-in OTP):
  "GET /api/auth/check-session": handleCheckSession,
  // Customer profile creation (registration flow):
  "POST /api/customer/create-profile": handleCreateCustomerProfile,
  // Sign-out (revoke session grant):
  "POST /api/auth/sign-out": handleSignOut,
  // Customer notification endpoints (require session grant):
  "GET /api/customer/notifications": handleListNotifications,
  "GET /api/customer/notifications/unread-count": handleUnreadCount,
  "POST /api/customer/notifications/mark-all-read": handleMarkAllRead,
  "GET /api/customer/notifications/preferences": handleGetPreferences,
  "PUT /api/customer/notifications/preferences": handleUpdatePreferences,
  // Admin notification endpoints (require admin claim):
  "GET /api/admin/notifications": handleAdminListNotifications,
  "GET /api/admin/notifications/unread-count": handleAdminUnreadCount,
  "POST /api/admin/notifications/mark-all-read": handleAdminMarkAllRead,
  "POST /api/admin/notifications/broadcast": handleAdminBroadcast,
};

// Pattern routes — for paths with parameters (e.g., /api/admin/customers/:customerId/accounts).
// The :param segments are extracted and passed to the handler.
interface PatternRoute {
  method: string;
  segments: string[]; // e.g., ["api", "admin", "customers", ":customerId", "accounts"]
  paramNames: string[]; // e.g., ["customerId"]
  handler: (request: Request, env: Env, params: Record<string, string>) => Promise<Response>;
}

const PATTERN_ROUTES: PatternRoute[] = [
  {
    method: "GET",
    segments: ["api", "admin", "customers", ":customerId", "accounts"],
    paramNames: ["customerId"],
    handler: (req, env, params) => handleCustomerAccounts(req, env, params.customerId),
  },
  {
    method: "GET",
    segments: ["api", "admin", "transactions", ":transactionId"],
    paramNames: ["transactionId"],
    handler: (req, env, params) => handleTransactionDetail(req, env, params.transactionId),
  },
  // Notification mark-read (customer):
  {
    method: "POST",
    segments: ["api", "customer", "notifications", ":notificationId", "mark-read"],
    paramNames: ["notificationId"],
    handler: (req, env, params) => handleMarkNotificationRead(req, env, params.notificationId),
  },
];

function matchPattern(
  method: string,
  pathSegments: string[]
): { route: PatternRoute; params: Record<string, string> } | null {
  for (const route of PATTERN_ROUTES) {
    if (route.method !== method) continue;
    if (route.segments.length !== pathSegments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < route.segments.length; i++) {
      const routeSeg = route.segments[i];
      const pathSeg = pathSegments[i];
      if (routeSeg.startsWith(":")) {
        // CP-15: wrap decodeURIComponent in a try/catch to prevent uncaught
        // errors from malformed percent-encoded segments.
        try {
          params[routeSeg.slice(1)] = decodeURIComponent(pathSeg);
        } catch {
          params[routeSeg.slice(1)] = pathSeg; // Fallback to the raw segment.
        }
      } else if (routeSeg !== pathSeg) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> {
    // 1. CORS — resolve the matched origin from the comma-separated allowlist.
    //    ALLOWED_ORIGIN may be a single origin or a comma-separated list (e.g.
    //    "http://localhost:3000,https://oceansky-bank-platform.vercel.app").
    //    The matched origin is echoed in response headers; route handlers
    //    receive it via env.ALLOWED_ORIGIN (overwritten with the single match).
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGIN);
    const requestOrigin = request.headers.get("Origin");
    const matchedOrigin = matchAllowedOrigin(requestOrigin, allowedOrigins);
    // For non-CORS requests (no Origin header, e.g. curl/server-to-server),
    // use the first allowed origin as the default for response headers.
    const effectiveOrigin = matchedOrigin || allowedOrigins[0] || "";

    const corsResponse = handleCors(request, allowedOrigins, effectiveOrigin);
    if (corsResponse) {
      return corsResponse;
    }

    // Create a shallow env copy with ALLOWED_ORIGIN set to the single matched
    // origin. Route handlers and response helpers (ok/fail/notFound) use
    // env.ALLOWED_ORIGIN for the Access-Control-Allow-Origin header, which
    // must be a single origin (browsers reject comma-separated values).
    const envWithOrigin: Env = { ...env, ALLOWED_ORIGIN: effectiveOrigin };

    // 2. Parse the route.
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/^\/+|\/+$/g, "");
    const pathSegments = pathname ? pathname.split("/") : [];
    const routeKey = `${request.method} ${url.pathname}`;

    // 3. Try exact match first.
    const exactHandler = EXACT_ROUTES[routeKey];
    if (exactHandler) {
      try {
        return await exactHandler(request, envWithOrigin);
      } catch (err) {
        console.error("Unhandled error:", err);
        return fail("An internal error occurred.", "INTERNAL_ERROR", 500, envWithOrigin.ALLOWED_ORIGIN);
      }
    }

    // 4. Try pattern match.
    const patternMatch = matchPattern(request.method, pathSegments);
    if (patternMatch) {
      try {
        return await patternMatch.route.handler(request, envWithOrigin, patternMatch.params);
      } catch (err) {
        console.error("Unhandled error:", err);
        return fail("An internal error occurred.", "INTERNAL_ERROR", 500, envWithOrigin.ALLOWED_ORIGIN);
      }
    }

    // 5. No match — 404.
    return notFound(envWithOrigin.ALLOWED_ORIGIN);
  },
};

// Re-export key modules for testing.
export { verifyFirebaseToken, extractBearerToken } from "./firebase-verify";
export { checkAdmin, requireAdmin } from "./admin-check";
export { FirestoreClient, toFirestoreValue, fromFirestoreValue, decodeDocument } from "./firestore-rest";
export { getAccessToken, clearAuthCache } from "./google-auth";
export { handleCors, corsHeaders, parseAllowedOrigins, matchAllowedOrigin } from "./cors";
export { ok, fail, notFound } from "./response";
