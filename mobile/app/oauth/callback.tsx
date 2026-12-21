import { router } from 'expo-router';
import { useEffect } from 'react';

/**
 * Defense-in-depth fallback route for OAuth browser redirects (`/oauth/callback`).
 * `+native-intent.ts` intercepts these redirects before Expo Router resolves a route,
 * and if any deep link still reaches `/oauth/callback`, this route renders nothing
 * and immediately replaces back to `'/'`.
 */
export default function OAuthCallbackRedirect() {
  useEffect(() => {
    router.replace('/');
  }, []);

  return null;
}
