# CP-16 Auth UX — Final Correction Report

**Date:** 2026-11-29
**Status:** Complete, verified. Not deployed.

---

## Corrections Applied

### 1. ResetPassword.tsx — Fixed
- **try/catch/finally**: `setLoading(false)` moved into `finally` block so loading state always recovers, even if the catch handler itself throws.
- **Variable shadowing**: Renamed the catch-block error code variable from `code` to `errCode` to avoid shadowing the outer `oobCode` capture variable.
- **Cancelled guard**: Added `cancelled` flag in the mount `useEffect` to prevent setState after unmount.
- **Simplified error states**: Consolidated "already-used" into "error-invalid" (same recovery path, clearer UX — one less state to manage).
- **ErrorState sub-component**: Removed the standalone "Back to sign in" button (the `go` reference was causing a scope issue). The ErrorState component is now self-contained with only the action button.

### 2. VerifyEmail.tsx — Fixed
- **Removed unused imports**: Removed `onAuthStateChanged` (handled by OceanSkyApp), removed unused `firebaseUid` from auth store.
- **Race condition fix**: Added a "syncing" step between `applyActionCode` success and the "success" screen. When the user is signed in, the component calls `auth.currentUser.reload()` + `getIdToken(true)`, then waits for the auth store's `emailVerified` flag to become `true` before showing the "Go to dashboard" button.
- **Derived state pattern**: The `effectiveStep` is computed from `step` + `emailVerified` (not set synchronously in an effect), satisfying the `react-hooks/set-state-in-effect` lint rule. When `emailVerified` becomes true in the auth store, the "syncing" screen transitions to "success" automatically.
- **Simplified error states**: Consolidated "already-used" into "error-invalid".

### 3. OceanSkyApp.tsx — Fixed
- **Action code detection moved to lazy state initialization**: `getActionCodeFromUrl()` is now called in the `useState` initializer (not in a `useEffect`), avoiding the `react-hooks/set-state-in-effect` lint error.
- **Prevents premature unmounting**: The action code is stored in state once, so child components (ResetPassword, VerifyEmail) are not unmounted when OceanSkyApp re-renders after `cleanActionCodeFromUrl()` removes the params from the URL.
- **Default hash route**: Only sets `#/login` if there's no action code in the URL (prevents overwriting the query params on mount).

### 4. services/index.ts — Fixed
- **Clean URL for ActionCodeSettings**: Both `forgotPassword` and `sendVerificationEmail` now use `window.location.origin` (which excludes hash fragments) instead of `window.location.href` as the fallback when `NEXT_PUBLIC_APP_URL` is not set.
- **SSR-safe fallback**: Added `typeof window !== "undefined"` check with a hardcoded fallback.

### 5. firebase-action-helpers.ts — No changes needed
The helper module was already correct. URL parsing, code cleaning, and Firebase SDK wrappers are all properly implemented.

### 6. OTPVerify.tsx — No further changes
The messaging update from the previous checkpoint is correct.

---

## Files Changed

| File | Changes |
| --- | --- |
| `src/components/OceanSkyApp.tsx` | Action code detection via lazy useState; prevents child unmounting |
| `src/components/customer/auth/ResetPassword.tsx` | try/catch/finally; variable shadowing fix; cancelled guard; simplified error states |
| `src/components/customer/auth/VerifyEmail.tsx` | Removed unused imports; race condition fix with "syncing" step; derived state pattern |
| `src/lib/services/index.ts` | Clean URL for ActionCodeSettings (origin, not href); SSR-safe fallback |
| `src/lib/firebase-action-helpers.ts` | No changes (already correct) |
| `src/components/customer/auth/OTPVerify.tsx` | No changes (already correct) |

---

## Verification Results

```
npx tsc --noEmit: EXIT CODE 0 (0 errors)
npx eslint (6 files): 0 errors, 0 warnings
```

---

## Firebase Console Configuration Required

1. **Authorized domains** — Firebase Console → Authentication → Settings → Authorized domains. Ensure the Vercel production domain is listed. Required for `handleCodeInApp: true`.

2. **Password reset email template** — Firebase Console → Authentication → Templates → Password reset:
   - Sender name: "OceanSky Bank"
   - Subject: "Reset your OceanSky Bank password"

3. **Email verification template** — Firebase Console → Authentication → Templates → Email verification:
   - Sender name: "OceanSky Bank"
   - Subject: "Verify your OceanSky Bank account"

4. **NEXT_PUBLIC_APP_URL env var** — Set in Vercel to the production URL (e.g., `https://oceansky.vercel.app`).

---

## Limitations Requiring Real Firebase Email Testing

1. **handleCodeInApp behavior**: The `handleCodeInApp: true` setting instructs Firebase to construct the email link with the app's URL as the continueUrl. When the user clicks the link, the browser navigates to the app URL with `?mode=resetPassword&oobCode=xxx` query params. This works when:
   - The app URL is authorized in Firebase Console
   - The app is deployed and accessible at that URL
   - The browser opens the link (not a Firebase-hosted redirect)

   Real email testing is required to confirm the link format and behavior.

2. **Email template appearance**: The email body is controlled by Firebase Console templates, not by code. The templates support basic HTML/CSS but cannot match the full OceanSky web design system.

3. **Token refresh timing**: After `applyActionCode` succeeds, the `user.reload()` + `getIdToken(true)` call triggers `onAuthStateChanged` asynchronously. The "syncing" state in VerifyEmail.tsx waits for this, but in rare cases the token refresh may take a few seconds. If it times out, the user sees the success screen with a "Sign in" button instead of "Go to dashboard" (graceful degradation).

---

## Deployment Status

**Nothing was deployed.** No commits or pushes.
