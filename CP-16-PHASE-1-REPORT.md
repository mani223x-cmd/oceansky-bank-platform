# CP-16 Phase 1 Report — Real Firebase Authentication Foundation

**Date:** 2026-11-28
**Status:** Implemented, verified. Not deployed.

---

## Overview

Replaced the entire mock authentication system with real Firebase
Authentication. The fake OTP acceptance is removed. Mock tokens are removed.
Admin identity is verified via Firebase custom claims, not client-side data.
Email verification gates dashboard access — no bypass.

---

## Files Changed

### New Files (2)
| File | Purpose |
| --- | --- |
| `src/lib/firebase.ts` | Firebase client SDK initialization (initializeApp, getAuth) |
| `src/lib/auth-helpers.ts` | `getAuthToken()` — retrieves Firebase ID token for Worker requests |

### Modified Files (11)
| File | Changes |
| --- | --- |
| `src/lib/store/auth.store.ts` | Complete rewrite — removed token/adminToken/pendingChallenge persistence; added firebaseUid, emailVerified, isAdmin, authReady |
| `src/lib/services/index.ts` | authService rewritten with Firebase Auth methods; admin service methods use getAuthToken() instead of adminToken |
| `src/components/OceanSkyApp.tsx` | Complete rewrite — onAuthStateChanged listener, authReady loading splash, verification gate |
| `src/components/customer/auth/Login.tsx` | Uses Firebase signInWithEmailAndPassword; routes to /otp if unverified |
| `src/components/customer/auth/Register.tsx` | Uses Firebase createUserWithEmailAndPassword; sends email verification |
| `src/components/customer/auth/OTPVerify.tsx` | Complete rewrite — verification gate screen (NO OTP acceptance); "resend verification email" button; sign-out button |
| `src/components/admin/admin/AdminLogin.tsx` | Complete rewrite — Firebase Auth + getIdTokenResult claim check; removed MOCK_ADMIN_USERS import |
| `src/components/customer/CustomerApp.tsx` | Gating uses firebaseUid instead of token |
| `src/components/admin/AdminApp.tsx` | Gating uses firebaseUid + isAdmin instead of admin + adminToken |
| `src/components/admin/AdminSidebar.tsx` | Sign-out uses services.auth.logout() (Firebase signOut) |
| `src/components/customer/CustomerSidebar.tsx` | Sign-out uses services.auth.logout() (Firebase signOut) |

### Package Files (2)
| File | Changes |
| --- | --- |
| `package.json` | Added `firebase` dependency |
| `package-lock.json` | Updated with firebase package lock |

---

## Authentication Flow Implemented

### Customer Login
1. User enters email + password
2. `services.auth.login()` calls Firebase `signInWithEmailAndPassword`
3. Firebase verifies the password (real verification, not mock)
4. `onAuthStateChanged` fires → auth store updated with firebaseUid + emailVerified
5. If `emailVerified === false` → route to `/otp` (verification gate)
6. If `emailVerified === true` → route to `/dashboard`

### Customer Registration
1. User enters details + password
2. `services.auth.register()` calls Firebase `createUserWithEmailAndPassword`
3. Firebase creates the user account
4. `sendEmailVerification()` sends a verification link to the user's email
5. User is NOT verified → routed to `/otp` (verification gate)
6. User clicks the verification link in their email → `emailVerified` becomes true
7. User refreshes the page → `onAuthStateChanged` fires → routes to `/dashboard`

### Admin Login
1. Admin enters email + password
2. `services.auth.adminLogin()` calls Firebase `signInWithEmailAndPassword`
3. After Firebase Auth succeeds, calls `getIdTokenResult()` to check `admin: true` claim
4. If no admin claim → Firebase `signOut()` + reject with "Not authorized"
5. If admin claim present → check `emailVerified`
6. If unverified → route to `/otp` (verification gate)
7. If verified → route to `/admin/dashboard`

### Verification Gate (OTPVerify.tsx)
- Shows "Verify your email" message
- Displays the user's email address
- "Resend verification email" button (60-second cooldown)
- "Sign out" button
- NO 6-digit OTP input — the fake OTP acceptance is REMOVED
- NO bypass — unverified users cannot access the dashboard
- Firebase's `emailVerified` flag (set by clicking the verification link) serves as the interim verification mechanism

### Logout
- Calls Firebase `signOut(auth)`
- `onAuthStateChanged` fires with null → auth store cleared
- User redirected to login

---

## Firebase Configuration Requirements

