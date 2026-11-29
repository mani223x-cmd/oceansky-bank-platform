// ============================================================================
// OceanSky Bank — Firebase Client SDK Initialization (CP-16 Phase 1)
// ----------------------------------------------------------------------------
// Initializes the Firebase client SDK using environment variables.
// The config is public (NEXT_PUBLIC_ prefix) — security is enforced by
// Firestore security rules and the Cloudflare Worker's token verification,
// NOT by config secrecy.
// ============================================================================

import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import { getAuth, type Auth } from "firebase/auth";

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

// Initialize only once (avoid duplicate app in HMR / SSR).
const app: FirebaseApp = getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];

export const auth: Auth = getAuth(app);
export default app;
