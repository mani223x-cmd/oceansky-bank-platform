"use client";

import { useState, useEffect } from "react";
import { useRouterStore } from "@/lib/router";
import { useAuthStore } from "@/lib/store/auth.store";
import { AuthShell } from "@/components/customer/auth/Login";
import { Logo } from "@/components/shared/Logo";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/use-toast";
import {
  verifyEmailCode,
  cleanActionCodeFromUrl,
} from "@/lib/firebase-action-helpers";
import { auth } from "@/lib/firebase";
import {
  CheckCircle2,
  AlertCircle,
  Clock,
  Loader2,
  ArrowRight,
  LogIn,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type Step = "verifying" | "success" | "syncing" | "error-expired" | "error-invalid";

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
export function VerifyEmail() {
  const go = useRouterStore((s) => s.go);
  const emailVerified = useAuthStore((s) => s.emailVerified);
  const [step, setStep] = useState<Step>("verifying");
  const [isSignedIn, setIsSignedIn] = useState(false);

  // -------------------------------------------------------------------------
  // On mount: extract oobCode from URL and process it.
  // -------------------------------------------------------------------------
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("oobCode");
    const mode = url.searchParams.get("mode");

    if (mode !== "verifyEmail" || !code) {
      go("/login");
      return;
    }

    const signedIn = Boolean(auth.currentUser);
    let cancelled = false;

    (async () => {
      try {
        await verifyEmailCode(code);
        if (cancelled) return;
        setIsSignedIn(signedIn);
        cleanActionCodeFromUrl();

        if (signedIn && auth.currentUser) {
          // The user is signed in — we need to reload the Firebase user
          // and force-refresh the ID token so onAuthStateChanged fires
          // with emailVerified: true. Show a "syncing" state while waiting.
          setStep("syncing");
          try {
            await auth.currentUser.reload();
            await auth.currentUser.getIdToken(true);
            // onAuthStateChanged in OceanSkyApp will fire and update the
            // auth store's emailVerified flag. The next useEffect below
            // will detect the change and transition to "success".
          } catch {
            // If reload/refresh fails, still show success — the verification
            // was applied; the user just needs to refresh manually.
            setStep("success");
          }
        } else {
          setStep("success");
        }

        toast({
          title: "Email verified",
          description: "Your email address has been verified successfully.",
        });
      } catch (e) {
        if (cancelled) return;
        const errCode = (e as { code?: string }).code || "";
        if (errCode.includes("expired-action-code")) {
          setStep("error-expired");
        } else {
          // Covers invalid-action-code and already-used codes.
          setStep("error-invalid");
        }
        cleanActionCodeFromUrl();
      }
    })();

    return () => { cancelled = true; };
  }, [go]);

  // -------------------------------------------------------------------------
  // Auth store sync — when emailVerified becomes true in the auth store
  // (set by onAuthStateChanged after our reload + getIdToken), transition
  // from "syncing" to "success". This prevents the race condition where
  // the user clicks "Go to dashboard" before the store has the verified flag.
  // The transition is derived (not set synchronously in an effect) by
  // computing the effective step from the base step + emailVerified flag.
  // -------------------------------------------------------------------------
  const effectiveStep: Step = step === "syncing" && emailVerified ? "success" : step;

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
              Verify your email.<br />Secure your account.
            </h2>
            <p className="text-sm text-white/70 max-w-sm">
              Email verification is a critical security step that protects your
              OceanSky Bank account from unauthorized access.
            </p>
          </div>
          <p className="text-xs text-white/60">© OceanSky Bank. All rights reserved.</p>
        </div>
      }
    >
      <div className="space-y-6">
        <div className="lg:hidden"><Logo size="md" /></div>

        {/* ---- Verifying state ---- */}
        {effectiveStep === "verifying" && (
          <div className="space-y-4 text-center">
            <div className="grid place-items-center size-14 rounded-full bg-teal/10 mx-auto">
              <Loader2 className="size-7 text-teal animate-spin" />
            </div>
            <div>
              <h1 className="text-xl font-bold">Verifying your email…</h1>
              <p className="text-sm text-muted-foreground mt-1">Please wait while we confirm your email address.</p>
            </div>
          </div>
        )}

        {/* ---- Syncing state — waiting for auth store to reflect verified ---- */}
        {effectiveStep === "syncing" && (
          <div className="space-y-4 text-center">
            <div className="grid place-items-center size-14 rounded-full bg-teal/10 mx-auto">
              <Loader2 className="size-7 text-teal animate-spin" />
            </div>
            <div>
              <h1 className="text-xl font-bold">Finalizing verification…</h1>
              <p className="text-sm text-muted-foreground mt-1">Updating your account security status.</p>
            </div>
          </div>
        )}

        {/* ---- Success state ---- */}
        {effectiveStep === "success" && (
          <div className="space-y-6 text-center">
            <div className="grid place-items-center size-16 rounded-full bg-emerald-50 mx-auto">
              <CheckCircle2 className="size-9 text-emerald-600" />
            </div>
            <div className="space-y-2">
              <h1 className="text-2xl font-bold tracking-tight">Email verified</h1>
              <p className="text-sm text-muted-foreground">
                Your email address has been verified successfully.
                {isSignedIn
                  ? " You can now access your OceanSky Bank dashboard."
                  : " Please sign in to continue to your dashboard."}
              </p>
            </div>
            <Button
              onClick={() => go(isSignedIn ? "/dashboard" : "/login")}
              className="w-full"
              size="lg"
            >
              {isSignedIn ? (
                <>
                  Go to dashboard <ArrowRight className="size-4 ml-1" />
                </>
              ) : (
                <>
                  <LogIn className="size-4 mr-1" /> Sign in
                </>
              )}
            </Button>
          </div>
        )}

        {/* ---- Error: expired ---- */}
        {effectiveStep === "error-expired" && (
          <ErrorState
            icon={Clock}
            title="Verification link expired"
            description="This email verification link has expired. Verification links are valid for a limited time for your security."
            actionLabel="Sign in to resend"
            onAction={() => go("/login")}
          />
        )}

        {/* ---- Error: invalid (covers invalid + already-used) ---- */}
        {effectiveStep === "error-invalid" && (
          <ErrorState
            icon={AlertCircle}
            title="Invalid verification link"
            description="This email verification link is invalid or has already been used. Please sign in and request a new verification email."
            actionLabel="Sign in"
            onAction={() => go("/login")}
          />
        )}
      </div>
    </AuthShell>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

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
