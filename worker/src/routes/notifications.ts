// ============================================================================
// OceanSky Bank — Notification API Routes
// ----------------------------------------------------------------------------
// All notification endpoints for customers and admins. Each handler verifies
// authentication + authorization, then delegates to the notification store.
//
// CUSTOMER ENDPOINTS (require verifyCustomerWithSession):
//   GET    /api/customer/notifications              — list (paginated)
//   GET    /api/customer/notifications/unread-count  — unread badge count
//   POST   /api/customer/notifications/:id/mark-read — mark one as read
//   POST   /api/customer/notifications/mark-all-read — mark all as read
//   GET    /api/customer/notifications/preferences   — get preferences
//   PUT    /api/customer/notifications/preferences   — update preferences
//
// ADMIN ENDPOINTS (require verifyAdmin):
//   GET    /api/admin/notifications                  — list admin notifications
//   GET    /api/admin/notifications/unread-count      — admin unread count
//   POST   /api/admin/notifications/mark-all-read     — admin mark all read
//   POST   /api/admin/notifications/broadcast         — broadcast to customers
//
// SECURITY:
//   - Customer endpoints use verifyCustomerWithSession — Firebase token + OTP
//     session grant required. The recipientUid is ALWAYS token.uid.
//   - Admin endpoints use verifyAdmin — admin custom claim required.
//   - The frontend NEVER supplies a recipientUid. Ownership is derived from
//     the verified token.
// ============================================================================

import type { Env } from "../types";
import { ErrorCode } from "../types";
import { ok, fail } from "../response";
import { FirestoreClient } from "../firestore-rest";
import { verifyCustomerWithSession } from "../customer-auth";
import { verifyAdmin } from "./credit-account";
import {
  listNotificationsForRecipient,
  getUnreadCount,
  markNotificationRead,
  markAllNotificationsRead,
  getPreferences,
  updatePreferences,
} from "../notifications/store";
import { createNotification } from "../notifications/engine";
import type { NotificationCategory, NotificationRecord } from "../notifications/types";

function makeFirestore(env: Env): FirestoreClient {
  return new FirestoreClient(
    env.FIREBASE_PROJECT_ID,
    env.FIREBASE_CLIENT_EMAIL,
    env.FIREBASE_PRIVATE_KEY
  );
}

// ---------------------------------------------------------------------------
// Customer: list notifications
// ---------------------------------------------------------------------------