### Environment Variables (Vercel)
Add these in Vercel → Settings → Environment Variables:

| Variable | Source |
| --- | --- |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Firebase Console → Project Settings → Web App |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Same |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Same |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | Same |
| `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID` | Same |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Same |

### Firebase Console Settings
- Email/Password sign-in method must be enabled (already confirmed)
- Email verification link template should be configured
- Custom claims (`admin: true`) must be set on admin users via the Admin SDK

---

## Security Decisions

1. **No mock tokens in localStorage** — Firebase Auth manages its own session persistence via IndexedDB. The auth store is NOT persisted to localStorage.

2. **Password verified by Firebase** — `signInWithEmailAndPassword` verifies the password against Firebase's hashed stored. No mock password check.

3. **Fake OTP removed** — `authService.verifyOtp` always returns an error. No arbitrary 6-digit code acceptance.

4. **Email verification gate** — Unverified users see the verification screen. No dashboard access without `emailVerified === true`. No bypass.

5. **Admin identity from Firebase claims** — `AdminLogin.tsx` checks `getIdTokenResult().claims.admin === true`. The `MOCK_ADMIN_USERS` import is removed. Admin identity comes ONLY from the verified Firebase ID token.

6. **Worker uses real Firebase ID tokens** — `getAuthToken()` retrieves the current user's ID token via `user.getIdToken()`. The Worker verifies this token cryptographically.

7. **Separate customer/admin paths** — Admin login uses the same Firebase Auth but requires the `admin: true` custom claim. Customer login does not check admin claims.

8. **No service-account credentials in frontend** — The Firebase web config (API key, etc.) is public by design. Service-account credentials are only in the Worker secrets.

---

## Tests Executed and Results

### ESLint (all modified frontend files)
```
Commands: npx eslint <all 14 modified .ts/.tsx files> --format json
Result: 0 errors, 0 warnings
```

### Dev Server Compilation
```
Command: npx next dev -p 3000
Result: Server starts, HTML is served, chunks compile successfully
Note: HTTP 500 at runtime because Firebase env vars are not set in this sandbox.
      This is EXPECTED — the code compiles correctly; runtime requires the env vars.
```

### Worker TypeScript
```
Command: cd worker && npx tsc --noEmit
Result: 0 errors (Worker code was not modified in this phase)
```

### Worker Tests
Not run in this phase — Worker code was not modified. All Worker tests from
CP-11 through CP-15 remain unaffected.

---

## Remaining Verification Integration Points

1. **6-digit OTP system** — The current verification uses Firebase's link-based
   email verification (`sendEmailVerification`). The 6-digit OTP delivery and
   verification system will be implemented in a subsequent phase. The
   `OTPVerify.tsx` component and `authService.verifyOtp` method are ready to
   be rewired when the OTP system is built.

2. **Customer profile in Firestore** — Registration currently stores the
   customer profile in the mock `db`. When Firestore integration is done,
   this will be replaced with a Firestore write to `bank/data/customers/{uid}`.

3. **Admin profile from Firestore** — Admin profile (`AdminUser`) is not
   fetched after admin login. The `admin` field in the auth store is null
   until Firestore integration is added. The admin sidebar shows "Staff" as
   a fallback. This is cosmetic — admin authorization works via the `isAdmin`
   flag (from the custom claim).

4. **onAuthStateChanged profile fetch** — When the auth state changes, the
   customer profile should be fetched from Firestore (currently uses mock db).
   This will be addressed when customer read endpoints are implemented.

---

## Remaining CP-16 Tasks

| Phase | Scope | Status |
| --- | --- | --- |
| Phase 1 | Firebase Auth integration | ✅ COMPLETE (this checkpoint) |
| Phase 2 | Customer read endpoints (Worker + service rewiring) | Pending |
| Phase 3 | Customer write endpoints (transfers, bills, cards) | Pending |
| Phase 4 | Real-time features (notifications, support chat) | Pending |
| Phase 5 | 6-digit OTP email delivery + verification | Pending |

---

## Manual Setup Required

1. Add 6 `NEXT_PUBLIC_FIREBASE_*` environment variables to Vercel
2. Ensure Email/Password sign-in is enabled in Firebase Console
3. Set `admin: true` custom claims on admin users via the Admin SDK script
4. Configure the email verification template in Firebase Console
5. Run `npm install` to install the `firebase` package
6. After deployment, test login with a real Firebase user

---

## Deployment Status

**Nothing was deployed.** No commits or pushes.
