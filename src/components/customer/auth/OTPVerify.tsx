"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useRouterStore } from "@/lib/router";
import { useAuthStore } from "@/lib/store/auth.store";
import { services } from "@/lib/services";
import { AuthShell } from "@/components/customer/auth/Login";
import { Logo } from "@/components/shared/Logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { OTPInput, OTPSlot } from "@/components/shared/OTPInput";
import { toast } from "@/hooks/use-toast";
import {
  MailCheck,
  Clock,
  AlertCircle,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Loader2,
  CheckCircle2,
  ArrowRight,
} from "lucide-react";

/**
 * Six-Digit Email Verification Screen (Auth Infrastructure Upgrade)
 *
 * Purpose prop:
 *   - "registration": the OTP marks the Firebase user's email as verified.
 *     Shown after the Register flow. On success, the user is still NOT session-
 *     authorized — they must sign in, which triggers a sign-in OTP.
 *   - "signin":       the OTP creates a session grant bound to the Firebase
 *     auth_time. Shown after the Login flow AND when the session gate fires
 *     (signed in but no valid grant). On success, the session is authorized
 *     and the dashboard renders.
 *
 * Flow:
 *   1. On mount: if no signed-in Firebase user → redirect to /login.
 *   2. (registration only) If the user is already emailVerified → redirect
 *      to /dashboard (or sign-in OTP if session not authorized).
 *   3. (signin only) If sessionAuthorized is already true → redirect to
 *      /dashboard (no OTP needed — e.g. browser refresh with a valid grant).
 *   4. Auto-request an OTP of the right `purpose` from the Worker on first
 *      mount. If a code was recently sent (e.g. by Login/Register), the
 *      Worker returns a cooldown and the countdown timer starts.
 *   5. The user enters the six-digit code (auto-advance, paste, accessible).
 *   6. On submit, the frontend posts the code + purpose to the Worker
 *      POST /api/auth/verify-otp. For registration, the Worker marks
 *      emailVerified. For signin, the Worker creates a session grant.
 *   7. On success, the frontend reloads the Firebase user + force-refreshes
 *      the ID token. For signin, the fresh token carries the SAME auth_time
 *      (refresh doesn't change it), so the grant remains valid.
 *   8. The OceanSkyApp checkSession effect re-derives sessionAuthorized and
 *      routes to /dashboard (signin) or stays on OTP (registration needs a
 *      sign-in next).
 *
 * NO BYPASS:
 *   - The frontend never declares the session authorized — the Worker is the
 *     authority (it creates the grant bound to auth_time).
 *   - Refresh / direct URL navigation cannot bypass the gate — sessionAuthorized
 *     is re-derived from the Worker on every boot.
 *   - The 60-second resend cooldown is enforced SERVER-SIDE; the local
 *     countdown is only for UX.
 */

type Phase = "input" | "verifying" | "syncing" | "success";

const RESEND_COOLDOWN_SECONDS = 60;

