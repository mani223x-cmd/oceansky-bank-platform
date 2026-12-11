# OceanSky Bank — Centralized Notification System

## Overview

This document describes the centralized notification system implemented for OceanSky Bank. The system provides email and in-app notifications for customers and administrators, delivered through the existing Cloudflare Worker + Resend + Firestore infrastructure.

## Architecture

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Next.js Frontend │     │ Cloudflare Worker │     │    Firestore     │
│                  │     │                   │     │                  │
│  Customer Portal │────▶│  Notification API  │────▶│  bank/data/      │
│  - Bell icon     │     │  Routes            │     │  notifications/  │
│  - Inbox page    │     │                   │     │  notification-   │
│  - Preferences   │     │  Notification      │     │  preferences/    │
│                  │     │  Engine            │     │                  │
│  Admin Portal    │────▶│  - Event creation  │     └─────────────────┘
│  - Bell icon     │     │  - Email delivery  │           ▲
│  - Broadcast     │     │  - Preferences     │           │
│                  │     │  - Idempotency     │     ┌─────────────────┐
└─────────────────┘     └───────┬───────────┘     │    Resend API    │
                                │                 │  (email delivery) │
                                └────────────────▶│                  │
                                                  └─────────────────┘
```

## Files Created

### Worker (`worker/src/notifications/`)

| File | Purpose |
|---|---|
| `types.ts` | Notification domain model: categories, events, delivery status, preferences, records |
| `store.ts` | Firestore CRUD: create, list, unread count, mark-read, mark-all-read, preferences |
| `engine.ts` | Orchestration: event creation, email delivery, retry, idempotency, preference checks |
| `email-templates.ts` | Branded email templates: welcome, transaction, security, account update, admin alert, support |

### Worker Routes (`worker/src/routes/`)

| File | Purpose |
|---|---|
| `notifications.ts` | All notification API endpoints (customer + admin) |

### Frontend

| File | Purpose |
|---|---|
| `src/lib/services/index.ts` (updated) | Real Worker-backed notification service replacing mock |
| `src/components/customer/CustomerApp.tsx` (updated) | Bootstraps notifications on mount, clears on sign-out |
| `src/components/admin/AdminApp.tsx` (updated) | Bootstraps admin notifications on mount |
| `src/components/admin/AdminTopbar.tsx` (updated) | Bell badge wired to real unread count (was hardcoded "3") |

### Tests

| File | Purpose |
|---|---|
| `worker/test/notifications.test.ts` | 21 tests covering store, engine, preferences, email templates, idempotency, authorization |

## Files Modified

| File | Change |
|---|---|
| `worker/src/index.ts` | Registered 10 new notification routes (9 exact + 1 pattern) |
| `worker/src/email/templates.ts` | Exported `wrapHtml`, `footer`, `escapeHtml`, `escapeAttr`, and brand color constants for reuse by notification email templates |
| `worker/src/routes/credit-account.ts` | Added post-commit `notifyTransaction` call (non-fatal, after credit succeeds) |
| `worker/src/routes/debit-account.ts` | Added post-commit `notifyTransaction` call (non-fatal, after debit succeeds) |
| `worker/src/routes/verify-otp.ts` | Added `notifySecurity` call for sign-in events (non-fatal, after session grant creation) |
| `worker/src/routes/create-customer-profile.ts` | Added `notifyWelcome` call (non-fatal, after profile+account creation) |

## New Worker Endpoints

### Customer Endpoints (require Firebase token + OTP session grant)

| Method | Path | Handler | Purpose |
|---|---|---|---|
| GET | `/api/customer/notifications` | `handleListNotifications` | List notifications (paginated, cursor-based) |
| GET | `/api/customer/notifications/unread-count` | `handleUnreadCount` | Unread count for bell badge |
| POST | `/api/customer/notifications/:id/mark-read` | `handleMarkNotificationRead` | Mark one as read (ownership-verified) |
| POST | `/api/customer/notifications/mark-all-read` | `handleMarkAllRead` | Mark all as read |
| GET | `/api/customer/notifications/preferences` | `handleGetPreferences` | Get notification preferences |
| PUT | `/api/customer/notifications/preferences` | `handleUpdatePreferences` | Update preferences (security always mandatory) |

### Admin Endpoints (require Firebase token + admin custom claim)

| Method | Path | Handler | Purpose |
|---|---|---|---|
| GET | `/api/admin/notifications` | `handleAdminListNotifications` | List admin notifications |
| GET | `/api/admin/notifications/unread-count` | `handleAdminUnreadCount` | Admin unread count |
| POST | `/api/admin/notifications/mark-all-read` | `handleAdminMarkAllRead` | Admin mark all read |
| POST | `/api/admin/notifications/broadcast` | `handleAdminBroadcast` | Broadcast notification to customers |

## Firestore Collections

### `bank/data/notifications/{notificationId}`

```
notificationId:        string   — auto-generated ID (ntf_<uuid>)
recipientUid:          string   — Firebase UID of the recipient
recipientRole:         string   — "customer" | "admin"
category:              string   — "transaction" | "security" | "account" | "system" | "support" | "promo" | "admin"
eventType:             string   — specific event (e.g. "credit_success", "new_signin", "welcome")
title:                 string   — short headline
message:               string   — body text
createdAt:             number   — epoch ms (server-generated)
readAt:                number   — epoch ms when marked read (null if unread)
isRead:                boolean  — convenience flag
deliveryStatus:        string   — "stored" | "failed"
emailDeliveryStatus:   string   — "queued" | "sent" | "failed" | "skipped" | "not_applicable"
transactionReference:  string   — (optional) transaction reference
relatedResourceId:     string   — (optional) related resource ID
metadata:              map      — safe, non-sensitive context data
actionUrl:             string   — (optional) frontend navigation URL
actionLabel:           string   — (optional) action button label
idempotencyKey:        string   — (optional) deduplication key
```

### `bank/data/notification-preferences/{uid}`

```
uid:         string   — Firebase UID
channels:    map      — { email: boolean, push: boolean }
categories:  map      — { transaction, security, account, system, support, promo }
updatedAt:   number   — epoch ms
```

**Note:** `categories.security` is ALWAYS `true` — security notifications are mandatory and cannot be disabled.

## Required Firestore Indexes

The following composite indexes should be created in the Firebase Console for the `notifications` collection:

1. **Customer notification list** (descending by createdAt):
   - Collection: `notifications`
   - Fields: `recipientUid` (Ascending), `recipientRole` (Ascending), `createdAt` (Descending)

2. **Unread notification count** (descending by createdAt):
   - Collection: `notifications`
   - Fields: `recipientUid` (Ascending), `recipientRole` (Ascending), `isRead` (Ascending), `createdAt` (Descending)

These indexes optimize the most common queries. Without them, Firestore performs collection scans which are slower and consume more reads on large collections.

## Resend Integration

### Configuration

The notification system reuses the existing Resend integration:

- **`RESEND_API_KEY`** (secret) — already configured via `wrangler secret put`
- **`RESEND_FROM_EMAIL`** (var) — currently `onboarding@resend.dev` (Resend free-tier testing sender)

**Important:** The `onboarding@resend.dev` sender can only deliver to the email address associated with your Resend account. For production email delivery to all customers, you must verify a custom sending domain (e.g. `noreply@oceansky.bank`) in the Resend dashboard and update `RESEND_FROM_EMAIL` in `wrangler.toml`.

### Email Delivery Flow

1. A notification event is triggered (e.g. credit succeeds).
2. The engine creates a notification record in Firestore.
3. The engine checks customer preferences (security notifications always bypass preferences).
4. The engine renders the appropriate email template.
5. The email is sent via `sendEmail()` with an idempotency key (`notification:<notificationId>`).
6. The email delivery status is updated on the notification record (`sent` / `failed`).

### Email Templates

| Template | Events |
|---|---|
| `welcomeEmail` | `welcome` |
| `transactionEmail` | `credit_success`, `debit_success`, `transfer_outgoing`, `transfer_incoming`, `transaction_pending`, `transaction_failed`, `transaction_reversed` |
| `securityAlertEmail` | `new_signin`, `security_alert` |
| `accountUpdateEmail` | `profile_update`, `password_change`, `password_reset_request`, `account_activation` |
| `adminAlertEmail` | `admin_new_customer`, `admin_new_account`, `admin_failed_transaction`, `admin_suspicious_activity`, `admin_broadcast` |
| `supportUpdateEmail` | `support_request_created`, `support_agent_reply`, `support_status_changed`, `support_resolved` |

## Notification Event Coverage

### Transaction Events
- ✅ Successful credit (`credit_success`) — integrated in `credit-account.ts`
- ✅ Successful debit (`debit_success`) — integrated in `debit-account.ts`
- ✅ Transfer notifications — engine ready; transfer execution endpoint not yet in Worker
- ✅ Pending/failed/reversed transactions — engine templates ready

### Account Events
- ✅ Welcome notification (`welcome`) — integrated in `create-customer-profile.ts`
- ✅ Account activation — template ready
- ✅ Profile/password changes — template ready; integration point in profile update route (future)

### Security Events
- ✅ New sign-in (`new_signin`) — integrated in `verify-otp.ts` (signin purpose)
- ✅ Security alerts — template ready

### Admin Events
- ✅ Admin broadcast — `POST /api/admin/notifications/broadcast`
- ✅ Admin operational alerts — templates ready; triggered by future admin monitoring rules

### Support Events (Future-Ready)
- ✅ Templates and event types defined for support ticket lifecycle
- Integration with live customer-care system is a separate future phase

## Security Measures

1. **Server-side ownership enforcement** — Every notification query filters by `recipientUid` derived from the verified Firebase token. The frontend never supplies a recipient UID.

2. **Role-based access** — Customer endpoints use `verifyCustomerWithSession` (Firebase token + OTP session grant). Admin endpoints use `verifyAdmin` (admin custom claim).

3. **Mandatory security notifications** — The `categories.security` preference is always `true`. The `updatePreferences` function strips any `security` key from the request and forces it to `true`.

4. **No sensitive data in notifications** — Notification metadata contains only display-safe fields (amounts, references, masked account numbers). No passwords, OTPs, session tokens, or full account numbers are stored or emailed.

5. **Idempotency** — Transaction notifications use `idempotencyKey: "txn:{transactionId}:{eventType}"`. Duplicate events (e.g. from retries) return the existing notification without creating a duplicate or re-sending the email.

6. **Non-fatal notifications** — All notification calls in credit/debit/verify-otp/create-profile routes are wrapped in try/catch. If the notification fails, the transaction still succeeds. Notifications never block or reverse financial operations.

7. **Sign-out cleanup** — `CustomerApp` and `AdminApp` clear the notification store on sign-out, preventing the next user from seeing the previous user's notifications.

## Environment Variables

No NEW environment variables are required. The notification system uses the existing configuration:

| Variable | Type | Source | Purpose |
|---|---|---|---|
| `FIREBASE_PROJECT_ID` | var | `wrangler.toml` | Firestore project ID |
| `FIREBASE_CLIENT_EMAIL` | secret | `wrangler secret put` | Service account email |
| `FIREBASE_PRIVATE_KEY` | secret | `wrangler secret put` | Service account private key |
| `RESEND_API_KEY` | secret | `wrangler secret put` | Resend API key for email delivery |
| `RESEND_FROM_EMAIL` | var | `wrangler.toml` | Sender email address |
| `ALLOWED_ORIGIN` | var | `wrangler.toml` | CORS allowed origins (comma-separated) |
| `NEXT_PUBLIC_WORKER_URL` | env | Vercel | Worker URL for frontend fetch calls |

## Deployment Instructions

### Worker Deployment

```bash
cd worker
npx wrangler deploy
```

### Frontend Deployment

The frontend is deployed via Vercel. Ensure `NEXT_PUBLIC_WORKER_URL` is set in Vercel environment variables:

```
NEXT_PUBLIC_WORKER_URL=https://oceansky-bank-worker.mani223x.workers.dev
```

### Firestore Indexes

Create the composite indexes listed above in the Firebase Console:
1. Go to Firebase Console → Firestore Database → Indexes
2. Add the composite indexes for the `notifications` collection

## Testing Instructions

### Worker Tests

```bash
cd worker
npm test
```

This runs all 165 tests across 8 test files:
- `notifications.test.ts` — 21 tests (notification store, engine, preferences, email templates)
- `otp-session-grant.test.ts` — 37 tests
- `otp-lifecycle.test.ts` — 38 tests
- `contention-retry.test.ts` — 29 tests
- `firestore-operator-translation.test.ts` — 8 tests
- `firestore-path-regression.test.ts` — 14 tests
- `current-document-precondition.test.ts` — 7 tests
- `challenge-store.test.ts` — 11 tests

### TypeScript Checks

```bash
# Frontend
npx tsc --noEmit

