import { parseLatestSeq, parseProblemDetails } from '@outpost/api-client';
import { createParser, type EventSourceMessage } from 'eventsource-parser';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type { AppTooOldDetails } from '../core/contracts';
import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl, parseAppTooOld } from '../core/http';
import { createSystemSyncClock, type SyncClock, type SyncTimerHandle } from './types';

export const DEFAULT_SSE_MAX_BUFFER_SIZE = 64 * 1024;
/** Exceeds the server's 25s ping interval so older servers without an initial comment still open on iOS URLSession. */
export const DEFAULT_SSE_OPEN_TIMEOUT_MS = 30_000;
/** Outpost server emits `: ping` keepalives every 25s; 35s silence flags a dead VPN/TCP socket. */
export const DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS = 35_000;

export interface MobileSseOpenInfo {
  readonly latestSeq?: bigint;
}

export interface ConnectMobileSseOptions {
  readonly instanceUrl: string;
  readonly accessToken: string;
  readonly signal: AbortSignal;
  readonly lastEventId?: string | null;
  readonly pillars?: readonly string[];
  readonly protocolRevision?: number;
  readonly fetchImpl?: typeof fetch;
  readonly maxBufferSize?: number;
  /** Maximum time (ms) to wait for SSE response headers before failing. Set `0` to disable. */
  readonly openTimeoutMs?: number;
  /** Maximum silence (ms) between SSE bytes/pings before treating the stream as disconnected. Set `0` to disable. */
  readonly heartbeatTimeoutMs?: number;
  readonly clock?: SyncClock;
  readonly onOpen?: (info: MobileSseOpenInfo) => void;
  readonly onEvent?: (event: EventSourceMessage) => void;
  readonly onComment?: (comment: string) => void;
}

export type SseStreamOutcome =
  | { readonly kind: 'aborted' }
  | { readonly kind: 'auth_expired'; readonly reason?: string }
  | { readonly kind: 'auth_revoked'; readonly reason?: string }
  | { readonly kind: 'unauthorized'; readonly status: 401 }
  | ({ readonly kind: 'app_too_old' } & AppTooOldDetails)
  | {
      readonly kind: 'resync_required';
      readonly reason?: string;
      readonly latestSeq?: bigint;
    }
  | { readonly kind: 'disconnected'; readonly reason?: string }
  | {
      readonly kind: 'error';
      readonly statusCode?: number;
      readonly error?: unknown;
    };

function buildEventsUrl(baseUrl: string, pillars?: readonly string[]): string {
  const endpoint = `${baseUrl}/api/v1/events`;
  if (!pillars || pillars.length === 0) {
    return endpoint;
  }
  const cleaned = pillars.map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (cleaned.length === 0) {
    return endpoint;
  }
  const params = new URLSearchParams({ pillars: cleaned.join(',') });
  return `${endpoint}?${params.toString()}`;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function parseSeqField(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === 'string') {
    return parseLatestSeq(value);
  }
  return undefined;
}

/**
 * Opens one foreground SSE stream (`GET /api/v1/events`) authenticated with
 * `Authorization: Bearer <accessToken>` and parses frames via `eventsource-parser`
 * over `fetch` streaming (compatible with React Native, Expo, Jest, and Node).
 */
