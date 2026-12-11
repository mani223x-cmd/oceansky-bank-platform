// ============================================================================
// OceanSky Bank — Transactional Email Templates
// ----------------------------------------------------------------------------
// Professional, responsive HTML + plain-text templates for the two auth emails:
//
//   1. verificationOtpEmail  — six-digit email verification OTP
//   2. passwordResetEmail    — password reset link
//
// Branding:
//   - OceanSky teal/turquoise primary (#0E8F8F family) on a clean light card.
//   - Premium, trustworthy digital-banking aesthetic.
//   - Works on mobile (single-column, large tap targets) and desktop
//     (max 560px centered card).
//   - Clear security notices; no marketing content.
//
// SECURITY:
//   - The OTP is rendered as large digits for usability, but the email body
//     includes an explicit "never share this code" warning.
//   - Password-reset emails never embed the new password (there is none) —
//     only a Firebase-generated action link that the recipient must click.
//   - Templates never include service-account credentials, API keys, or
//     internal infrastructure details.
//
// NOTE on the OTP in the body:
//   The Worker stores only an HMAC hash of the OTP server-side. The plaintext
//   OTP exists transiently in memory and in the email body so the user can
//   read it. It is never logged. Email delivery is over TLS to Resend.
// ============================================================================

// OceanSky brand palette (matches the frontend's tailwind tokens).
export const TEAL = "#0E8F8F";
export const TEAL_DARK = "#0A6E6E";
export const INK = "#0B1F2A";
export const MUTED = "#5B7280";
export const BORDER = "#E2E8F0";
export const BG = "#F4F7F8";
export const CARD = "#FFFFFF";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Renders the six-digit email verification OTP email.
 *
 * @param otp         The six-digit OTP plaintext (e.g. "123456").
 * @param toEmail     The recipient email (for personalization; never used as proof).
 */
export function verificationOtpEmail(otp: string, toEmail: string): RenderedEmail {
  const digits = otp.split("");
  const subject = "Your OceanSky verification code";
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Hi,
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Use this six-digit code to verify your OceanSky Bank account
        ${escapeHtml(maskForGreeting(toEmail))}. The code expires in
        <strong>5 minutes</strong>.
      </p>
      <div aria-label="verification code" role="group"
        style="margin:24px 0;text-align:center;">
        <table role="presentation" cellspacing="0" cellpadding="0"
          style="margin:0 auto;border-collapse:separate;">
          <tr>
            ${digits
              .map(
                (d) => `
              <td style="width:48px;height:60px;text-align:center;vertical-align:middle;
                         font-family:'SF Mono',Menlo,Consolas,monospace;font-size:30px;
                         font-weight:700;color:${TEAL_DARK};
                         background:${CARD};border:2px solid ${BORDER};
                         border-radius:10px;margin:0 4px;">
                ${escapeHtml(d)}
              </td>`
              )
              .join("")}
          </tr>
        </table>
      </div>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Enter this code on the verification screen to activate your account.
      </p>
      ${securityNotice()}
      ${footer()}
    `
  );
  const text = [
    "OceanSky Bank — Email Verification",
    "",
    `Use this six-digit code to verify your OceanSky Bank account: ${otp}`,
    "",
    "The code expires in 5 minutes.",
    "",
    "SECURITY: Never share this code with anyone. OceanSky staff will never ask for it.",
    "If you did not create an OceanSky Bank account, you can safely ignore this email.",
    "",
    "Need help? Contact OceanSky Bank support.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

/**
 * Renders the password-reset email containing a Firebase-generated action link.
 *
 * @param resetLink   The Firebase-generated oobLink (from Identity Toolkit
 *                    accounts:sendOobCode with returnOobLink:true). NEVER
 *                    fabricated — always produced by Firebase.
 * @param toEmail     The recipient email (for personalization).
 */
export function passwordResetEmail(resetLink: string, toEmail: string): RenderedEmail {
  const subject = "Reset your OceanSky Bank password";
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">Hi,</p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        We received a request to reset the password for your OceanSky Bank
        account ${escapeHtml(maskForGreeting(toEmail))}.
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Tap the button below to choose a new password. The link is
        <strong>short-lived</strong> and can be used only once.
      </p>
      <div style="text-align:center;margin:28px 0;">
        <a href="${escapeAttr(resetLink)}"
           style="display:inline-block;background:${TEAL};color:#ffffff;
                  text-decoration:none;font-weight:600;font-size:16px;
                  padding:14px 28px;border-radius:10px;
                  border:1px solid ${TEAL_DARK};">
          Reset password
        </a>
      </div>
      <p style="margin:0 0 12px;color:${MUTED};font-size:14px;line-height:1.5;">
        If the button doesn&apos;t work, copy and paste this link into your browser:
      </p>
      <p style="margin:0 0 16px;word-break:break-all;color:${MUTED};font-size:13px;
                line-height:1.5;">
        ${escapeHtml(resetLink)}
      </p>
      <div style="margin:20px 0 0;padding:14px 16px;background:#FFF7ED;
                  border:1px solid #FED7AA;border-radius:8px;">
        <p style="margin:0;color:#9A3412;font-size:14px;line-height:1.5;">
          <strong>Didn&apos;t request this?</strong> You can safely ignore this
          email — your password will not change unless you use the link above.
        </p>
      </div>
      ${footer()}
    `
  );
  const text = [
    "OceanSky Bank — Password Reset",
    "",
    "We received a request to reset the password for your OceanSky Bank account.",
    "",
    "To choose a new password, open this link in your browser:",
    "",
    resetLink,
    "",
    "The link is short-lived and can be used only once.",
    "",
    "If you did not request a password reset, you can safely ignore this email.",
    "",
    "Need help? Contact OceanSky Bank support.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

export function wrapHtml(subject: string, bodyInner: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="x-app" content="oceansky-bank">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${BG};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;color:${INK};">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${BG};min-width:100%;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="560" cellspacing="0" cellpadding="0"
          style="max-width:560px;width:100%;background:${CARD};border:1px solid ${BORDER};border-radius:14px;overflow:hidden;">
          <tr>
            <td style="padding:18px 24px;background:${TEAL};color:#ffffff;">
              <strong style="font-size:17px;letter-spacing:.2px;">OceanSky Bank</strong>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 24px;">
              ${bodyInner}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function securityNotice(): string {
  return `
    <div style="margin:20px 0 0;padding:14px 16px;background:#ECFEFF;border:1px solid #A5F3FC;border-radius:8px;">
      <p style="margin:0;color:#0E7490;font-size:14px;line-height:1.5;">
        <strong>Never share this code.</strong> OceanSky Bank staff will never ask
        for it. If you did not create an account, you can safely ignore this email.
      </p>
    </div>`;
}

export function footer(): string {
  return `
    <hr style="margin:24px 0;border:none;border-top:1px solid ${BORDER};">
    <p style="margin:0;color:${MUTED};font-size:12px;line-height:1.5;">
      This is an automated security message from OceanSky Bank. Please do not reply.
      Need help? Contact OceanSky Bank support through the app.
    </p>
    <p style="margin:8px 0 0;color:${MUTED};font-size:12px;">© OceanSky Bank. All rights reserved.</p>`;
}

// Show only a light personalization hint — never the full address (already in
// the To: header). Keeps the body safe if it is ever forwarded.
function maskForGreeting(email: string): string {
  const at = email.indexOf("@");
  if (at <= 1) return "";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `(${local.slice(0, 1)}•••@${domain})`;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
export function escapeAttr(s: string): string {
  return escapeHtml(s);
}
