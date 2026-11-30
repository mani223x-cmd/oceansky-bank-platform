// ============================================================================
// Regression Tests: Worker CORS Multi-Origin Support
// ----------------------------------------------------------------------------
// Verifies that the Worker correctly handles a comma-separated ALLOWED_ORIGIN
// list, allowing both localhost (dev) and the production Vercel domain.
//
// Also verifies that arbitrary origins are rejected (never wildcard).
// ============================================================================

import { describe, it, expect } from "vitest";
import {
  parseAllowedOrigins,
  matchAllowedOrigin,
  corsHeaders,
  handleCors,
} from "../src/cors";

// ===========================================================================
// 1. parseAllowedOrigins
// ===========================================================================

describe("parseAllowedOrigins", () => {
  it("parses a single origin", () => {
    expect(parseAllowedOrigins("http://localhost:3000")).toEqual(["http://localhost:3000"]);
  });

  it("parses a comma-separated list", () => {
    expect(
      parseAllowedOrigins("http://localhost:3000,https://oceansky-bank-platform.vercel.app")
    ).toEqual(["http://localhost:3000", "https://oceansky-bank-platform.vercel.app"]);
  });

  it("trims whitespace around each origin", () => {
    expect(
      parseAllowedOrigins("  http://localhost:3000 , https://oceansky-bank-platform.vercel.app  ")
    ).toEqual(["http://localhost:3000", "https://oceansky-bank-platform.vercel.app"]);
  });

  it("drops empty entries", () => {
    expect(parseAllowedOrigins("http://localhost:3000,,https://oceansky.vercel.app")).toEqual([
      "http://localhost:3000",
      "https://oceansky.vercel.app",
    ]);
  });

  it("returns an empty array for empty/undefined input", () => {
    expect(parseAllowedOrigins("")).toEqual([]);
    expect(parseAllowedOrigins(undefined as unknown as string)).toEqual([]);
  });
});

// ===========================================================================
// 2. matchAllowedOrigin
// ===========================================================================

describe("matchAllowedOrigin", () => {
  const origins = ["http://localhost:3000", "https://oceansky-bank-platform.vercel.app"];

  it("returns the origin when it matches the first entry", () => {
    expect(matchAllowedOrigin("http://localhost:3000", origins)).toBe("http://localhost:3000");
  });

  it("returns the origin when it matches the second entry", () => {
    expect(matchAllowedOrigin("https://oceansky-bank-platform.vercel.app", origins)).toBe(
      "https://oceansky-bank-platform.vercel.app"
    );
  });

  it("returns null for an origin not in the list", () => {
    expect(matchAllowedOrigin("https://evil.example.com", origins)).toBeNull();
    expect(matchAllowedOrigin("http://localhost:3001", origins)).toBeNull();
  });

  it("returns null for a null request origin", () => {
    expect(matchAllowedOrigin(null, origins)).toBeNull();
  });

  it("does case-sensitive matching (origins should be lowercase)", () => {
    expect(matchAllowedOrigin("HTTP://LOCALHOST:3000", origins)).toBeNull();
  });
});

// ===========================================================================
// 3. corsHeaders
// ===========================================================================

describe("corsHeaders", () => {
  it("returns a single origin in Access-Control-Allow-Origin (never a list)", () => {
    const h = corsHeaders("http://localhost:3000");
    expect(h["Access-Control-Allow-Origin"]).toBe("http://localhost:3000");
    expect(h["Access-Control-Allow-Origin"]).not.toContain(",");
  });

  it("never returns the wildcard *", () => {
    const h = corsHeaders("https://oceansky-bank-platform.vercel.app");
    expect(h["Access-Control-Allow-Origin"]).not.toBe("*");
  });

  it("includes Vary: Origin", () => {
    const h = corsHeaders("http://localhost:3000");
    expect(h["Vary"]).toBe("Origin");
  });

  it("includes the required CORS methods and headers", () => {
    const h = corsHeaders("http://localhost:3000");
    expect(h["Access-Control-Allow-Methods"]).toContain("POST");
    expect(h["Access-Control-Allow-Headers"]).toContain("Authorization");
  });
});