export async function handleListNotifications(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const firestore = makeFirestore(env);

  try {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 50);
    const cursor = url.searchParams.get("cursor");
    const startAfterCreatedAt = cursor ? parseInt(cursor, 10) : undefined;
    const unreadOnly = url.searchParams.get("unreadOnly") === "true";

    const notifications = await listNotificationsForRecipient(
      firestore,
      token.uid,
      "customer",
      {
        limit,
        ...(startAfterCreatedAt != null && !isNaN(startAfterCreatedAt)
          ? { startAfterCreatedAt }
          : {}),
        unreadOnly,
      }
    );

    // The next cursor is the createdAt of the last item.
    const nextCursor =
      notifications.length === limit && notifications.length > 0
        ? String(notifications[notifications.length - 1].createdAt)
        : null;

    return ok(
      {
        notifications: notifications.map(formatNotificationForApi),
        hasMore: nextCursor !== null,
        nextCursor,
      },
      200,
      env.ALLOWED_ORIGIN
    );
  } catch (err) {
    console.error("List notifications failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to retrieve notifications.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Customer: unread count
// ---------------------------------------------------------------------------

export async function handleUnreadCount(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const firestore = makeFirestore(env);

  try {
    const count = await getUnreadCount(firestore, token.uid, "customer");
    return ok({ unreadCount: count }, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Unread count failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to retrieve notification count.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Customer: mark one as read (pattern route — :notificationId)
// ---------------------------------------------------------------------------

export async function handleMarkNotificationRead(
  request: Request,
  env: Env,
  notificationId: string
): Promise<Response> {
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const firestore = makeFirestore(env);

  try {
    const success = await markNotificationRead(
      firestore,
      notificationId,
      token.uid,
      "customer"
    );
    if (!success) {
      return fail(
        "Notification not found or not accessible.",
        ErrorCode.NOT_FOUND,
        404,
        env.ALLOWED_ORIGIN
      );
    }
    return ok({ ok: true }, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Mark read failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to mark notification as read.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Customer: mark all as read
// ---------------------------------------------------------------------------

export async function handleMarkAllRead(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const firestore = makeFirestore(env);

  try {
    const count = await markAllNotificationsRead(firestore, token.uid, "customer");
    return ok({ marked: count }, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Mark all read failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to mark notifications as read.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Customer: get preferences
// ---------------------------------------------------------------------------

export async function handleGetPreferences(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  const firestore = makeFirestore(env);

  try {
    const prefs = await getPreferences(firestore, token.uid);
    return ok(prefs, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Get preferences failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to retrieve preferences.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Customer: update preferences
// ---------------------------------------------------------------------------

export async function handleUpdatePreferences(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyCustomerWithSession(request, env);
  if ("response" in authResult) return authResult.response;
  const { token } = authResult;

  let body: {
    channels?: { email?: boolean; push?: boolean };
    categories?: Partial<Record<NotificationCategory, boolean>>;
  };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  if (!body || typeof body !== "object") {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }

  // Strip the "security" key from categories — it's always mandatory.
  const safeCategories: Record<string, boolean> = {};
  if (body.categories) {
    for (const [key, value] of Object.entries(body.categories)) {
      if (key !== "security" && typeof value === "boolean") {
        safeCategories[key] = value;
      }
    }
  }

  const firestore = makeFirestore(env);

  try {
    const updated = await updatePreferences(firestore, token.uid, {
      channels: body.channels,
      categories: safeCategories as Partial<Record<"transaction" | "account" | "system" | "support" | "promo", boolean>>,
    });
    return ok(updated, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Update preferences failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to update preferences.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Admin: list admin notifications
// ---------------------------------------------------------------------------

export async function handleAdminListNotifications(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyAdmin(request, env);
  if ("response" in authResult) return authResult.response;
  const { admin } = authResult;

  const firestore = makeFirestore(env);

  try {
    const url = new URL(request.url);
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 50);
    const cursor = url.searchParams.get("cursor");
    const startAfterCreatedAt = cursor ? parseInt(cursor, 10) : undefined;

    const notifications = await listNotificationsForRecipient(
      firestore,
      admin.uid,
      "admin",
      {
        limit,
        ...(startAfterCreatedAt != null && !isNaN(startAfterCreatedAt)
          ? { startAfterCreatedAt }
          : {}),
      }
    );

    const nextCursor =
      notifications.length === limit && notifications.length > 0
        ? String(notifications[notifications.length - 1].createdAt)
        : null;

    return ok(
      {
        notifications: notifications.map(formatNotificationForApi),
        hasMore: nextCursor !== null,
        nextCursor,
      },
      200,
      env.ALLOWED_ORIGIN
    );
  } catch (err) {
    console.error("Admin list notifications failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to retrieve notifications.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Admin: unread count
// ---------------------------------------------------------------------------

export async function handleAdminUnreadCount(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyAdmin(request, env);
  if ("response" in authResult) return authResult.response;
  const { admin } = authResult;

  const firestore = makeFirestore(env);

  try {
    const count = await getUnreadCount(firestore, admin.uid, "admin");
    return ok({ unreadCount: count }, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Admin unread count failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to retrieve notification count.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Admin: mark all as read
// ---------------------------------------------------------------------------

export async function handleAdminMarkAllRead(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyAdmin(request, env);
  if ("response" in authResult) return authResult.response;
  const { admin } = authResult;

  const firestore = makeFirestore(env);

  try {
    const count = await markAllNotificationsRead(firestore, admin.uid, "admin");
    return ok({ marked: count }, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Admin mark all read failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to mark notifications as read.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// Admin: broadcast notification to customers
// ---------------------------------------------------------------------------

export async function handleAdminBroadcast(
  request: Request,
  env: Env
): Promise<Response> {
  const authResult = await verifyAdmin(request, env);
  if ("response" in authResult) return authResult.response;
  const { admin } = authResult;

  let body: {
    title?: string;
    message?: string;
    category?: NotificationCategory;
    audience?: "all" | "premium" | "standard" | "private";
    actionUrl?: string;
    actionLabel?: string;
  };
  try {
    body = await request.json();
  } catch {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }
  if (!body || typeof body !== "object") {
    return fail("Invalid request body.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!title || !message) {
    return fail("Title and message are required.", ErrorCode.INVALID_BODY, 400, env.ALLOWED_ORIGIN);
  }

  const category: NotificationCategory =
    (["transaction", "security", "account", "system", "support", "promo"].includes(body.category ?? "")
      ? body.category
      : "system") as NotificationCategory;

  const audience = body.audience ?? "all";
  const audienceStr: string =
    audience === "all" || ["premium", "standard", "private"].includes(audience) ? audience : "all";

  const firestore = makeFirestore(env);

  try {
    // Query customers by audience tier.
    // For "all", query all customer profiles. For tier-specific, filter by tier.
    const customerDocs =
      audienceStr === "all"
        ? await firestore.queryByField("bank/data/customers", "status", "==", "pending").catch(() => [])
        : await firestore.queryByField("bank/data/customers", "tier", "==", audienceStr).catch(() => []);

    // Also try active customers for "all" audience.
    if (audienceStr === "all") {
      const activeDocs = await firestore
        .queryByField("bank/data/customers", "status", "==", "active")
        .catch(() => []);
      customerDocs.push(...activeDocs);
    }

    let sentCount = 0;
    for (const doc of customerDocs) {
      const uid = (doc.data.uid as string) || doc.id;
      const email = (doc.data.email as string) || undefined;
      const tier = (doc.data.tier as string) || "standard";

      // Only include if tier matches (for tier-specific audience).
      if (audienceStr !== "all" && tier !== audienceStr) continue;

      try {
        await createNotification(firestore, env, {
          recipientUid: uid,
          recipientRole: "customer",
          category,
          eventType: "admin_broadcast",
          title,
          message,
          actionUrl: body.actionUrl || "/notifications",
          actionLabel: body.actionLabel || "Read more",
          idempotencyKey: `broadcast:${uid}:${Date.now()}`,
          recipientEmail: email,
          metadata: { audience: audienceStr, sentBy: admin.uid },
        });
        sentCount++;
      } catch {
        // Non-fatal — continue with other recipients.
      }
    }

    return ok({ sent: sentCount }, 200, env.ALLOWED_ORIGIN);
  } catch (err) {
    console.error("Admin broadcast failed:", err instanceof Error ? err.message : String(err));
    return fail(
      "Unable to send broadcast.",
      ErrorCode.FIRESTORE_ERROR,
      500,
      env.ALLOWED_ORIGIN
    );
  }
}

// ---------------------------------------------------------------------------
// API formatting — maps internal record to API-safe shape
// ---------------------------------------------------------------------------

function formatNotificationForApi(rec: NotificationRecord): Record<string, unknown> {
  return {
    id: rec.notificationId,
    type: rec.category,
    eventType: rec.eventType,
    title: rec.title,
    body: rec.message,
    read: rec.isRead,
    createdAt: new Date(rec.createdAt).toISOString(),
    actionUrl: rec.actionUrl,
    actionLabel: rec.actionLabel,
    transactionReference: rec.transactionReference,
    metadata: rec.metadata,
  };
}
