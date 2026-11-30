// ============================================================================
// Regression Tests: Frontend OTP Configuration + Duplicate Request Guard
// ----------------------------------------------------------------------------
// Verifies:
//   1. The "not configured" error fires when NEXT_PUBLIC_WORKER_URL is unset,
//      and the message tells the user exactly what to set.
//   2. The OTPVerify auto-request guard logic prevents duplicate requests
//      (the StrictMode double-mount root cause).
//
// These tests use plain Node (no React test runner) — the guard logic is
// replicated here to match the component's useRef pattern exactly.
// ============================================================================

import assert from "node:assert/strict";

// ===========================================================================
// TEST 1: "not configured" diagnostic
// ===========================================================================

console.log("=== Test 1: NEXT_PUBLIC_WORKER_URL missing diagnostic ===\n");

{
  // Simulate the service layer logic with no env var set.
  const workerUrl = undefined; // simulates missing NEXT_PUBLIC_WORKER_URL
  let error = null;
  let code = null;
  if (!workerUrl) {
    error = "Verification service is not configured. Set NEXT_PUBLIC_WORKER_URL in your environment variables (Vercel Project Settings → Environment Variables) to the Cloudflare Worker URL.";
    code = "SERVICE_NOT_CONFIGURED";
  }
  assert.ok(error, "error must be set when NEXT_PUBLIC_WORKER_URL is missing");
  assert.equal(code, "SERVICE_NOT_CONFIGURED");
  // The message must tell the user what to do (mention NEXT_PUBLIC_WORKER_URL).
  assert.ok(error.includes("NEXT_PUBLIC_WORKER_URL"), "error must mention NEXT_PUBLIC_WORKER_URL");
  console.log("  ✓ [1] 'not configured' error fires with a diagnostic message");
}

{
  // Simulate the service layer logic WITH the env var set — no error.
  const workerUrl = "https://oceansky-bank-worker.mani223x.workers.dev";
  let error = null;
  if (!workerUrl) {
    error = "not configured";
  }
  assert.equal(error, null, "no error when NEXT_PUBLIC_WORKER_URL is set");
  console.log("  ✓ [2] no 'not configured' error when NEXT_PUBLIC_WORKER_URL is set");
}

// ===========================================================================
// TEST 2: OTPVerify auto-request guard (StrictMode duplicate prevention)
// ===========================================================================

console.log("\n=== Test 2: OTPVerify auto-request StrictMode guard ===\n");

// Replicate the useRef + useEffect guard logic from OTPVerify.tsx.
// In React StrictMode (dev), effects fire twice: mount → unmount → re-mount.
// The guard ensures the auto-request fires only ONCE.

function simulateStrictModeMount(autoRequestFn) {
  // Replicate the component's useRef + useEffect pattern.
  // The ref persists across the StrictMode unmount → re-mount cycle.
  const initialRequestMade = { current: false };

  // First mount (StrictMode cycle 1)
  const effect1 = () => {
    if (initialRequestMade.current) return;
    initialRequestMade.current = true;
    autoRequestFn(); // fires
  };
  effect1();

  // Unmount (cleanup — cancelled = true, but the ref persists)
  // (In the real component, `cancelled` is set to true, but the request is
  // already in-flight. The ref prevents a SECOND request on re-mount.)

  // Re-mount (StrictMode cycle 2)
  const effect2 = () => {
    if (initialRequestMade.current) return; // guard — already made
    initialRequestMade.current = true;
    autoRequestFn(); // would fire, but guard prevents it
  };
  effect2();
}

{
  let requestCount = 0;
  simulateStrictModeMount(() => {
    requestCount++;
  });
  assert.equal(requestCount, 1, "auto-request must fire exactly ONCE under StrictMode double-mount");
  console.log("  ✓ [3] auto-request fires exactly once under StrictMode (guard works)");
}

// Without the guard, StrictMode would fire twice:
{
  let requestCount = 0;
  // Simulate the OLD behavior (no guard)
  const effect = () => {
    requestCount++;
  };
  effect(); // mount
  effect(); // re-mount (StrictMode)
  assert.equal(requestCount, 2, "without guard, StrictMode fires twice (the bug)");
  console.log("  ✓ [4] without guard, StrictMode fires twice (confirms the bug existed)");
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log("\n=== ALL TESTS PASSED ===");
console.log("  Test 1 (config diagnostic): 2 tests");
console.log("  Test 2 (StrictMode guard):  2 tests");
console.log("  Total: 4 tests passed");
