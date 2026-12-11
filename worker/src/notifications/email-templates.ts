// ============================================================================
// OceanSky Bank — Notification Email Templates
// ----------------------------------------------------------------------------
// Reusable, professionally branded email templates for notification events.
// All templates reuse the existing wrapHtml() / footer() / escapeHtml()
// helpers from email/templates.ts for visual consistency with the OTP and
// password-reset emails.
//
// SECURITY:
//   - No sensitive data (passwords, OTPs, session tokens, full account
//     numbers) is ever included in notification emails.
//   - Account numbers are masked (last 4 digits only).
//   - Transaction amounts and references are safe to include — they are
//     display-only and do not grant access.
// ============================================================================

import { wrapHtml, footer, escapeHtml, INK, MUTED } from "../email/templates";
import type { RenderedEmail } from "../email/templates";
import type { NotificationRecord } from "./types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAmount(amount: number, currency: string): string {
  const symbol = currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : "";
  return `${symbol}${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatTimestamp(epochMs: number): string {
  const d = new Date(epochMs);
  return d.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }) + " UTC";
}

function maskAccountNumber(last4?: string): string {
  if (!last4) return "••••";
  return `••••${last4}`;
}

function infoRow(label: string, value: string): string {
  return `
    <tr>
      <td style="padding:8px 0;color:${MUTED};font-size:14px;vertical-align:top;width:40%;">
        ${escapeHtml(label)}
      </td>
      <td style="padding:8px 0;color:${INK};font-size:14px;font-weight:600;vertical-align:top;">
        ${escapeHtml(value)}
      </td>
    </tr>`;
}

function infoTable(rows: string[]): string {
  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
      style="margin:16px 0;border-collapse:collapse;">
      ${rows.join("")}
    </table>`;
}

function greeting(email?: string): string {
  if (!email) return "Dear OceanSky customer,";
  const at = email.indexOf("@");
  if (at <= 1) return "Dear OceanSky customer,";
  return `Hi ${escapeHtml(email.slice(0, 1))}•••,`;
}

// ---------------------------------------------------------------------------
// Template: Welcome email
// ---------------------------------------------------------------------------

export function welcomeEmail(toEmail: string, firstName?: string): RenderedEmail {
  const subject = "Welcome to OceanSky Bank";
  const name = firstName ? escapeHtml(firstName) : "there";
  const greetingText = greeting(toEmail);
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${greetingText}
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Welcome to OceanSky Bank, ${name}!
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Your account has been successfully created. OceanSky Bank brings you
        secure, modern banking with real-time transaction alerts, multi-layer
        authentication, and premium financial tools.
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Here's what you can do next:
      </p>
      <ul style="margin:0 0 16px;padding-left:20px;color:${INK};font-size:15px;line-height:1.8;">
        <li>Complete your profile and verify your identity</li>
        <li>Explore your dashboard and account summary</li>
        <li>Set up beneficiaries for quick transfers</li>
        <li>Customize your notification preferences</li>
      </ul>
      <div style="margin:20px 0 0;padding:14px 16px;background:#ECFEFF;border:1px solid #A5F3FC;border-radius:8px;">
        <p style="margin:0;color:#0E7490;font-size:14px;line-height:1.5;">
          <strong>Security tip:</strong> Enable email notifications for all
          transaction activity. You can manage preferences in your profile settings.
        </p>
      </div>
      ${footer()}
    `
  );
  const text = [
    "OceanSky Bank — Welcome",
    "",
    `Welcome to OceanSky Bank, ${firstName ?? "there"}!`,
    "",
    "Your account has been successfully created.",
    "",
    "Next steps:",
    "  - Complete your profile and verify your identity",
    "  - Explore your dashboard and account summary",
    "  - Set up beneficiaries for quick transfers",
    "  - Customize your notification preferences",
    "",
    "Need help? Contact OceanSky Bank support through the app.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Template: Transaction notification (credit, debit, transfer)
// ---------------------------------------------------------------------------

export interface TransactionEmailData {
  direction: "in" | "out";
  type: "credit" | "debit" | "transfer_in" | "transfer_out";
  amount: number;
  currency: string;
  reference: string;
  description: string;
  accountLast4?: string;
  balanceAfter?: number;
  status: "success" | "pending" | "failed" | "reversed";
  timestamp: number;
  counterparty?: string;
}

export function transactionEmail(toEmail: string, data: TransactionEmailData): RenderedEmail {
  const isIncoming = data.direction === "in";
  const typeLabel = data.type.replace(/_/g, " ");
  const statusLabel = data.status.charAt(0).toUpperCase() + data.status.slice(1);

  const subjectPrefix =
    data.status === "failed"
      ? "Failed transaction"
      : data.status === "pending"
      ? "Pending transaction"
      : data.status === "reversed"
      ? "Transaction reversed"
      : isIncoming
      ? "You received money"
      : "Money sent from your account";

  const subject = `${subjectPrefix} — ${formatAmount(data.amount, data.currency)}`;

  const rows = [
    infoRow("Amount", `${data.direction === "out" ? "-" : "+"}${formatAmount(data.amount, data.currency)}`),
    infoRow("Type", typeLabel),
    infoRow("Reference", data.reference),
    infoRow("Status", statusLabel),
    infoRow("Date", formatTimestamp(data.timestamp)),
    ...(data.accountLast4 ? [infoRow("Account", maskAccountNumber(data.accountLast4))] : []),
    ...(data.counterparty ? [infoRow("Counterparty", data.counterparty)] : []),
    ...(data.balanceAfter != null
      ? [infoRow("Available balance", formatAmount(data.balanceAfter, data.currency))]
      : []),
  ];

  const bodyIntro =
    data.status === "failed"
      ? `A transaction from your account could not be completed.`
      : data.status === "pending"
      ? `A transaction is being processed.`
      : data.status === "reversed"
      ? `A transaction has been reversed.`
      : isIncoming
      ? `Money has been credited to your OceanSky Bank account.`
      : `Money has been debited from your OceanSky Bank account.`;

  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${greeting(toEmail)}
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${escapeHtml(bodyIntro)}
      </p>
      <p style="margin:0 0 8px;color:${INK};font-size:20px;font-weight:700;">
        ${data.direction === "out" ? "-" : "+"}${escapeHtml(formatAmount(data.amount, data.currency))}
      </p>
      ${infoTable(rows)}
      <p style="margin:16px 0 0;color:${MUTED};font-size:13px;line-height:1.5;">
        ${escapeHtml(data.description)}
      </p>
      ${footer()}
    `
  );

  const text = [
    `OceanSky Bank — ${subjectPrefix}`,
    "",
    greeting(toEmail),
    "",
    bodyIntro,
    "",
    `Amount: ${data.direction === "out" ? "-" : "+"}${formatAmount(data.amount, data.currency)}`,
    `Type: ${typeLabel}`,
    `Reference: ${data.reference}`,
    `Status: ${statusLabel}`,
    `Date: ${formatTimestamp(data.timestamp)}`,
    ...(data.accountLast4 ? [`Account: ${maskAccountNumber(data.accountLast4)}`] : []),
    ...(data.counterparty ? [`Counterparty: ${data.counterparty}`] : []),
    ...(data.balanceAfter != null ? [`Available balance: ${formatAmount(data.balanceAfter, data.currency)}`] : []),
    "",
    data.description,
    "",
    "Need help? Contact OceanSky Bank support through the app.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");

  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Template: Security alert