export function OTPVerify({ purpose = "registration" }: { purpose?: "registration" | "signin" }) {
  const go = useRouterStore((s) => s.go);
  const firebaseUid = useAuthStore((s) => s.firebaseUid);
  const emailVerified = useAuthStore((s) => s.emailVerified);
  const sessionAuthorized = useAuthStore((s) => s.sessionAuthorized);
  const email = useAuthStore((s) => s.email);

  const [otp, setOtp] = useState("");
  const [phase, setPhase] = useState<Phase>("input");
  const [error, setError] = useState<string | undefined>(undefined);
  const [errorCode, setErrorCode] = useState<string | undefined>(undefined);
  const [attemptsRemaining, setAttemptsRemaining] = useState<number | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState<number>(0);
  const cooldownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Guard: ensures the auto-request effect fires only ONCE per component
  // instance, even under React StrictMode double-mounting (dev mode).
  // Without this, StrictMode causes the effect to fire twice (mount → unmount
  // → re-mount), consuming an extra rate-limit slot on the Worker. Combined
  // with the Register flow's own request, this tripled the OTP requests per
  // registration and quickly exhausted the per-IP rate limit (10 / 10 min).
  const initialRequestMade = useRef(false);
  // Guard: prevents concurrent verify-otp submissions. React state updates
  // (setPhase) are batched — two rapid clicks in the same render cycle both
  // see phase === "input" and both proceed to call services.auth.verifyOtp.
  // This causes TWO concurrent Worker requests that contend on the same
  // Firestore challenge document, triggering 409 ABORTED errors. A ref is
  // mutated synchronously (no batching), so the second click sees the
  // updated value immediately and bails out.
  const verifyInFlightRef = useRef(false);

  // -------------------------------------------------------------------------
  // Redirect to /login if not signed in.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!firebaseUid) {
      go("/login");
    }
  }, [firebaseUid, go]);

  // -------------------------------------------------------------------------
  // Redirect to /dashboard when the OTP goal has been achieved:
  //   - registration: redirect once emailVerified becomes true. The user is
  //     NOT yet session-authorized — OceanSkyApp's session gate will then route
  //     them to the sign-in OTP (or dashboard if a grant already exists).
  //   - signin: redirect once sessionAuthorized becomes true. The Worker has
  //     created a session grant bound to the current auth_time and the
  //     checkSession effect has confirmed it.
  // The redirect is skipped during the "syncing" phase so the success UI can
  // show briefly before navigation.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!firebaseUid) return;
    if (phase === "syncing") return;
    if (purpose === "registration" && emailVerified) {
      go("/dashboard");
    } else if (purpose === "signin" && sessionAuthorized) {
      go("/dashboard");
    }
  }, [firebaseUid, emailVerified, sessionAuthorized, purpose, go, phase]);

  // -------------------------------------------------------------------------
  // Auto-request an OTP on first mount (if signed in and unverified).
  // The Worker applies the 60s cooldown server-side, so a double-send (e.g.
  // Register already triggered one) returns the cooldown — the countdown
  // starts from the returned value.
  //
  // The request body is wrapped in an async IIFE so the first `await`
  // defers all setState calls — this avoids the react-hooks/set-state-in-effect
  // rule (synchronous setState in an effect body).
  // -------------------------------------------------------------------------
  const requestOtp = useCallback(async (isInitial: boolean) => {
    setSending(true);
    setError(undefined);
    setErrorCode(undefined);
    try {
      const res = await services.auth.requestVerificationOtp(purpose);
      if (res.ok && res.data) {
        if (res.data.sent) {
          setCooldown(RESEND_COOLDOWN_SECONDS);
          if (!isInitial) {
            toast({
              title: "Code sent",
              description: "A new six-digit code has been emailed to you.",
            });
          }
        } else if (typeof res.data.cooldownSeconds === "number") {
          setCooldown(Math.max(1, res.data.cooldownSeconds));
        }
      } else {
        setError(res.error || "Unable to send verification code.");
        setErrorCode(res.code);
        toast({
          title: "Could not send code",
          description: res.error || "Please try again.",
          variant: "destructive",
        });
      }
    } catch {
      setError("Unable to reach the verification service.");
      toast({ title: "Network error", variant: "destructive" });
    }
    setSending(false);
  }, [purpose]);

  useEffect(() => {
    if (!firebaseUid) return;
    // Skip the auto-request if the OTP goal is already met:
    //   registration: emailVerified is true (registration OTP already done).
    //   signin:       sessionAuthorized is true (sign-in OTP already done,
    //                 grant valid for this auth_time).
    if (purpose === "registration" && emailVerified) return;
    if (purpose === "signin" && sessionAuthorized) return;
    // Prevent the StrictMode double-mount from firing a duplicate request.
    // The Login/Register flow already sent an OTP; this auto-request is for
    // the case where no OTP has been sent yet (e.g. session gate fired after
    // a page refresh with a stale/missing grant). The Worker's 60s cooldown
    // handles the duplicate gracefully (returns the countdown, not an error),
    // but the extra request still consumes a rate-limit slot.
    if (initialRequestMade.current) return;
    initialRequestMade.current = true;
    let cancelled = false;
    (async () => {
      // First await defers all setState — avoids synchronous setState in effect.
      const res = await services.auth.requestVerificationOtp(purpose);
      if (cancelled) return;
      if (res.ok && res.data) {
        if (res.data.sent) {
          setCooldown(RESEND_COOLDOWN_SECONDS);
        } else if (typeof res.data.cooldownSeconds === "number") {
          setCooldown(Math.max(1, res.data.cooldownSeconds));
        }
      } else {
        setError(res.error || "Unable to send verification code.");
        setErrorCode(res.code);
      }
    })();
    return () => { cancelled = true; };
  }, [firebaseUid, emailVerified, sessionAuthorized, purpose]);

  // -------------------------------------------------------------------------
  // Countdown timer for the resend cooldown.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (cooldown <= 0) {
      if (cooldownTimerRef.current) {
        clearInterval(cooldownTimerRef.current);
        cooldownTimerRef.current = null;
      }
      return;
    }
    cooldownTimerRef.current = setInterval(() => {
      setCooldown((c) => (c > 0 ? c - 1 : 0));
    }, 1000);
    return () => {
      if (cooldownTimerRef.current) {
        clearInterval(cooldownTimerRef.current);
        cooldownTimerRef.current = null;
      }
    };
  }, [cooldown]);

  // -------------------------------------------------------------------------
  // Handle resend button click.
  // -------------------------------------------------------------------------
  async function handleResend() {
    if (cooldown > 0 || sending) return;
    await requestOtp(false);
  }

  // -------------------------------------------------------------------------
  // Handle verify submit.
  //
  // CONCURRENT SUBMISSION PROTECTION:
  //   React state updates (setPhase) are batched — two rapid clicks in the
  //   same render cycle both see phase === "input" before the re-render
  //   applies the "verifying" state. Both clicks would then call
  //   services.auth.verifyOtp concurrently, causing TWO Worker requests that
  //   contend on the same Firestore challenge document (409 ABORTED).
  //
  //   The verifyInFlightRef guard is mutated synchronously (refs are not
  //   batched), so the second click sees true immediately and bails out.
  //   The ref is cleared in the finally block so the user can retry after
  //   an error.
  // -------------------------------------------------------------------------
  async function handleVerify() {
    if (otp.length !== 6 || phase === "verifying") return;
    // Synchronous ref guard — prevents double-clicks from firing two
    // concurrent verify requests in the same render cycle.
    if (verifyInFlightRef.current) return;
    verifyInFlightRef.current = true;

    setPhase("verifying");
    setError(undefined);
    setErrorCode(undefined);
    setAttemptsRemaining(undefined);
    try {
      const res = await services.auth.verifyOtp({
        userId: firebaseUid || "",
        otpCode: otp,
        purpose,
      });
      if (res.ok && res.data?.verified) {
        setPhase("syncing");
        // services.auth.verifyOtp already reloaded the Firebase user +
        // force-refreshed the ID token. onAuthStateChanged will fire with
        // emailVerified=true and the auth store will sync. The redirect
        // effect above (emailVerified → /dashboard) handles navigation.
        // As a safety net, also poll the auth store for a few seconds.
        toast({
          title: "Email verified",
          description: "Your OceanSky Bank account is now verified.",
        });
      } else {
        setPhase("input");
        setError(res.error || "Incorrect code.");
        setErrorCode(res.code);
        // Clear the OTP input so the user can re-enter.
        setOtp("");
        // Map specific error codes to friendly messages.
        // CRITICAL: backend failures (FIREBASE_ADMIN_FAILED,
        // OTP_VERIFIED_UPDATE_FAILED, OTP_NOT_SENT, OTP_TRANSIENT_FAILURE)
        // must NOT show "Incorrect code" — the code may have been correct
        // but the backend couldn't complete the operation.
        if (res.code === "OTP_LOCKED") {
          setAttemptsRemaining(0);
          toast({
            title: "Too many attempts",
            description: "Please request a new code.",
            variant: "destructive",
          });
        } else if (res.code === "OTP_EXPIRED") {
          toast({
            title: "Code expired",
            description: "Please request a new code.",
            variant: "destructive",
          });
        } else if (res.code === "OTP_VERIFIED_UPDATE_FAILED") {
          // The OTP was CORRECT but the Firebase emailVerified update failed.
          // SECURITY: the challenge was consumed and MUST remain consumed —
          // OTPs are single-use. The user must request a NEW code.
          // Clear the OTP input so the user doesn't try to reuse the old code.
          toast({
            title: "Verification couldn't complete",
            description: "Your code was correct but we couldn't finalize verification. Please request a new code.",
            variant: "destructive",
          });
        } else if (
          res.code === "OTP_NOT_SENT" ||
          res.code === "FIREBASE_ADMIN_FAILED" ||
          res.code === "OTP_TRANSIENT_FAILURE"
        ) {
          // Backend error — NOT an incorrect code. OTP_TRANSIENT_FAILURE
          // means the Worker retried through Firestore contention and
          // exhausted all attempts. The user should try again — the code
          // was NOT consumed.
          toast({
            title: "Verification temporarily unavailable",
            description: res.error || "Please try again in a moment.",
            variant: "destructive",
          });
        } else if (res.code === "OTP_NO_ACTIVE") {
          toast({
            title: "Code already used",
            description: "Please request a new code.",
            variant: "destructive",
          });
        } else if (res.code === "RATE_LIMITED") {
          toast({
            title: "Too many requests",
            description: "Please wait before trying again.",
            variant: "destructive",
          });
        } else {
          // OTP_INVALID or unknown code — this is a genuine "incorrect code."
          toast({
            title: "Incorrect code",
            description: res.error || "Please check the code and try again.",
            variant: "destructive",
          });
        }
      }
    } catch {
      setPhase("input");
      setError("Unable to reach the verification service.");
      toast({ title: "Network error", variant: "destructive" });
    } finally {
      // Clear the ref so the user can retry. This runs on success, error,
      // and catch — the verify request is no longer in flight.
      verifyInFlightRef.current = false;
    }
  }

  // -------------------------------------------------------------------------
  // Syncing → success transition.
  // Derived during render (NOT in an effect) to avoid set-state-in-effect.
  // For registration, the success state is reached when emailVerified flips
  // to true. For signin, when sessionAuthorized flips to true. The safety
  // timeout below flips the base phase to "success" so the redirect effect
  // fires reliably even if onAuthStateChanged is slow to propagate.
  // -------------------------------------------------------------------------
  const otpGoalMet = purpose === "registration" ? emailVerified : sessionAuthorized;
  const effectivePhase: Phase = phase === "syncing" && otpGoalMet ? "success" : phase;

  // Safety timeout: if syncing takes longer than 6s (e.g. onAuthStateChanged
  // didn't fire), flip the base phase to success — the Worker DID set the flag,
  // a manual refresh would confirm it. Avoids a stuck screen.
  useEffect(() => {
    if (phase !== "syncing") return;
    const t = setTimeout(() => setPhase("success"), 6000);
    return () => clearTimeout(t);
  }, [phase]);

  async function handleSignOut() {
    await services.auth.logout();
    go("/login");
  }

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  if (!firebaseUid) {
    return (
      <AuthShell side={<SidePanel />}>
        <div className="space-y-6">
          <div className="lg:hidden"><Logo size="md" /></div>
          <p className="text-sm text-muted-foreground">Redirecting to sign in…</p>
        </div>
      </AuthShell>
    );
  }

  const canVerify = otp.length === 6 && phase !== "verifying";

  return (
    <AuthShell side={<SidePanel />}>
      <div className="space-y-6">
        <div className="lg:hidden"><Logo size="md" /></div>

        <div className="space-y-2">
          <div className="grid place-items-center size-14 rounded-full bg-teal/10">
            <MailCheck className="size-7 text-teal" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-center">Verify your email</h1>
          <p className="text-sm text-muted-foreground text-center">
            Enter the six-digit code we sent to{" "}
            <strong className="text-foreground">{email || "your email"}</strong>.
            The code expires in 5 minutes.
          </p>
        </div>

        {/* ---- Verifying state ---- */}
        {effectivePhase === "verifying" && (
          <div className="space-y-4 text-center">
            <div className="grid place-items-center size-14 rounded-full bg-teal/10 mx-auto">
              <Loader2 className="size-7 text-teal animate-spin" />
            </div>
            <p className="text-sm text-muted-foreground">Verifying your code…</p>
          </div>
        )}

        {/* ---- Syncing state ---- */}
        {effectivePhase === "syncing" && (
          <div className="space-y-4 text-center">
            <div className="grid place-items-center size-14 rounded-full bg-teal/10 mx-auto">
              <Loader2 className="size-7 text-teal animate-spin" />
            </div>
            <div>
              <h2 className="text-lg font-semibold">Finalizing verification…</h2>
              <p className="text-sm text-muted-foreground mt-1">Updating your account security status.</p>
            </div>
          </div>
        )}

        {/* ---- Success state ---- */}
        {effectivePhase === "success" && (
          <div className="space-y-6 text-center">
            <div className="grid place-items-center size-16 rounded-full bg-emerald-50 mx-auto">
              <CheckCircle2 className="size-9 text-emerald-600" />
            </div>
            <div className="space-y-2">
              <h2 className="text-2xl font-bold tracking-tight">
                {purpose === "registration" ? "Email verified" : "Identity confirmed"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {purpose === "registration"
                  ? "Your OceanSky Bank account is now verified. Taking you to your dashboard…"
                  : "Your session is now secure. Taking you to your dashboard…"}
              </p>
            </div>
            <Button onClick={() => go("/dashboard")} className="w-full" size="lg">
              Go to dashboard <ArrowRight className="size-4 ml-1" />
            </Button>
          </div>
        )}

        {/* ---- Input phase ---- */}
        {effectivePhase === "input" && (
          <>
            <Card className="border-teal/20">
              <CardContent className="p-5 space-y-4">
                <div className="space-y-3">
                  <label htmlFor="otp-input" className="sr-only">
                    Six-digit verification code
                  </label>
                  <OTPInput
                    id="otp-input"
                    maxLength={6}
                    value={otp}
                    onChange={setOtp}
                    onComplete={() => { /* allow Enter key submit */ }}
                    containerClassName="justify-center"
                    autoFocus
                    inputMode="numeric"
                    pattern="^[0-9]*$"
                  >
                    {/*
                      Use the children API (not the render prop) so that
                      input-otp wraps these slots in OTPInputContext.Provider.
                      The render-prop path does NOT set up the provider, which
                      leaves OTPSlot reading the default context ({}) and
                      crashing on slots[index]. Six explicit slots match the
                      six-digit OTP.
                    */}
                    <div className="flex gap-2">
                      <OTPSlot index={0} />
                      <OTPSlot index={1} />
                      <OTPSlot index={2} />
                      <OTPSlot index={3} />
                      <OTPSlot index={4} />
                      <OTPSlot index={5} />
                    </div>
                  </OTPInput>
                  <p className="text-center text-xs text-muted-foreground">
                    Enter the six digits from your email. Auto-advances as you type.
                  </p>
                </div>

                {error && (
                  <div className="rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive space-y-1">
                    <p className="font-medium">{error}</p>
                    {errorCode === "OTP_INVALID" && attemptsRemaining === undefined && (
                      <p className="text-destructive/80">Check each digit and try again.</p>
                    )}
                    {attemptsRemaining !== undefined && attemptsRemaining > 0 && (
                      <p className="text-destructive/80">
                        {attemptsRemaining} attempt{attemptsRemaining === 1 ? "" : "s"} remaining before you must request a new code.
                      </p>
                    )}
                  </div>
                )}

                <Button
                  onClick={handleVerify}
                  disabled={!canVerify}
                  className="w-full"
                  size="lg"
                >
                  <ShieldCheck className="size-4 mr-1" /> Verify code
                </Button>
              </CardContent>
            </Card>

            <div className="space-y-3">
              <Button
                onClick={handleResend}
                disabled={cooldown > 0 || sending}
                variant="outline"
                className="w-full"
              >
                {sending ? (
                  <>
                    <Loader2 className="size-4 mr-1 animate-spin" /> Sending…
                  </>
                ) : cooldown > 0 ? (
                  <>
                    <Clock className="size-4 mr-1" /> Resend in {cooldown}s
                  </>
                ) : (
                  <>
                    <RefreshCw className="size-4 mr-1" /> Resend code
                  </>
                )}
              </Button>

              <Button onClick={handleSignOut} variant="ghost" className="w-full">
                <LogOut className="size-4 mr-1" /> Sign out
              </Button>
            </div>

            <div className="rounded-lg border border-dashed border-teal/30 bg-teal/5 px-3 py-2.5 text-xs text-muted-foreground space-y-1">
              <p className="flex items-center gap-1.5 font-medium text-foreground">
                <AlertCircle className="size-3.5 text-teal" /> Security
              </p>
              <p>
                Never share this code with anyone. OceanSky Bank staff will never ask for it.
                The code expires in 5 minutes and can only be used once.
              </p>
            </div>

            <div className="text-center">
              <button
                onClick={() => go("/login")}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Back to sign in
              </button>
            </div>
          </>
        )}
      </div>
    </AuthShell>
  );
}

function SidePanel() {
  return (
    <div className="hidden lg:flex flex-col justify-between h-full p-10 text-white">
      <Logo variant="light" size="lg" />
      <div className="space-y-4">
        <h2 className="text-2xl font-bold">Secure by design.</h2>
        <p className="text-sm text-white/70">
          Email verification protects your account from unauthorized access.
          OceanSky Bank uses multi-layer security to keep your money safe.
        </p>
      </div>
      <p className="text-xs text-white/60">© OceanSky Bank. All rights reserved.</p>
    </div>
  );
}