# Worker
cd worker && npx tsc --noEmit
```

### ESLint

```bash
npx eslint .
```

## Known Limitations

1. **Resend free-tier sender** — The current sender (`onboarding@resend.dev`) only delivers to the Resend account owner's email. A verified custom domain is required for production delivery to all customers.

2. **No push notifications** — Push notifications are explicitly excluded from this implementation. The architecture supports adding them in a future phase (the preferences model has a `push` channel field).

3. **No real-time updates** — The notification bell badge updates on app mount and page navigation. Firestore real-time listeners are not used to avoid excessive read quotas. A polling interval or Firestore `onSnapshot` listener could be added in a future phase.

4. **Admin broadcast queries customer profiles** — The broadcast endpoint queries `bank/data/customers` to find recipients. For large customer bases, this should be optimized with a more targeted query or a customer index.

5. **Transfer notifications** — The Worker does not yet have a transfer execution endpoint (transfers are mock-only on the frontend). The notification engine is ready to handle transfer events when the endpoint is built.

6. **Email delivery tracking** — Email delivery status is tracked as `sent` (Resend accepted) or `failed` (Resend rejected). Resend webhook integration for confirmed delivery is not implemented. The status "sent" means the email was accepted by Resend, not that it was delivered to the inbox.

7. **Notification preferences page** — The existing customer Preferences page (`src/components/customer/profile/Preferences.tsx`) uses the mock service. It should be updated to call `services.notification.getPreferences()` and `services.notification.updatePreferences()` for real Worker-backed preferences.

## Dashboard Loading Issue

The existing customer dashboard has a pre unresolved loading issue where `services.notification.listByUser(user.id)` may fail when the Worker is not configured (mock fallback) or when the session grant is missing. This notification implementation does not change that behavior — the notification bootstrap in `CustomerApp` is non-blocking (fire-and-forget `.then()`).
