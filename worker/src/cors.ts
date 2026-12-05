// ============================================================================
// CORS Handler
// ----------------------------------------------------------------------------
// Enforces a strict origin allowlist. The ALLOWED_ORIGIN env var may contain a
// single origin or a comma-separated list of origins (e.g.
// "http://localhost:3000,https://oceansky-bank-platform.vercel.app").
//
// Only origins in the list may call the Worker. The matched origin is echoed
// back in the Access-Control-Allow-Origin response header (browsers do not
// accept a comma-separated list for this header — it must be a single origin
// or the wildcard "*").
//
// The wildcard "*" is NEVER used — it would allow any website to call the
// Worker with the user's Firebase ID token.
// ============================================================================

import type { ServiceResult } from "./types";

const ALLOWED_METHODS = "GET, POST, OPTIONS";
const ALLOWED_HEADERS = "Authorization, Content-Type, X-Idempotency-Key, X-OceanSky-Session";
const MAX_AGE = "86400"; // 24 hours — preflight cache

/**
 * Parses the ALLOWED_ORIGIN env var into an array of origin strings.
 * Supports both a single origin and a comma-separated list.
 * Whitespace around each origin is trimmed. Empty entries are dropped.
 */
export function parseAllowedOrigins(allowedOrigin: string): string[] {
  if (!allowedOrigin || typeof allowedOrigin !== "string") return [];
  return allowedOrigin
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);
}

/**
 * Returns the matched origin if the request's Origin header is in the
 * allowed list, or null if it is not. The matched origin (not the full list)
 * is what gets echoed in the Access-Control-Allow-Origin response header.
 */
export function matchAllowedOrigin(
  requestOrigin: string | null,
  allowedOrigins: string[]
): string | null {
  if (!requestOrigin) return null;
  // Case-sensitive exact match. Origins are case-insensitive per the URL
  // spec for the scheme/host, but we compare exactly to avoid any ambiguity.
  // The configured origins should be lowercase.
  return allowedOrigins.includes(requestOrigin) ? requestOrigin : null;
}

/**
 * Returns CORS headers for responses. The `allowedOrigin` parameter must be
 * the SINGLE matched origin (not a list) — browsers reject comma-separated
 * values for Access-Control-Allow-Origin.
 */
export function corsHeaders(allowedOrigin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": ALLOWED_METHODS,
    "Access-Control-Allow-Headers": ALLOWED_HEADERS,
    "Access-Control-Max-Age": MAX_AGE,
    "Access-Control-Allow-Credentials": "false",
    "Vary": "Origin",
  };
}

/**
 * Handles CORS preflight (OPTIONS) requests and validates the Origin header
 * on all other requests.
 *
 * Returns a Response if the request should be short-circuited (either the
 * preflight response or a 403 for a disallowed origin). Returns null if the
 * request should proceed to the route handler.
 *
 * @param request          The incoming Request.
 * @param allowedOrigins   The parsed list of allowed origins.
 * @param matchedOrigin    The specific origin that matched (echoed in response
 *                         headers). For non-CORS requests (no Origin header),
 *                         this is the first allowed origin (a sensible default
 *                         so response helpers always have a valid origin).
 */
export function handleCors(
  request: Request,
  allowedOrigins: string[],
  matchedOrigin: string
): Response | null {
  const origin = request.headers.get("Origin");

  // No Origin header → not a CORS request (server-to-server or curl).
  // Allow it to proceed — CORS is a browser-only protection.
  if (!origin) {
    return null;
  }

  // Strict origin allowlist. The origin must match exactly.
  if (!allowedOrigins.includes(origin)) {
    const body: ServiceResult = {
      ok: false,
      error: "Origin not allowed.",
      code: "FORBIDDEN_ORIGIN",
    };
    return new Response(JSON.stringify(body), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Handle preflight
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(matchedOrigin),
    });
  }

  // Origin is allowed and it's not a preflight — proceed to the route handler.
  // The actual response will include CORS headers added by the ok()/fail()
  // helpers, which use the matchedOrigin (passed via env.ALLOWED_ORIGIN).
  return null;
}
