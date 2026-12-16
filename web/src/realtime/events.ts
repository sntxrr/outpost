import { EventSourceParserStream, type EventSourceMessage } from 'eventsource-parser/stream';
import { LATEST_SEQ_HEADER, parseLatestSeq } from '../api/query-seq';

export { LATEST_SEQ_HEADER, parseLatestSeq };

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

export interface EventStreamOpenInfo {
  readonly latestSeq?: bigint;
}

export interface EventStreamConnection {
  signal: AbortSignal;
  lastEventID?: string;
  onOpen: (info?: EventStreamOpenInfo) => void;
  onEvent: (event: EventSourceMessage) => void;
}

export type EventStreamConnect = (connection: EventStreamConnection) => Promise<void>;

export interface EventStreamListener {
  status: (status: ConnectionStatus) => void;
  opened: (reconnected: boolean, info?: EventStreamOpenInfo) => void;
  event: (event: EventSourceMessage) => void;
  ended: () => void;
}

export interface SSEConnectorOptions {
  url: string;
  unavailableMessage?: string;
  sendLastEventID?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Terminal authentication/authorization failure for an SSE stream (HTTP 401/403).
 * Throwing this from a connector stops reconnection permanently and notifies
 * the stream listener via `status('closed')` and `ended()`.
 */
export class StreamAuthError extends Error {
  readonly status?: number;

  constructor(status?: number, message = 'Event stream authentication ended') {
    super(message);
    this.name = 'StreamAuthError';
    this.status = status;
  }
}

const initialDelay = 1000;
const maximumDelay = 30_000;
// A stream can send headers successfully and still drop on every attempt.
const healthyConnectionTime = 30_000;

export function createEventStreamConnector(options: SSEConnectorOptions): EventStreamConnect {
  const {
    url,
    unavailableMessage = 'Event stream unavailable',
    sendLastEventID = false,
    fetchImpl,
  } = options;

  return async function connect({ signal, lastEventID, onOpen, onEvent }: EventStreamConnection): Promise<void> {
    const headers = new Headers({ Accept: 'text/event-stream' });
    if (sendLastEventID && lastEventID) headers.set('Last-Event-ID', lastEventID);
    const response = await (fetchImpl ?? fetch)(url, {
      headers,
      signal,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    });

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw new StreamAuthError(response.status);
    }
    if (
      !response.ok
      || !response.body
      || response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'text/event-stream'
    ) {
      await response.body?.cancel().catch(() => {});
      throw new Error(unavailableMessage);
    }

    const latestSeq = parseLatestSeq(response.headers.get(LATEST_SEQ_HEADER));
    if (latestSeq !== undefined) {
      onOpen({ latestSeq });
    } else {
      onOpen();
    }
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream({ maxBufferSize: 64 * 1024 }))
      .getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) return;
        onEvent(value);
        if (signal.aborted) return;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
}

export const connectEvents: EventStreamConnect = createEventStreamConnector({
  url: '/api/v1/events',
  unavailableMessage: 'Workspace events unavailable',
  sendLastEventID: true,
});

export function startEventStream(connect: EventStreamConnect, listener: EventStreamListener): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = initialDelay;
  let status: ConnectionStatus = 'connecting';
  let lastEventID: string | undefined;

  function setStatus(next: ConnectionStatus) {
    if (status === next) return;
    status = next;
    listener.status(next);
  }

  function stop() {
    controller.abort();
    clearTimeout(timer);
    timer = undefined;
  }

  function expire() {
    stop();
    setStatus('closed');
    listener.ended();
  }

  async function run() {
    let connectedAt: number | undefined;
    try {
      await connect({
        signal: controller.signal,
        lastEventID,
        onOpen(info) {
          if (controller.signal.aborted) return;
          const reconnected = status === 'reconnecting';
          connectedAt = performance.now();
          setStatus('connected');
          if (info !== undefined) {
            listener.opened(reconnected, info);
          } else {
            listener.opened(reconnected);
          }
        },
        onEvent(event) {
          if (controller.signal.aborted) return;
          if (event.event === 'auth.expired') {
            expire();
            return;
          }
          if (event.event === 'resync.required') lastEventID = undefined;
          else if (event.id !== undefined && /^\d+$/u.test(event.id)) lastEventID = event.id;
          listener.event(event);
        },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof StreamAuthError) {
        expire();
        return;
      }
    }
    if (controller.signal.aborted) return;
    if (connectedAt !== undefined && performance.now() - connectedAt >= healthyConnectionTime) {
      delay = initialDelay;
    }
    setStatus('reconnecting');
    timer = setTimeout(run, delay);
    delay = Math.min(maximumDelay, delay * 2);
  }

  void run();
  return stop;
}
