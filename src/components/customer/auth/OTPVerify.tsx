"use client";

import { useState, useEffect } from "react";
import { useRouterStore } from "@/lib/router";
import { useAuthStore } from "@/lib/store/auth.store";
import { services } from "@/lib/services";
import { auth } from "@/lib/firebase";
import { AuthShell } from "@/components/customer/auth/Login";
import { Logo } from "@/components/shared/Logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { toast } from "@/hooks/use-toast";
import { MailCheck, Clock, AlertCircle, LogOut, RefreshCw } from "lucide-react";

/**
 * CP-16 Phase 1: Verification Gate
 *
 * The fake OTP acceptance is REMOVED. This screen now serves as the
 * email verification gate:
 *
 * - If the user is NOT signed in → redirect to login.
 * - If the user IS signed in but NOT email-verified → show "verification required"
 *   with a "resend verification email" button.
 * - If the user IS signed in AND email-verified → redirect to dashboard.
 *
 * The 6-digit OTP system will be implemented in a subsequent phase.
 * Until then, Firebase's emailVerified flag (set when the user clicks the
 * verification link in their email) serves as the verification mechanism.
 *
 * NO BYPASS. Unverified users cannot access the dashboard.
 */
export function OTPVerify() {
  const go = useRouterStore((s) => s.go);
  const firebaseUid = useAuthStore((s) => s.firebaseUid);
  const emailVerified = useAuthStore((s) => s.emailVerified);
  const email = useAuthStore((s) => s.email);
  const [sending, setSending] = useState(false);
  const [resentAt, setResentAt] = useState<number | null>(null);

  // If not signed in, redirect to login.
  useEffect(() => {
    if (!firebaseUid) {
      go("/login");
    }
  }, [firebaseUid, go]);

  // If already verified, redirect to dashboard.
  useEffect(() => {
    if (firebaseUid && emailVerified) {
      go("/dashboard");
    }
  }, [firebaseUid, emailVerified, go]);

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

  async function handleResend() {
    setSending(true);
    try {
      const res = await services.auth.sendVerificationEmail();
      if (res.ok) {
        setResentAt(Date.now());
        toast({
          title: "Verification email sent",
          description: "Please check your inbox and click the verification link.",
        });
      } else {
        toast({
          title: "Could not send verification email",
          description: res.error || "Please try again later.",
          variant: "destructive",
        });
      }
    } catch {
      toast({
        title: "Network error",
        description: "Please try again.",
        variant: "destructive",
      });
    }
    setSending(false);
  }

  async function handleSignOut() {
    await services.auth.logout();
    go("/login");
  }

  // Show countdown if recently resent (60 seconds).
  const canResend = !resentAt || Date.now() - resentAt > 60_000;

  return (
    <AuthShell side={<SidePanel />}>
      <div className="space-y-6">
        <div className="lg:hidden"><Logo size="md" /></div>

        <div className="space-y-2">
          <div className="grid place-items-center size-14 rounded-full bg-amber-50">
            <MailCheck className="size-7 text-amber-600" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-center">Verify your email</h1>
          <p className="text-sm text-muted-foreground text-center">
            To access your OceanSky dashboard, you need to verify your email address.
          </p>
        </div>

        <Card className="border-amber-200 bg-amber-50/50">
          <CardContent className="p-4 space-y-3">
            <div className="flex items-start gap-3">
              <Clock className="size-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="text-sm space-y-1">
                <p className="font-medium text-amber-900">Verification required</p>
                <p className="text-amber-700">
                  We sent a verification link to{" "}
                  <strong>{email || "your email address"}</strong>.
                  Click the link in the email to verify your account.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="space-y-3">
          <Button
            onClick={handleResend}
            disabled={sending || !canResend}
            className="w-full"
            variant="outline"
          >
            {sending ? (
              "Sending…"
            ) : canResend ? (
              <>
                <RefreshCw className="size-4 mr-1" /> Resend verification email
              </>
            ) : (
              <>
                <Clock className="size-4 mr-1" /> Resend available in {Math.ceil((60_000 - (Date.now() - (resentAt || 0))) / 1000)}s
              </>
            )}
          </Button>

          <Button
            onClick={handleSignOut}
            variant="ghost"
            className="w-full"
          >
            <LogOut className="size-4 mr-1" /> Sign out
          </Button>
        </div>

        <div className="rounded-lg border border-dashed border-teal/30 bg-teal/5 px-3 py-2.5 text-xs text-muted-foreground space-y-1">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <AlertCircle className="size-3.5 text-teal" /> About verification
          </p>
          <p>
            We sent a verification link to your email. Click the link to verify
            your address — you&apos;ll see an OceanSky Bank confirmation page,
            not a generic form. After verification, return here and refresh to
            access your dashboard.
          </p>
          <p className="pt-1 text-muted-foreground/70">
            A six-digit verification code system is coming soon for even
            faster, more secure verification.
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
