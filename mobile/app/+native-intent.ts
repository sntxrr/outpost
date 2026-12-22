/**
 * Expo Router native deep-link intent interceptor.
 *
 * Redirects OAuth callbacks (`/oauth/callback`) and OS external intents owned by
 * Outpost's unified external-intent coordinator (`com.tumbleweedlabs.outpost(.dev)://open?...`,
 * `mailto:`, `webcal://`, `webcals://`, `file://`, `content://`) safely to `'/'`
 * so Expo Router never flashes an "Unmatched Route" error screen exposing raw query
 * parameters while `Linking` delivers the URL to `ExternalIntentCoordinator`.
 */
import {
  isExternalIntentPath,
  isOAuthCallbackUrl,
} from '../src/navigation/external-intent-coordinator';

export function isOAuthCallbackPath(rawPath: string): boolean {
  return isOAuthCallbackUrl(rawPath);
}

export { isExternalIntentPath };

export function redirectSystemPath({
  path,
  initial,
}: {
  readonly path: string;
  readonly initial?: boolean;
}): string | null {
  try {
    if (isOAuthCallbackPath(path)) {
      return '/';
    }
    if (isExternalIntentPath(path)) {
      // On warm resume (`initial === false`), suppress Expo Router's own navigation
      // by returning `null` so `ExternalIntentCoordinator` owns the route transition
      // without being clobbered by `/` -> `/(tabs)/email`. On cold launch (`initial !== false`),
      // route Expo Router safely to `/` while the coordinator drains `getInitialURL()`.
      return initial === false ? null : '/';
    }
  } catch {
    // Never throw from redirectSystemPath — Expo Router crashes if this rejects.
  }
  return path;
}
