import { Lock, ShieldAlert } from 'lucide-react';
import type { components } from '../api/schema';
import { validateNext } from '../routing/next';
import { Standalone } from './standalone';
import './https-refusal.css';

export type SignInRefusedReason = NonNullable<components['schemas']['MetaResponseBody']['sign_in_refused_reason']>;

export type RefusalContext = 'account' | 'share';

/**
 * Validates the server-advertised canonical https_url and returns its normalized
 * origin + optional base path (without trailing slash), or null if invalid.
 */
export function normalizeHTTPSBaseURL(httpsURL?: string): string | null {
  if (!httpsURL) return null;
  const trimmed = httpsURL.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return null;
    }
    const basePath = parsed.pathname.replace(/\/+$/u, '');
    return parsed.origin + basePath;
  } catch {
    return null;
  }
}

/**
 * Builds a safe same-origin https:// destination from the server's canonical
 * https_url and the current location, preserving path, query, and hash without
 * allowing open redirects or protocol smuggling.
 */
export function buildHTTPSRedirectURL(
  httpsURL: string | undefined,
  currentLocation: { pathname: string; search?: string; hash?: string },
): string | null {
  const canonicalBase = normalizeHTTPSBaseURL(httpsURL);
  if (!canonicalBase) return null;
  try {
    const base = new URL(canonicalBase);
    const basePath = base.pathname.replace(/\/+$/u, '');
    const rawRelative = currentLocation.pathname + (currentLocation.search ?? '') + (currentLocation.hash ?? '');
    const safeRelative = validateNext(rawRelative);

    let combined = safeRelative;
    if (basePath) {
      const alreadyPrefixed = safeRelative === basePath
        || safeRelative.startsWith(basePath + '/')
        || safeRelative.startsWith(basePath + '?')
        || safeRelative.startsWith(basePath + '#');
      if (safeRelative === '/') {
        combined = basePath + '/';
      } else if (!alreadyPrefixed) {
        combined = basePath + safeRelative;
      }
    }

    const target = new URL(combined, base.origin);
    if (target.protocol !== 'https:' || target.origin !== base.origin || target.username || target.password) {
      return canonicalBase + '/';
    }
    return target.href;
  } catch {
    return canonicalBase;
  }
}

export function HTTPSRefusalScreen({
  reason,
  httpsURL,
  context = 'account',
  currentLocation,
}: {
  reason: SignInRefusedReason;
  httpsURL?: string;
  context?: RefusalContext;
  currentLocation?: { pathname: string; search?: string; hash?: string };
}) {
  const isShare = context === 'share';

  if (reason === 'https_required') {
    const canonicalBase = normalizeHTTPSBaseURL(httpsURL);
    const loc = currentLocation ?? (typeof window !== 'undefined'
      ? { pathname: window.location.pathname, search: window.location.search, hash: window.location.hash }
      : { pathname: '/' });
    const redirectURL = buildHTTPSRedirectURL(httpsURL, loc);
    const title = isShare ? 'This Share Link requires HTTPS' : 'HTTPS is required to sign in';
    return (
      <Standalone title={title}>
        <div className="https-refusal" data-testid="https-refusal" data-reason="https_required">
          <span className="https-refusal-badge" data-tone="info">
            <Lock size={14} aria-hidden="true" />
            <span>Encrypted connection required</span>
          </span>
          <p className="https-refusal-summary">
            {isShare
              ? 'Shared files and links on this Outpost Instance only open over an encrypted HTTPS connection.'
              : 'This Outpost Instance only accepts sign-in over an encrypted HTTPS connection, so your password and session never cross the network in plain text.'}
          </p>
          {redirectURL ? (
            <>
              <a
                className="primary-button https-refusal-cta"
                href={redirectURL}
                referrerPolicy="no-referrer"
                data-testid="https-refusal-cta"
              >
                <Lock size={16} aria-hidden="true" />
                <span>{isShare ? 'Open link over HTTPS' : 'Continue over HTTPS'}</span>
              </a>
              {canonicalBase && (
                <div className="https-refusal-callout" data-testid="https-refusal-url">
                  <span className="https-refusal-callout-label">HTTPS address</span>
                  <code className="https-refusal-code">{canonicalBase}</code>
                </div>
              )}
            </>
          ) : (
            <div className="https-refusal-callout">
              <span className="https-refusal-callout-label">How to continue</span>
              <p>
                Open this Outpost Instance using its <code>https://</code> address instead.
              </p>
            </div>
          )}
        </div>
      </Standalone>
    );
  }

  if (reason === 'untrusted_proxy') {
    return (
      <Standalone title="Reverse proxy is not trusted">
        <div className="https-refusal" data-testid="https-refusal" data-reason="untrusted_proxy">
          <span className="https-refusal-badge">
            <ShieldAlert size={14} aria-hidden="true" />
            <span>Proxy configuration required</span>
          </span>
          <p className="https-refusal-summary">
            {isShare
              ? 'This Share Link cannot open because Outpost is seeing plain HTTP through a reverse proxy that is not in the trusted proxy list.'
              : 'Outpost is seeing plain HTTP for this request because it arrived through a reverse proxy that is not in the trusted proxy list.'}
          </p>
          <div className="https-refusal-callout" data-testid="https-refusal-fix">
            <span className="https-refusal-callout-label">How an Admin fixes this</span>
            <p>
              Add your reverse proxy&rsquo;s IP address or CIDR range to <code>OUTPOST_TRUSTED_PROXIES</code> (and
              forward <code>X-Forwarded-Proto: https</code>), then restart Outpost.
            </p>
          </div>
        </div>
      </Standalone>
    );
  }

  return (
    <Standalone title="HTTPS is not configured yet">
      <div className="https-refusal" data-testid="https-refusal" data-reason="public_url_not_https">
        <span className="https-refusal-badge">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>HTTPS configuration required</span>
        </span>
        <p className="https-refusal-summary">
          {isShare
            ? 'This Share Link cannot open because this Outpost Instance is configured with a plain http:// public address while HTTPS enforcement is turned on.'
            : 'This Outpost Instance is configured with a plain http:// public address while HTTPS enforcement is turned on, so sign-in is disabled until HTTPS is configured.'}
        </p>
        <div className="https-refusal-callout" data-testid="https-refusal-fix">
          <span className="https-refusal-callout-label">How an Admin fixes this</span>
          <p>
            Set <code>OUTPOST_PUBLIC_URL</code> to an <code>https://</code> address (behind a TLS reverse proxy with{' '}
            <code>OUTPOST_TRUSTED_PROXIES</code>, or using direct TLS), then restart Outpost.
          </p>
        </div>
      </div>
    </Standalone>
  );
}
