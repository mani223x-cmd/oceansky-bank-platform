// ============================================================================
// Tests: CORS Handler — Basic Behavior
// ----------------------------------------------------------------------------
// Tests the core CORS handling for a single allowed origin. Multi-origin
// parsing, comma-separated lists, and production/regression scenarios are
// covered in cors-multi-origin.test.ts.
//
// This file was updated to use the 3-argument handleCors signature:
//   handleCors(request, allowedOrigins: string[], matchedOrigin: string)
// The previous 2-argument signature (a single origin string) was replaced
// when multi-origin support was added. The old test passed a string as the
// second argument and omitted the third, leaving matchedOrigin undefined and
// producing Access-Control-Allow-Origin: undefined in the preflight response.
// ============================================================================

import { describe, it, expect } from "vitest";
import { handleCors, corsHeaders } from "../src/cors";

const ALLOWED_ORIGIN = "https://oceansky.vercel.app";
const ALLOWED_ORIGINS = [ALLOWED_ORIGIN];

// ---------------------------------------------------------------------------
// Helper: build a Request with an optional Origin header.
// ---------------------------------------------------------------------------
function makeRequest(
  method: string,
  origin?: string,
  url = "https://worker.example.com/api/health"
): Request {
  const headers: Record<string, string> = {};
  if (origin) headers["Origin"] = origin;
  return new Request(url, { method, headers });
}

// ===========================================================================
// 1. handleCors — OPTIONS preflight
// ===========================================================================

describe("handleCors", () => {
  it("returns 204 for OPTIONS preflight from allowed origin", () => {
    const req = makeRequest("OPTIONS", ALLOWED_ORIGIN);
    const res = handleCors(req, ALLOWED_ORIGINS, ALLOWED_ORIGIN);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(204);
    expect(res!.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
  });

  it("returns null for non-OPTIONS requests from allowed origin (proceed to handler)", () => {
    const req = makeRequest("GET", ALLOWED_ORIGIN);
    const res = handleCors(req, ALLOWED_ORIGINS, ALLOWED_ORIGIN);
    expect(res).toBeNull();
  });

  it("returns null for POST requests from allowed origin (proceed to handler)", () => {
    const req = makeRequest("POST", ALLOWED_ORIGIN);
    const res = handleCors(req, ALLOWED_ORIGINS, ALLOWED_ORIGIN);
    expect(res).toBeNull();
  });

  it("returns 403 for requests from a disallowed origin", () => {
    const req = makeRequest("GET", "https://evil.example.com");
    const res = handleCors(req, ALLOWED_ORIGINS, ALLOWED_ORIGIN);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("returns 403 for OPTIONS preflight from a disallowed origin", () => {
    const req = makeRequest("OPTIONS", "https://evil.example.com");
    const res = handleCors(req, ALLOWED_ORIGINS, ALLOWED_ORIGIN);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("returns null for non-CORS requests (no Origin header)", () => {
    const req = makeRequest("GET");
    const res = handleCors(req, ALLOWED_ORIGINS, ALLOWED_ORIGIN);
    expect(res).toBeNull();
  });
});

// ===========================================================================
// 2. corsHeaders
// ===========================================================================

describe("corsHeaders", () => {
  it("returns the origin in Access-Control-Allow-Origin", () => {
    const h = corsHeaders(ALLOWED_ORIGIN);
    expect(h["Access-Control-Allow-Origin"]).toBe(ALLOWED_ORIGIN);
  });

  it("includes Vary: Origin", () => {
    const h = corsHeaders(ALLOWED_ORIGIN);
    expect(h["Vary"]).toBe("Origin");
  });

  it("includes allowed methods", () => {
    const h = corsHeaders(ALLOWED_ORIGIN);
    expect(h["Access-Control-Allow-Methods"]).toContain("GET");
    expect(h["Access-Control-Allow-Methods"]).toContain("POST");
    expect(h["Access-Control-Allow-Methods"]).toContain("OPTIONS");
  });

  it("includes allowed headers", () => {
    const h = corsHeaders(ALLOWED_ORIGIN);
    expect(h["Access-Control-Allow-Headers"]).toContain("Authorization");
    expect(h["Access-Control-Allow-Headers"]).toContain("Content-Type");
  });

  it("sets credentials to false", () => {
    const h = corsHeaders(ALLOWED_ORIGIN);
    expect(h["Access-Control-Allow-Credentials"]).toBe("false");
  });

  it("never returns the wildcard *", () => {
    const h = corsHeaders(ALLOWED_ORIGIN);
    expect(h["Access-Control-Allow-Origin"]).not.toBe("*");
  });
});
