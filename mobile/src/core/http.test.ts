import {
  DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST,
  DEFAULT_MAX_CONCURRENT_REQUESTS_PER_HOST,
  DEFAULT_RESERVED_CRITICAL_SLOTS_PER_HOST,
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

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('HostHttpScheduler & createPrioritizedHostFetch', () => {
  it('bounds concurrent per-host requests below Android OkHttp default (5), reserves 1 critical slot, and isolates distinct hosts', async () => {
    expect(DEFAULT_MAX_CONCURRENT_REQUESTS_PER_HOST).toBe(4);
    expect(DEFAULT_RESERVED_CRITICAL_SLOTS_PER_HOST).toBe(1);
    expect(DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST).toBe(2);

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

    // Fire 5 foreground requests to host A and 2 to host B simultaneously.
    const hostAPromises = Array.from({ length: 5 }, (_, i) =>
      fgFetch(`https://instance-a.example.test/api/v1/notes/${i}`).then((r) => r.json()),
    );
    const hostBPromises = Array.from({ length: 2 }, (_, i) =>
      fgFetch(`https://instance-b.example.test/api/v1/notes/${i}`).then((r) => r.json()),
    );

    await flushMicrotasks();

    // Host A foreground caps at 3 (leaving slot 4 exclusively reserved for `critical`);
    // Host B proceeds independently with 2.
    expect(inFlightByHost.get('instance-a.example.test')).toBe(3);
    expect(inFlightByHost.get('instance-b.example.test')).toBe(2);
    expect(gates).toHaveLength(5);

    // Even while all 3 non-critical foreground slots on Host A are saturated,
    // a `critical` health probe acquires the 4th reserved slot IMMEDIATELY!
    const healthPromise = criticalFetch('https://instance-a.example.test/api/v1/meta').then((r) =>
      r.json(),
    );
    await flushMicrotasks();
    expect(inFlightByHost.get('instance-a.example.test')).toBe(4);
    expect(gates).toHaveLength(6);

    // Resolve all 6 active gates; consuming `.json()` releases their slots and drains the 2 queued fg requests.
    for (let i = 0; i < 6; i += 1) {
      gates[i]!.resolve(okResponse(`first-${i}`));
    }
    await flushMicrotasks();

    expect(gates).toHaveLength(8);
    expect(inFlightByHost.get('instance-a.example.test')).toBe(2);
    gates[6]!.resolve(okResponse('queued-6'));
    gates[7]!.resolve(okResponse('queued-7'));

    await Promise.all([...hostAPromises, ...hostBPromises, healthPromise]);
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
      maxBackgroundConcurrentPerHost: 2,
      reservedCriticalSlotsPerHost: 1,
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
      bgFetch(`https://outpost.example.test/api/v1/contacts/c_${n}`).then((r) => r.json()),
    );
    await flushMicrotasks();

    // Only 2 background requests may occupy the host at once; 1 foreground + 1 critical slot stay open.
    expect(started).toEqual(['/api/v1/contacts/c_1', '/api/v1/contacts/c_2']);

    // Now a foreground screen request and a critical health probe arrive while bg #1-#2 are in flight.
    const fg1 = fgFetch('https://outpost.example.test/api/v1/notes').then((r) => r.json());
    const health = criticalFetch('https://outpost.example.test/api/v1/meta').then((r) => r.json());
    await flushMicrotasks();

    // Both start IMMEDIATELY without waiting for bg #1-#2 or queued bg #3-#4.
    expect(started).toEqual([
      '/api/v1/contacts/c_1',
      '/api/v1/contacts/c_2',
      '/api/v1/notes',
      '/api/v1/meta',
    ]);

    for (let round = 0; round < 6; round += 1) {
      for (const [key, gate] of gates) {
        gate.resolve(okResponse(key));
      }
      await flushMicrotasks();
    }
    await Promise.all([...bgPromises, fg1, health]);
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
      reservedCriticalSlotsPerHost: 0,
    });
    const fetchFn = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      defaultPriority: 'foreground',
    });

    // Saturate both slots with in-flight foreground requests.
    const p1 = fetchFn('https://outpost.example.test/api/v1/slot-1').then((r) => r.json());
    const p2 = fetchFn('https://outpost.example.test/api/v1/slot-2').then((r) => r.json());
    await flushMicrotasks();
    expect(started).toEqual(['/api/v1/slot-1', '/api/v1/slot-2']);

    // Queue background first, then foreground, then critical health probe.
    const pBg = fetchFn('https://outpost.example.test/api/v1/bg-hydrate', {
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'background' },
    }).then((r) => r.json());
    const pFg = fetchFn('https://outpost.example.test/api/v1/fg-screen').then((r) => r.json());
    const pCrit = fetchFn('https://outpost.example.test/api/v1/meta', {
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'critical' },
    }).then((r) => r.json());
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

  it('holds the per-host slot until the response body finishes reading or cancels, while releasing bodyless responses immediately', async () => {
    const started: string[] = [];
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;

    const baseFetch: typeof fetch = jest.fn(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url).pathname;
      started.push(pathname);
      if (pathname === '/api/v1/streaming-body') {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            bodyController = ctrl;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (pathname === '/api/v1/no-content') {
        return new Response(null, { status: 204 });
      }
      return okResponse(pathname);
    });

    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 1 });
    const fetchFn = createPrioritizedHostFetch({
      scheduler,
      baseFetch,
      unreadBodyReleaseMs: 0,
    });

    // 1. Headers resolve for streaming-body, but the body is still open -> slot stays HELD!
    const res1 = await fetchFn('https://outpost.example.test/api/v1/streaming-body');
    const p2 = fetchFn('https://outpost.example.test/api/v1/after-body').then((r) => r.json());
    await flushMicrotasks();
    expect(started).toEqual(['/api/v1/streaming-body']);
    expect(scheduler.getHostStats('https://outpost.example.test').active).toBe(1);

    // Finish streaming the body and consume `.json()` -> slot releases and queued request starts!
    const textPromise = res1.text();
    bodyController.enqueue(new TextEncoder().encode('{"ok":true}'));
    bodyController.close();
    await expect(textPromise).resolves.toBe('{"ok":true}');
    await expect(p2).resolves.toEqual({ label: '/api/v1/after-body' });
    expect(started).toEqual(['/api/v1/streaming-body', '/api/v1/after-body']);
    expect(scheduler.getHostStats('https://outpost.example.test').active).toBe(0);

    // 2. Bodyless 204 response releases its slot immediately without needing `.text()`.
    const res204 = await fetchFn('https://outpost.example.test/api/v1/no-content');
    expect(res204.status).toBe(204);
    expect(scheduler.getHostStats('https://outpost.example.test').active).toBe(0);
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
    }).then((r) => r.json());
    await flushMicrotasks();
    expect(gates).toHaveLength(1);
    expect(seenHeaders[0]!.has(MOBILE_REQUEST_PRIORITY_HEADER)).toBe(false);
    expect(seenHeaders[0]!.get('Authorization')).toBe('Bearer tok');

    // SSE stream bypasses short-request slot capping (OkHttp's 5th slot is reserved for SSE).
    const sse = fetchFn('https://outpost.example.test/api/v1/events', {
      headers: { Accept: 'text/event-stream' },
    }).then((r) => r.json());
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

    const active = fetchFn('https://outpost.example.test/api/v1/active').then((r) => r.json());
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
