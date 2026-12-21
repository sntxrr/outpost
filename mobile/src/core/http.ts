import type { AppTooOldDetails } from './contracts';

/**
 * Header sent on all mobile API, OAuth, pairing, catch-up, SSE, and queue
 * requests so the Instance can enforce `min_mobile_protocol_revision` (ADR-0037).
 */
export const MOBILE_PROTOCOL_HEADER = 'X-Outpost-Mobile-Protocol';

/**
 * Internal client-side scheduling hint read and stripped by `HostHttpScheduler`
 * before any request leaves the device. Never sent over the network.
 */
export const MOBILE_REQUEST_PRIORITY_HEADER = 'X-Outpost-Request-Priority';

export type HttpRequestPriority = 'critical' | 'foreground' | 'background';

/**
 * Per-host concurrency cap for non-streaming mobile HTTP requests.
 *
 * On Android, React Native / `expo/fetch` executes asynchronous calls through
 * OkHttp's `Dispatcher`, whose default `maxRequestsPerHost` is 5 (`maxRequests`
 * is 64; see https://square.github.io/okhttp/5.x/okhttp/okhttp3/-dispatcher/max-requests-per-host.html).
 * Capping short-lived requests to 4 per host keeps 1 of OkHttp's 5 per-host
 * slots reserved for the persistent foreground SSE stream (`GET /api/v1/events`)
 * and prevents JS timeouts from ticking while requests sit FIFO-queued inside
 * OkHttp's unmanaged native dispatcher.
 */
export const DEFAULT_MAX_CONCURRENT_REQUESTS_PER_HOST = 4;

/**
 * Per-host slots reserved exclusively for `critical` requests (health probes
 * and delta sync catch-up) when `maxConcurrentPerHost >= 2`. Keeping 1 slot
 * dedicated to `critical` ensures health probes run immediately even if all
 * non-critical foreground slots are saturated by slow endpoints.
 */
export const DEFAULT_RESERVED_CRITICAL_SLOTS_PER_HOST = 1;

/**
 * Maximum simultaneous `background`-priority requests per host (eager startup
 * hydrators, Contacts prefetch, Notes offline text hydration, Notes subfolder
 * BFS). With 4 short-request slots (1 reserved for `critical`, 3 shared by
 * `foreground` + `background`), capping background to 2 aligns with hydrator
 * concurrency=2 while always leaving at least 1 immediate slot for active
 * foreground screen fetches plus 1 immediate slot for `critical` health probes.
 */
export const DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST = 2;

/**
 * Safety fallback (ms) to release a held per-host slot if a caller receives a
 * `Response` with a body and abandons it without ever reading or cancelling it.
 */
export const DEFAULT_UNREAD_BODY_RELEASE_MS = 5_000;

export interface HostHttpSchedulerOptions {
  /** Maximum concurrent non-streaming requests per host (default 4). */
  readonly maxConcurrentPerHost?: number;
  /** Maximum concurrent `background`-priority requests per host (default 2). */
  readonly maxBackgroundConcurrentPerHost?: number;
  /**
   * Slots reserved exclusively for `critical` requests when
   * `maxConcurrentPerHost >= 2` (default 1).
   */
  readonly reservedCriticalSlotsPerHost?: number;
}

export interface HostScheduleOptions {
  readonly priority?: HttpRequestPriority;
  readonly signal?: AbortSignal | null;
}

export interface HostScheduleMeta {
  readonly host: string;
  readonly priority: HttpRequestPriority;
  readonly waitedInQueue: boolean;
  readonly activeOnHost: number;
}

export interface HostSlotLease {
  readonly meta: HostScheduleMeta;
  /** Idempotent slot release callback. */
  release(): void;
}

export interface HostHttpStats {
  readonly active: number;
  readonly activeBackground: number;
  readonly queued: number;
}

export interface HostHttpScheduler {
  readonly maxConcurrentPerHost: number;
  readonly maxBackgroundConcurrentPerHost: number;
  readonly reservedCriticalSlotsPerHost: number;
  acquire(url: string, options?: HostScheduleOptions): Promise<HostSlotLease>;
  schedule<T>(
    url: string,
    task: (meta: HostScheduleMeta) => Promise<T>,
    options?: HostScheduleOptions,
  ): Promise<T>;
  getHostStats(urlOrHost: string): HostHttpStats;
}

