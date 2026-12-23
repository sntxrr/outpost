import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createDiskFullGuard,
  getCachedMailSafeHtml,
  openCacheDatabase,
  upsertCachedMailMessages,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import {
  ALLOWED_LINK_SCHEMES,
  MAX_INLINE_IMAGE_BUDGET_BYTES,
  classifyLinkUrl,
  containsRemoteImageProxyUrl,
  createMailHtmlOfflineCache,
  createMailHtmlSecurityPolicy,
  evaluateFirewallRequest,
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  sniffRasterImageMime,
  type MailHtmlCacheStorage,
  type MailMessageHtmlResource,
} from './html-pipeline';

describe('mail html-pipeline: link scheme allowlist', () => {
  it('allows https, http, mailto, and tel links and classifies their actions', () => {
    expect(ALLOWED_LINK_SCHEMES).toEqual(['https', 'http', 'mailto', 'tel']);

    expect(classifyLinkUrl('https://outpost.example/path?a=1#top')).toEqual({
      allowed: true,
      scheme: 'https',
      href: 'https://outpost.example/path?a=1#top',
      action: 'browser',
    });

    expect(classifyLinkUrl('  HTTP://example.com/news  ')).toEqual({
      allowed: true,
      scheme: 'http',
      href: 'http://example.com/news',
      action: 'browser',
    });

    expect(classifyLinkUrl('mailto:alice@example.com?subject=Hi')).toEqual({
      allowed: true,
      scheme: 'mailto',
      href: 'mailto:alice@example.com?subject=Hi',
      action: 'composer',
    });

    expect(classifyLinkUrl('tel:+1-555-0100')).toEqual({
      allowed: true,
      scheme: 'tel',
      href: 'tel:+1-555-0100',
      action: 'dialer',
    });
  });

  it('rejects javascript, file, data, fragments, credentials-in-url, and unknown schemes', () => {
    const blocked = [
      '',
      '   ',
      '#section-1',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'blob:https://example.com/uuid',
      'intent://scan/#Intent;end',
      'com.tumbleweedlabs.outpost://open?path=/mail',
      'https://user:pass@example.com/secret',
      'http://',
      'mailto:',
      'tel:',
    ];

    for (const raw of blocked) {
      expect(classifyLinkUrl(raw).allowed).toBe(false);
    }
  });
});

