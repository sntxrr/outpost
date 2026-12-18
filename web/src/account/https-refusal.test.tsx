import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildHTTPSRedirectURL, HTTPSRefusalScreen, normalizeHTTPSBaseURL } from './https-refusal';

describe('HTTPS refusal URL helpers', () => {
  it('normalizes valid https:// base URLs and rejects unsafe schemes or credentials', () => {
    expect(normalizeHTTPSBaseURL('https://outpost.example/')).toBe('https://outpost.example');
    expect(normalizeHTTPSBaseURL('https://127.0.0.1:8443/app///')).toBe('https://127.0.0.1:8443/app');
    expect(normalizeHTTPSBaseURL('http://outpost.example')).toBeNull();
    expect(normalizeHTTPSBaseURL('javascript:alert(1)')).toBeNull();
    expect(normalizeHTTPSBaseURL('https://user:pass@outpost.example')).toBeNull();
    expect(normalizeHTTPSBaseURL('')).toBeNull();
    expect(normalizeHTTPSBaseURL(undefined)).toBeNull();
  });

  it('preserves safe path, query, and hash while blocking open redirects', () => {
    expect(
      buildHTTPSRedirectURL('https://outpost.example', { pathname: '/login', search: '?next=%2Fmail' }),
    ).toBe('https://outpost.example/login?next=%2Fmail');

    expect(
      buildHTTPSRedirectURL('https://outpost.example/', { pathname: '/s/AbCdEf123456' }),
    ).toBe('https://outpost.example/s/AbCdEf123456');

    expect(
      buildHTTPSRedirectURL('https://outpost.example', { pathname: '/invite', hash: '#token=secret123' }),
    ).toBe('https://outpost.example/invite#token=secret123');

    // Subpath base URLs are prefixed once and never doubled.
    expect(
      buildHTTPSRedirectURL('https://outpost.example/sub/', { pathname: '/login' }),
    ).toBe('https://outpost.example/sub/login');
    expect(
      buildHTTPSRedirectURL('https://outpost.example/sub', { pathname: '/sub/login' }),
    ).toBe('https://outpost.example/sub/login');
    expect(
      buildHTTPSRedirectURL('https://outpost.example/sub', { pathname: '/sub', search: '?a=1' }),
    ).toBe('https://outpost.example/sub?a=1');

    // Open-redirect and control-character attempts fall back safely to canonical origin root.
    expect(
      buildHTTPSRedirectURL('https://outpost.example', { pathname: '//evil.test/phish' }),
    ).toBe('https://outpost.example/');
    expect(
      buildHTTPSRedirectURL('https://outpost.example', { pathname: '/%2f%2fevil.test/phish' }),
    ).toBe('https://outpost.example/');
    expect(
      buildHTTPSRedirectURL('https://outpost.example', { pathname: '/\\evil.test' }),
    ).toBe('https://outpost.example/');

    // Non-HTTPS or invalid base URLs produce null.
    expect(buildHTTPSRedirectURL('http://outpost.example', { pathname: '/login' })).toBeNull();
    expect(buildHTTPSRedirectURL(undefined, { pathname: '/login' })).toBeNull();
  });
});

describe('HTTPSRefusalScreen', () => {
  it('renders https_required with safe https_url CTA, no form/password input, and no secret token echo', () => {
    const html = renderToStaticMarkup(
      <HTTPSRefusalScreen
        reason="https_required"
        httpsURL="https://outpost.example"
        currentLocation={{ pathname: '/invite', hash: '#token=super-secret-token' }}
      />,
    );
    expect(html).toContain('data-testid="https-refusal"');
    expect(html).toContain('data-reason="https_required"');
    expect(html).toContain('href="https://outpost.example/invite#token=super-secret-token"');
    expect(html.toLowerCase()).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain('https://outpost.example</code>');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
  });

  it('renders share context copy for https_required without echoing share token in address callout', () => {
    const html = renderToStaticMarkup(
      <HTTPSRefusalScreen
        reason="https_required"
        httpsURL="https://outpost.example"
        context="share"
        currentLocation={{ pathname: '/s/ShareTok12345678901234' }}
      />,
    );
    expect(html).toContain('This Share Link requires HTTPS');
    expect(html).toContain('href="https://outpost.example/s/ShareTok12345678901234"');
    expect(html).toContain('https://outpost.example</code>');
    expect(html).not.toContain('<input');
  });

  it('renders untrusted_proxy naming OUTPOST_TRUSTED_PROXIES with no https:// link loop', () => {
    const html = renderToStaticMarkup(
      <HTTPSRefusalScreen reason="untrusted_proxy" httpsURL="https://outpost.example" />,
    );
    expect(html).toContain('data-reason="untrusted_proxy"');
    expect(html).toContain('OUTPOST_TRUSTED_PROXIES');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
  });

  it('renders public_url_not_https naming OUTPOST_PUBLIC_URL with no https:// link or password input', () => {
    const html = renderToStaticMarkup(
      <HTTPSRefusalScreen reason="public_url_not_https" />,
    );
    expect(html).toContain('data-reason="public_url_not_https"');
    expect(html).toContain('OUTPOST_PUBLIC_URL');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
  });
});
