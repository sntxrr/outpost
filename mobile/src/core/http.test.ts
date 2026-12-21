import {
  DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST,
  DEFAULT_MAX_CONCURRENT_REQUESTS_PER_HOST,
  MOBILE_REQUEST_PRIORITY_HEADER,
  createHostHttpScheduler,
  createPrioritizedHostFetch,
} from './http';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okResponse(label: string): Response {
  return new Response(JSON.stringify({ label }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('HostHttpScheduler & createPrioritizedHostFetch', () => {
  it('bounds concurrent per-host requests below Android OkHttp default (5) and isolates distinct hosts', async () => {
    expect(DEFAULT_MAX_CONCURRENT_REQUESTS_PER_HOST).toBe(4);
    expect(DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST).toBe(1);

    const inFlightByHost = new Map<string, number>();
    const peakByHost = new Map<string, number>();
    const gates: Deferred<Response>[] = [];

    const baseFetch: typeof fetch = jest.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const host = new URL(url).host;
      const next = (inFlightByHost.get(host) ?? 0) + 1;
      inFlightByHost.set(host, next);
      peakByHost.set(host, Math.max(peakByHost.get(host) ?? 0, next));

      const gate = createDeferred<Response>();
      gates.push(gate);
      try {
        return await gate.promise;
      } finally {
        inFlightByHost.set(host, (inFlightByHost.get(host) ?? 1) - 1);
      }
    });

    const scheduler = createHostHttpScheduler();
    const fetchFn = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      defaultPriority: 'foreground',
    });

    // Fire 6 foreground requests to host A and 2 to host B simultaneously.
    const hostAPromises = Array.from({ length: 6 }, (_, i) =>
      fetchFn(`https://instance-a.example.test/api/v1/notes/${i}`),
    );
    const hostBPromises = Array.from({ length: 2 }, (_, i) =>
      fetchFn(`https://instance-b.example.test/api/v1/notes/${i}`),
    );

    await flushMicrotasks();

    // Host A is capped at 4 concurrent in-flight requests; Host B proceeds independently with 2.
    expect(inFlightByHost.get('instance-a.example.test')).toBe(4);
    expect(inFlightByHost.get('instance-b.example.test')).toBe(2);
    expect(gates).toHaveLength(6);

    // Resolve the first 6 gates; the 2 queued Host A requests should then run.
    for (let i = 0; i < 6; i += 1) {
      gates[i]!.resolve(okResponse(`first-${i}`));
    }
    await flushMicrotasks();

    expect(gates).toHaveLength(8);
    expect(inFlightByHost.get('instance-a.example.test')).toBe(2);
    gates[6]!.resolve(okResponse('queued-6'));
    gates[7]!.resolve(okResponse('queued-7'));

    await Promise.all([...hostAPromises, ...hostBPromises]);
    expect(peakByHost.get('instance-a.example.test')).toBe(4);
    expect(peakByHost.get('instance-b.example.test')).toBe(2);
  });

  it('caps background hydration traffic so foreground requests and health probes start immediately without waiting', async () => {
    const started: string[] = [];
    const gates = new Map<string, Deferred<Response>>();

    const baseFetch: typeof fetch = jest.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      started.push(pathname);
      const gate = createDeferred<Response>();
      gates.set(pathname, gate);
      return gate.promise;
    });

    const scheduler = createHostHttpScheduler({
      maxConcurrentPerHost: 4,
      maxBackgroundConcurrentPerHost: 1,
    });
    const bgFetch = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      defaultPriority: 'background',
    });
    const fgFetch = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      defaultPriority: 'foreground',
    });
    const criticalFetch = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      defaultPriority: 'critical',
    });

    // Launch a burst of 4 background hydration requests.
    const bgPromises = [1, 2, 3, 4].map((n) =>
      bgFetch(`https://outpost.example.test/api/v1/contacts/c_${n}`),
    );
    await flushMicrotasks();

    // Only 1 background request may occupy the host at once; 3 slots stay reserved.
    expect(started).toEqual(['/api/v1/contacts/c_1']);

    // Now foreground screen requests and a health probe arrive while bg #1 is still in flight.
    const fg1 = fgFetch('https://outpost.example.test/api/v1/notes');
    const fg2 = fgFetch('https://outpost.example.test/api/v1/drive/items');
    const health = criticalFetch('https://outpost.example.test/api/v1/meta');
    await flushMicrotasks();

    // All three start IMMEDIATELY without waiting for bg #1 or queued bg #2-#4.
    expect(started).toEqual([
      '/api/v1/contacts/c_1',
      '/api/v1/notes',
      '/api/v1/drive/items',
      '/api/v1/meta',
    ]);

    for (const [key, gate] of gates) {
      gate.resolve(okResponse(key));
    }
    await flushMicrotasks();

    // Remaining background requests drain one at a time.
    while (gates.size < 7) {
      for (const [key, gate] of gates) {
        gate.resolve(okResponse(key));
      }
      await flushMicrotasks();
    }
    for (const [key, gate] of gates) {
      gate.resolve(okResponse(key));
    }
    await Promise.all([...bgPromises, fg1, fg2, health]);
  });

  it('dequeues critical health probes ahead of foreground fetches ahead of background traffic when all host slots are full', async () => {
    const started: string[] = [];
    const gates = new Map<string, Deferred<Response>>();

    const baseFetch: typeof fetch = jest.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      started.push(pathname);
      const gate = createDeferred<Response>();
      gates.set(pathname, gate);
      return gate.promise;
    });

    const scheduler = createHostHttpScheduler({
      maxConcurrentPerHost: 2,
      maxBackgroundConcurrentPerHost: 1,
    });
    const fetchFn = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      defaultPriority: 'foreground',
    });

    // Saturate both slots with in-flight foreground requests.
    const p1 = fetchFn('https://outpost.example.test/api/v1/slot-1');
    const p2 = fetchFn('https://outpost.example.test/api/v1/slot-2');
    await flushMicrotasks();
    expect(started).toEqual(['/api/v1/slot-1', '/api/v1/slot-2']);

    // Queue background first, then foreground, then critical health probe.
    const pBg = fetchFn('https://outpost.example.test/api/v1/bg-hydrate', {
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'background' },
    });
    const pFg = fetchFn('https://outpost.example.test/api/v1/fg-screen');
    const pCrit = fetchFn('https://outpost.example.test/api/v1/meta', {
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'critical' },
    });
    await flushMicrotasks();
    expect(started).toHaveLength(2);

    // Free one slot -> critical probe MUST start first!
    gates.get('/api/v1/slot-1')!.resolve(okResponse('slot-1'));
    await flushMicrotasks();
    expect(started).toEqual(['/api/v1/slot-1', '/api/v1/slot-2', '/api/v1/meta']);

    // Free second slot -> foreground request MUST start before background!
    gates.get('/api/v1/slot-2')!.resolve(okResponse('slot-2'));
    await flushMicrotasks();
    expect(started).toEqual([
      '/api/v1/slot-1',
      '/api/v1/slot-2',
      '/api/v1/meta',
      '/api/v1/fg-screen',
    ]);

    // Free third slot -> now background runs.
    gates.get('/api/v1/meta')!.resolve(okResponse('meta'));
    await flushMicrotasks();
    expect(started).toEqual([
      '/api/v1/slot-1',
      '/api/v1/slot-2',
      '/api/v1/meta',
      '/api/v1/fg-screen',
      '/api/v1/bg-hydrate',
    ]);

    gates.get('/api/v1/fg-screen')!.resolve(okResponse('fg-screen'));
    gates.get('/api/v1/bg-hydrate')!.resolve(okResponse('bg-hydrate'));
    await Promise.all([p1, p2, pBg, pFg, pCrit]);
  });

  it('strips internal priority header before dispatching and bypasses short-request slots for SSE streams', async () => {
    const seenHeaders: Headers[] = [];
    const gates: Deferred<Response>[] = [];

    const baseFetch: typeof fetch = jest.fn(async (input, init) => {
      const req = new Request(input, init);
      seenHeaders.push(new Headers(req.headers));
      const gate = createDeferred<Response>();
      gates.push(gate);
      return gate.promise;
    });

    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 1 });
    const fetchFn = createPrioritizedHostFetch({ scheduler, baseFetch });

    // Occupy the single short-request slot.
    const normal = fetchFn('https://outpost.example.test/api/v1/notes', {
      headers: {
        Authorization: 'Bearer tok',
        [MOBILE_REQUEST_PRIORITY_HEADER]: 'foreground',
      },
    });
    await flushMicrotasks();
    expect(gates).toHaveLength(1);
    expect(seenHeaders[0]!.has(MOBILE_REQUEST_PRIORITY_HEADER)).toBe(false);
    expect(seenHeaders[0]!.get('Authorization')).toBe('Bearer tok');

    // SSE stream bypasses short-request slot capping (OkHttp's 5th slot is reserved for SSE).
    const sse = fetchFn('https://outpost.example.test/api/v1/events', {
      headers: { Accept: 'text/event-stream' },
    });
    await flushMicrotasks();
    expect(gates).toHaveLength(2);

    gates[0]!.resolve(okResponse('notes'));
    gates[1]!.resolve(okResponse('sse'));
    await Promise.all([normal, sse]);
  });

  it('rejects queued requests immediately with AbortError when aborted before acquiring a slot', async () => {
    const started: string[] = [];
    const gate = createDeferred<Response>();

    const baseFetch: typeof fetch = jest.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      started.push(new URL(url).pathname);
      return gate.promise;
    });

    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 1 });
    const fetchFn = createPrioritizedHostFetch({ scheduler, baseFetch });

    const active = fetchFn('https://outpost.example.test/api/v1/active');
    await flushMicrotasks();

    const controller = new AbortController();
    const queued = fetchFn('https://outpost.example.test/api/v1/cancelled', {
      signal: controller.signal,
    });
    await flushMicrotasks();

    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });

    gate.resolve(okResponse('active'));
    await active;
    await flushMicrotasks();

    // Cancelled request was never dispatched to baseFetch.
    expect(started).toEqual(['/api/v1/active']);
  });
});