export interface CreatePrioritizedHostFetchOptions {
  readonly scheduler: HostHttpScheduler;
  readonly baseFetch: typeof fetch;
  readonly defaultPriority?: HttpRequestPriority;
  /** Safety fallback (ms) to release an abandoned unread Response body (default 5000ms). */
  readonly unreadBodyReleaseMs?: number;
}

const PRIORITY_RANK: Readonly<Record<HttpRequestPriority, number>> = {
  critical: 0,
  foreground: 1,
  background: 2,
};

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * Extracts a normalized `host` key (`hostname[:port]`) matching OkHttp's
 * per-host dispatcher bucket.
 */
export function resolveHttpHostKey(urlOrHost: string): string {
  const trimmed = urlOrHost.trim();
  if (!trimmed) {
    return 'default';
  }
  try {
    return new URL(trimmed).host.toLowerCase() || 'default';
  } catch {
    return trimmed.toLowerCase();
  }
}

export function normalizeHttpRequestPriority(
  raw: string | null | undefined,
  fallback: HttpRequestPriority = 'foreground',
): HttpRequestPriority {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === 'critical' ||
    normalized === 'foreground' ||
    normalized === 'background'
  ) {
    return normalized;
  }
  return fallback;
}

interface QueuedHostTask {
  readonly priority: HttpRequestPriority;
  readonly seq: number;
  readonly signal: AbortSignal | null | undefined;
  readonly onAbort: (() => void) | null;
  readonly grant: () => void;
  readonly reject: (error: unknown) => void;
}

interface HostBucket {
  active: number;
  activeNonCritical: number;
  activeBackground: number;
  readonly queue: QueuedHostTask[];
}

/**
 * Priority-aware per-host HTTP concurrency limiter.
 *
 * Ensures active foreground screen fetches and `critical` health probes / sync
 * catch-up requests always run ahead of `background` startup hydration traffic
 * and stay strictly within Android OkHttp's per-host dispatcher budget.
 */