export async function connectMobileSseStream(
  options: ConnectMobileSseOptions,
): Promise<SseStreamOutcome> {
  const {
    accessToken,
    signal,
    lastEventId,
    pillars,
    onOpen,
    onEvent,
    onComment,
  } = options;

  if (signal.aborted) {
    return { kind: 'aborted' };
  }

  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const maxBufferSize = options.maxBufferSize ?? DEFAULT_SSE_MAX_BUFFER_SIZE;
  const clock = options.clock ?? createSystemSyncClock();
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_SSE_OPEN_TIMEOUT_MS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS;
  const url = buildEventsUrl(baseUrl, pillars);

  const headers = new Headers({
    Accept: 'text/event-stream',
    Authorization: `Bearer ${accessToken}`,
    [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
  });
  const trimmedLastId = lastEventId?.trim();
  if (trimmedLastId && /^\d+$/.test(trimmedLastId)) {
    headers.set('Last-Event-ID', trimmedLastId);
  }

  const streamController = new AbortController();
  let openTimedOut = false;
  let heartbeatTimedOut = false;
  const onOuterAbort = () => streamController.abort();
  if (signal.aborted) {
    return { kind: 'aborted' };
  }
  signal.addEventListener('abort', onOuterAbort, { once: true });

  let openTimer: SyncTimerHandle | null =
    openTimeoutMs > 0
      ? clock.setTimeout(() => {
          openTimedOut = true;
          streamController.abort();
        }, openTimeoutMs)
      : null;

  const clearOpenTimer = () => {
    if (openTimer !== null) {
      clock.clearTimeout(openTimer);
      openTimer = null;
    }
  };

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: streamController.signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  } catch (error) {
    clearOpenTimer();
    signal.removeEventListener('abort', onOuterAbort);
    if (signal.aborted) {
      return { kind: 'aborted' };
    }
    return {
      kind: 'error',
      error: openTimedOut ? new Error('Event stream connection timed out') : error,
    };
  }
  clearOpenTimer();

  if (signal.aborted) {
    signal.removeEventListener('abort', onOuterAbort);
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'aborted' };
  }

  if (response.status === 426) {
    signal.removeEventListener('abort', onOuterAbort);
    const body = await readJsonSafe(response);
    const problem = parseProblemDetails(body);
    return {
      kind: 'app_too_old',
      ...parseAppTooOld(problem),
    };
  }

  if (response.status === 401) {
    signal.removeEventListener('abort', onOuterAbort);
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'unauthorized', status: 401 };
  }

  if (response.status === 403) {
    signal.removeEventListener('abort', onOuterAbort);
    const body = await readJsonSafe(response);
    const problem = parseProblemDetails(body);
    return {
      kind: 'error',
      statusCode: response.status,
      error: new Error(problem?.detail ?? 'Event stream forbidden'),
    };
  }

  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (!response.ok || !response.body || contentType !== 'text/event-stream') {
    signal.removeEventListener('abort', onOuterAbort);
    const body = !response.ok ? await readJsonSafe(response) : undefined;
    const problem = parseProblemDetails(body);
    await response.body?.cancel().catch(() => undefined);
    if (problem?.code === 'app_too_old') {
      return {
        kind: 'app_too_old',
        ...parseAppTooOld(problem),
      };
    }
    return {
      kind: 'error',
      statusCode: response.status,
      error: new Error(problem?.detail ?? `Event stream unavailable (HTTP ${response.status})`),
    };
  }

  const latestSeq = parseLatestSeq(response.headers.get('X-Outpost-Latest-Seq'));
  onOpen?.(latestSeq !== undefined ? { latestSeq } : {});

  let terminalOutcome: SseStreamOutcome | null = null;
  const parser = createParser({
    maxBufferSize,
    onComment(comment) {
      if (signal.aborted || terminalOutcome !== null) {
        return;
      }
      onComment?.(comment);
    },
    onEvent(event) {
      if (signal.aborted || terminalOutcome !== null) {
        return;
      }
      if (event.event === 'auth.expired') {
        const parsed = parseJsonObjectSafe(event.data);
        terminalOutcome = {
          kind: 'auth_expired',
          ...(typeof parsed?.reason === 'string' ? { reason: parsed.reason } : {}),
        };
        return;
      }
      if (event.event === 'auth.revoked') {
        const parsed = parseJsonObjectSafe(event.data);
        terminalOutcome = {
          kind: 'auth_revoked',
          ...(typeof parsed?.reason === 'string' ? { reason: parsed.reason } : {}),
        };
        return;
      }
      if (event.event === 'resync.required') {
        const parsed = parseJsonObjectSafe(event.data);
        const resyncLatestSeq = parseSeqField(parsed?.latest_seq);
        terminalOutcome = {
          kind: 'resync_required',
          ...(typeof parsed?.reason === 'string' ? { reason: parsed.reason } : {}),
          ...(resyncLatestSeq !== undefined ? { latestSeq: resyncLatestSeq } : {}),
        };
        return;
      }
      onEvent?.(event);
    },
    onError(error) {
      if (signal.aborted || terminalOutcome !== null) {
        return;
      }
      terminalOutcome = { kind: 'error', error };
    },
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let heartbeatTimer: SyncTimerHandle | null = null;
  const clearHeartbeatTimer = () => {
    if (heartbeatTimer !== null) {
      clock.clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  };
  const armHeartbeatTimer = () => {
    clearHeartbeatTimer();
    if (heartbeatTimeoutMs > 0) {
      heartbeatTimer = clock.setTimeout(() => {
        heartbeatTimedOut = true;
        streamController.abort();
        void reader.cancel().catch(() => undefined);
      }, heartbeatTimeoutMs);
    }
  };

  const onStreamAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  streamController.signal.addEventListener('abort', onStreamAbort, { once: true });
  armHeartbeatTimer();

  try {
    for (;;) {
      if (signal.aborted) {
        return { kind: 'aborted' };
      }
      if (heartbeatTimedOut) {
        return { kind: 'disconnected', reason: 'heartbeat_timeout' };
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        return { kind: 'aborted' };
      }
      if (heartbeatTimedOut) {
        return { kind: 'disconnected', reason: 'heartbeat_timeout' };
      }
      if (done) {
        const trailing = decoder.decode();
        if (trailing) {
          parser.feed(trailing);
        }
        if (terminalOutcome !== null) {
          return terminalOutcome;
        }
        return { kind: 'disconnected', reason: 'stream_closed' };
      }
      if (value && value.byteLength > 0) {
        armHeartbeatTimer();
        const chunk = decoder.decode(value, { stream: true });
        if (chunk) {
          parser.feed(chunk);
        }
      }
      if (terminalOutcome !== null) {
        return terminalOutcome;
      }
    }
  } catch (error) {
    if (signal.aborted) {
      return { kind: 'aborted' };
    }
    if (heartbeatTimedOut) {
      return { kind: 'disconnected', reason: 'heartbeat_timeout' };
    }
    if (terminalOutcome !== null) {
      return terminalOutcome;
    }
    return { kind: 'error', error };
  } finally {
    clearHeartbeatTimer();
    signal.removeEventListener('abort', onOuterAbort);
    streamController.signal.removeEventListener('abort', onStreamAbort);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors on already-cancelled streams.
    }
  }
}