// ===========================================================================
// 4. handleCors
// ===========================================================================

describe("handleCors", () => {
  const origins = ["http://localhost:3000", "https://oceansky-bank-platform.vercel.app"];

  it("allows a request from localhost (dev)", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "POST",
      headers: { Origin: "http://localhost:3000" },
    });
    const result = handleCors(req, origins, "http://localhost:3000");
    expect(result).toBeNull(); // null = proceed to route handler
  });

  it("allows a request from the production Vercel domain", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "POST",
      headers: { Origin: "https://oceansky-bank-platform.vercel.app" },
    });
    const result = handleCors(req, origins, "https://oceansky-bank-platform.vercel.app");
    expect(result).toBeNull();
  });

  it("rejects a request from an arbitrary origin with 403", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "POST",
      headers: { Origin: "https://evil.example.com" },
    });
    const result = handleCors(req, origins, "http://localhost:3000");
    expect(result).not.toBeNull();
    expect(result!.status).toBe(403);
  });

  it("allows non-CORS requests (no Origin header) — returns null", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "POST",
    });
    const result = handleCors(req, origins, origins[0]);
    expect(result).toBeNull();
  });

  it("handles OPTIONS preflight from localhost with 204", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:3000" },
    });
    const result = handleCors(req, origins, "http://localhost:3000");
    expect(result).not.toBeNull();
    expect(result!.status).toBe(204);
    expect(result!.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
  });

  it("handles OPTIONS preflight from production with 204", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "OPTIONS",
      headers: { Origin: "https://oceansky-bank-platform.vercel.app" },
    });
    const result = handleCors(req, origins, "https://oceansky-bank-platform.vercel.app");
    expect(result).not.toBeNull();
    expect(result!.status).toBe(204);
    expect(result!.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://oceansky-bank-platform.vercel.app"
    );
  });

  it("rejects OPTIONS preflight from an arbitrary origin with 403", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example.com" },
    });
    const result = handleCors(req, origins, "http://localhost:3000");
    expect(result).not.toBeNull();
    expect(result!.status).toBe(403);
  });

  it("echoes the matched origin (not the wildcard) in the preflight response", () => {
    const req = new Request("https://worker.example.com/api/auth/send-verification-otp", {
      method: "OPTIONS",
      headers: { Origin: "https://oceansky-bank-platform.vercel.app" },
    });
    const result = handleCors(req, origins, "https://oceansky-bank-platform.vercel.app");
    const aco = result!.headers.get("Access-Control-Allow-Origin");
    expect(aco).toBe("https://oceansky-bank-platform.vercel.app");
    expect(aco).not.toBe("*");
  });
});

// ===========================================================================
// 5. Regression: the exact production scenario
// ===========================================================================

describe("production regression: Vercel frontend can reach the Worker", () => {
  it("a POST from https://oceansky-bank-platform.vercel.app is allowed", () => {
    // This is the exact scenario that was failing in production:
    // ALLOWED_ORIGIN was "http://localhost:3000" only, so the Vercel
    // frontend got a CORS 403. With the comma-separated list, it passes.
    const origins = ["http://localhost:3000", "https://oceansky-bank-platform.vercel.app"];
    const req = new Request("https://oceansky-bank-worker.mani223x.workers.dev/api/auth/send-verification-otp", {
      method: "POST",
      headers: { Origin: "https://oceansky-bank-platform.vercel.app" },
    });
    const matched = matchAllowedOrigin("https://oceansky-bank-platform.vercel.app", origins);
    expect(matched).toBe("https://oceansky-bank-platform.vercel.app");
    expect(handleCors(req, origins, matched!)).toBeNull();
  });
});
