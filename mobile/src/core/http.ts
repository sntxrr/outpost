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
 * Maximum simultaneous `background`-priority requests per host (eager startup
 * hydrators, Contacts prefetch, Notes offline text hydration, Notes subfolder
 * BFS). Keeping this at 1 leaves 3 of the 4 short-request slots immediately
 * open for active foreground screens and `critical` health probes.
 */
export const DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST = 1;

export interface HostHttpSchedulerOptions {
  /** Maximum concurrent non-streaming requests per host (default 4). */
  readonly maxConcurrentPerHost?: number;
  /** Maximum concurrent `background`-priority requests per host (default 1). */
  readonly maxBackgroundConcurrentPerHost?: number;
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

export interface HostHttpStats {
  readonly active: number;
  readonly activeBackground: number;
  readonly queued: number;
}

export interface HostHttpScheduler {
  readonly maxConcurrentPerHost: number;
  readonly maxBackgroundConcurrentPerHost: number;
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
  const maxBackgroundConcurrentPerHost = Math.max(
    1,
    Math.min(
      maxConcurrentPerHost,
      Math.floor(
        options.maxBackgroundConcurrentPerHost ?? DEFAULT_MAX_BACKGROUND_CONCURRENT_PER_HOST,
      ),
    ),
  );

  const buckets = new Map<string, HostBucket>();
  let nextSeq = 1;

  function getOrCreateBucket(host: string): HostBucket {
    let bucket = buckets.get(host);
    if (!bucket) {
      bucket = { active: 0, activeBackground: 0, queue: [] };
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
    if (priority === 'background' && bucket.activeBackground >= maxBackgroundConcurrentPerHost) {
      return false;
    }
    return true;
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
      bucket.active += 1;
      if (next.priority === 'background') {
        bucket.activeBackground += 1;
      }
      next.grant();
    }
    maybePruneBucket(host, bucket);
  }

  function acquireSlot(
    host: string,
    priority: HttpRequestPriority,
    signal: AbortSignal | null | undefined,
  ): Promise<{ readonly waitedInQueue: boolean; readonly activeOnHost: number }> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const bucket = getOrCreateBucket(host);
    const hasHigherPriorityWaiting = bucket.queue.some(
      (queued) => PRIORITY_RANK[queued.priority] < PRIORITY_RANK[priority],
    );

    if (!hasHigherPriorityWaiting && canRunPriority(bucket, priority)) {
      bucket.active += 1;
      if (priority === 'background') {
        bucket.activeBackground += 1;
      }
      return Promise.resolve({
        waitedInQueue: false,
        activeOnHost: bucket.active,
      });
    }

    return new Promise((resolve, reject) => {
      const entry: QueuedHostTask = {
        priority,
        seq: nextSeq++,
        signal,
        onAbort: null,
        grant: () => {
          resolve({
            waitedInQueue: true,
            activeOnHost: bucket.active,
          });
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

  function releaseSlot(host: string, priority: HttpRequestPriority): void {
    const bucket = buckets.get(host);
    if (!bucket) {
      return;
    }
    bucket.active = Math.max(0, bucket.active - 1);
    if (priority === 'background') {
      bucket.activeBackground = Math.max(0, bucket.activeBackground - 1);
    }
    drainBucket(host, bucket);
  }

  return {
    maxConcurrentPerHost,
    maxBackgroundConcurrentPerHost,

    async schedule<T>(
      url: string,
      task: (meta: HostScheduleMeta) => Promise<T>,
      scheduleOptions?: HostScheduleOptions,
    ): Promise<T> {
      const host = resolveHttpHostKey(url);
      const priority = scheduleOptions?.priority ?? 'foreground';
      const signal = scheduleOptions?.signal;

      const acquired = await acquireSlot(host, priority, signal);
      try {
        return await task({
          host,
          priority,
          waitedInQueue: acquired.waitedInQueue,
          activeOnHost: acquired.activeOnHost,
        });
      } finally {
        releaseSlot(host, priority);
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

/**
 * Wraps `fetch` with a shared `HostHttpScheduler`, stripping the internal
 * `X-Outpost-Request-Priority` hint before dispatch and bypassing short-request
 * slot capping for persistent `text/event-stream` SSE connections.
 */
export function createPrioritizedHostFetch(
  options: CreatePrioritizedHostFetchOptions,
): typeof fetch {
  const { scheduler, baseFetch, defaultPriority = 'foreground' } = options;

  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const prepared = extractAndStripPriorityHeader(input, init, defaultPriority);
    if (prepared.isSse) {
      return baseFetch(prepared.input, prepared.init);
    }
    const signal =
      prepared.init?.signal ??
      (typeof prepared.input !== 'string' && !(prepared.input instanceof URL)
        ? prepared.input.signal
        : undefined);
    return scheduler.schedule(
      getRequestUrl(prepared.input),
      () => baseFetch(prepared.input, prepared.init),
      { priority: prepared.priority, signal },
    );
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
