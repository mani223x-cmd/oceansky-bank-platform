// ============================================================================
// OceanSky Bank — Resend Email Delivery Module
// ----------------------------------------------------------------------------
// A thin, reusable client for the Resend HTTPS API (https://resend.com/docs).
//
// DESIGN:
//   - Uses the Worker's native fetch() — no SDK dependency.
//   - API key is read from env.RESEND_API_KEY (a Cloudflare secret). It is
//     NEVER logged, NEVER returned in responses, NEVER exposed to the frontend.
//   - Sender address is configurable via env.RESEND_FROM_EMAIL so we can switch
//     from Resend's testing sender (onboarding@resend.dev) to a verified
//     OceanSky domain later WITHOUT rewriting the email system.
//   - HTML + plain-text body are both supplied for maximal deliverability and
//     accessibility.
//   - Errors are masked: callers receive a boolean + generic reason; raw Resend
//     error bodies are logged server-side only.
//   - Idempotency: Resend supports an optional `idempotency_key` request header
//     so a retried POST (e.g. after a network blip) does not deliver a second
//     email. Callers pass a stable key derived from the challenge so retries of
//     the SAME logical send are deduplicated by Resend.
//
// DEVELOPMENT / TESTING SENDER:
//   Resend's free tier ships with a shared testing sender address:
//       onboarding@resend.dev
//   Emails sent from this address can ONLY be delivered to the email address
//   of the Resend account owner. This is the safe default used until a custom
//   OceanSky domain is verified with Resend. Production sending to arbitrary
//   recipients requires verifying a custom domain in the Resend dashboard and
//   then updating RESEND_FROM_EMAIL (and the SPF/DKIM records) — see the
//   implementation report for the exact steps.
//
// NO real email delivery is verified by the unit tests in this checkpoint —
// tests assert the request shape and error handling, not inbox delivery.
// ============================================================================

const RESEND_API_URL = "https://api.resend.com/emails";

// Default testing sender — safe on Resend free tier.
const DEFAULT_FROM_EMAIL = "onboarding@resend.dev";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SendEmailResult {
  ok: boolean;
  // A Resend message id when delivery was accepted by the API. Only present
  // when ok === true. Useful for support lookups; safe to log.
  messageId?: string;
  // A short, generic, user-safe reason on failure. Never contains the API key
  // or raw Resend error body.
  error?: string;
}

/**
 * Sends a transactional email through Resend.
 *
 * @param env        The Worker environment (must contain RESEND_API_KEY).
 * @param message    The email to send.
 * @param idemKey    Optional idempotency key. When set, Resend deduplicates
 *                   retries of the same logical send (prevents duplicate emails
 *                   when a request is retried after a transient failure).
 */
export async function sendEmail(
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  message: EmailMessage,
  idemKey?: string
): Promise<SendEmailResult> {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey || typeof apiKey !== "string" || apiKey.length === 0) {
    // No key configured — fail closed. The caller decides how to surface this
    // to the user (e.g. "verification email could not be sent").
    return { ok: false, error: "Email delivery is not configured." };
  }

  const fromEmail = (env.RESEND_FROM_EMAIL && env.RESEND_FROM_EMAIL.trim()) || DEFAULT_FROM_EMAIL;

  // Basic recipient validation — Resend will also validate, but failing early
  // avoids a wasted API call and a confusing error body.
  if (!message.to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(message.to)) {
    return { ok: false, error: "Invalid recipient address." };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (idemKey) {
    headers["Idempotency-Key"] = idemKey;
  }

  const body = JSON.stringify({
    from: fromEmail,
    to: [message.to],
    subject: message.subject,
    html: message.html,
    text: message.text,
  });

  try {
    const res = await fetch(RESEND_API_URL, {
      method: "POST",
      headers,
      body,
    });

    if (!res.ok) {
      // Log the raw error server-side (visible in `wrangler tail` / dashboard)
      // but return only a generic reason to the caller. The raw body can
      // contain Resend-internal details and must never reach the customer.
      const raw = await res.text().catch(() => "");
      console.error(
        `Resend API rejected email to <${maskEmail(message.to)}> (HTTP ${res.status}):`,
        raw
      );
      // Distinguish a few safe categories for caller UX without leaking body.
      if (res.status === 422) {
        return { ok: false, error: "Recipient or sender not authorized by the email provider." };
      }
      if (res.status === 429) {
        return { ok: false, error: "Email provider rate limit reached. Try again shortly." };
      }
      return { ok: false, error: "Email delivery failed. Please try again." };
    }

    const json = (await res.json().catch(() => ({}))) as { id?: string };
    return { ok: true, messageId: typeof json.id === "string" ? json.id : undefined };
  } catch (err) {
    // Network-level failure (DNS, TLS, timeout). No body to leak.
    console.error("Resend fetch threw:", err instanceof Error ? err.message : String(err));
    return { ok: false, error: "Unable to reach email provider. Please try again." };
  }
}

/**
 * Masks an email address for safe logging: "olivia@example.com" → "ol***@example.com".
 * Used only in server-side logs — never in responses.
 */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at);
  const keep = local.slice(0, Math.min(2, local.length));
  return `${keep}***${domain}`;
}
