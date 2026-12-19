import { describe, expect, it, vi } from 'vitest';
import { createOutpostClient } from '@outpost/api-client';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('createOutpostClient', () => {
  it('defaults to same-origin cookie credentials and relative paths for web', async () => {
    const capturedUrls: string[] = [];
    const capturedInits: RequestInit[] = [];
    // Simulate browser Request resolving relative URLs against window.location.origin.
    class BrowserLikeRequest extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        capturedUrls.push(rawUrl);
        if (init) capturedInits.push(init);
        const absolute = rawUrl.startsWith('/') ? `https://web.example.test${rawUrl}` : rawUrl;
        super(absolute, init);
      }
    }
    const captured: Request[] = [];
    const customFetch = vi.fn(async (input: Request) => {
      captured.push(input);
      return jsonResponse({ instance_name: 'Outpost' });
    });

    const client = createOutpostClient({ fetch: customFetch, Request: BrowserLikeRequest });
    const { data, response } = await client.GET('/api/v1/meta');

    expect(response.status).toBe(200);
    expect(data).toEqual({ instance_name: 'Outpost' });
    expect(capturedUrls).toEqual(['/api/v1/meta']);
    expect(capturedInits[0]?.credentials).toBe('same-origin');
    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.credentials).toBe('same-origin');
    expect(req.headers.get('Authorization')).toBeNull();
  });

  it('uses configurable baseUrl, omit credentials, and async Bearer token for mobile', async () => {
    const captured: Request[] = [];
    const customFetch = vi.fn(async (input: Request) => {
      captured.push(input);
      return jsonResponse({ id: 'usr_1' });
    });
    const getAccessToken = vi.fn(async () => 'mobile-token-123');

    const client = createOutpostClient({
      baseUrl: 'https://outpost.example.test///',
      auth: { mode: 'bearer', getAccessToken },
      fetch: customFetch,
    });
    const { data, response } = await client.GET('/api/v1/me');

    expect(response.status).toBe(200);
    expect(data).toEqual({ id: 'usr_1' });
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.url).toBe('https://outpost.example.test/api/v1/me');
    expect(req.credentials).toBe('omit');
    expect(req.headers.get('Authorization')).toBe('Bearer mobile-token-123');
  });

  it('omits Authorization when bearer token provider returns null, undefined, or whitespace', async () => {
    for (const token of [null, undefined, '', '   ']) {
      const captured: Request[] = [];
      const client = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: () => token },
        fetch: async (input: Request) => {
          captured.push(input);
          return jsonResponse({ instance_name: 'Outpost' });
        },
      });
      await client.GET('/api/v1/meta');
      expect(captured[0]!.headers.get('Authorization')).toBeNull();
    }
  });

  it('preserves an explicit per-request Authorization header without calling getAccessToken', async () => {
    const captured: Request[] = [];
    const getAccessToken = vi.fn(() => 'should-not-be-used');

    const client = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken },
      fetch: async (input: Request) => {
        captured.push(input);
        return jsonResponse({ id: 'usr_1' });
      },
    });
    await client.GET('/api/v1/me', {
      headers: { Authorization: 'Bearer explicit-token' },
    });

    expect(getAccessToken).not.toHaveBeenCalled();
    expect(captured[0]!.headers.get('Authorization')).toBe('Bearer explicit-token');
  });

  it('allows explicit credentials override in bearer and cookie modes', async () => {
    const captured: Request[] = [];
    const client = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      credentials: 'include',
      auth: { mode: 'bearer', getAccessToken: () => 'tok' },
      fetch: async (input: Request) => {
        captured.push(input);
        return jsonResponse({ id: 'usr_1' });
      },
    });
    await client.GET('/api/v1/me');
    expect(captured[0]!.credentials).toBe('include');
  });
});