export function createHostHttpScheduler(
  options: HostHttpSchedulerOptions = {},
): HostHttpScheduler {
  const maxConcurrentPerHost = Math.max(
    1,
    Math.floor(options.maxConcurrentPerHost ?? DEFAULT_MAX_CONCURRENT_REQUESTS_PER_HOST),
  );
  const rawReservedCritical =
    options.reservedCriticalSlotsPerHost ??
    (maxConcurrentPerHost >= 2 ? DEFAULT_RESERVED_CRITICAL_SLOTS_PER_HOST : 0);
  const reservedCriticalSlotsPerHost = Math.max(
    0,
    Math.min(maxConcurrentPerHost - 1, Math.floor(rawReservedCritical)),
  );
  const maxNonCriticalConcurrentPerHost = Math.max(
    1,
    maxConcurrentPerHost - reservedCriticalSlotsPerHost,
  );
  const defaultBackgroundCap = Math.min(
    DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST,
    Math.max(1, maxNonCriticalConcurrentPerHost - 1),
  );
  const maxBackgroundConcurrentPerHost = Math.max(
    1,
    Math.min(
      maxNonCriticalConcurrentPerHost,
      Math.floor(options.maxBackgroundConcurrentPerHost ?? defaultBackgroundCap),
    ),
  );

  const buckets = new Map<string, HostBucket>();
  let nextSeq = 1;

  function getOrCreateBucket(host: string): HostBucket {
    let bucket = buckets.get(host);
    if (!bucket) {
      bucket = { active: 0, activeNonCritical: 0, activeBackground: 0, queue: [] };
      buckets.set(host, bucket);
    }
    return bucket;
  }

  function maybePruneBucket(host: string, bucket: HostBucket): void {
    if (bucket.active === 0 && bucket.queue.length === 0) {
      buckets.delete(host);
    }
  }

  function canRunPriority(bucket: HostBucket, priority: HttpRequestPriority): boolean {
    if (bucket.active >= maxConcurrentPerHost) {
      return false;
    }
    if (priority !== 'critical' && bucket.activeNonCritical >= maxNonCriticalConcurrentPerHost) {
      return false;
    }
    if (priority === 'background' && bucket.activeBackground >= maxBackgroundConcurrentPerHost) {
      return false;
    }
    return true;
  }

  function markSlotAcquired(bucket: HostBucket, priority: HttpRequestPriority): void {
    bucket.active += 1;
    if (priority !== 'critical') {
      bucket.activeNonCritical += 1;
    }
    if (priority === 'background') {
      bucket.activeBackground += 1;
    }
  }

  function dequeueNextEligible(bucket: HostBucket): QueuedHostTask | null {
    let bestIndex = -1;
    let bestTask: QueuedHostTask | null = null;
    for (let i = 0; i < bucket.queue.length; i += 1) {
      const candidate = bucket.queue[i]!;
      if (!canRunPriority(bucket, candidate.priority)) {
        continue;
      }
      if (
        bestTask === null ||
        PRIORITY_RANK[candidate.priority] < PRIORITY_RANK[bestTask.priority] ||
        (PRIORITY_RANK[candidate.priority] === PRIORITY_RANK[bestTask.priority] &&
          candidate.seq < bestTask.seq)
      ) {
        bestTask = candidate;
        bestIndex = i;
      }
    }
    if (bestIndex < 0 || !bestTask) {
      return null;
    }
    bucket.queue.splice(bestIndex, 1);
    return bestTask;
  }

  function drainBucket(host: string, bucket: HostBucket): void {
    for (;;) {
      const next = dequeueNextEligible(bucket);
      if (!next) {
        break;
      }
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(createAbortError());
        continue;
      }
      markSlotAcquired(bucket, next.priority);
      next.grant();
    }
    maybePruneBucket(host, bucket);
  }

  function releaseSlot(host: string, priority: HttpRequestPriority): void {
    const bucket = buckets.get(host);
    if (!bucket) {
      return;
    }
    bucket.active = Math.max(0, bucket.active - 1);
    if (priority !== 'critical') {
      bucket.activeNonCritical = Math.max(0, bucket.activeNonCritical - 1);
    }
    if (priority === 'background') {
      bucket.activeBackground = Math.max(0, bucket.activeBackground - 1);
    }
    drainBucket(host, bucket);
  }

  function createLease(
    host: string,
    priority: HttpRequestPriority,
    waitedInQueue: boolean,
    activeOnHost: number,
  ): HostSlotLease {
    let released = false;
    return {
      meta: {
        host,
        priority,
        waitedInQueue,
        activeOnHost,
      },
      release() {
        if (released) {
          return;
        }
        released = true;
        releaseSlot(host, priority);
      },
    };
  }

  function acquire(url: string, scheduleOptions?: HostScheduleOptions): Promise<HostSlotLease> {
    const host = resolveHttpHostKey(url);
    const priority = scheduleOptions?.priority ?? 'foreground';
    const signal = scheduleOptions?.signal;

    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const bucket = getOrCreateBucket(host);
    const hasHigherPriorityWaiting = bucket.queue.some(
      (queued) => PRIORITY_RANK[queued.priority] < PRIORITY_RANK[priority],
    );

    if (!hasHigherPriorityWaiting && canRunPriority(bucket, priority)) {
      markSlotAcquired(bucket, priority);
      return Promise.resolve(createLease(host, priority, false, bucket.active));
    }

    return new Promise<HostSlotLease>((resolve, reject) => {
      const entry: QueuedHostTask = {
        priority,
        seq: nextSeq++,
        signal,
        onAbort: null,
        grant: () => {
          resolve(createLease(host, priority, true, bucket.active));
        },
        reject,
      };

      if (signal) {
        const onAbort = () => {
          const idx = bucket.queue.indexOf(entry);
          if (idx >= 0) {
            bucket.queue.splice(idx, 1);
            maybePruneBucket(host, bucket);
            reject(createAbortError());
          }
        };
        (entry as { onAbort: (() => void) | null }).onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      bucket.queue.push(entry);
    });
  }

  return {
    maxConcurrentPerHost,
    maxBackgroundConcurrentPerHost,
    reservedCriticalSlotsPerHost,
    acquire,

    async schedule<T>(
      url: string,
      task: (meta: HostScheduleMeta) => Promise<T>,
      scheduleOptions?: HostScheduleOptions,
    ): Promise<T> {
      const lease = await acquire(url, scheduleOptions);
      try {
        return await task(lease.meta);
      } finally {
        lease.release();
      }
    },

    getHostStats(urlOrHost: string): HostHttpStats {
      const bucket = buckets.get(resolveHttpHostKey(urlOrHost));
      if (!bucket) {
        return { active: 0, activeBackground: 0, queued: 0 };
      }
      return {
        active: bucket.active,
        activeBackground: bucket.activeBackground,
        queued: bucket.queue.length,
      };
    },
  };
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function getRequestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) {
    return init.method.toUpperCase();
  }
  if (typeof input !== 'string' && !(input instanceof URL) && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function getRequestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers(
    typeof input !== 'string' && !(input instanceof URL) ? input.headers : undefined,
  );
  if (init?.headers) {
    const override = new Headers(init.headers);
    override.forEach((value, key) => {
      headers.set(key, value);
    });
  }
  return headers;
}

