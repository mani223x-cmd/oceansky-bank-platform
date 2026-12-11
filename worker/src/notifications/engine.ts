// ============================================================================
// OceanSky Bank — Notification Engine
// ----------------------------------------------------------------------------
// Central orchestration for notification creation + email delivery.
//
// FLOW:
//   1. createNotification(input) — called by route handlers after a
//      transaction/verification/profile event succeeds.
//   2. The engine checks idempotency (no duplicate notifications for the
//      same event).
//   3. The notification record is persisted to Firestore FIRST (atomic with
//      the calling transaction if passed, or standalone if not).
//   4. Email delivery is attempted AFTER the record is stored — the email
//      is non-blocking: if it fails, the notification still exists in-app.
//   5. Email delivery status is updated on the record (sent/failed/skipped).
//
// FINANCIAL SAFETY:
//   - The engine NEVER modifies account balances or transaction records.
//   - The engine NEVER reverses a transaction if email delivery fails.
//   - The engine is called AFTER the authoritative transaction result is
//     known — it only fires on confirmed success/failure.
//   - Idempotency keys prevent duplicate notifications during retries.
//
// PREFERENCES:
//   - Security notifications are ALWAYS sent (mandatory) regardless of
//     customer preferences.
//   - Other categories check the customer's stored preferences before
//     sending email. In-app records are always created.
// ============================================================================

import { FirestoreClient } from "../firestore-rest";
import { sendEmail } from "../email/resend";
import { createNotificationRecord, updateEmailDeliveryStatus, getPreferences } from "./store";
import { renderNotificationEmail } from "./email-templates";
import type {
  CreateNotificationInput,
  CreateNotificationResult,
  NotificationRecord,
  NotificationCategory,
} from "./types";

/**
 * Generates a unique notification ID. Uses crypto.randomUUID() which is
 * available in the Cloudflare Workers runtime. Falls back to a timestamp +
 * random string if crypto.randomUUID is not available (e.g. older Node.js
 * in test environments).
 */
