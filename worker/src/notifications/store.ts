// ============================================================================
// OceanSky Bank — Notification Store (Firestore-backed)
// ----------------------------------------------------------------------------
// CRUD operations for notification records at bank/data/notifications/{id}.
//
// SECURITY:
//   - Every query method takes a `recipientUid` parameter and filters by it.
//     A customer can NEVER retrieve another customer's notifications — the
//     uid comes from the verified Firebase token, not from the request body.
//   - Admin notifications are scoped by recipientRole="admin" + recipientUid.
//     An admin can only see notifications addressed to them individually.
//   - Mark-as-read operations verify ownership before updating.
//
// IDEMPOTENCY:
//   - createNotification checks for an existing notification with the same
//     idempotencyKey before creating. This prevents duplicate transaction
//     notifications during retries.
// ============================================================================

import { FirestoreClient, toFirestoreValue } from "../firestore-rest";
import { withRetry } from "../otp/retry";
import type {
  NotificationRecord,
  NotificationPreferencesRecord,
  CreateNotificationInput,
} from "./types";

const COLLECTION = "bank/data/notifications";
const PREFS_COLLECTION = "bank/data/notification-preferences";

// ---------------------------------------------------------------------------
// Encoding / decoding
// ---------------------------------------------------------------------------

function encodeNotification(rec: NotificationRecord): Record<string, unknown> {
  return {
    notificationId: rec.notificationId,
    recipientUid: rec.recipientUid,
    recipientRole: rec.recipientRole,
    category: rec.category,
    eventType: rec.eventType,
    title: rec.title,
    message: rec.message,
    createdAt: rec.createdAt,
    readAt: rec.readAt,
    isRead: rec.isRead,
    deliveryStatus: rec.deliveryStatus,
    emailDeliveryStatus: rec.emailDeliveryStatus,
    ...(rec.transactionReference ? { transactionReference: rec.transactionReference } : {}),
    ...(rec.relatedResourceId ? { relatedResourceId: rec.relatedResourceId } : {}),
    ...(rec.metadata ? { metadata: rec.metadata } : {}),
    ...(rec.actionUrl ? { actionUrl: rec.actionUrl } : {}),
    ...(rec.actionLabel ? { actionLabel: rec.actionLabel } : {}),
    ...(rec.idempotencyKey ? { idempotencyKey: rec.idempotencyKey } : {}),
  };
}

// ---------------------------------------------------------------------------
// Value normalization — handles both decoded JS values and raw Firestore
// wire-format values. This makes the decode functions robust against
// different mock/test environments where the document data may or may not
// be pre-decoded by getDoc.
// ---------------------------------------------------------------------------
function decodeScalar<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ("stringValue" in obj) return String(obj.stringValue) as unknown as T;
    if ("booleanValue" in obj) return Boolean(obj.booleanValue) as unknown as T;
    if ("integerValue" in obj) {
      const n = Number(obj.integerValue);
      return (Number.isNaN(n) ? fallback : n) as unknown as T;
    }
    if ("doubleValue" in obj) return Number(obj.doubleValue) as unknown as T;
    if ("nullValue" in obj) return fallback;
    // Already a plain object (decoded) — return as-is.
    return raw as T;
  }
  return raw as T;
}

function decodeMapField(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    // Check if it's a Firestore mapValue wrapper.
    if ("mapValue" in obj) {
      const mapVal = obj.mapValue as Record<string, unknown>;
      const fields = mapVal?.fields as Record<string, unknown> | undefined;
      return fields ?? {};
    }
    // Already a plain object — return as-is.
    return obj;
  }
  return {};
}