function isSseEventStreamHeaders(headers: Headers): boolean {
  const accept = headers.get('Accept');
  return typeof accept === 'string' && accept.toLowerCase().includes('text/event-stream');
}

export function extractAndStripPriorityHeader(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  defaultPriority: HttpRequestPriority = 'foreground',
): {
  readonly input: RequestInfo | URL;
  readonly init: RequestInit | undefined;
  readonly priority: HttpRequestPriority;
  readonly isSse: boolean;
} {
  const combinedHeaders = getRequestHeaders(input, init);
  const rawPriority = combinedHeaders.get(MOBILE_REQUEST_PRIORITY_HEADER);
  const priority = normalizeHttpRequestPriority(rawPriority, defaultPriority);
  const isSse = isSseEventStreamHeaders(combinedHeaders);

  if (rawPriority === null) {
    return { input, init, priority, isSse };
  }

  combinedHeaders.delete(MOBILE_REQUEST_PRIORITY_HEADER);
  if (typeof input !== 'string' && !(input instanceof URL)) {
    const strippedRequest = new Request(input, { ...init, headers: combinedHeaders });
    return { input: strippedRequest, init: undefined, priority, isSse };
  }
  return {
    input,
    init: { ...init, headers: combinedHeaders },
    priority,
    isSse,
  };
}

const RESPONSE_BODY_CONSUMERS = new Set<string | symbol>([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'bytes',
  'formData',
]);

interface ExpoNativeFinalizableResponse {
  addListener?: (eventName: string, listener: () => void) => { remove?: () => void } | void;
}

