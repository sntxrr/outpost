import { parseLatestSeq, parseProblemDetails } from '@outpost/api-client';
import { createParser, type EventSourceMessage } from 'eventsource-parser';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import { MOBILE_PROTOCOL_HEADER, type AppTooOldDetails } from './types';

export const DEFAULT_SSE_MAX_BUFFER_SIZE = 64 * 1024;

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

function normalizeInstanceUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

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

function extractAppTooOldDetails(problem: Record<string, unknown> | undefined): AppTooOldDetails {
  const minRevRaw = problem?.min_mobile_protocol_revision;
  const minMobileProtocolRevision =
    typeof minRevRaw === 'number' && Number.isFinite(minRevRaw) ? minRevRaw : undefined;
  const serverVersion =
    typeof problem?.server_version === 'string' && problem.server_version.trim().length > 0
      ? problem.server_version.trim()
      : undefined;
  return {
    ...(minMobileProtocolRevision !== undefined ? { minMobileProtocolRevision } : {}),
    ...(serverVersion !== undefined ? { serverVersion } : {}),
  };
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

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
  } catch (error) {
    if (signal.aborted) {
      return { kind: 'aborted' };
    }
    return { kind: 'error', error };
  }

  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'aborted' };
  }

  if (response.status === 426) {
    const body = await readJsonSafe(response);
    const problem = parseProblemDetails(body);
    return {
      kind: 'app_too_old',
      ...extractAppTooOldDetails(problem),
    };
  }

  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'unauthorized', status: 401 };
  }

  if (response.status === 403) {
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
    const body = !response.ok ? await readJsonSafe(response) : undefined;
    const problem = parseProblemDetails(body);
    await response.body?.cancel().catch(() => undefined);
    if (problem?.code === 'app_too_old') {
      return {
        kind: 'app_too_old',
        ...extractAppTooOldDetails(problem),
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

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    for (;;) {
      if (signal.aborted) {
        return { kind: 'aborted' };
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        return { kind: 'aborted' };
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
    if (terminalOutcome !== null) {
      return terminalOutcome;
    }
    return { kind: 'error', error };
  } finally {
    signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors on already-cancelled streams.
    }
  }
}