function decodeNotification(data: Record<string, unknown>): NotificationRecord | null {
  if (!data) return null;
  return {
    notificationId: String(decodeScalar(data.notificationId, "")),
    recipientUid: String(decodeScalar(data.recipientUid, "")),
    recipientRole: (String(decodeScalar(data.recipientRole, "customer")) === "admin" ? "admin" : "customer") as "customer" | "admin",
    category: String(decodeScalar(data.category, "system")) as NotificationRecord["category"],
    eventType: String(decodeScalar(data.eventType, "system")) as NotificationRecord["eventType"],
    title: String(decodeScalar(data.title, "")),
    message: String(decodeScalar(data.message, "")),
    createdAt: Number(decodeScalar(data.createdAt, 0)),
    readAt: data.readAt == null ? null : Number(decodeScalar(data.readAt, 0)),
    isRead: Boolean(decodeScalar(data.isRead, false)),
    deliveryStatus: String(decodeScalar(data.deliveryStatus, "stored")) as NotificationRecord["deliveryStatus"],
    emailDeliveryStatus: String(decodeScalar(data.emailDeliveryStatus, "not_applicable")) as NotificationRecord["emailDeliveryStatus"],
    ...(data.transactionReference ? { transactionReference: String(decodeScalar(data.transactionReference, "")) } : {}),
    ...(data.relatedResourceId ? { relatedResourceId: String(decodeScalar(data.relatedResourceId, "")) } : {}),
    ...(data.metadata ? { metadata: data.metadata as Record<string, unknown> } : {}),
    ...(data.actionUrl ? { actionUrl: String(decodeScalar(data.actionUrl, "")) } : {}),
    ...(data.actionLabel ? { actionLabel: String(decodeScalar(data.actionLabel, "")) } : {}),
    ...(data.idempotencyKey ? { idempotencyKey: String(decodeScalar(data.idempotencyKey, "")) } : {}),
  };
}

function encodePrefs(rec: NotificationPreferencesRecord): Record<string, unknown> {
  return {
    uid: rec.uid,
    channels: rec.channels,
    categories: rec.categories,
    updatedAt: rec.updatedAt,
  };
}

function decodePrefs(data: Record<string, unknown>): NotificationPreferencesRecord | null {
  if (!data) return null;
  const channels = decodeMapField(data.channels);
  const categories = decodeMapField(data.categories);
  return {
    uid: String(decodeScalar(data.uid, "")),
    channels: {
      email: Boolean(decodeScalar(channels.email, true)),
      push: Boolean(decodeScalar(channels.push, false)),
    },
    categories: {
      transaction: Boolean(decodeScalar(categories.transaction, true)),
      security: true, // always mandatory
      account: Boolean(decodeScalar(categories.account, true)),
      system: Boolean(decodeScalar(categories.system, true)),
      support: Boolean(decodeScalar(categories.support, true)),
      promo: Boolean(decodeScalar(categories.promo, false)),
    },
    updatedAt: Number(decodeScalar(data.updatedAt, 0)),
  };
}

// ---------------------------------------------------------------------------
// Create — with idempotency check
// ---------------------------------------------------------------------------

/**
 * Creates a notification document in Firestore. If an idempotencyKey is
 * provided and a notification with that key already exists, the existing
 * record is returned (no duplicate is created).
 *
 * @returns The stored NotificationRecord.
 */