// ---------------------------------------------------------------------------

export function securityAlertEmail(
  toEmail: string,
  title: string,
  message: string,
  timestamp: number
): RenderedEmail {
  const subject = `Security alert: ${title}`;
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${greeting(toEmail)}
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${escapeHtml(message)}
      </p>
      ${infoTable([infoRow("Time", formatTimestamp(timestamp))])}
      <div style="margin:20px 0 0;padding:14px 16px;background:#FEF2F2;border:1px solid #FECACA;border-radius:8px;">
        <p style="margin:0;color:#991B1B;font-size:14px;line-height:1.5;">
          <strong>Was this you?</strong> If you do not recognize this activity,
          please sign in immediately and change your password. Contact OceanSky
          Bank support through the app for assistance.
        </p>
      </div>
      ${footer()}
    `
  );
  const text = [
    `OceanSky Bank — Security alert: ${title}`,
    "",
    greeting(toEmail),
    "",
    message,
    "",
    `Time: ${formatTimestamp(timestamp)}`,
    "",
    "Was this you? If you do not recognize this activity, sign in and change your password.",
    "Contact OceanSky Bank support through the app for assistance.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Template: Account update (profile change, password change)
// ---------------------------------------------------------------------------

export function accountUpdateEmail(
  toEmail: string,
  title: string,
  message: string,
  timestamp: number
): RenderedEmail {
  const subject = title;
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${greeting(toEmail)}
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${escapeHtml(message)}
      </p>
      ${infoTable([infoRow("Time", formatTimestamp(timestamp))])}
      <div style="margin:20px 0 0;padding:14px 16px;background:#ECFEFF;border:1px solid #A5F3FC;border-radius:8px;">
        <p style="margin:0;color:#0E7490;font-size:14px;line-height:1.5;">
          If you did not make this change, please contact OceanSky Bank support
          immediately.
        </p>
      </div>
      ${footer()}
    `
  );
  const text = [
    `OceanSky Bank — ${title}`,
    "",
    greeting(toEmail),
    "",
    message,
    "",
    `Time: ${formatTimestamp(timestamp)}`,
    "",
    "If you did not make this change, contact OceanSky Bank support immediately.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Template: Admin operational alert
// ---------------------------------------------------------------------------

export function adminAlertEmail(
  toEmail: string,
  title: string,
  message: string,
  timestamp: number
): RenderedEmail {
  const subject = `[OceanSky Admin] ${title}`;
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${greeting(toEmail)}
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${escapeHtml(message)}
      </p>
      ${infoTable([infoRow("Time", formatTimestamp(timestamp))])}
      <p style="margin:16px 0 0;color:${MUTED};font-size:13px;line-height:1.5;">
        This is an automated operational alert from the OceanSky Bank Worker.
        Review the admin dashboard for details.
      </p>
      ${footer()}
    `
  );
  const text = [
    `[OceanSky Admin] ${title}`,
    "",
    greeting(toEmail),
    "",
    message,
    "",
    `Time: ${formatTimestamp(timestamp)}`,
    "",
    "This is an automated operational alert. Review the admin dashboard for details.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Template: Support update (future-ready)
// ---------------------------------------------------------------------------

export function supportUpdateEmail(
  toEmail: string,
  ticketId: string,
  status: string,
  message: string,
  timestamp: number
): RenderedEmail {
  const subject = `Support update — Ticket ${ticketId}`;
  const html = wrapHtml(
    subject,
    `
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        ${greeting(toEmail)}
      </p>
      <p style="margin:0 0 16px;color:${INK};font-size:16px;line-height:1.5;">
        Your support request has been updated.
      </p>
      ${infoTable([
        infoRow("Ticket", ticketId),
        infoRow("Status", status),
        infoRow("Updated", formatTimestamp(timestamp)),
      ])}
      <p style="margin:16px 0 0;color:${MUTED};font-size:13px;line-height:1.5;">
        ${escapeHtml(message)}
      </p>
      ${footer()}
    `
  );
  const text = [
    `OceanSky Bank — Support update for ticket ${ticketId}`,
    "",
    greeting(toEmail),
    "",
    "Your support request has been updated.",
    "",
    `Ticket: ${ticketId}`,
    `Status: ${status}`,
    `Updated: ${formatTimestamp(timestamp)}`,
    "",
    message,
    "",
    "Need help? Contact OceanSky Bank support through the app.",
    "",
    "© OceanSky Bank. All rights reserved.",
  ].join("\n");
  return { subject, html, text };
}

// ---------------------------------------------------------------------------
// Master template selector — maps a NotificationRecord to the right email
// ---------------------------------------------------------------------------

/**
 * Renders the appropriate email for a notification record.
 * Returns null if the event type does not warrant an email.
 */
export function renderNotificationEmail(
  notification: NotificationRecord,
  toEmail: string
): RenderedEmail | null {
  const ts = notification.createdAt;
  switch (notification.eventType) {
    case "welcome":
      return welcomeEmail(toEmail, (notification.metadata?.firstName as string) || undefined);

    case "credit_success":
    case "debit_success":
    case "transfer_outgoing":
    case "transfer_incoming":
    case "transaction_pending":
    case "transaction_failed":
    case "transaction_reversed":
      return transactionEmail(toEmail, {
        direction: notification.eventType.includes("credit") || notification.eventType.includes("incoming") ? "in" : "out",
        type: notification.eventType.includes("credit")
          ? "credit"
          : notification.eventType.includes("debit")
          ? "debit"
          : notification.eventType.includes("incoming")
          ? "transfer_in"
          : "transfer_out",
        amount: Number(notification.metadata?.amount ?? 0),
        currency: String(notification.metadata?.currency ?? "USD"),
        reference: notification.transactionReference || String(notification.metadata?.reference ?? ""),
        description: notification.message,
        accountLast4: (notification.metadata?.accountLast4 as string) || undefined,
        balanceAfter:
          notification.metadata?.balanceAfter != null
            ? Number(notification.metadata.balanceAfter)
            : undefined,
        status: (notification.metadata?.status as "success" | "pending" | "failed" | "reversed") || "success",
        timestamp: ts,
        counterparty: (notification.metadata?.counterparty as string) || undefined,
      });

    case "new_signin":
    case "security_alert":
      return securityAlertEmail(toEmail, notification.title, notification.message, ts);

    case "profile_update":
    case "password_change":
    case "password_reset_request":
    case "account_activation":
      return accountUpdateEmail(toEmail, notification.title, notification.message, ts);

    case "admin_new_customer":
    case "admin_new_account":
    case "admin_failed_transaction":
    case "admin_suspicious_activity":
    case "admin_broadcast":
      return adminAlertEmail(toEmail, notification.title, notification.message, ts);

    case "support_request_created":
    case "support_agent_reply":
    case "support_status_changed":
    case "support_resolved":
      return supportUpdateEmail(
        toEmail,
        String(notification.metadata?.ticketId ?? ""),
        String(notification.metadata?.status ?? "updated"),
        notification.message,
        ts
      );

    default:
      return null;
  }
}
