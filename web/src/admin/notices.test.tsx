import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HTTPSProxyDiagnosticNotice, type HTTPSProxyDiagnostic } from './notices';

const baseDiagnostic: HTTPSProxyDiagnostic = {
  status: 'ok',
  warning: false,
  enforcement: 'warn',
  public_url: 'https://outpost.example',
  direct_tls: false,
  trusted_proxies_count: 1,
  untrusted_proxy_detected: false,
  request_secure: true,
};

describe('HTTPSProxyDiagnosticNotice', () => {
  it('renders nothing when diagnostic is absent or warning is false', () => {
    expect(renderToStaticMarkup(<HTTPSProxyDiagnosticNotice diagnostic={null} />)).toBe('');
    expect(renderToStaticMarkup(<HTTPSProxyDiagnosticNotice diagnostic={baseDiagnostic} />)).toBe('');
  });

  it('renders untrusted_proxy warning with OUTPOST_TRUSTED_PROXIES fix', () => {
    const html = renderToStaticMarkup(
      <HTTPSProxyDiagnosticNotice
        diagnostic={{
          ...baseDiagnostic,
          status: 'untrusted_proxy',
          warning: true,
          trusted_proxies_count: 0,
          untrusted_proxy_detected: true,
          request_secure: false,
          message: 'This request arrived through a reverse proxy that is not listed in OUTPOST_TRUSTED_PROXIES, so Outpost sees plain HTTP.',
          fix: 'Set OUTPOST_TRUSTED_PROXIES to your reverse proxy IP or CIDR (and forward X-Forwarded-Proto: https).',
        }}
      />,
    );
    expect(html).toContain('data-testid="admin-https-proxy-warning"');
    expect(html).toContain('data-status="untrusted_proxy"');
    expect(html).toContain('Reverse proxy is not trusted');
    expect(html).toContain('<code>OUTPOST_TRUSTED_PROXIES</code>');
    expect(html).toContain('<code>X-Forwarded-Proto: https</code>');
    expect(html).toContain('https://outpost.example');
  });

  it('renders insecure_http warning with OUTPOST_PUBLIC_URL fix and enforcement mode', () => {
    const html = renderToStaticMarkup(
      <HTTPSProxyDiagnosticNotice
        diagnostic={{
          ...baseDiagnostic,
          status: 'insecure_http',
          warning: true,
          enforcement: 'enforce',
          public_url: 'http://outpost.example',
          request_secure: false,
          message: 'OUTPOST_PUBLIC_URL uses plain http:// on a non-loopback host.',
          fix: 'Set OUTPOST_PUBLIC_URL to an https:// address.',
        }}
      />,
    );
    expect(html).toContain('data-status="insecure_http"');
    expect(html).toContain('Plain HTTP public address');
    expect(html).toContain('<code>OUTPOST_PUBLIC_URL</code>');
    expect(html).toContain('Enforcement: Enforce');
  });
});
