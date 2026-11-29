"use client";

import { useState, useEffect } from "react";
import { useRouterStore } from "@/lib/router";
import { AuthShell } from "@/components/customer/auth/Login";
import { Logo } from "@/components/shared/Logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/hooks/use-toast";
import {
  verifyResetCode,
  confirmReset,
  cleanActionCodeFromUrl,
} from "@/lib/firebase-action-helpers";
import {
  ArrowRight,
  ArrowLeft,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertCircle,
  KeyRound,
  ShieldCheck,
  Clock,
  Loader2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type Step = "verifying" | "form" | "success" | "error-expired" | "error-invalid";

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
export function ResetPassword() {
  const go = useRouterStore((s) => s.go);
  const [step, setStep] = useState<Step>("verifying");
  const [email, setEmail] = useState("");
  const [oobCode, setOobCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [show, setShow] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();

  // -------------------------------------------------------------------------
  // On mount: extract oobCode from URL and verify it.
  // The oobCode is captured in state BEFORE the URL is cleaned, so the
  // code is not lost if the component re-renders.
  // -------------------------------------------------------------------------
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("oobCode");
    const mode = url.searchParams.get("mode");

    if (mode !== "resetPassword" || !code) {
      go("/forgot-password");
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const verifiedEmail = await verifyResetCode(code);
        if (cancelled) return;
        setOobCode(code);
        setEmail(verifiedEmail);
        setStep("form");
        // Clean the URL AFTER the code has been safely captured in state.
        cleanActionCodeFromUrl();
      } catch (e) {
        if (cancelled) return;
        const errCode = (e as { code?: string }).code || "";
        if (errCode.includes("expired-action-code")) {
          setStep("error-expired");
        } else {
          // Covers invalid-action-code, user-not-found, and already-used codes.
          setStep("error-invalid");
        }
        cleanActionCodeFromUrl();
      }
    })();

    return () => { cancelled = true; };
  }, [go]);

  // -------------------------------------------------------------------------
  // Password validation
  // -------------------------------------------------------------------------
  const passwordError = (() => {
    if (!password) return undefined;
    if (password.length < 8) return "Password must be at least 8 characters.";
    return undefined;
  })();

  const confirmPasswordError = (() => {
    if (!confirmPassword) return undefined;
    if (confirmPassword !== password) return "Passwords do not match.";
    return undefined;
  })();

  const canSubmit = password.length >= 8 && confirmPassword === password && !loading;

  // -------------------------------------------------------------------------
  // Submit — uses try/catch/finally so loading always recovers.
  // -------------------------------------------------------------------------
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || !oobCode) return;
    setLoading(true);
    setError(undefined);
    try {
      await confirmReset(oobCode, password);
      setStep("success");
      toast({
        title: "Password changed",
        description: "Your password has been updated successfully.",
      });
    } catch (e) {
      const errCode = (e as { code?: string }).code || "";
      if (errCode.includes("expired-action-code")) {
        setStep("error-expired");
      } else if (errCode.includes("invalid-action-code")) {
        setStep("error-invalid");
      } else if (errCode.includes("weak-password")) {
        setError("Password is too weak. Use at least 8 characters with letters and numbers.");
      } else {
        setError("Unable to reset password. Please try again.");
      }
    } finally {
      setLoading(false);
    }
  }

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  return (
    <AuthShell
      side={
        <div className="hidden lg:flex flex-col justify-between h-full p-10 text-white">
          <Logo variant="light" size="lg" />
          <div className="space-y-8">
            <h2 className="text-3xl font-bold leading-tight">
              Reset your password<br />securely.
            </h2>
            <div className="space-y-4">
              <Feature icon={KeyRound} title="Secure reset" desc="Your new password is set through Firebase's encrypted action code system." />
              <Feature icon={ShieldCheck} title="Never stored in plain text" desc="OceanSky Bank never sees or stores your password." />
              <Feature icon={Clock} title="Links expire quickly" desc="Reset links are short-lived for your security." />
            </div>
          </div>
          <p className="text-xs text-white/60">© OceanSky Bank. All rights reserved.</p>
        </div>
      }
    >
      <div className="space-y-6">
        <div className="lg:hidden"><Logo size="md" /></div>

        {/* ---- Verifying state ---- */}
        {step === "verifying" && (
          <div className="space-y-4 text-center">
            <div className="grid place-items-center size-14 rounded-full bg-teal/10 mx-auto">
              <Loader2 className="size-7 text-teal animate-spin" />
            </div>
            <div>
              <h1 className="text-xl font-bold">Verifying reset link…</h1>
              <p className="text-sm text-muted-foreground mt-1">Please wait while we validate your request.</p>
            </div>
          </div>
        )}

        {/* ---- Form state ---- */}
        {step === "form" && (
          <div className="space-y-6">
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => go("/login")}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground mb-2"
              >
                <ArrowLeft className="size-3" /> Back to sign in
              </button>
              <h1 className="text-2xl font-bold tracking-tight">Set a new password</h1>
              <p className="text-sm text-muted-foreground">
                Resetting password for{" "}
                <span className="font-medium text-foreground">{email}</span>
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="password">New password</Label>
                <div className="relative">
                  <Input
                    id="password"
                    type={show ? "text" : "password"}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    autoComplete="new-password"
                    required
                    minLength={8}
                  />
                  <button
                    type="button"
                    onClick={() => setShow((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
                {passwordError && (
                  <p className="text-xs text-destructive">{passwordError}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="confirmPassword">Confirm new password</Label>
                <Input
                  id="confirmPassword"
                  type={show ? "text" : "password"}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  autoComplete="new-password"
                  required
                  minLength={8}
                />
                {confirmPasswordError && (
                  <p className="text-xs text-destructive">{confirmPasswordError}</p>
                )}
              </div>

              {error && (
                <div className="rounded-lg border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                  {error}
                </div>
              )}

              <div className="rounded-lg bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                <p className="flex items-center gap-1.5">
                  <ShieldCheck className="size-3.5 text-teal" />
                  Use at least 8 characters with a mix of letters and numbers.
                </p>
              </div>

              <Button type="submit" className="w-full" disabled={!canSubmit}>
                {loading ? (
                  "Resetting password…"
                ) : (
                  <>
                    Reset password <ArrowRight className="size-4 ml-1" />
                  </>
                )}
              </Button>
            </form>
          </div>
        )}

        {/* ---- Success state ---- */}
        {step === "success" && (
          <div className="space-y-6 text-center">
            <div className="grid place-items-center size-16 rounded-full bg-emerald-50 mx-auto">
              <CheckCircle2 className="size-9 text-emerald-600" />
            </div>
            <div className="space-y-2">
              <h1 className="text-2xl font-bold tracking-tight">Password changed</h1>
              <p className="text-sm text-muted-foreground">
                Your OceanSky Bank password has been updated successfully.
                You can now sign in with your new password.
              </p>
            </div>
            <Button
              onClick={() => go("/login")}
              className="w-full"
              size="lg"
            >
              Sign in <ArrowRight className="size-4 ml-1" />
            </Button>
          </div>
        )}

        {/* ---- Error: expired ---- */}
        {step === "error-expired" && (
          <ErrorState
            icon={Clock}
            title="Reset link expired"
            description="This password reset link has expired for your security. Reset links are valid for a limited time."
            actionLabel="Request new link"
            onAction={() => go("/forgot-password")}
          />
        )}

        {/* ---- Error: invalid (covers invalid + already-used) ---- */}
        {step === "error-invalid" && (
          <ErrorState
            icon={AlertCircle}
            title="Invalid reset link"
            description="This password reset link is invalid or has already been used. If you still need to reset your password, request a new link."
            actionLabel="Request new link"
            onAction={() => go("/forgot-password")}
          />
        )}
      </div>
    </AuthShell>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function Feature({ icon: Icon, title, desc }: { icon: LucideIcon; title: string; desc: string }) {
  return (
    <div className="flex gap-3">
      <div className="grid place-items-center size-10 rounded-lg bg-white/10 ring-1 ring-white/15">
        <Icon className="size-5" />
      </div>
      <div>
        <p className="font-medium">{title}</p>
        <p className="text-sm text-white/70">{desc}</p>
      </div>
    </div>
  );
}

function ErrorState({
  icon: Icon,
  title,
  description,
  actionLabel,
  onAction,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div className="space-y-6 text-center">
      <div className="grid place-items-center size-16 rounded-full bg-destructive/10 mx-auto">
        <Icon className="size-9 text-destructive" />
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground max-w-xs mx-auto">{description}</p>
      </div>
      <Button onClick={onAction} className="w-full" size="lg">
        {actionLabel} <ArrowRight className="size-4 ml-1" />
      </Button>
    </div>
  );
}
