// ============================================================================
// OceanSky Bank — Notification Type Definitions
// ----------------------------------------------------------------------------
// Centralized notification domain model shared by the store, engine, email
// templates, and API routes. All notification persistence lives in Firestore
// at bank/data/notifications/{notificationId}.
// ============================================================================

/** Top-level notification category — drives UI icon, color, and preferences. */
export type NotificationCategory =
  | "transaction"
  | "security"
  | "account"
  | "system"
  | "support"
  | "promo"
  | "admin";

/** Specific event that triggered the notification. Determines the template. */
export type NotificationEvent =
  // Transaction events
  | "credit_success"
  | "debit_success"
  | "transfer_outgoing"
  | "transfer_incoming"
  | "transaction_pending"
  | "transaction_failed"
  | "transaction_reversed"
  // Account/registration events
  | "welcome"
  | "account_activation"
  | "profile_update"
  | "password_change"
  | "password_reset_request"
  // Security events
  | "new_signin"
  | "security_alert"
  // Support events (future-ready)
  | "support_request_created"
  | "support_agent_reply"
  | "support_status_changed"
  | "support_resolved"
  // Admin events
  | "admin_new_customer"
  | "admin_new_account"
  | "admin_failed_transaction"
  | "admin_suspicious_activity"
  | "admin_broadcast";

/** Recipient role — drives server-side authorization checks. */
export type RecipientRole = "customer" | "admin";

/**
 * Delivery status of the in-app notification record itself.
 *   - "stored"    — written to Firestore, visible in the inbox.
 *   - "failed"    — could not be persisted (Firestore error).
 */
export type NotificationDeliveryStatus = "stored" | "failed";

/**
 * Email delivery status — tracked separately from the in-app record.
 *   - "skipped"     — no email channel (customer preference off, or no email address).
 *   - "queued"      — notification created, email not yet attempted.
 *   - "sent"        — Resend API accepted the request (NOT the same as delivered to inbox).
 *   - "failed"      — Resend API rejected the request or a transient error occurred.
 *   - "not_applicable" — event does not warrant an email (e.g. admin-only in-app alert).
 */
export type EmailDeliveryStatus =
  | "skipped"
  | "queued"
  | "sent"
  | "failed"
  | "not_applicable";

/**
 * A single notification record persisted in Firestore.
 *
 * SECURITY: `recipientUid` is always derived from the verified Firebase token
 * on the server side. The frontend NEVER supplies a recipientUid. A customer
 * can only query/update notifications where recipientUid === their own uid
 * AND recipientRole === "customer".
 */
export interface NotificationRecord {
  /** Firestore document ID (auto-generated). */
  notificationId: string;
  /** The Firebase UID of the user who should receive this notification. */
  recipientUid: string;
  /** Whether the recipient is a customer or admin — drives authorization. */
  recipientRole: RecipientRole;
  /** Top-level category — drives UI icon/color and preference toggles. */
  category: NotificationCategory;
  /** Specific event — determines which email template (if any) is used. */
  eventType: NotificationEvent;
  /** Short headline shown in the bell dropdown and inbox list. */
  title: string;
  /** Body text — may contain transaction details (masked account numbers only). */
  message: string;
  /** Epoch ms when the notification was created (server-generated). */
  createdAt: number;
  /** Epoch ms when the user marked it read (null if unread). */
  readAt: number | null;
  /** Convenience flag derived from readAt !== null. */
  isRead: boolean;
  /** In-app delivery status. */
  deliveryStatus: NotificationDeliveryStatus;
  /** Email delivery status — tracked independently. */
  emailDeliveryStatus: EmailDeliveryStatus;
  /** Transaction reference (for transaction notifications). */
  transactionReference?: string;
  /** Generic resource ID this notification refers to (accountId, ticketId, etc.). */
  relatedResourceId?: string;
  /**
   * Safe, non-sensitive metadata. NEVER store passwords, OTPs, session
   * tokens, full account numbers, or PII here. Only display-safe fields
   * like masked account numbers, transaction amounts, and category labels.
   */
  metadata?: Record<string, unknown>;
  /** Optional hash route for the frontend to navigate to (e.g. "/transactions"). */
  actionUrl?: string;
  /** Optional label for the action button. */
  actionLabel?: string;
  /**
   * Idempotency key — prevents duplicate notifications for the same event.
   * For transactions: `txn:{transactionId}:{eventType}`.
   * For broadcasts: `broadcast:{adminUid}:{timestamp}`.
   * The store checks for an existing notification with this key before creating.
   */
  idempotencyKey?: string;
}

/**
 * Customer notification preferences. Stored at
 * bank/data/notification-preferences/{uid}.
 *
 * Security-critical notifications (category "security") are ALWAYS mandatory —
 * the customer cannot disable them. The `categories.security` field is
 * ignored for security events and forced to true server-side.
 */
export interface NotificationPreferencesRecord {
  uid: string;
  channels: {
    email: boolean;
    // push is excluded from this implementation but the field exists for future use
    push: boolean;
  };
  categories: {
    transaction: boolean;
    security: boolean; // always true — mandatory
    account: boolean;
    system: boolean;
    support: boolean;
    promo: boolean;
  };
  updatedAt: number;
}

/** Default preferences for a new customer. Security is always on. */
export function defaultPreferences(uid: string): NotificationPreferencesRecord {
  return {
    uid,
    channels: { email: true, push: false },
    categories: {
      transaction: true,
      security: true,
      account: true,
      system: true,
      support: true,
      promo: false,
    },
    updatedAt: Date.now(),
  };
}

/**
 * Input for creating a notification — used by the engine and integration
 * points. The engine fills in notificationId, createdAt, isRead, deliveryStatus,
 * and emailDeliveryStatus.
 */
export interface CreateNotificationInput {
  recipientUid: string;
  recipientRole: RecipientRole;
  category: NotificationCategory;
  eventType: NotificationEvent;
  title: string;
  message: string;
  transactionReference?: string;
  relatedResourceId?: string;
  metadata?: Record<string, unknown>;
  actionUrl?: string;
  actionLabel?: string;
  idempotencyKey?: string;
  /** Recipient email — needed if an email should be sent. */
  recipientEmail?: string;
}

/**
 * Result of creating a notification — the stored record + whether an email
 * was sent.
 */
export interface CreateNotificationResult {
  notification: NotificationRecord;
  emailSent: boolean;
  emailError?: string;
}
