import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEventStreamConnector,
  LATEST_SEQ_HEADER,
  parseLatestSeq,
  startEventStream,
  StreamAuthError,
  type EventStreamConnect,
} from './events';

afterEach(() => vi.useRealTimers());

function sseStream(chunks: string[], keepOpen = false): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (!keepOpen) controller.close();
    },
  });
}

describe('workspace event connection', () => {
  it('backs off, resets after reopening, and stops retrying on cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const opened = vi.fn();
    const status = vi.fn();
    const ended = vi.fn();
    const event = vi.fn();
    const connect = vi.fn<EventStreamConnect>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockImplementationOnce(async ({ onOpen }) => {
        onOpen();
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      })
      .mockRejectedValue(new Error('offline'));
    const stop = startEventStream(connect, { opened, status, ended, event });
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status.mock.calls.map(([state]) => state)).toEqual(['reconnecting', 'connected', 'reconnecting']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(4);
    stop();
    await vi.runAllTimersAsync();
    expect(connect).toHaveBeenCalledTimes(4);
  });

  it('continues backing off if streams open and drop immediately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const connect = vi.fn<EventStreamConnect>()
      .mockImplementation(async ({ onOpen }) => { onOpen(); });
    const stop = startEventStream(connect, { opened: vi.fn(), status: vi.fn(), ended: vi.fn(), event: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(3);
    stop();
  });

  it('sends the last change ID on reconnect, clears it on resync.required, and stops on auth.expired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const ended = vi.fn();
    const connect = vi.fn<EventStreamConnect>()
      .mockImplementationOnce(async ({ onOpen, onEvent }) => {
        onOpen();
        onEvent({ id: '9007199254740999', event: 'item.changed', data: '{}' });
      })
      .mockImplementationOnce(async ({ onOpen, onEvent }) => {
        onOpen();
        onEvent({ event: 'resync.required', data: '{}' });
      })
      .mockImplementationOnce(async ({ onOpen, onEvent }) => {
        onOpen();
        onEvent({ event: 'auth.expired', data: '{}' });
      });
    const stop = startEventStream(connect, { opened: vi.fn(), status: vi.fn(), ended, event: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect.mock.calls[1]?.[0].lastEventID).toBe('9007199254740999');
    await vi.advanceTimersByTimeAsync(2000);
    expect(connect.mock.calls[2]?.[0].lastEventID).toBeUndefined();
    expect(ended).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(connect).toHaveBeenCalledTimes(3);
    stop();
  });

  it('stops permanently on StreamAuthError without retrying', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const status = vi.fn();
    const ended = vi.fn();
    const connect = vi.fn<EventStreamConnect>().mockRejectedValue(new StreamAuthError(401));
    const stop = startEventStream(connect, { opened: vi.fn(), status, ended, event: vi.fn() });

    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith('closed');
    expect(ended).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('parameterized SSE connector and Admin stream', () => {
  it('parses SSE frames and sends Last-Event-ID only when enabled', async () => {
    const requests: RequestInit[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      requests.push(init ?? {});
      return new Response(
        sseStream(['id: 42\nevent: item.changed\ndata: {"pillar":"drive"}\n\n']),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      );
    });

    const workspaceConnect = createEventStreamConnector({
      url: '/api/v1/events',
      sendLastEventID: true,
      fetchImpl,
    });
    const workspaceEvents: unknown[] = [];
    const workspaceOpened = vi.fn();
    await workspaceConnect({
      signal: new AbortController().signal,
      lastEventID: '41',
      onOpen: workspaceOpened,
      onEvent: (ev) => workspaceEvents.push(ev),
    });

    expect(workspaceOpened).toHaveBeenCalledOnce();
    expect(workspaceEvents).toEqual([{ id: '42', event: 'item.changed', data: '{"pillar":"drive"}' }]);
    expect(new Headers(requests[0]?.headers).get('Last-Event-ID')).toBe('41');

    const adminConnect = createEventStreamConnector({
      url: '/api/v1/admin/events',
      sendLastEventID: false,
      fetchImpl,
    });
    await adminConnect({
      signal: new AbortController().signal,
      lastEventID: '41',
      onOpen: vi.fn(),
      onEvent: vi.fn(),
    });
    expect(new Headers(requests[1]?.headers).get('Last-Event-ID')).toBeNull();
  });

  it('throws StreamAuthError on HTTP 401/403 and retriable Error on non-SSE or 5xx responses', async () => {
    const makeFetch = (status: number, contentType = 'text/event-stream') =>
      vi.fn<typeof fetch>(async () => new Response(sseStream([]), { status, headers: { 'Content-Type': contentType } }));

    const connect401 = createEventStreamConnector({ url: '/api/v1/events', fetchImpl: makeFetch(401) });
    await expect(
      connect401({ signal: new AbortController().signal, onOpen: vi.fn(), onEvent: vi.fn() }),
    ).rejects.toSatisfy((error: unknown) => error instanceof StreamAuthError && error.status === 401);

    const connect403 = createEventStreamConnector({ url: '/api/v1/admin/events', fetchImpl: makeFetch(403) });
    await expect(
      connect403({ signal: new AbortController().signal, onOpen: vi.fn(), onEvent: vi.fn() }),
    ).rejects.toSatisfy((error: unknown) => error instanceof StreamAuthError && error.status === 403);

    const connect503 = createEventStreamConnector({
      url: '/api/v1/admin/events',
      unavailableMessage: 'Admin event stream unavailable',
      fetchImpl: makeFetch(503),
    });
    await expect(
      connect503({ signal: new AbortController().signal, onOpen: vi.fn(), onEvent: vi.fn() }),
    ).rejects.toThrow('Admin event stream unavailable');

    const connectHtml = createEventStreamConnector({
      url: '/api/v1/events',
      unavailableMessage: 'Workspace events unavailable',
      fetchImpl: makeFetch(200, 'text/html'),
    });
    await expect(
      connectHtml({ signal: new AbortController().signal, onOpen: vi.fn(), onEvent: vi.fn() }),
    ).rejects.toThrow('Workspace events unavailable');
  });

  it('closes an open stream immediately when auth.expired arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
      sseStream(['event: auth.expired\ndata: {}\n\n'], true),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));
    const connect = createEventStreamConnector({ url: '/api/v1/events', fetchImpl });
    const status = vi.fn();
    const ended = vi.fn();
    const stop = startEventStream(connect, { opened: vi.fn(), status, ended, event: vi.fn() });

    await vi.advanceTimersByTimeAsync(0);
    expect(status.mock.calls.map(([state]) => state)).toEqual(['connected', 'closed']);
    expect(ended).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    stop();
  });

  it('cleanly ignores unknown terminal auth.revoked frames without corrupting lastEventID and closes on 401 reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const seenLastEventIDs: (string | null)[] = [];
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementationOnce(async (_input, init) => {
        seenLastEventIDs.push(new Headers(init?.headers).get('Last-Event-ID'));
        return new Response(
          sseStream([
            'id: 105\nevent: item.changed\ndata: {"pillar":"mail"}\n\n',
            'event: auth.revoked\ndata: {"reason":"token_revoked"}\n\n',
          ]),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      })
      .mockImplementationOnce(async (_input, init) => {
        seenLastEventIDs.push(new Headers(init?.headers).get('Last-Event-ID'));
        return new Response(sseStream([]), { status: 401, headers: { 'Content-Type': 'text/event-stream' } });
      });

    const connect = createEventStreamConnector({ url: '/api/v1/events', sendLastEventID: true, fetchImpl });
    const status = vi.fn();
    const ended = vi.fn();
    const events: string[] = [];
    const stop = startEventStream(connect, {
      opened: vi.fn(),
      status,
      ended,
      event: (ev) => events.push(ev.event ?? ''),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['item.changed', 'auth.revoked']);
    expect(ended).not.toHaveBeenCalled();

    // After EOF, reconnect preserves the numeric Last-Event-ID (105) and 401 terminates cleanly.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seenLastEventIDs).toEqual([null, '105']);
    expect(status.mock.calls.map(([state]) => state)).toEqual(['connected', 'reconnecting', 'closed']);
    expect(ended).toHaveBeenCalledOnce();
    stop();
  });

  it('parses X-Outpost-Latest-Seq on SSE open with 64-bit precision and ignores invalid values', async () => {
    expect(parseLatestSeq('0')).toBe(0n);
    expect(parseLatestSeq(' 42 ')).toBe(42n);
    expect(parseLatestSeq('9007199254740999')).toBe(9007199254740999n);
    expect(parseLatestSeq(null)).toBeUndefined();
    expect(parseLatestSeq('')).toBeUndefined();
    expect(parseLatestSeq('-1')).toBeUndefined();
    expect(parseLatestSeq('not-a-seq')).toBeUndefined();

    const fetchWithSeq = vi.fn<typeof fetch>(async () => new Response(
      sseStream([]),
      {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          [LATEST_SEQ_HEADER]: '9007199254740999',
        },
      },
    ));
    const openedWithSeq = vi.fn();
    await createEventStreamConnector({ url: '/api/v1/events', fetchImpl: fetchWithSeq })({
      signal: new AbortController().signal,
      onOpen: openedWithSeq,
      onEvent: vi.fn(),
    });
    expect(openedWithSeq).toHaveBeenCalledWith({ latestSeq: 9007199254740999n });

    const fetchWithInvalid = vi.fn<typeof fetch>(async () => new Response(
      sseStream([]),
      {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          [LATEST_SEQ_HEADER]: 'bad',
        },
      },
    ));
    const openedInvalid = vi.fn();
    await createEventStreamConnector({ url: '/api/v1/events', fetchImpl: fetchWithInvalid })({
      signal: new AbortController().signal,
      onOpen: openedInvalid,
      onEvent: vi.fn(),
    });
    expect(openedInvalid).toHaveBeenCalledWith();
  });
});