function generateNotificationId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `ntf_${crypto.randomUUID()}`;
    }
  } catch {
    // fall through to fallback
  }
  return `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

/**
 * Determines whether a category is mandatory (always sent regardless of
 * customer preferences). Security notifications are always mandatory.
 */
function isMandatoryCategory(category: NotificationCategory): boolean {
  return category === "security";
}

/**
 * Creates a notification and attempts email delivery. This is the single
 * entry point for all notification generation.
 *
 * @param firestore    The Firestore client.
 * @param env          Worker environment (for Resend config).
 * @param input        The notification input (recipient, event, content).
 * @returns            The stored notification + email delivery result.
 */
export async function createNotification(
  firestore: FirestoreClient,
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  input: CreateNotificationInput
): Promise<CreateNotificationResult> {
  const notificationId = generateNotificationId();
  const createdAt = Date.now();

  // 1. Persist the notification record to Firestore FIRST.
  //    This is atomic — if it fails, no notification exists and no email
  //    is sent. The caller handles the error.
  let record: NotificationRecord;
  try {
    record = await createNotificationRecord(firestore, {
      ...input,
      notificationId,
      createdAt,
    });
  } catch (err) {
    console.error(
      `Failed to create notification record for ${input.eventType}:`,
      err instanceof Error ? err.message : String(err)
    );
    // Return a failed result — the notification was not stored.
    // The caller should NOT block on this — it's non-fatal.
    return {
      notification: {
        ...input,
        notificationId,
        createdAt,
        readAt: null,
        isRead: false,
        deliveryStatus: "failed",
        emailDeliveryStatus: "not_applicable",
      },
      emailSent: false,
      emailError: "Failed to store notification record.",
    };
  }

  // If the notification already existed (idempotency hit), return it without
  // sending another email.
  if (record.notificationId !== notificationId) {
    return {
      notification: record,
      emailSent: false,
      emailError: "Duplicate notification (idempotency hit) — email not re-sent.",
    };
  }

  // 2. Check if email should be sent.
  //    - No recipient email → skip.
  //    - Category is mandatory → always send.
  //    - Otherwise, check customer preferences.
  if (!input.recipientEmail) {
    await safeUpdateEmailStatus(firestore, record.notificationId, "not_applicable");
    record.emailDeliveryStatus = "not_applicable";
    return { notification: record, emailSent: false };
  }

  let shouldSendEmail = isMandatoryCategory(input.category);

  if (!shouldSendEmail) {
    try {
      const prefs = await getPreferences(firestore, input.recipientUid);
      // Check email channel + category preference.
      if (!prefs.channels.email) {
        shouldSendEmail = false;
      } else {
        const categoryEnabled = prefs.categories[input.category as keyof typeof prefs.categories];
        shouldSendEmail = categoryEnabled !== false; // undefined → default true
      }
    } catch {
      // Preference lookup failed — default to sending the email.
      // It's safer to over-notify than to silently drop a notification.
      shouldSendEmail = true;
    }
  }

  if (!shouldSendEmail) {
    await safeUpdateEmailStatus(firestore, record.notificationId, "skipped");
    record.emailDeliveryStatus = "skipped";
    return { notification: record, emailSent: false };
  }

  // 3. Render the email template.
  const rendered = renderNotificationEmail(record, input.recipientEmail);
  if (!rendered) {
    await safeUpdateEmailStatus(firestore, record.notificationId, "not_applicable");
    record.emailDeliveryStatus = "not_applicable";
    return { notification: record, emailSent: false };
  }

  // 4. Send via Resend with an idempotency key derived from the notification ID.
  //    This prevents duplicate email delivery if the engine is retried.
  const idemKey = `notification:${record.notificationId}`;
  try {
    const result = await sendEmail(env, { to: input.recipientEmail, ...rendered }, idemKey);
    if (result.ok) {
      await safeUpdateEmailStatus(firestore, record.notificationId, "sent");
      record.emailDeliveryStatus = "sent";
      return { notification: record, emailSent: true };
    } else {
      await safeUpdateEmailStatus(firestore, record.notificationId, "failed");
      record.emailDeliveryStatus = "failed";
      return {
        notification: record,
        emailSent: false,
        emailError: result.error || "Resend API rejected the request.",
      };
    }
  } catch (err) {
    console.error(
      `Email delivery failed for notification ${record.notificationId}:`,
      err instanceof Error ? err.message : String(err)
    );
    await safeUpdateEmailStatus(firestore, record.notificationId, "failed");
    record.emailDeliveryStatus = "failed";
    return {
      notification: record,
      emailSent: false,
      emailError: err instanceof Error ? err.message : "Unknown email delivery error.",
    };
  }
}

/**
 * Safely updates the email delivery status — swallows errors so the calling
 * flow is not interrupted. The in-app notification is already stored.
 */
async function safeUpdateEmailStatus(
  firestore: FirestoreClient,
  notificationId: string,
  status: "sent" | "failed" | "skipped" | "not_applicable"
): Promise<void> {
  try {
    await updateEmailDeliveryStatus(firestore, notificationId, status);
  } catch (err) {
    console.error(
      `Failed to update email delivery status for ${notificationId}:`,
      err instanceof Error ? err.message : String(err)
    );
    // Non-fatal — the notification record exists, the status just wasn't updated.
  }
}

// ---------------------------------------------------------------------------
// Convenience builders for common notification types
// ---------------------------------------------------------------------------

/**
 * Creates a transaction notification after a credit/debit/transfer succeeds.
 * Called AFTER the transaction is committed to Firestore.
 *
 * FINANCIAL SAFETY: This function MUST only be called after the transaction
 * has been committed and the authoritative result is known. It never
 * modifies the transaction or account balance.
 */
export async function notifyTransaction(
  firestore: FirestoreClient,
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  params: {
    recipientUid: string;
    recipientEmail?: string;
    recipientRole?: "customer" | "admin";
    direction: "in" | "out";
    type: "credit" | "debit" | "transfer_in" | "transfer_out";
    amount: number;
    currency: string;
    reference: string;
    description: string;
    status: "success" | "pending" | "failed" | "reversed";
    accountLast4?: string;
    balanceAfter?: number;
    counterparty?: string;
    transactionId: string;
  }
): Promise<CreateNotificationResult | null> {
  const eventType =
    params.status === "failed"
      ? "transaction_failed"
      : params.status === "pending"
      ? "transaction_pending"
      : params.status === "reversed"
      ? "transaction_reversed"
      : params.direction === "in"
      ? params.type === "transfer_in"
        ? "transfer_incoming"
        : "credit_success"
      : params.type === "transfer_out"
      ? "transfer_outgoing"
      : "debit_success";

  const titlePrefix =
    params.status === "failed"
      ? "Transaction failed"
      : params.status === "pending"
      ? "Transaction pending"
      : params.status === "reversed"
      ? "Transaction reversed"
      : params.direction === "in"
      ? "Money received"
      : "Money sent";

  const amountFormatted = `${params.currency} ${params.amount.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  return createNotification(firestore, env, {
    recipientUid: params.recipientUid,
    recipientRole: params.recipientRole ?? "customer",
    category: "transaction",
    eventType,
    title: `${titlePrefix}: ${amountFormatted}`,
    message: params.description,
    transactionReference: params.reference,
    relatedResourceId: params.transactionId,
    idempotencyKey: `txn:${params.transactionId}:${eventType}`,
    actionUrl: "/transactions",
    actionLabel: "View transaction",
    recipientEmail: params.recipientEmail,
    metadata: {
      amount: params.amount,
      currency: params.currency,
      reference: params.reference,
      status: params.status,
      direction: params.direction,
      type: params.type,
      ...(params.accountLast4 ? { accountLast4: params.accountLast4 } : {}),
      ...(params.balanceAfter != null ? { balanceAfter: params.balanceAfter } : {}),
      ...(params.counterparty ? { counterparty: params.counterparty } : {}),
    },
  }).catch((err) => {
    console.error("notifyTransaction failed (non-fatal):", err instanceof Error ? err.message : String(err));
    return null;
  });
}