export async function createNotificationRecord(
  firestore: FirestoreClient,
  input: CreateNotificationInput & { notificationId: string; createdAt: number }
): Promise<NotificationRecord> {
  return withRetry(async () => {
    // Idempotency check — query for an existing notification with the same key.
    if (input.idempotencyKey) {
      const existing = await firestore.queryByField(
        COLLECTION,
        "idempotencyKey",
        "==",
        input.idempotencyKey
      );
      if (existing.length > 0) {
        const rec = decodeNotification(existing[0].data);
        if (rec) return rec;
      }
    }

    const record: NotificationRecord = {
      notificationId: input.notificationId,
      recipientUid: input.recipientUid,
      recipientRole: input.recipientRole,
      category: input.category,
      eventType: input.eventType,
      title: input.title,
      message: input.message,
      createdAt: input.createdAt,
      readAt: null,
      isRead: false,
      deliveryStatus: "stored",
      emailDeliveryStatus: "queued",
      ...(input.transactionReference ? { transactionReference: input.transactionReference } : {}),
      ...(input.relatedResourceId ? { relatedResourceId: input.relatedResourceId } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.actionUrl ? { actionUrl: input.actionUrl } : {}),
      ...(input.actionLabel ? { actionLabel: input.actionLabel } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    };

    const fields = Object.fromEntries(
      Object.entries(encodeNotification(record)).map(([k, v]) => [k, toFirestoreValue(v)])
    );

    const tx = await firestore.beginTransaction();
    const write = {
      update: {
        name: firestore.docPath(`${COLLECTION}/${record.notificationId}`),
        fields,
      },
      currentDocument: { exists: false },
    };
    await firestore.commit([write], tx);
    return record;
  });
}

// ---------------------------------------------------------------------------
// Update email delivery status
// ---------------------------------------------------------------------------

/**
 * Updates the emailDeliveryStatus field on an existing notification.
 * Used after the Resend API call succeeds or fails.
 */
export async function updateEmailDeliveryStatus(
  firestore: FirestoreClient,
  notificationId: string,
  status: "sent" | "failed" | "skipped" | "not_applicable"
): Promise<void> {
  const path = `${COLLECTION}/${notificationId}`;
  await firestore.updateDoc(path, { emailDeliveryStatus: status }, { mergeFields: ["emailDeliveryStatus"] });
}

// ---------------------------------------------------------------------------
// List — scoped by recipientUid (ownership enforcement)
// ---------------------------------------------------------------------------

export interface ListNotificationsOptions {
  limit?: number;
  startAfterCreatedAt?: number;
  unreadOnly?: boolean;
}

/**
 * Lists notifications for a specific recipient. The recipientUid is ALWAYS
 * the verified Firebase UID — never client-supplied. Results are ordered
 * by createdAt DESCENDING.
 */
export async function listNotificationsForRecipient(
  firestore: FirestoreClient,
  recipientUid: string,
  recipientRole: "customer" | "admin",
  options: ListNotificationsOptions = {}
): Promise<NotificationRecord[]> {
  const limit = Math.min(options.limit ?? 20, 50);
  const filters: Array<{ field: string; op: string; value: unknown }> = [
    { field: "recipientUid", op: "==", value: recipientUid },
    { field: "recipientRole", op: "==", value: recipientRole },
  ];
  if (options.unreadOnly) {
    filters.push({ field: "isRead", op: "==", value: false });
  }

  const docs = await firestore.runStructuredQuery(COLLECTION, {
    filters,
    orderBy: [{ field: "createdAt", direction: "DESCENDING" }],
    limit,
    ...(options.startAfterCreatedAt != null
      ? { startAfter: [options.startAfterCreatedAt] }
      : {}),
  });

  return docs
    .map((d) => decodeNotification(d.data))
    .filter((n): n is NotificationRecord => n !== null);
}

// ---------------------------------------------------------------------------
// Unread count — scoped by recipientUid
// ---------------------------------------------------------------------------

/**
 * Counts unread notifications for a recipient. Uses a limited query (limit 50)
 * to stay within free-tier read quotas — the exact count is capped at 50.
 * For the bell badge, "50+" is displayed when the cap is reached.
 */
export async function getUnreadCount(
  firestore: FirestoreClient,
  recipientUid: string,
  recipientRole: "customer" | "admin"
): Promise<number> {
  const docs = await firestore.runStructuredQuery(COLLECTION, {
    filters: [
      { field: "recipientUid", op: "==", value: recipientUid },
      { field: "recipientRole", op: "==", value: recipientRole },
      { field: "isRead", op: "==", value: false },
    ],
    orderBy: [{ field: "createdAt", direction: "DESCENDING" }],
    limit: 50,
  });
  return docs.length;
}

// ---------------------------------------------------------------------------
// Mark as read — ownership-verified
// ---------------------------------------------------------------------------

/**
 * Marks a single notification as read. VERIFIES OWNERSHIP: the notification
 * must belong to the requesting recipientUid. Returns false if the notification
 * doesn't exist or doesn't belong to the caller.
 */
export async function markNotificationRead(
  firestore: FirestoreClient,
  notificationId: string,
  recipientUid: string,
  recipientRole: "customer" | "admin"
): Promise<boolean> {
  const path = `${COLLECTION}/${notificationId}`;
  const doc = await firestore.getDoc(path);
  if (!doc) return false;
  const rec = decodeNotification(doc);
  if (!rec) return false;
  // OWNERSHIP CHECK — the notification must belong to this recipient.
  if (rec.recipientUid !== recipientUid || rec.recipientRole !== recipientRole) {
    return false;
  }
  if (rec.isRead) return true; // already read — idempotent
  await firestore.updateDoc(path, {
    isRead: true,
    readAt: Date.now(),
  }, { mergeFields: ["isRead", "readAt"] });
  return true;
}

// ---------------------------------------------------------------------------
// Mark all as read — scoped by recipientUid
// ---------------------------------------------------------------------------

/**
 * Marks all unread notifications for a recipient as read. Queries unread
 * notifications, then updates each one. Bounded to 50 at a time to stay
 * within free-tier write quotas.
 */
export async function markAllNotificationsRead(
  firestore: FirestoreClient,
  recipientUid: string,
  recipientRole: "customer" | "admin"
): Promise<number> {
  const unread = await listNotificationsForRecipient(firestore, recipientUid, recipientRole, {
    unreadOnly: true,
    limit: 50,
  });
  const now = Date.now();
  let count = 0;
  for (const n of unread) {
    try {
      await firestore.updateDoc(`${COLLECTION}/${n.notificationId}`, {
        isRead: true,
        readAt: now,
      }, { mergeFields: ["isRead", "readAt"] });
      count++;
    } catch (err) {
      console.error(`Failed to mark notification ${n.notificationId} as read:`, err);
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

/**
 * Gets notification preferences for a user. Returns default preferences if
 * none are stored yet.
 */
export async function getPreferences(
  firestore: FirestoreClient,
  uid: string
): Promise<NotificationPreferencesRecord> {
  const path = `${PREFS_COLLECTION}/${uid}`;
  const doc = await firestore.getDoc(path);
  if (!doc) {
    // Return defaults — security is always on.
    const defaults: NotificationPreferencesRecord = {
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
    return defaults;
  }
  return decodePrefs(doc) ?? defaultPreferencesFallback(uid);
}

function defaultPreferencesFallback(uid: string): NotificationPreferencesRecord {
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
 * Updates notification preferences for a user. Security category is ALWAYS
 * forced to true — the customer cannot disable security notifications.
 */
export async function updatePreferences(
  firestore: FirestoreClient,
  uid: string,
  prefs: {
    channels?: { email?: boolean; push?: boolean };
    categories?: Partial<Omit<NotificationPreferencesRecord["categories"], "security">>;
  }
): Promise<NotificationPreferencesRecord> {
  const existing = await getPreferences(firestore, uid);
  const updated: NotificationPreferencesRecord = {
    uid,
    channels: {
      email: prefs.channels?.email ?? existing.channels.email,
      push: prefs.channels?.push ?? existing.channels.push,
    },
    categories: {
      transaction: prefs.categories?.transaction ?? existing.categories.transaction,
      security: true, // ALWAYS mandatory — never disabled
      account: prefs.categories?.account ?? existing.categories.account,
      system: prefs.categories?.system ?? existing.categories.system,
      support: prefs.categories?.support ?? existing.categories.support,
      promo: prefs.categories?.promo ?? existing.categories.promo,
    },
    updatedAt: Date.now(),
  };

  const path = `${PREFS_COLLECTION}/${uid}`;
  const fields = Object.fromEntries(
    Object.entries(encodePrefs(updated)).map(([k, v]) => [k, toFirestoreValue(v)])
  );
  await firestore.updateDoc(path, fields, { mergeFields: ["uid", "channels", "categories", "updatedAt"] });
  return updated;
}
