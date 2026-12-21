/**
 * Expo Router native deep-link intent interceptor.
 *
 * When system-browser OAuth (`expo-web-browser` / Android Custom Tabs) finishes
 * and redirects to `com.tumbleweedlabs.outpost(.dev):/oauth/callback?code=...&state=...`,
 * Android delivers the same deep-link Intent to both `expo-web-browser` and Expo Router.
 * Intercepting `/oauth/callback` here redirects Expo Router safely to `'/'` so it never
 * flashes an "Unmatched Route" error page exposing raw `?code=...&state=...` parameters.
 */

const OAUTH_CALLBACK_PATH = '/oauth/callback';

function normalizePath(raw: string): string {
  const withoutHash = raw.split('#', 1)[0] ?? '';
  const withoutQuery = withoutHash.split('?', 1)[0] ?? '';
  const collapsed = withoutQuery.replace(/^\/+/, '/').replace(/\/+$/, '');
  return (collapsed.startsWith('/') ? collapsed : `/${collapsed}`).toLowerCase();
}

export function isOAuthCallbackPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return false;
  }

  // Handle full custom-scheme URLs like:
  // - com.tumbleweedlabs.outpost.dev:///oauth/callback?code=...&state=...
  // - com.tumbleweedlabs.outpost.dev:/oauth/callback?code=...
  // - com.tumbleweedlabs.outpost.dev://oauth/callback?code=...
  // - com.tumbleweedlabs.outpost:///oauth/callback?code=...
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const combined = parsed.host
        ? `/${parsed.host}${parsed.pathname}`
        : parsed.pathname;
      return normalizePath(combined) === OAUTH_CALLBACK_PATH;
    } catch {
      const afterScheme = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/*/, '/');
      return normalizePath(afterScheme) === OAUTH_CALLBACK_PATH;
    }
  }

  return normalizePath(trimmed) === OAUTH_CALLBACK_PATH;
}

export function redirectSystemPath({
  path,
}: {
  readonly path: string;
  readonly initial?: boolean;
}): string {
  try {
    if (isOAuthCallbackPath(path)) {
      return '/';
    }
  } catch {
    // Never throw from redirectSystemPath — Expo Router crashes if this rejects.
  }
  return path;
}