describe('mail html-pipeline: CSP & native firewall policy', () => {
  const defaultCsp =
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; " +
    "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
    "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

  const proxyCsp =
    "default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'; font-src 'none'; " +
    "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
    "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

  const directCsp =
    "default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src 'none'; " +
    "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
    "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

  it('builds a strict blocked firewall policy when remote images are blocked', () => {
    const policy = createMailHtmlSecurityPolicy({
      serverCsp: defaultCsp,
      remoteImagesLoaded: false,
      instanceUrl: 'https://mail.outpost.test/',
    });

    expect(policy.mode).toBe('blocked');
    expect(policy.allowedProxyPrefix).toBeNull();
    expect(policy.allowDirectImages).toBe(false);
    expect(policy.allowedLinkSchemes).toEqual(['https', 'http', 'mailto', 'tel']);

    expect(
      evaluateFirewallRequest(policy, {
        url: 'https://mail.outpost.test/api/v1/mail/remote-image?sig=1',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateFirewallRequest(policy, {
        url: 'https://cdn.example.com/pixel.png',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateFirewallRequest(policy, {
        url: 'about:blank',
        method: 'GET',
        resourceType: 'document',
        isMainFrame: true,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateFirewallRequest(policy, {
        url: 'data:image/png;base64,iVBORw0KGgo=',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateFirewallRequest(policy, {
        url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);
  });

  it('rewrites proxy-ON URLs, narrows meta CSP to instance origin, and restricts firewall to GET /api/v1/mail/remote-image?*', () => {
    const doc: MailMessageHtmlResource = {
      id: 'msg_1',
      html:
        `<!DOCTYPE html><html><head><meta charset="utf-8"/>` +
        `<meta http-equiv="Content-Security-Policy" content="${proxyCsp}"/></head>` +
        `<body><img src="/api/v1/mail/remote-image?u=https%3A%2F%2Fcdn.example%2Fa.png&amp;sig=abc"/>` +
        `<div style="background-image:url(&#34;/api/v1/mail/remote-image?u=b&amp;sig=def&#34;)"></div></body></html>`,
      content_security_policy: proxyCsp,
      remote_content_blocked: false,
      blocked_remote_count: 0,
      inline_images: [],
      remote_images_loaded: true,
      remote_image_count: 2,
      sender_address: 'news@example.com',
      sender_always_loads: false,
    };

    const prepared = prepareMailHtmlDocument(doc, {
      instanceUrl: 'https://mail.outpost.test:8443/',
    });

    expect(prepared.securityPolicy.mode).toBe('proxy');
    expect(prepared.securityPolicy.allowedProxyOrigin).toBe('https://mail.outpost.test:8443');
    expect(prepared.securityPolicy.allowedProxyPrefix).toBe(
      'https://mail.outpost.test:8443/api/v1/mail/remote-image?',
    );
    expect(prepared.contentSecurityPolicy).toContain('img-src data: https://mail.outpost.test:8443;');
    expect(prepared.contentSecurityPolicy).not.toContain("'self'");
    expect(prepared.html).toContain(
      'src="https://mail.outpost.test:8443/api/v1/mail/remote-image?u=https%3A%2F%2Fcdn.example%2Fa.png&amp;sig=abc"',
    );
    expect(prepared.html).toContain(
      '&#34;https://mail.outpost.test:8443/api/v1/mail/remote-image?u=b&amp;sig=def&#34;',
    );
    expect(prepared.html).toContain(
      `content="${prepared.contentSecurityPolicy}"`,
    );

    // Path-scoped GET allowlist:
    expect(
      evaluateFirewallRequest(prepared.securityPolicy, {
        url: 'https://mail.outpost.test:8443/api/v1/mail/remote-image?u=1&sig=abc',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(true);
    // Reject POST to proxy, other paths on instance, other hosts, and non-image types:
    expect(
      evaluateFirewallRequest(prepared.securityPolicy, {
        url: 'https://mail.outpost.test:8443/api/v1/mail/remote-image?u=1&sig=abc',
        method: 'POST',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateFirewallRequest(prepared.securityPolicy, {
        url: 'https://mail.outpost.test:8443/api/v1/mail/messages/msg_1',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateFirewallRequest(prepared.securityPolicy, {
        url: 'https://mail.outpost.test:8443/api/v1/mail/remote-image?u=1&sig=abc',
        method: 'GET',
        resourceType: 'script',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateFirewallRequest(prepared.securityPolicy, {
        url: 'https://evil.example/api/v1/mail/remote-image?u=1',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(false);

    // Valid WebKit Content Rule List JSON is produced in TS:
    const parsedRules = JSON.parse(prepared.securityPolicy.iosContentRuleListJson) as unknown[];
    expect(Array.isArray(parsedRules)).toBe(true);
    expect(parsedRules.length).toBeGreaterThanOrEqual(2);
  });

  it('builds a direct image-only policy when proxy is OFF (directCSP)', () => {
    const policy = createMailHtmlSecurityPolicy({
      serverCsp: directCsp,
      remoteImagesLoaded: true,
      instanceUrl: 'https://mail.outpost.test',
    });

    expect(policy.mode).toBe('direct');
    expect(policy.allowDirectImages).toBe(true);
    expect(policy.allowedProxyPrefix).toBeNull();

    expect(
      evaluateFirewallRequest(policy, {
        url: 'https://cdn.sender.example/hero.jpg',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(true);
    expect(
      evaluateFirewallRequest(policy, {
        url: 'http://cdn.sender.example/logo.png',
        method: 'GET',
        resourceType: 'image',
        isMainFrame: false,
      }).allowed,
    ).toBe(true);

    for (const resourceType of ['script', 'fetch', 'frame', 'font', 'media', 'stylesheet'] as const) {
      expect(
        evaluateFirewallRequest(policy, {
          url: 'https://cdn.sender.example/asset',
          method: 'GET',
          resourceType,
          isMainFrame: false,
        }).allowed,
      ).toBe(false);
    }
  });
});

// Minimal valid raster headers for magic-byte sniffing tests.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const AVIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
]);
const BMP_BYTES = new Uint8Array([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x00, 0x00]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>');

function makeBinaryResponse(bytes: Uint8Array, contentType: string, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': contentType }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    json: async () => {
      throw new Error('not json');
    },
  } as unknown as Response;
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer,
  } as unknown as Response;
}

describe('mail html-pipeline: MIME allowlist, 48 MiB budget, and cid: substitution', () => {
  it('sniffs only allowed raster image types and rejects SVG and HTML', () => {
    expect(sniffRasterImageMime(PNG_BYTES)).toBe('image/png');
    expect(sniffRasterImageMime(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffRasterImageMime(GIF_BYTES)).toBe('image/gif');
    expect(sniffRasterImageMime(WEBP_BYTES)).toBe('image/webp');
    expect(sniffRasterImageMime(AVIF_BYTES)).toBe('image/avif');
    expect(sniffRasterImageMime(BMP_BYTES)).toBe('image/bmp');
    expect(sniffRasterImageMime(SVG_BYTES)).toBeNull();
    expect(sniffRasterImageMime(HTML_BYTES)).toBeNull();
    expect(sniffRasterImageMime(new Uint8Array([]))).toBeNull();
    expect(MAX_INLINE_IMAGE_BUDGET_BYTES).toBe(48 * 1024 * 1024);
  });

  it('fetches HTML and inline images with OAuth Bearer token, substitutes raster data: URLs, rejects SVG/HTML, and never leaks Bearer token', async () => {
    const token = 'secret-oauth-access-token-xyz';
    const seenRequests: { url: string; auth: string | null; protocol: string | null }[] = [];

    const resource: MailMessageHtmlResource = {
      id: 'msg_42',
      html:
        '<!DOCTYPE html><html><head><meta charset="utf-8"/>' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; script-src \'none\'"/></head>' +
        '<body>' +
        '<img src="/api/v1/mail/messages/msg_42/inline?cid=logo"/>' +
        '<img src="/api/v1/mail/messages/msg_42/inline?cid=svg-evil"/>' +
        '<img src="/api/v1/mail/messages/msg_42/inline?cid=spoofed-html"/>' +
        '<img src="https://evil.attacker.example/steal-token.png"/>' +
        '<div style="background:url(&#34;/api/v1/mail/messages/msg_42/inline?cid=logo&#34;)"></div>' +
        '</body></html>',
      content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
      remote_content_blocked: true,
      blocked_remote_count: 1,
      inline_images: [
        { content_id: 'logo', url: '/api/v1/mail/messages/msg_42/inline?cid=logo' },
        { content_id: 'svg-evil', url: '/api/v1/mail/messages/msg_42/inline?cid=svg-evil' },
        { content_id: 'spoofed-html', url: '/api/v1/mail/messages/msg_42/inline?cid=spoofed-html' },
        { content_id: 'cross-origin', url: 'https://evil.attacker.example/steal-token.png' },
      ],
      remote_images_loaded: false,
      remote_image_count: 1,
      sender_address: 'sender@example.com',
      sender_always_loads: false,
    };

    const fetchImpl: typeof fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        auth: headers.get('Authorization'),
        protocol: headers.get('X-Outpost-Mobile-Protocol'),
      });
      if (url === 'https://mail.outpost.test/api/v1/mail/messages/msg_42/html') {
        return makeJsonResponse(resource);
      }
      if (url === 'https://mail.outpost.test/api/v1/mail/messages/msg_42/inline?cid=logo') {
        return makeBinaryResponse(PNG_BYTES, 'image/png');
      }
      if (url === 'https://mail.outpost.test/api/v1/mail/messages/msg_42/inline?cid=svg-evil') {
        return makeBinaryResponse(SVG_BYTES, 'image/svg+xml');
      }
      if (url === 'https://mail.outpost.test/api/v1/mail/messages/msg_42/inline?cid=spoofed-html') {
        // Claims image/png in header, but bytes are HTML!
        return makeBinaryResponse(HTML_BYTES, 'image/png');
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as unknown as typeof fetch;

    const prepared = await fetchAndPrepareMailHtml({
      instanceUrl: 'https://mail.outpost.test',
      messageId: 'msg_42',
      accessToken: token,
      loadRemote: false,
      fetchImpl,
    });

    // Cross-origin inline URL must NEVER be fetched with the Bearer token.
    expect(seenRequests.map((r) => r.url)).not.toContain(
      'https://evil.attacker.example/steal-token.png',
    );
    for (const req of seenRequests) {
      expect(req.auth).toBe(`Bearer ${token}`);
      expect(req.protocol).toBe('1');
    }

    // Valid PNG is inlined as data:image/png;base64,... in both src and style &#34;...&#34;.
    expect(prepared.html).toContain('src="data:image/png;base64,iVBORw0KGgoAAAAN"');
    expect(prepared.html).toContain('&#34;data:image/png;base64,iVBORw0KGgoAAAAN&#34;');
    // SVG and spoofed HTML are NEVER turned into data: URLs.
    expect(prepared.html).not.toContain('data:image/svg+xml');
    expect(prepared.html).not.toContain('data:text/html');
    expect(prepared.html).toContain('cid=svg-evil');
    expect(prepared.html).toContain('cid=spoofed-html');
    // Zero Bearer tokens anywhere in HTML or security policy.
    expect(prepared.html).not.toContain(token);
    expect(JSON.stringify(prepared.securityPolicy)).not.toContain(token);
    expect(prepared.inlineImagesEmbedded).toBe(1);
    expect(prepared.inlineImageBytesUsed).toBe(PNG_BYTES.byteLength * 2);
  });

  it('enforces the inline-image byte budget and skips images that would exceed it', async () => {
    const img1 = new Uint8Array(24);
    img1.set(PNG_BYTES, 0);
    const img2 = new Uint8Array(24);
    img2.set(JPEG_BYTES, 0);

    const resource: MailMessageHtmlResource = {
      id: 'msg_budget',
      html:
        '<!DOCTYPE html><html><head></head><body>' +
        '<img src="/api/v1/mail/messages/msg_budget/inline?cid=one"/>' +
        '<img src="/api/v1/mail/messages/msg_budget/inline?cid=two"/>' +
        '</body></html>',
      content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
      remote_content_blocked: false,
      blocked_remote_count: 0,
      inline_images: [
        { content_id: 'one', url: '/api/v1/mail/messages/msg_budget/inline?cid=one' },
        { content_id: 'two', url: '/api/v1/mail/messages/msg_budget/inline?cid=two' },
      ],
      remote_images_loaded: false,
      remote_image_count: 0,
      sender_address: 'sender@example.com',
      sender_always_loads: false,
    };

    const fetchImpl: typeof fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/html')) return makeJsonResponse(resource);
      if (url.endsWith('cid=one')) return makeBinaryResponse(img1, 'image/png');
      if (url.endsWith('cid=two')) return makeBinaryResponse(img2, 'image/jpeg');
      throw new Error(`Unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const prepared = await fetchAndPrepareMailHtml({
      instanceUrl: 'https://mail.outpost.test',
      messageId: 'msg_budget',
      accessToken: 'tok',
      loadRemote: false,
      maxInlineImageBytes: 30,
      fetchImpl,
    });

    expect(prepared.html).toContain('data:image/png;base64,');
    expect(prepared.html).not.toContain('data:image/jpeg;base64,');
    expect(prepared.inlineImagesEmbedded).toBe(1);
    expect(prepared.inlineImageBytesUsed).toBe(24);
  });

  it('passes ?load_remote=true when requested and rewrites proxy URLs end-to-end', async () => {
    const requestedUrls: string[] = [];
    const resource: MailMessageHtmlResource = {
      id: 'msg_remote',
      html:
        '<!DOCTYPE html><html><head>' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: \'self\'; script-src \'none\'"/>' +
        '</head><body><img src="/api/v1/mail/remote-image?u=1&amp;sig=xyz"/></body></html>',
      content_security_policy: "default-src 'none'; img-src data: 'self'; script-src 'none'",
      remote_content_blocked: false,
      blocked_remote_count: 0,
      inline_images: [],
      remote_images_loaded: true,
      remote_image_count: 1,
      sender_address: 'news@example.com',
      sender_always_loads: false,
    };

    const fetchImpl: typeof fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      return makeJsonResponse(resource);
    }) as unknown as typeof fetch;

    const prepared = await fetchAndPrepareMailHtml({
      instanceUrl: 'https://mail.outpost.test',
      messageId: 'msg_remote',
      accessToken: 'tok',
      loadRemote: true,
      fetchImpl,
    });

    expect(requestedUrls).toEqual([
      'https://mail.outpost.test/api/v1/mail/messages/msg_remote/html?load_remote=true',
    ]);
    expect(prepared.securityPolicy.mode).toBe('proxy');
    expect(prepared.html).toContain(
      'src="https://mail.outpost.test/api/v1/mail/remote-image?u=1&amp;sig=xyz"',
    );
    expect(prepared.contentSecurityPolicy).toContain('img-src data: https://mail.outpost.test;');
  });
});

describe('mail html-pipeline: load_remote=false-only offline cache helper', () => {
  function createMemoryCacheStorage(): MailHtmlCacheStorage & { entries: Map<string, unknown> } {
    const entries = new Map<string, unknown>();
    return {
      entries,
      async getValue<T>(key: string): Promise<T | null> {
        return (entries.get(key) as T | undefined) ?? null;
      },
      async setValue<T>(key: string, value: T): Promise<void> {
        entries.set(key, value);
      },
      async deleteValue(key: string): Promise<void> {
        entries.delete(key);
      },
    };
  }

  it('persists load_remote=false prepared HTML and strictly refuses load_remote=true HTML', async () => {
    const storage = createMemoryCacheStorage();
    const cache = createMailHtmlOfflineCache(storage);

    const blockedDoc = prepareMailHtmlDocument(
      {
        id: 'msg_cache_1',
        html: '<!DOCTYPE html><html><head></head><body><img src="data:image/png;base64,AA=="/></body></html>',
        content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
        remote_content_blocked: true,
        blocked_remote_count: 1,
        inline_images: [],
        remote_images_loaded: false,
        remote_image_count: 1,
        sender_address: 'a@example.com',
        sender_always_loads: false,
      },
      { instanceUrl: 'https://mail.outpost.test' },
    );

    const remoteDoc = prepareMailHtmlDocument(
      {
        id: 'msg_cache_1',
        html:
          '<!DOCTYPE html><html><head></head><body>' +
          '<img src="/api/v1/mail/remote-image?u=a&amp;sig=signed"/></body></html>',
        content_security_policy: "default-src 'none'; img-src data: 'self'; script-src 'none'",
        remote_content_blocked: false,
        blocked_remote_count: 0,
        inline_images: [],
        remote_images_loaded: true,
        remote_image_count: 1,
        sender_address: 'a@example.com',
        sender_always_loads: false,
      },
      { instanceUrl: 'https://mail.outpost.test' },
    );

    expect(await cache.save('ws_1', blockedDoc)).toBe(true);
    expect(await cache.read('ws_1', 'msg_cache_1')).toEqual(blockedDoc);

    // Refuses to overwrite or store a load_remote=true document!
    expect(await cache.save('ws_1', remoteDoc)).toBe(false);
    expect(await cache.save('ws_1', blockedDoc, { loadRemoteRequested: true })).toBe(false);
    expect(await cache.read('ws_1', 'msg_cache_1')).toEqual(blockedDoc);

    // Also refuses to return a corrupted remote-loaded entry if found in storage.
    await storage.setValue('mail:html:ws_1:msg_corrupt', remoteDoc);
    expect(await cache.read('ws_1', 'msg_corrupt')).toBeNull();

    // Even if metadata claims blocked/remoteImagesLoaded=false, any signed remote-image
    // proxy URL in the HTML body is strictly rejected on both save and read (ADR-0034).
    const forgedProxyDoc = {
      ...blockedDoc,
      messageId: 'msg_forged_proxy',
      html: '<!DOCTYPE html><html><body><img src="https://mail.outpost.test/api/v1/mail/remote-image?u=a&amp;sig=expiring"/></body></html>',
    };
    expect(containsRemoteImageProxyUrl(forgedProxyDoc.html)).toBe(true);
    expect(containsRemoteImageProxyUrl(blockedDoc.html)).toBe(false);
    expect(await cache.save('ws_1', forgedProxyDoc)).toBe(false);
    await storage.setValue('mail:html:ws_1:msg_forged_proxy', forgedProxyDoc);
    expect(await cache.read('ws_1', 'msg_forged_proxy')).toBeNull();
  });

  it('reads and writes safe HTML through indexed mail_cached_messages when given a CacheStore, falling back to key_value and stopping cleanly on disk-full', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-html-cache-'));
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });

    try {
      await upsertCachedMailMessages(store, [
        {
          messageId: 'msg_indexed_1',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:00:00.000Z',
        },
      ]);

      const blockedDoc = prepareMailHtmlDocument(
        {
          id: 'msg_indexed_1',
          html: '<!DOCTYPE html><html><head></head><body><p>Indexed safe HTML</p></body></html>',
          content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
          remote_content_blocked: true,
          blocked_remote_count: 1,
          inline_images: [],
          remote_images_loaded: false,
          remote_image_count: 1,
          sender_address: 'a@example.com',
          sender_always_loads: false,
        },
        { instanceUrl: 'https://mail.outpost.test' },
      );

      const cache = createMailHtmlOfflineCache(store);
      expect(await cache.save('ws_1', blockedDoc)).toBe(true);

      // Saved directly in indexed mail_cached_messages.safe_html_json (not only key_value).
      expect(await getCachedMailSafeHtml(store, 'msg_indexed_1')).toEqual(blockedDoc);
      expect(await cache.read('ws_1', 'msg_indexed_1')).toEqual(blockedDoc);

      // Disk-full errors return false cleanly without throwing and trip the shared guard.
      const diskFullGuard = createDiskFullGuard();
      const failingStore: MailHtmlCacheStorage = {
        getValue: () => store.getValue('missing'),
        setValue: async () => {
          throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
            code: 'SQLITE_FULL',
          });
        },
        deleteValue: async () => undefined,
      };
      const guardedCache = createMailHtmlOfflineCache(failingStore, { diskFullGuard });
      await expect(guardedCache.save('ws_1', blockedDoc)).resolves.toBe(false);
      expect(diskFullGuard.isDiskFull()).toBe(true);
    } finally {
      await store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