function wrapReadableBodyForLease(
  body: ReadableStream<Uint8Array>,
  releaseOnce: () => void,
): ReadableStream<Uint8Array> {
  return new Proxy(body, {
    get(target, prop) {
      if (prop === 'cancel') {
        return (...args: Parameters<ReadableStream<Uint8Array>['cancel']>) => {
          const result = target.cancel(...args);
          return Promise.resolve(result).finally(releaseOnce);
        };
      }
      if (prop === 'getReader') {
        return (...args: unknown[]) => {
          const reader = Reflect.apply(target.getReader, target, args) as ReadableStreamDefaultReader<Uint8Array>;
          return new Proxy(reader, {
            get(readerTarget, readerProp) {
              if (readerProp === 'read') {
                return () =>
                  readerTarget.read().then(
                    (chunk) => {
                      if (chunk.done) {
                        releaseOnce();
                      }
                      return chunk;
                    },
                    (error: unknown) => {
                      releaseOnce();
                      throw error;
                    },
                  );
              }
              if (readerProp === 'cancel') {
                return (...cancelArgs: Parameters<ReadableStreamDefaultReader<Uint8Array>['cancel']>) =>
                  readerTarget.cancel(...cancelArgs).finally(releaseOnce);
              }
              const value = Reflect.get(readerTarget, readerProp, readerTarget);
              return typeof value === 'function' ? value.bind(readerTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Holds a `HostSlotLease` until the returned `Response`'s body finishes reading
 * or is cancelled, matching Android `expo/fetch`'s OkHttp lifecycle where
 * `NativeResponse` keeps the socket/body pump open until `response.close()`
 * completes. Bodyless responses (`HEAD`, `204`/`205`/`304`, `body === null`)
 * release immediately; an `.unref?.()`-ed fallback timer guarantees an abandoned
 * unread response never leaks a slot permanently.
 */
export function attachResponseSlotLease(
  response: Response,
  lease: HostSlotLease,
  options?: {
    readonly method?: string;
    readonly unreadBodyReleaseMs?: number;
  },
): Response {
  const method = (options?.method ?? 'GET').toUpperCase();
  if (
    method === 'HEAD' ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 304 ||
    response.body === null ||
    response.bodyUsed
  ) {
    lease.release();
    return response;
  }

  let released = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let expoSub: { remove?: () => void } | null = null;

  const releaseOnce = () => {
    if (released) {
      return;
    }
    released = true;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    try {
      expoSub?.remove?.();
    } catch {
      // Ignore cleanup errors on finalized native responses.
    }
    expoSub = null;
    lease.release();
  };

  // On real Android/iOS `expo/fetch`, `FetchResponse` emits `readyForJSFinalization`
  // right after `NativeResponse.kt` closes the OkHttp response body.
  const maybeExpo = response as unknown as ExpoNativeFinalizableResponse;
  if (typeof maybeExpo.addListener === 'function') {
    try {
      const sub = maybeExpo.addListener('readyForJSFinalization', releaseOnce);
      if (sub && typeof sub === 'object') {
        expoSub = sub;
      }
    } catch {
      // Fall back to JS body consumption / fallback timer.
    }
  }

  const fallbackMs = options?.unreadBodyReleaseMs ?? DEFAULT_UNREAD_BODY_RELEASE_MS;
  if (fallbackMs > 0) {
    fallbackTimer = setTimeout(releaseOnce, fallbackMs);
    if (typeof (fallbackTimer as { unref?: () => void }).unref === 'function') {
      (fallbackTimer as { unref: () => void }).unref();
    }
  }

  let cachedWrappedBody: ReadableStream<Uint8Array> | null = null;

  return new Proxy(response, {
    get(target, prop) {
      if (prop === 'body') {
        const rawBody = target.body;
        if (rawBody === null) {
          releaseOnce();
          return null;
        }
        if (!cachedWrappedBody) {
          cachedWrappedBody = wrapReadableBodyForLease(rawBody, releaseOnce);
        }
        return cachedWrappedBody;
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') {
        return value;
      }
      if (RESPONSE_BODY_CONSUMERS.has(prop)) {
        return (...args: unknown[]) =>
          Promise.resolve()
            .then(() => Reflect.apply(value, target, args))
            .finally(releaseOnce);
      }
      return value.bind(target);
    },
  });
}

/**
 * Wraps `fetch` with a shared `HostHttpScheduler`, stripping the internal
 * `X-Outpost-Request-Priority` hint before dispatch, holding the host slot
 * until the response body finishes reading/cancelling, and bypassing
 * short-request slot capping for persistent `text/event-stream` SSE connections.
 */
export function createPrioritizedHostFetch(
  options: CreatePrioritizedHostFetchOptions,
): typeof fetch {
  const {
    scheduler,
    baseFetch,
    defaultPriority = 'foreground',
    unreadBodyReleaseMs,
  } = options;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const prepared = extractAndStripPriorityHeader(input, init, defaultPriority);
    if (prepared.isSse) {
      return baseFetch(prepared.input, prepared.init);
    }
    const signal =
      prepared.init?.signal ??
      (typeof prepared.input !== 'string' && !(prepared.input instanceof URL)
        ? prepared.input.signal
        : undefined);
    const method = getRequestMethod(prepared.input, prepared.init);
    const lease = await scheduler.acquire(getRequestUrl(prepared.input), {
      priority: prepared.priority,
      signal,
    });
    try {
      const response = await baseFetch(prepared.input, prepared.init);
      return attachResponseSlotLease(response, lease, { method, unreadBodyReleaseMs });
    } catch (error) {
      lease.release();
      throw error;
    }
  };
}

/**
 * Trims surrounding whitespace and trailing slashes from an Instance base URL
 * before appending `/api/v1/...` paths.
 */
export function normalizeInstanceUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Returns true when an error represents an aborted `fetch` / `AbortController`
 * request rather than a network connectivity failure.
 */
export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || /abort/i.test(error.message))
  );
}

/**
 * Extracts `AppTooOldDetails` from an HTTP 426 / `app_too_old` JSON payload
 * (RFC 9457 Problem Details or OAuth error response).
 *
 * Go's HTTP 426 `app_too_old` response only sends `min_mobile_protocol_revision`;
 * `serverVersion` is sourced separately from `GET /api/v1/meta`.
 */
export function parseAppTooOld(
  body: Readonly<Record<string, unknown>> | null | undefined,
): AppTooOldDetails {
  const rawMinRev = body?.min_mobile_protocol_revision;
  if (typeof rawMinRev === 'number' && Number.isFinite(rawMinRev)) {
    return { minMobileProtocolRevision: rawMinRev };
  }
  return {};
}

/**
 * Clones an HTTP 426 `Response` and safely extracts its `AppTooOldDetails`.
 */
export async function parseAppTooOldResponse(response: Response): Promise<AppTooOldDetails> {
  try {
    const parsed: unknown = await response.clone().json();
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parseAppTooOld(parsed as Record<string, unknown>);
    }
  } catch {
    // Empty or non-JSON 426 response body; return empty details safely.
  }
  return {};
}