/**
 * Creates a welcome notification after registration.
 */
export async function notifyWelcome(
  firestore: FirestoreClient,
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  params: { recipientUid: string; recipientEmail?: string; firstName?: string }
): Promise<void> {
  await createNotification(firestore, env, {
    recipientUid: params.recipientUid,
    recipientRole: "customer",
    category: "account",
    eventType: "welcome",
    title: "Welcome to OceanSky Bank",
    message: `Welcome${params.firstName ? `, ${params.firstName}` : ""}! Your OceanSky Bank account is ready. Explore your dashboard to get started.`,
    actionUrl: "/dashboard",
    actionLabel: "Go to dashboard",
    idempotencyKey: `welcome:${params.recipientUid}`,
    recipientEmail: params.recipientEmail,
    metadata: { firstName: params.firstName },
  }).catch((err) => {
    console.error("notifyWelcome failed (non-fatal):", err instanceof Error ? err.message : String(err));
  });
}

/**
 * Creates a security notification (e.g. new sign-in, password change).
 * Security notifications are ALWAYS mandatory — preferences are ignored.
 */
export async function notifySecurity(
  firestore: FirestoreClient,
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  params: {
    recipientUid: string;
    recipientEmail?: string;
    eventType: "new_signin" | "security_alert" | "password_change" | "password_reset_request";
    title: string;
    message: string;
    actionUrl?: string;
  }
): Promise<void> {
  await createNotification(firestore, env, {
    recipientUid: params.recipientUid,
    recipientRole: "customer",
    category: "security",
    eventType: params.eventType,
    title: params.title,
    message: params.message,
    actionUrl: params.actionUrl ?? "/profile/security",
    actionLabel: "Review security",
    idempotencyKey: `security:${params.recipientUid}:${params.eventType}:${Date.now()}`,
    recipientEmail: params.recipientEmail,
  }).catch((err) => {
    console.error("notifySecurity failed (non-fatal):", err instanceof Error ? err.message : String(err));
  });
}

/**
 * Creates an admin operational notification.
 */
export async function notifyAdmin(
  firestore: FirestoreClient,
  env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string },
  params: {
    recipientUid: string;
    recipientEmail?: string;
    eventType: "admin_new_customer" | "admin_new_account" | "admin_failed_transaction" | "admin_suspicious_activity" | "admin_broadcast";
    title: string;
    message: string;
    actionUrl?: string;
    relatedResourceId?: string;
  }
): Promise<void> {
  await createNotification(firestore, env, {
    recipientUid: params.recipientUid,
    recipientRole: "admin",
    category: "admin",
    eventType: params.eventType,
    title: params.title,
    message: params.message,
    actionUrl: params.actionUrl,
    relatedResourceId: params.relatedResourceId,
    idempotencyKey: `admin:${params.recipientUid}:${params.eventType}:${Date.now()}`,
    recipientEmail: params.recipientEmail,
  }).catch((err) => {
    console.error("notifyAdmin failed (non-fatal):", err instanceof Error ? err.message : String(err));
  });
}
