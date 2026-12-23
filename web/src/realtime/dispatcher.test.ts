import { InfiniteQueryObserver, QueryClient, QueryObserver, type InfiniteData } from '@tanstack/react-query';
import type { EventSourceMessage } from 'eventsource-parser/stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startAdminEventStream } from '../admin/events';
import { preferencesQuery } from '../api/queries';
import { mailFoldersKey, mailRulesKey, type MailFolder } from '../mail/api';
import {
  mailFollowUpCountsKey,
  mailFollowUpsKey,
  type MailFollowUpCounts,
} from '../mail/follow-ups-api';
import { mailRuleRunsKey } from '../mail/rule-runs-query';
import {
  mailMessageDetailPrefixKey,
  mailUnsubscribesKey,
  subscribeMailUnsubscribeEvents,
} from '../mail/unsubscribe-api';
import {
  mailViewConversationsKey,
  mailViewMessagesKey,
  mailViewsKey,
  type MailViewResource,
} from '../mail/views-api';
import { mailVIPsKey } from '../mail/vips-api';
import { pushDevicesQueryKey, pushSubscriptionsQueryKey } from '../notifications/web-push';
import { syncConnectionsKey } from '../settings/sync-queries';
import { createWorkspaceEventDispatcher, type WorkspaceEventDispatcher } from './dispatcher';
import { recordDriveQuerySeqValue } from './drive-seq';
import { recordQuerySeqValue } from '../api/query-seq';
import {
  createEventStreamConnector,
  StreamAuthError,
  type EventStreamConnect,
  type EventStreamConnection,
  type EventStreamOpenInfo,
} from './events';

interface FakeConnectionHandle {
  connection: EventStreamConnection;
  open: (info?: EventStreamOpenInfo) => void;
  emit: (event: string, data?: unknown, id?: string) => void;
  close: () => void;
  fail: (error: Error) => void;
}

function createFakeTransport() {
  const handles: FakeConnectionHandle[] = [];
  const connect: EventStreamConnect = (connection) =>
    new Promise<void>((resolve, reject) => {
      const handle: FakeConnectionHandle = {
        connection,
        open: (info) => (info !== undefined ? connection.onOpen(info) : connection.onOpen()),
        emit: (event, data = {}, id) => {
          const message: EventSourceMessage = {
            event,
            data: typeof data === 'string' ? data : JSON.stringify(data),
            ...(id !== undefined ? { id } : {}),
          };
          connection.onEvent(message);
        },
        close: () => resolve(),
        fail: (error) => reject(error),
      };
      connection.signal.addEventListener('abort', () => resolve(), { once: true });
      handles.push(handle);
    });

  return {
    connect,
    handles,
    latest: () => {
      const handle = handles[handles.length - 1];
      if (!handle) throw new Error('Expected at least one connection attempt');
      return handle;
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Infinity,
      },
    },
  });
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.useRealTimers();
});

function setupDispatcher(options?: {
  userID?: string;
  queryClient?: QueryClient;
  onSessionEnded?: () => void;
}) {
  const userID = options?.userID ?? 'user-1';
  const queryClient = options?.queryClient ?? createTestQueryClient();
  const transport = createFakeTransport();
  const onSessionEnded = options?.onSessionEnded ?? vi.fn();
  const dispatcher: WorkspaceEventDispatcher = createWorkspaceEventDispatcher({
    userID,
    queryClient,
    connect: transport.connect,
    onSessionEnded,
  });
  cleanups.push(() => {
    dispatcher.stop();
    queryClient.clear();
  });
  return { userID, queryClient, transport, dispatcher, onSessionEnded };
}

function observeQuery<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  queryFn: (context: { signal: AbortSignal }) => Promise<T>,
) {
  const observer = new QueryObserver<T>(queryClient, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  cleanups.push(unsubscribe);
  return observer;
}

describe('WorkspaceEventDispatcher — terminal auth stops & Admin isolation', () => {
  it('ends the Workspace session on auth.expired and cancels pending refresh timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher, onSessionEnded } = setupDispatcher();
    const mailFetch = vi.fn(async () => 'mail-v1');
    const usageFetch = vi.fn(async () => 'usage-v1');
    const searchFetch = vi.fn(async () => 'search-v1');

    observeQuery(queryClient, ['mail', userID, 'messages'], mailFetch);
    observeQuery(queryClient, ['storage-usage', userID], usageFetch);
    observeQuery(queryClient, ['drive', userID, 'search'], searchFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    // Drain the initial queueIfStarted mail (120ms) and storage-usage (200ms) refreshes before testing teardown cancellation.
    await vi.advanceTimersByTimeAsync(200);
    mailFetch.mockClear();
    usageFetch.mockClear();
    searchFetch.mockClear();

    // Arm mail (120ms), drive (120ms), storage-usage (200ms), and search (100ms) timers right before auth failure.
    conn.emit('item.changed', { pillar: 'mail' });
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'item-1' });
    conn.emit('job.updated', { kind: 'drive.search.extract', status: 'succeeded' });
    conn.emit('auth.expired', {});
    await vi.advanceTimersByTimeAsync(0);

    expect(dispatcher.getStatus()).toBe('closed');
    expect(onSessionEnded).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.handles).toHaveLength(1);
    expect(mailFetch).not.toHaveBeenCalled();
    expect(usageFetch).not.toHaveBeenCalled();
    expect(searchFetch).not.toHaveBeenCalled();
  });

  it('closes only the Admin stream without retrying on Admin HTTP 403 while Workspace stays connected', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { dispatcher, transport, onSessionEnded } = setupDispatcher();
    dispatcher.start();
    transport.latest().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatcher.getStatus()).toBe('connected');

    const adminFetch = vi.fn<typeof fetch>(async () => new Response('forbidden', { status: 403 }));
    const adminConnect = createEventStreamConnector({
      url: '/api/v1/admin/events',
      unavailableMessage: 'Admin event stream unavailable',
      sendLastEventID: false,
      fetchImpl: adminFetch,
    });
    const adminStatuses: string[] = [];
    const adminOpened = vi.fn();
    const adminEvent = vi.fn();
    const adminEnded = vi.fn();
    const stopAdmin = startAdminEventStream(
      {
        status: (next) => adminStatuses.push(next),
        opened: adminOpened,
        event: adminEvent,
        ended: adminEnded,
      },
      adminConnect,
    );
    cleanups.push(stopAdmin);

    await vi.advanceTimersByTimeAsync(0);
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(adminStatuses).toEqual(['closed']);
    expect(adminOpened).not.toHaveBeenCalled();
    expect(adminEvent).not.toHaveBeenCalled();
    expect(adminEnded).toHaveBeenCalledOnce();
    expect(dispatcher.getStatus()).toBe('connected');
    expect(onSessionEnded).not.toHaveBeenCalled();

    // Admin stream must stay closed with zero retries over the backoff window.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(adminFetch).toHaveBeenCalledTimes(1);
    expect(dispatcher.getStatus()).toBe('connected');
    expect(onSessionEnded).not.toHaveBeenCalled();

    // Workspace stream keeps working and still ends when its own 401 arrives.
    transport.latest().fail(new StreamAuthError(401));
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatcher.getStatus()).toBe('closed');
    expect(onSessionEnded).toHaveBeenCalledOnce();
  });
});

describe('WorkspaceEventDispatcher — coalescedRefresher cancel-and-rerun semantics', () => {
  it('cancels an in-flight query before invalidating and coalesces bursts within 120ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const firstDeferred = createDeferred<string>();
    const secondDeferred = createDeferred<string>();
    const signals: AbortSignal[] = [];
    let callCount = 0;

    const observer = observeQuery(queryClient, ['mail', userID, 'messages'], ({ signal }) => {
      signals.push(signal);
      callCount += 1;
      if (callCount === 1) return firstDeferred.promise;
      if (callCount === 2) return secondDeferred.promise;
      return Promise.resolve(`v${callCount}`);
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(callCount).toBe(1);
    expect(signals[0]?.aborted).toBe(false);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    // Initial open triggers queueIfStarted (120ms), and extra events reset the 120ms window.
    await vi.advanceTimersByTimeAsync(80);
    conn.emit('item.changed', { pillar: 'mail' });
    await vi.advanceTimersByTimeAsync(80);
    conn.emit('item.changed', { pillar: 'mail' });
    await vi.advanceTimersByTimeAsync(119);
    // Still debouncing: in-flight query has not been canceled yet.
    expect(signals[0]?.aborted).toBe(false);
    expect(callCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    // Pre-change query was canceled before the coalesced refetch started.
    expect(signals[0]?.aborted).toBe(true);
    expect(callCount).toBe(2);

    secondDeferred.resolve('fresh-after-burst');
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('fresh-after-burst');
  });

  it('re-runs immediately when an overlapping burst settles while a refresh is already in flight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const refreshOne = createDeferred<string>();
    const refreshTwo = createDeferred<string>();
    let callCount = 0;

    observeQuery(queryClient, ['mail', userID, 'messages'], () => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve('initial');
      if (callCount === 2) return refreshOne.promise;
      return refreshTwo.promise;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(callCount).toBe(1);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    // First open queues a refresh via queueIfStarted because the initial fetch already completed.
    await vi.advanceTimersByTimeAsync(120);
    expect(callCount).toBe(2);

    // Overlapping burst arrives while refreshOne is in flight, and its 120ms debounce finishes
    // BEFORE refreshOne resolves.
    conn.emit('item.changed', { pillar: 'mail' });
    await vi.advanceTimersByTimeAsync(120);
    // Must not start a concurrent third fetch while refreshOne is still in flight.
    expect(callCount).toBe(2);

    // Once refreshOne finishes, coalescedRefresher must re-run immediately without another 120ms wait.
    refreshOne.resolve('from-burst-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(callCount).toBe(3);

    refreshTwo.resolve('from-burst-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(queryClient.getQueryData(['mail', userID, 'messages'])).toBe('from-burst-2');
  });

  it('re-runs after the debounce timer when an overlapping burst timer finishes after the active refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const refreshOne = createDeferred<string>();
    let callCount = 0;
    observeQuery(queryClient, ['mail', userID, 'messages'], () => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve('initial');
      if (callCount === 2) return refreshOne.promise;
      return Promise.resolve(`v${callCount}`);
    });
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(120);
    expect(callCount).toBe(2);

    // Overlapping event arrives while refreshOne is in flight, then refreshOne finishes 50ms later
    // (before the 120ms debounce expires).
    conn.emit('item.changed', { pillar: 'mail' });
    await vi.advanceTimersByTimeAsync(50);
    refreshOne.resolve('from-burst-1');
    await vi.advanceTimersByTimeAsync(0);
    // Should still wait the remaining 70ms of the debounce window.
    expect(callCount).toBe(2);

    await vi.advanceTimersByTimeAsync(70);
    expect(callCount).toBe(3);
  });

  it('does not queue on initial open when no mail or birthday query has started', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    // Seed inactive cache entry (not observed, so not active) and start dispatcher.
    queryClient.setQueryData(['mail', userID, 'messages'], 'cached');
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    dispatcher.start();
    transport.latest().open();
    await vi.advanceTimersByTimeAsync(500);

    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('coalesces rapid tasks SSE bursts and scopes event-deleted notice refreshes to Calendar/Contacts or active notices', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const firstRefresh = createDeferred<string>();
    const secondRefresh = createDeferred<string>();
    const signals: AbortSignal[] = [];
    let taskListCalls = 0;

    const observer = observeQuery(queryClient, ['tasks', userID, 'list', 'board', 'UTC'], ({ signal }) => {
      signals.push(signal);
      taskListCalls += 1;
      if (taskListCalls === 1) return Promise.resolve('initial');
      if (taskListCalls === 2) return firstRefresh.promise;
      return secondRefresh.promise;
    });

    let noticeData: Array<{ id: string; follow_event_deleted?: boolean }> = [{ id: 't1', follow_event_deleted: false }];
    const noticesFetch = vi.fn(async () => noticeData);
    observeQuery(queryClient, ['task-event-deleted-notices', userID, 'UTC'], noticesFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(taskListCalls).toBe(1);
    expect(noticesFetch).toHaveBeenCalledTimes(1);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(120);
    expect(taskListCalls).toBe(2);
    expect(noticesFetch).toHaveBeenCalledTimes(2);
    noticesFetch.mockClear();

    // A second tasks SSE event arrives while the first refresh is still in flight.
    // Because no task is currently flagged follow_event_deleted, noticesFetch must NOT run.
    conn.emit('item.changed', { pillar: 'tasks' });
    await vi.advanceTimersByTimeAsync(120);
    expect(taskListCalls).toBe(2);
    expect(noticesFetch).not.toHaveBeenCalled();

    firstRefresh.resolve('only-first-delete');
    await vi.advanceTimersByTimeAsync(0);
    expect(taskListCalls).toBe(3);

    secondRefresh.resolve('both-deletes');
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('both-deletes');
    expect(noticesFetch).not.toHaveBeenCalled();

    // Calendar/Contacts SSE DOES coalesce-refresh event-deleted notices.
    noticeData = [{ id: 't1', follow_event_deleted: true }];
    conn.emit('item.changed', { pillar: 'calendar' });
    conn.emit('item.changed', { pillar: 'contacts' });
    await vi.advanceTimersByTimeAsync(120);
    expect(noticesFetch).toHaveBeenCalledTimes(1);

    // Once a flagged notice exists, a tasks SSE event refreshes notices so another tab's Keep/Delete clears it.
    noticesFetch.mockClear();
    noticeData = [{ id: 't1', follow_event_deleted: false }];
    conn.emit('item.changed', { pillar: 'tasks' });
    await vi.advanceTimersByTimeAsync(120);
    expect(noticesFetch).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceEventDispatcher — Mail count patching & preview readiness predicates', () => {
  it('patches Mail folder counts in place without refetching and ignores malformed payloads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const initialFolders: MailFolder[] = [
      {
        id: 'inbox',
        account_id: 'acc-1',
        delimiter: '/',
        display_name: 'Inbox',
        imap_name: 'INBOX',
        role: 'inbox',
        selectable: true,
        unread_count: 2,
        total_count: 10,
      },
      {
        id: 'archive',
        account_id: 'acc-1',
        delimiter: '/',
        display_name: 'Archive',
        imap_name: 'Archive',
        role: 'archive',
        selectable: true,
        unread_count: 0,
        total_count: 40,
      },
    ];
    const foldersFetch = vi.fn(async () => initialFolders);
    observeQuery(queryClient, mailFoldersKey(userID), foldersFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(foldersFetch).toHaveBeenCalledTimes(1);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    // Drain initial queueIfStarted refresh.
    await vi.advanceTimersByTimeAsync(120);
    foldersFetch.mockClear();

    conn.emit('mail.counts_updated', {
      folders: [{ folder_id: 'inbox', unread_count: 5, total_count: 13 }],
    });
    await vi.advanceTimersByTimeAsync(500);

    expect(foldersFetch).not.toHaveBeenCalled();
    expect(queryClient.getQueryData<MailFolder[]>(mailFoldersKey(userID))).toEqual([
      expect.objectContaining({ id: 'inbox', unread_count: 5, total_count: 13 }),
      expect.objectContaining({ id: 'archive', unread_count: 0, total_count: 40 }),
    ]);

    // Malformed payloads must not throw or alter cached folders.
    conn.emit('mail.counts_updated', '{not-json');
    conn.emit('mail.counts_updated', { folders: 'invalid' });
    expect(queryClient.getQueryData<MailFolder[]>(mailFoldersKey(userID))?.[0]?.unread_count).toBe(5);
  });

  it('invalidates Drive previews and video metadata only when readiness predicates match', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const pendingThumbFetch = vi.fn(async () => ({ retryAfter: 2 }));
    const readyThumbFetch = vi.fn(async () => ({ url: 'blob:ready' }));
    const pendingPreviewFetch = vi.fn(async () => ({ retryAfter: 3 }));
    const pendingVideoMetaFetch = vi.fn(async () => ({ video_metadata_pending: true }));
    const readyVideoMetaFetch = vi.fn(async () => ({ video_metadata_pending: false }));

    observeQuery(queryClient, ['drive', 'thumbnail', userID, 'item-pending'], pendingThumbFetch);
    observeQuery(queryClient, ['drive', 'thumbnail', userID, 'item-ready'], readyThumbFetch);
    observeQuery(queryClient, ['drive', 'preview', userID, 'item-display'], pendingPreviewFetch);
    observeQuery(queryClient, ['drive', 'preview-metadata', userID, 'item-pending'], pendingVideoMetaFetch);
    observeQuery(queryClient, ['drive', 'preview-metadata', userID, 'item-ready'], readyVideoMetaFetch);
    await vi.advanceTimersByTimeAsync(0);

    pendingThumbFetch.mockClear();
    readyThumbFetch.mockClear();
    pendingPreviewFetch.mockClear();
    pendingVideoMetaFetch.mockClear();
    readyVideoMetaFetch.mockClear();

    dispatcher.start();
    const conn = transport.latest();
    conn.open();

    // Thumbnail ready for item-pending: invalidates pending thumbnail AND pending video metadata.
    conn.emit('preview.ready', { item_id: 'item-pending', variant: 'thumb', display_preview: false });
    // Thumbnail ready for item-ready: neither thumbnail (no retryAfter) nor video metadata (pending=false) invalidates.
    conn.emit('preview.ready', { item_id: 'item-ready', variant: 'thumb', display_preview: false });
    // Display preview ready: invalidates ['drive', 'preview', ...] only, NOT preview-metadata.
    conn.emit('preview.ready', { item_id: 'item-display', variant: 'thumb', display_preview: true });
    // Non-thumb variant or malformed JSON: ignored.
    conn.emit('preview.ready', { item_id: 'item-pending', variant: 'pdf' });
    conn.emit('preview.ready', '{bad');
    await vi.advanceTimersByTimeAsync(0);

    expect(pendingThumbFetch).toHaveBeenCalledTimes(1);
    expect(readyThumbFetch).not.toHaveBeenCalled();
    expect(pendingPreviewFetch).toHaveBeenCalledTimes(1);
    expect(pendingVideoMetaFetch).toHaveBeenCalledTimes(1);
    expect(readyVideoMetaFetch).not.toHaveBeenCalled();
  });
});

describe('WorkspaceEventDispatcher — cross-Pillar invalidation, jobs, reconnects & Note subscriptions', () => {
  it('handles Drive↔Notes cross-invalidation, storage-usage coalescing, attachment filtering, and typed Note refreshes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const driveFetch = vi.fn(async () => 'drive');
    const notesFetch = vi.fn(async () => 'notes');
    const usageFetch = vi.fn(async () => 'usage');
    const capabilitiesFetch = vi.fn(async () => 'caps');
    const selfAttachmentsFetch = vi.fn(async () => 'self-att');
    const otherAttachmentsFetch = vi.fn(async () => 'other-att');
    const contactsFetch = vi.fn(async () => 'contacts');
    const birthdaysFetch = vi.fn(async () => 'birthdays');

    observeQuery(queryClient, ['drive', userID, 'list'], driveFetch);
    observeQuery(queryClient, ['notes', userID, 'list'], notesFetch);
    observeQuery(queryClient, ['storage-usage', userID], usageFetch);
    observeQuery(queryClient, ['capabilities', userID], capabilitiesFetch);
    observeQuery(queryClient, ['note-attachments', userID, 'note-1'], selfAttachmentsFetch);
    observeQuery(queryClient, ['note-attachments', userID, 'note-2'], otherAttachmentsFetch);
    observeQuery(queryClient, ['contacts', userID, 'list'], contactsFetch);
    observeQuery(queryClient, ['calendar-birthdays', userID], birthdaysFetch);
    await vi.advanceTimersByTimeAsync(0);

    const note1Signals: boolean[] = [];
    const note2Signals: boolean[] = [];
    const unsub1 = dispatcher.subscribeNoteRefresh('note-1', (reconnect) => note1Signals.push(reconnect));
    const unsub2 = dispatcher.subscribeNoteRefresh('note-2', (reconnect) => note2Signals.push(reconnect));
    cleanups.push(unsub1, unsub2);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    // Initial open notifies all note subscribers with reconnect=false and drains birthday (120ms) + storage-usage (200ms) queueIfStarted.
    await vi.advanceTimersByTimeAsync(200);
    expect(note1Signals).toEqual([false]);
    expect(note2Signals).toEqual([false]);

    driveFetch.mockClear();
    notesFetch.mockClear();
    usageFetch.mockClear();
    capabilitiesFetch.mockClear();
    selfAttachmentsFetch.mockClear();
    otherAttachmentsFetch.mockClear();
    contactsFetch.mockClear();
    birthdaysFetch.mockClear();
    note1Signals.length = 0;
    note2Signals.length = 0;

    // 1. Drive item.changed for note-1: cross-invalidates Drive (coalesced 120ms) + Notes, skips note-1's own attachments,
    // invalidates note-2's attachments, coalesces storage-usage over 200ms, and notifies only note-1.
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'note-1' });
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'note-1' });
    await vi.advanceTimersByTimeAsync(0);

    expect(driveFetch).not.toHaveBeenCalled();
    expect(notesFetch).toHaveBeenCalled();
    expect(selfAttachmentsFetch).not.toHaveBeenCalled();
    expect(otherAttachmentsFetch).toHaveBeenCalled();
    expect(usageFetch).not.toHaveBeenCalled();
    expect(note1Signals).toEqual([false, false]);
    expect(note2Signals).toEqual([]);

    await vi.advanceTimersByTimeAsync(120);
    expect(driveFetch).toHaveBeenCalledTimes(1);
    expect(usageFetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(80);
    expect(usageFetch).toHaveBeenCalledTimes(1);

    // 2. Drive storage change invalidates capabilities, queues storage-usage, and broadcasts reconnect=true to all notes.
    usageFetch.mockClear();
    note1Signals.length = 0;
    note2Signals.length = 0;
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'storage' });
    await vi.advanceTimersByTimeAsync(200);
    expect(capabilitiesFetch).toHaveBeenCalledTimes(1);
    expect(usageFetch).toHaveBeenCalledTimes(1);
    expect(note1Signals).toEqual([true]);
    expect(note2Signals).toEqual([true]);

    // 3. Drive sync.status cross-invalidates Drive + Notes without touching storage-usage or Note refresh.
    driveFetch.mockClear();
    notesFetch.mockClear();
    usageFetch.mockClear();
    note1Signals.length = 0;
    note2Signals.length = 0;
    conn.emit('sync.status', { pillar: 'drive' });
    await vi.advanceTimersByTimeAsync(250);
    expect(driveFetch).toHaveBeenCalledTimes(1);
    expect(notesFetch).toHaveBeenCalledTimes(1);
    expect(usageFetch).not.toHaveBeenCalled();
    expect(note1Signals).toEqual([]);
    expect(note2Signals).toEqual([]);

    // 4. Notes note_folder change cross-invalidates Notes + Drive (coalesced 120ms) and broadcasts reconnect=false to all notes.
    driveFetch.mockClear();
    notesFetch.mockClear();
    conn.emit('item.changed', { pillar: 'notes', resource_type: 'note_folder' });
    await vi.advanceTimersByTimeAsync(0);
    expect(notesFetch).toHaveBeenCalledTimes(1);
    expect(driveFetch).not.toHaveBeenCalled();
    expect(note1Signals).toEqual([false]);
    expect(note2Signals).toEqual([false]);
    await vi.advanceTimersByTimeAsync(120);
    expect(driveFetch).toHaveBeenCalledTimes(1);

    // 5. Contacts change invalidates contacts and queues coalesced birthday refresh.
    conn.emit('item.changed', { pillar: 'contacts' });
    await vi.advanceTimersByTimeAsync(0);
    expect(contactsFetch).toHaveBeenCalledTimes(1);
    expect(birthdaysFetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120);
    expect(birthdaysFetch).toHaveBeenCalledTimes(1);

    // 6. Unsubscribing stops further note signals; prototype pillar names are safely ignored/treated as query keys.
    unsub1();
    note1Signals.length = 0;
    note2Signals.length = 0;
    conn.emit('item.changed', { pillar: 'constructor' });
    conn.emit('item.changed', { pillar: 'notes', resource_type: 'note_folder' });
    await vi.advanceTimersByTimeAsync(0);
    expect(note1Signals).toEqual([]);
    expect(note2Signals).toEqual([false]);
  });

  it('handles job.updated search debouncing and calendar feed invalidation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const jobsFetch = vi.fn(async () => 'jobs');
    const calSyncFetch = vi.fn(async () => 'cal-sync');
    const driveSearchFetch = vi.fn(async () => 'search');
    const inviteFetch = vi.fn(async () => 'invitation');

    observeQuery(queryClient, ['jobs', userID], jobsFetch);
    observeQuery(queryClient, ['calendar', userID, 'sync-connections'], calSyncFetch);
    observeQuery(queryClient, ['drive', userID, 'search', 'foo'], driveSearchFetch);
    observeQuery(queryClient, ['mail', userID, 'invitation', 'msg-1'], inviteFetch);
    await vi.advanceTimersByTimeAsync(0);

    jobsFetch.mockClear();
    calSyncFetch.mockClear();
    driveSearchFetch.mockClear();
    inviteFetch.mockClear();

    dispatcher.start();
    const conn = transport.latest();
    conn.open({ latestSeq: 0n });

    conn.emit('job.updated', { kind: 'sync.calendar_feed', status: 'running' });
    conn.emit('job.updated', { kind: 'mail.auto_apply_calendar_invite', status: 'running' });
    expect(inviteFetch).not.toHaveBeenCalled();
    conn.emit('job.updated', { kind: 'mail.auto_apply_calendar_invite', status: 'succeeded' });
    expect(inviteFetch).toHaveBeenCalledTimes(1);
    conn.emit('job.updated', { kind: 'drive.search.extract', status: 'running' });
    conn.emit('job.updated', { kind: 'drive.search.extract', status: 'succeeded' });
    await vi.advanceTimersByTimeAsync(60);
    conn.emit('job.updated', { kind: 'drive.search.rebuild', status: 'succeeded' });
    await vi.advanceTimersByTimeAsync(99);

    expect(jobsFetch).toHaveBeenCalled();
    expect(calSyncFetch).toHaveBeenCalledTimes(1);
    expect(driveSearchFetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(driveSearchFetch).toHaveBeenCalledTimes(1);
  });

  it('coalesces mail accounts refreshes on mail search archive backfill and purge job.updated events', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const accountsFetch = vi.fn(async () => ['acct']);
    const mailListFetch = vi.fn(async () => ['msg']);

    observeQuery(queryClient, ['mail', userID, 'accounts'], accountsFetch);
    observeQuery(queryClient, ['mail', userID, 'list'], mailListFetch);
    await vi.advanceTimersByTimeAsync(0);

    accountsFetch.mockClear();
    mailListFetch.mockClear();

    dispatcher.start();
    const conn = transport.latest();
    conn.open({ latestSeq: 0n });
    await vi.advanceTimersByTimeAsync(120);
    accountsFetch.mockClear();
    mailListFetch.mockClear();

    // Rapid backfill progress events coalesce into one mail accounts refetch without touching mail lists.
    conn.emit('job.updated', { kind: 'maintenance.mail_search_archive_backfill', status: 'running' });
    await vi.advanceTimersByTimeAsync(60);
    conn.emit('job.updated', { kind: 'maintenance.mail_search_archive_backfill', status: 'running' });
    await vi.advanceTimersByTimeAsync(119);
    expect(accountsFetch).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(accountsFetch).toHaveBeenCalledTimes(1);
    expect(mailListFetch).not.toHaveBeenCalled();

    // Purge updates also refresh mail accounts cleanly.
    conn.emit('job.updated', { kind: 'maintenance.mail_search_archive_purge', status: 'succeeded' });
    await vi.advanceTimersByTimeAsync(120);
    expect(accountsFetch).toHaveBeenCalledTimes(2);
    expect(mailListFetch).not.toHaveBeenCalled();

    // A continuous stream of backfill progress events faster than the 120ms debounce
    // must still flush at maxWaitMs (600ms) instead of starving live UI updates.
    accountsFetch.mockClear();
    for (let i = 0; i < 10; i++) {
      conn.emit('job.updated', { kind: 'maintenance.mail_search_archive_backfill', status: 'running' });
      await vi.advanceTimersByTimeAsync(60);
    }
    expect(accountsFetch).toHaveBeenCalledTimes(1);
    expect(mailListFetch).not.toHaveBeenCalled();
  });

  it('broadcasts reconnect and resync.required refreshes and supports StrictMode stop/restart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const mailFetch = vi.fn(async () => 'mail');
    const birthdaysFetch = vi.fn(async () => 'birthdays');
    const driveFetch = vi.fn(async () => 'drive');
    const contactsFetch = vi.fn(async () => 'contacts');

    observeQuery(queryClient, ['mail', userID, 'list'], mailFetch);
    observeQuery(queryClient, ['calendar-birthdays', userID], birthdaysFetch);
    observeQuery(queryClient, ['drive', userID, 'list'], driveFetch);
    observeQuery(queryClient, ['contacts', userID, 'list'], contactsFetch);
    await vi.advanceTimersByTimeAsync(0);

    const noteSignals: boolean[] = [];
    const unsub = dispatcher.subscribeNoteRefresh('note-1', (reconnect) => noteSignals.push(reconnect));
    cleanups.push(unsub);

    // Simulate StrictMode start -> stop -> start while preserving subscriptions.
    dispatcher.start();
    dispatcher.stop();
    dispatcher.start();
    expect(transport.handles).toHaveLength(2);
    expect(transport.handles[0]?.connection.signal.aborted).toBe(true);

    const conn1 = transport.latest();
    conn1.open();
    await vi.advanceTimersByTimeAsync(120);

    mailFetch.mockClear();
    birthdaysFetch.mockClear();
    driveFetch.mockClear();
    contactsFetch.mockClear();
    noteSignals.length = 0;

    // Trigger resync.required: active non-coalesced queries invalidate immediately;
    // drive, mail & birthdays go through 120ms coalescedRefresher; note subscribers get reconnect=true.
    conn1.emit('resync.required', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(contactsFetch).toHaveBeenCalledTimes(1);
    expect(driveFetch).not.toHaveBeenCalled();
    expect(mailFetch).not.toHaveBeenCalled();
    expect(birthdaysFetch).not.toHaveBeenCalled();
    expect(noteSignals).toEqual([true]);

    await vi.advanceTimersByTimeAsync(120);
    expect(driveFetch).toHaveBeenCalledTimes(1);
    expect(mailFetch).toHaveBeenCalledTimes(1);
    expect(birthdaysFetch).toHaveBeenCalledTimes(1);

    // Drop connection and reconnect after backoff.
    mailFetch.mockClear();
    birthdaysFetch.mockClear();
    driveFetch.mockClear();
    contactsFetch.mockClear();
    noteSignals.length = 0;

    conn1.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatcher.getStatus()).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(1000);
    const conn2 = transport.latest();
    conn2.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatcher.getStatus()).toBe('connected');
    expect(contactsFetch).toHaveBeenCalledTimes(1);
    expect(driveFetch).not.toHaveBeenCalled();
    expect(noteSignals).toEqual([true]);

    await vi.advanceTimersByTimeAsync(120);
    expect(driveFetch).toHaveBeenCalledTimes(1);
    expect(mailFetch).toHaveBeenCalledTimes(1);
    expect(birthdaysFetch).toHaveBeenCalledTimes(1);
  });

  it('waits for an in-flight infinite query fetchNextPage before coalesced SSE refresh cancels it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();
    type Page = { items: string[]; next?: string };
    const page2Deferred = createDeferred<Page>();
    const fetchPage = vi.fn(({ pageParam }: { pageParam: string | undefined }): Promise<Page> => {
      if (!pageParam) {
        return Promise.resolve({ items: ['p1'], next: 'c2' });
      }
      return page2Deferred.promise;
    });

    const observer = new InfiniteQueryObserver<
      Page,
      Error,
      InfiniteData<Page, string | undefined>,
      readonly unknown[],
      string | undefined
    >(queryClient, {
      queryKey: ['tasks', userID, 'paged', 'archive', 'UTC', 50],
      initialPageParam: undefined,
      getNextPageParam: (page) => page.next,
      queryFn: ({ pageParam }) => fetchPage({ pageParam }),
    });
    cleanups.push(observer.subscribe(() => {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(1);

    // SSE open queues a coalesced tasks refresh while the user clicks Load more (fetchNextPage).
    dispatcher.start();
    transport.latest().open();
    const nextPagePromise = observer.fetchNextPage();

    // Advance past the 120ms coalesced refresh timer while page 2 is still in flight.
    await vi.advanceTimersByTimeAsync(200);

    // Resolve page 2 and ensure both pages survive the subsequent coalesced invalidation.
    page2Deferred.resolve({ items: ['p2'] });
    await nextPagePromise;
    await vi.advanceTimersByTimeAsync(0);

    const pages = observer.getCurrentResult().data?.pages ?? [];
    expect(pages).toHaveLength(2);
    expect(pages.flatMap((p) => p.items)).toEqual(['p1', 'p2']);
  });

  it('refreshes storage-usage on initial stream open if started and re-runs after overlapping Drive bursts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const refreshOne = createDeferred<string>();
    const refreshTwo = createDeferred<string>();
    let calls = 0;

    const observer = observeQuery(queryClient, ['storage-usage', userID], () => {
      calls += 1;
      if (calls === 1) return Promise.resolve('normal');
      if (calls === 2) return refreshOne.promise;
      return refreshTwo.promise;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // Stream opens after the initial usage query already completed, so queueIfStarted catches any
    // Drive change that committed before the SSE stream registered on the server.
    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);

    // A Drive item.changed burst arrives while refreshOne is still in flight; once refreshOne
    // resolves, storage-usage must re-run immediately to pick up the newer totals.
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'itm-1' });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBe(2);

    refreshOne.resolve('warning');
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);

    refreshTwo.resolve('exceeded');
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('exceeded');
  });

  it('cancels an in-flight initial Drive folder-tree infinite query when Drive item.changed arrives mid-fetch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    type Page = { items: string[]; next?: string };
    const staleInitial = createDeferred<Page>();
    const signals: AbortSignal[] = [];
    let calls = 0;

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(120);

    const observer = new InfiniteQueryObserver<
      Page,
      Error,
      InfiniteData<Page, string | undefined>,
      readonly unknown[],
      string | undefined
    >(queryClient, {
      queryKey: ['drive', userID, 'folder-files', true, { sort: 'name', order: 'asc', show_hidden: false }],
      initialPageParam: undefined,
      getNextPageParam: (page) => page.next,
      queryFn: ({ signal }) => {
        signals.push(signal);
        calls += 1;
        if (calls === 1) return staleInitial.promise;
        return Promise.resolve({ items: ['HiddenOnly', 'OnlyFiles', 'Reports'] });
      },
    });
    cleanups.push(observer.subscribe(() => {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(observer.getCurrentResult().status).toBe('pending');
    expect(signals[0]?.aborted).toBe(false);

    // A burst of Drive item.changed events arrives while the initial folder-tree
    // fetch is still pending (status === 'pending', data === undefined).
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'itm-1' });
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'itm-2' });
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'itm-3' });
    await vi.advanceTimersByTimeAsync(119);
    expect(calls).toBe(1);
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    // Coalesced refresher cancels the stale pending fetch and starts one fresh fetch.
    expect(signals[0]?.aborted).toBe(true);
    expect(calls).toBe(2);
    expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toEqual([
      'HiddenOnly',
      'OnlyFiles',
      'Reports',
    ]);

    // Resolving the aborted stale fetch late must not overwrite the fresh list.
    staleInitial.resolve({ items: ['Reports'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toEqual([
      'HiddenOnly',
      'OnlyFiles',
      'Reports',
    ]);
  });

  it('preserves Drive infinite-query fetchNextPage pagination during coalesced SSE refreshes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    type Page = { items: string[]; next?: string };
    const page2Deferred = createDeferred<Page>();
    const fetchPage = vi.fn(({ pageParam }: { pageParam: string | undefined }): Promise<Page> => {
      if (!pageParam) return Promise.resolve({ items: ['Folder A'], next: 'cursor-2' });
      return page2Deferred.promise;
    });

    const observer = new InfiniteQueryObserver<
      Page,
      Error,
      InfiniteData<Page, string | undefined>,
      readonly unknown[],
      string | undefined
    >(queryClient, {
      queryKey: ['drive', userID, null, true, { sort: 'name', order: 'asc', show_hidden: false }],
      initialPageParam: undefined,
      getNextPageParam: (page) => page.next,
      queryFn: ({ pageParam }) => fetchPage({ pageParam }),
    });
    cleanups.push(observer.subscribe(() => {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(1);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    const nextPagePromise = observer.fetchNextPage();
    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'itm-1' });
    await vi.advanceTimersByTimeAsync(200);

    page2Deferred.resolve({ items: ['Folder B'] });
    await nextPagePromise;
    await vi.advanceTimersByTimeAsync(0);

    const pages = observer.getCurrentResult().data?.pages ?? [];
    expect(pages).toHaveLength(2);
    expect(pages.flatMap((p) => p.items)).toEqual(['Folder A', 'Folder B']);
    // After fetchNextPage finishes, the queued coalesced refresh must still run and refetch both pages.
    expect(fetchPage).toHaveBeenCalledTimes(4);
  });

  it('still invalidates open Drive lightbox preview-metadata and preview-version-check on Drive and Notes changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const previewMetaFetch = vi.fn(async () => ({ etag: 'v1' }));
    const versionCheckFetch = vi.fn(async () => ({ changed: false }));

    observeQuery(queryClient, ['drive', 'preview-metadata', userID, 'item-1', false], previewMetaFetch);
    observeQuery(queryClient, ['drive', 'preview-version-check', '/api/v1/drive/items/item-1/content', 'v1'], versionCheckFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(120);
    previewMetaFetch.mockClear();
    versionCheckFetch.mockClear();

    conn.emit('item.changed', { pillar: 'drive', resource_type: 'item', resource_id: 'item-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(previewMetaFetch).toHaveBeenCalledTimes(1);
    expect(versionCheckFetch).toHaveBeenCalledTimes(1);

    previewMetaFetch.mockClear();
    versionCheckFetch.mockClear();

    conn.emit('item.changed', { pillar: 'notes', resource_type: 'note', resource_id: 'item-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(previewMetaFetch).toHaveBeenCalledTimes(1);
    expect(versionCheckFetch).toHaveBeenCalledTimes(1);
  });

  it('routes notes/scratchpad item.changed directly to the scratchpad session without invalidating Drive or Notes lists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const notesListFetch = vi.fn(async () => ({ items: [] }));
    const driveListFetch = vi.fn(async () => ({ items: [] }));
    observeQuery(queryClient, ['notes', userID, 'list'], notesListFetch);
    observeQuery(queryClient, ['drive', userID], driveListFetch);
    await vi.advanceTimersByTimeAsync(0);

    const onScratchpadRefresh = vi.fn();
    const onOtherNoteRefresh = vi.fn();
    cleanups.push(dispatcher.subscribeNoteRefresh('scratchpad', onScratchpadRefresh));
    cleanups.push(dispatcher.subscribeNoteRefresh('itm_other', onOtherNoteRefresh));

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    notesListFetch.mockClear();
    driveListFetch.mockClear();
    onScratchpadRefresh.mockClear();
    onOtherNoteRefresh.mockClear();

    conn.emit('item.changed', { pillar: 'notes', resource_type: 'scratchpad', resource_id: 'scratchpad' });
    await vi.advanceTimersByTimeAsync(200);

    expect(onScratchpadRefresh).toHaveBeenCalledTimes(1);
    expect(onScratchpadRefresh).toHaveBeenCalledWith(false);
    expect(onOtherNoteRefresh).not.toHaveBeenCalled();
    expect(notesListFetch).not.toHaveBeenCalled();
    expect(driveListFetch).not.toHaveBeenCalled();
  });

  it('invalidates notification dismissals immediately on notifications item.changed without invalidating unrelated queries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const dismissalsFetch = vi.fn(async () => []);
    const driveListFetch = vi.fn(async () => ({ items: [] }));
    observeQuery(queryClient, ['notifications', 'dismissals', userID], dismissalsFetch);
    observeQuery(queryClient, ['drive', userID], driveListFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    dismissalsFetch.mockClear();
    driveListFetch.mockClear();

    conn.emit('item.changed', {
      pillar: 'notifications',
      resource_type: 'notification_dismissal',
      resource_id: 'storage:workspace',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(dismissalsFetch).toHaveBeenCalledTimes(1);
    expect(driveListFetch).not.toHaveBeenCalled();
  });
});

describe('WorkspaceEventDispatcher — sequence-gated Drive initial SSE catch-up', () => {
  it('skips initial Drive refetch when completed or in-flight Drive queries match the SSE sequence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const completedKey = ['drive', userID, 'folder-1', false, { sort: 'name', order: 'asc' }] as const;
    const inFlightKey = ['drive', userID, null, true, { sort: 'name', order: 'asc' }] as const;
    const inFlightDeferred = createDeferred<string>();

    const completedFetch = vi.fn(async () => {
      recordDriveQuerySeqValue(queryClient, completedKey, 42n);
      return 'completed-v1';
    });
    const inFlightSignals: AbortSignal[] = [];
    const inFlightFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      inFlightSignals.push(signal);
      const result = await inFlightDeferred.promise;
      recordDriveQuerySeqValue(queryClient, inFlightKey, 42n, { signal });
      return result;
    });
    const previewMetaFetch = vi.fn(async () => ({ etag: 'v1' }));

    observeQuery(queryClient, completedKey, completedFetch);
    observeQuery(queryClient, inFlightKey, inFlightFetch);
    observeQuery(queryClient, ['drive', 'preview-metadata', userID, 'item-1', false], previewMetaFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(completedFetch).toHaveBeenCalledTimes(1);
    expect(inFlightFetch).toHaveBeenCalledTimes(1);
    expect(previewMetaFetch).toHaveBeenCalledTimes(1);

    dispatcher.start();
    transport.latest().open({ latestSeq: 42n });
    await vi.advanceTimersByTimeAsync(250);

    // Neither completed nor in-flight query is canceled or refetched on a quiet open.
    expect(completedFetch).toHaveBeenCalledTimes(1);
    expect(inFlightFetch).toHaveBeenCalledTimes(1);
    expect(inFlightSignals[0]?.aborted).toBe(false);
    expect(previewMetaFetch).toHaveBeenCalledTimes(1);

    // Resolving the in-flight query at the same sequence must not trigger a refetch.
    inFlightDeferred.resolve('tree-v1');
    await vi.advanceTimersByTimeAsync(250);
    expect(completedFetch).toHaveBeenCalledTimes(1);
    expect(inFlightFetch).toHaveBeenCalledTimes(1);
    expect(previewMetaFetch).toHaveBeenCalledTimes(1);
  });

  it('catches up completed Drive queries when SSE reports a newer 64-bit sequence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const listKey = ['drive', userID, 'folder-1', false, { sort: 'name', order: 'asc' }] as const;
    let calls = 0;
    const listFetch = vi.fn(async () => {
      calls += 1;
      const seq = calls === 1 ? 9007199254740998n : 9007199254740999n;
      recordDriveQuerySeqValue(queryClient, listKey, seq);
      return `v${calls}`;
    });
    const previewMetaFetch = vi.fn(async () => ({ etag: 'v1' }));
    const versionCheckFetch = vi.fn(async () => ({ changed: false }));

    const observer = observeQuery(queryClient, listKey, listFetch);
    observeQuery(queryClient, ['drive', 'preview-metadata', userID, 'item-1', false], previewMetaFetch);
    observeQuery(queryClient, ['drive', 'preview-version-check', '/api/v1/drive/items/item-1/content', 'v1'], versionCheckFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(listFetch).toHaveBeenCalledTimes(1);
    previewMetaFetch.mockClear();
    versionCheckFetch.mockClear();

    dispatcher.start();
    transport.latest().open({ latestSeq: 9007199254740999n });

    await vi.advanceTimersByTimeAsync(119);
    expect(listFetch).toHaveBeenCalledTimes(1);
    expect(previewMetaFetch).toHaveBeenCalledTimes(1);
    expect(versionCheckFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(listFetch).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toBe('v2');

    // Once caught up to 9007199254740999n, no further refetches occur.
    await vi.advanceTimersByTimeAsync(500);
    expect(listFetch).toHaveBeenCalledTimes(2);
  });

  it('catches up an in-flight Drive query when it resolves with a sequence older than initial SSE open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const listKey = ['drive', userID, 'folder-large', false, { sort: 'name', order: 'asc' }] as const;
    const staleResponse = createDeferred<string>();
    let calls = 0;

    const observer = observeQuery(queryClient, listKey, async ({ signal }) => {
      calls += 1;
      if (calls === 1) {
        const value = await staleResponse.promise;
        recordDriveQuerySeqValue(queryClient, listKey, 42n, { signal });
        return value;
      }
      recordDriveQuerySeqValue(queryClient, listKey, 43n, { signal });
      return 'fresh-after-race';
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // SSE opens while the initial listing is still in flight, reporting seq 43.
    dispatcher.start();
    transport.latest().open({ latestSeq: 43n });
    await vi.advanceTimersByTimeAsync(250);
    // In-flight fetch is NOT blindly canceled before its sequence is known.
    expect(calls).toBe(1);

    // The in-flight response finally arrives with stale seq 42 (< 43).
    staleResponse.resolve('stale-snapshot');
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('stale-snapshot');

    // Coalesced Drive catch-up runs 120ms later and brings the listing to seq 43.
    await vi.advanceTimersByTimeAsync(120);
    expect(calls).toBe(2);
    expect(observer.getCurrentResult().data).toBe('fresh-after-race');

    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
  });

  it('preserves pagination when page 1 predates SSE open and page 2 resolves at the newer sequence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    type Page = { items: string[]; next?: string };
    const queryKey = ['drive', userID, 'folder-paged', false, { sort: 'name', order: 'asc' }] as const;
    const page2Deferred = createDeferred<Page>();
    let page1Calls = 0;
    let page2Calls = 0;

    const observer = new InfiniteQueryObserver<
      Page,
      Error,
      InfiniteData<Page, string | undefined>,
      readonly unknown[],
      string | undefined
    >(queryClient, {
      queryKey,
      initialPageParam: undefined,
      getNextPageParam: (page) => page.next,
      queryFn: async ({ pageParam, signal }) => {
        if (!pageParam) {
          page1Calls += 1;
          const seq = page1Calls === 1 ? 42n : 43n;
          recordDriveQuerySeqValue(queryClient, queryKey, seq, { isNextPage: false, signal });
          return { items: [page1Calls === 1 ? 'OldPage1' : 'NewPage1'], next: 'c2' };
        }
        page2Calls += 1;
        if (page2Calls === 1) {
          const page = await page2Deferred.promise;
          recordDriveQuerySeqValue(queryClient, queryKey, 43n, { isNextPage: true, signal });
          return page;
        }
        recordDriveQuerySeqValue(queryClient, queryKey, 43n, { isNextPage: true, signal });
        return { items: ['FreshPage2'] };
      },
    });
    cleanups.push(observer.subscribe(() => {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(page1Calls).toBe(1);

    // User begins loading page 2 while SSE opens at seq 43 (page 1 was seq 42).
    const nextPagePromise = observer.fetchNextPage();
    dispatcher.start();
    transport.latest().open({ latestSeq: 43n });
    await vi.advanceTimersByTimeAsync(200);
    // preservePagination waits for fetchNextPage instead of canceling it.
    expect(page1Calls).toBe(1);

    page2Deferred.resolve({ items: ['InitialPage2'] });
    await nextPagePromise;
    await vi.advanceTimersByTimeAsync(0);

    expect(page1Calls).toBe(2);
    expect(page2Calls).toBe(2);
    expect(observer.getCurrentResult().data?.pages.flatMap((p) => p.items)).toEqual(['NewPage1', 'FreshPage2']);

    await vi.advanceTimersByTimeAsync(500);
    expect(page1Calls).toBe(2);
    expect(page2Calls).toBe(2);
  });

  it('marks stale inactive Drive queries without refetching fresh active ones, isolates users, and handles sequence reset on reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    // Seed an inactive stale query (seq 42) and a stale query for another user (seq 1).
    const inactiveKey = ['drive', userID, 'folder-old', false] as const;
    const otherUserKey = ['drive', 'other-user', 'folder-other', false] as const;
    queryClient.setQueryData(inactiveKey, 'old-folder');
    recordDriveQuerySeqValue(queryClient, inactiveKey, 42n);
    const otherUserFetch = vi.fn(async () => {
      recordDriveQuerySeqValue(queryClient, otherUserKey, 1n);
      return 'other-user-data';
    });
    observeQuery(queryClient, otherUserKey, otherUserFetch);

    // Active query for this user is already fresh at seq 43.
    const activeKey = ['drive', userID, 'folder-fresh', false] as const;
    let activeSeq = 43n;
    const activeFetch = vi.fn(async () => {
      recordDriveQuerySeqValue(queryClient, activeKey, activeSeq);
      return `seq-${activeSeq}`;
    });
    observeQuery(queryClient, activeKey, activeFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(activeFetch).toHaveBeenCalledTimes(1);

    dispatcher.start();
    const conn1 = transport.latest();
    conn1.open({ latestSeq: 43n });
    await vi.advanceTimersByTimeAsync(250);

    // Active fresh query is NOT refetched; inactive stale query IS invalidated; other user is ignored.
    expect(activeFetch).toHaveBeenCalledTimes(1);
    expect(otherUserFetch).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(inactiveKey)?.isInvalidated).toBe(true);

    // Simulate a disconnect followed by a server restart / restore with a lower sequence (seq 10).
    // Even if a Drive query refetches while the SSE stream is still backing off in reconnecting state,
    // clearing initialOpenDriveSeq on disconnect must prevent a refetch loop.
    activeSeq = 10n;
    conn1.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatcher.getStatus()).toBe('reconnecting');

    await queryClient.refetchQueries({ queryKey: activeKey });
    expect(activeFetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(activeFetch).toHaveBeenCalledTimes(2);

    // Reconnect still triggers refreshAll() once and never loops on the lower sequence.
    await vi.advanceTimersByTimeAsync(500);
    transport.latest().open({ latestSeq: 10n });
    await vi.advanceTimersByTimeAsync(120);
    expect(activeFetch).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(500);
    expect(activeFetch).toHaveBeenCalledTimes(3);
  });

  it('falls back to queueIfStarted on initial open when X-Outpost-Latest-Seq is absent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const listKey = ['drive', userID, 'folder-no-header', false] as const;
    const listFetch = vi.fn(async () => 'v1');
    observeQuery(queryClient, listKey, listFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(listFetch).toHaveBeenCalledTimes(1);

    dispatcher.start();
    transport.latest().open();
    await vi.advanceTimersByTimeAsync(120);
    expect(listFetch).toHaveBeenCalledTimes(2);
  });

  it('invalidates only mail rule runs and rules on item.changed mail_rule_run without cancelling active message lists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    let messagesAborted = false;
    let messagesDeferred = createDeferred<string>();
    const messagesFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        messagesAborted = true;
      });
      return messagesDeferred.promise;
    });
    const ruleRunsFetch = vi.fn(async () => ['run-v1']);
    const rulesFetch = vi.fn(async () => ['rule-v1']);

    observeQuery(queryClient, mailRuleRunsKey(userID), ruleRunsFetch);
    observeQuery(queryClient, mailRulesKey(userID), rulesFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    ruleRunsFetch.mockClear();
    rulesFetch.mockClear();

    // Start an in-flight active Mail message list fetch AFTER the stream is open.
    observeQuery(queryClient, ['mail', userID, 'messages', 'inbox'], messagesFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesFetch).toHaveBeenCalledTimes(1);

    // Emit item.changed for mail_rule_run.
    conn.emit('item.changed', {
      pillar: 'mail',
      resource_type: 'mail_rule_run',
      resource_id: 'mrr_01',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(ruleRunsFetch).toHaveBeenCalledTimes(1);
    expect(rulesFetch).toHaveBeenCalledTimes(1);
    expect(messagesAborted).toBe(false);
    expect(messagesFetch).toHaveBeenCalledTimes(1);

    messagesDeferred.resolve('messages-v1');
    await vi.advanceTimersByTimeAsync(0);
  });

  it('invalidates only mail unsubscribes and message details on item.changed mail_unsubscribe without cancelling active message lists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    let messagesAborted = false;
    const messagesDeferred = createDeferred<string>();
    const messagesFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        messagesAborted = true;
      });
      return messagesDeferred.promise;
    });
    let conversationsAborted = false;
    const conversationsDeferred = createDeferred<string>();
    const conversationsFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        conversationsAborted = true;
      });
      return conversationsDeferred.promise;
    });
    const unsubscribesFetch = vi.fn(async () => ['mun-v1']);
    const msgOneFetch = vi.fn(async () => ({ id: 'msg_1' }));
    const msgTwoFetch = vi.fn(async () => ({ id: 'msg_2' }));

    const observedEvents: Array<{ userID: string; resourceID?: string }> = [];
    cleanups.push(subscribeMailUnsubscribeEvents((ev) => observedEvents.push(ev)));

    observeQuery(queryClient, mailUnsubscribesKey(userID), unsubscribesFetch);
    observeQuery(queryClient, [...mailMessageDetailPrefixKey(userID), 'msg_1'], msgOneFetch);
    observeQuery(queryClient, [...mailMessageDetailPrefixKey(userID), 'msg_2'], msgTwoFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    unsubscribesFetch.mockClear();
    msgOneFetch.mockClear();
    msgTwoFetch.mockClear();

    // Start in-flight active Mail message and conversation list fetches AFTER the stream is open.
    observeQuery(queryClient, ['mail', userID, 'messages', 'inbox'], messagesFetch);
    observeQuery(queryClient, ['mail', userID, 'conversations', 'inbox'], conversationsFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesFetch).toHaveBeenCalledTimes(1);
    expect(conversationsFetch).toHaveBeenCalledTimes(1);

    // Emit item.changed for mail_unsubscribe.
    conn.emit('item.changed', {
      pillar: 'mail',
      resource_type: 'mail_unsubscribe',
      resource_id: 'mun_01',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(unsubscribesFetch).toHaveBeenCalledTimes(1);
    expect(msgOneFetch).toHaveBeenCalledTimes(1);
    expect(msgTwoFetch).toHaveBeenCalledTimes(1);
    expect(observedEvents).toEqual([{ userID, resourceID: 'mun_01' }]);
    expect(messagesAborted).toBe(false);
    expect(conversationsAborted).toBe(false);
    expect(messagesFetch).toHaveBeenCalledTimes(1);
    expect(conversationsFetch).toHaveBeenCalledTimes(1);

    messagesDeferred.resolve('messages-v1');
    conversationsDeferred.resolve('conversations-v1');
    await vi.advanceTimersByTimeAsync(0);
  });

  it('patches mail.counts_updated.follow_ups live and handles item.changed mail_follow_up without cancelling active message lists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    let messagesAborted = false;
    const messagesDeferred = createDeferred<string>();
    const messagesFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        messagesAborted = true;
      });
      return messagesDeferred.promise;
    });
    let conversationsAborted = false;
    const conversationsDeferred = createDeferred<string>();
    const conversationsFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        conversationsAborted = true;
      });
      return conversationsDeferred.promise;
    });
    const followUpsFetch = vi.fn(async () => ({ due: [], waiting: [], due_count: 0, waiting_count: 0 }));
    const countsFetch = vi.fn(async (): Promise<MailFollowUpCounts> => ({ due_count: 0, waiting_count: 0 }));
    const conversationFetch = vi.fn(async () => ({ id: 'thr_1' }));
    const msgFetch = vi.fn(async () => ({ id: 'msg_1' }));

    observeQuery(queryClient, mailFollowUpsKey(userID), followUpsFetch);
    observeQuery(queryClient, mailFollowUpCountsKey(userID), countsFetch);
    observeQuery(queryClient, ['mail', userID, 'conversation', 'thr_1', 'without-trash'], conversationFetch);
    observeQuery(queryClient, [...mailMessageDetailPrefixKey(userID), 'msg_1'], msgFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    followUpsFetch.mockClear();
    countsFetch.mockClear();
    conversationFetch.mockClear();
    msgFetch.mockClear();

    // Start in-flight active Mail message and conversation list fetches AFTER the stream opens.
    observeQuery(queryClient, ['mail', userID, 'messages', 'inbox'], messagesFetch);
    observeQuery(queryClient, ['mail', userID, 'conversations', 'inbox'], conversationsFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesFetch).toHaveBeenCalledTimes(1);
    expect(conversationsFetch).toHaveBeenCalledTimes(1);

    // 1. mail.counts_updated with follow_ups only patches counts in place without refetching or cancelling lists.
    conn.emit('mail.counts_updated', {
      account_id: 'mac_1',
      folders: [],
      follow_ups: { due_count: 2, waiting_count: 3 },
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(queryClient.getQueryData<MailFollowUpCounts>(mailFollowUpCountsKey(userID))).toEqual({
      due_count: 2,
      waiting_count: 3,
    });
    expect(countsFetch).not.toHaveBeenCalled();
    expect(followUpsFetch).not.toHaveBeenCalled();
    expect(messagesAborted).toBe(false);
    expect(conversationsAborted).toBe(false);

    // 2. Targeted item.changed (mail_follow_up) invalidates follow-up, conversation, and message detail queries
    // without aborting or refetching active message lists.
    conn.emit('item.changed', {
      pillar: 'mail',
      resource_type: 'mail_follow_up',
      resource_id: 'mfu_01',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(followUpsFetch).toHaveBeenCalledTimes(1);
    expect(countsFetch).toHaveBeenCalledTimes(1);
    expect(conversationFetch).toHaveBeenCalledTimes(1);
    expect(msgFetch).toHaveBeenCalledTimes(1);
    expect(messagesAborted).toBe(false);
    expect(conversationsAborted).toBe(false);
    expect(messagesFetch).toHaveBeenCalledTimes(1);
    expect(conversationsFetch).toHaveBeenCalledTimes(1);

    messagesDeferred.resolve('messages-v1');
    conversationsDeferred.resolve('conversations-v1');
    await vi.advanceTimersByTimeAsync(0);
  });

  it('patches mail.counts_updated.views in place and handles item.changed mail_view without cancelling active message lists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    let messagesAborted = false;
    const messagesDeferred = createDeferred<string>();
    const messagesFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        messagesAborted = true;
      });
      return messagesDeferred.promise;
    });
    let conversationsAborted = false;
    const conversationsDeferred = createDeferred<string>();
    const conversationsFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        conversationsAborted = true;
      });
      return conversationsDeferred.promise;
    });

    const initialViews: MailViewResource[] = [
      {
        id: 'invites',
        kind: 'builtin',
        name: 'Invites',
        hidden: false,
        supports_overrides: true,
        unread_messages: 1,
        unread_conversations: 1,
      },
      {
        id: 'newsletters',
        kind: 'builtin',
        name: 'Newsletters',
        hidden: false,
        supports_overrides: true,
        unread_messages: 2,
        unread_conversations: 2,
      },
    ];
    const viewsFetch = vi.fn(async () => initialViews);
    const newslettersMsgsFetch = vi.fn(async () => ({ items: [] }));
    const newslettersConvsFetch = vi.fn(async () => ({ items: [] }));
    const invitesMsgsFetch = vi.fn(async () => ({ items: [] }));
    const convDetailFetch = vi.fn(async () => ({ id: 'thr_1' }));
    const msgDetailFetch = vi.fn(async () => ({ id: 'msg_1' }));

    observeQuery(queryClient, mailViewsKey(userID, false), viewsFetch);
    observeQuery(queryClient, mailViewMessagesKey(userID, 'newsletters', {}), newslettersMsgsFetch);
    observeQuery(queryClient, mailViewConversationsKey(userID, 'newsletters', {}), newslettersConvsFetch);
    observeQuery(queryClient, mailViewMessagesKey(userID, 'invites', {}), invitesMsgsFetch);
    observeQuery(queryClient, ['mail', userID, 'conversation', 'thr_1', 'without-trash'], convDetailFetch);
    observeQuery(queryClient, [...mailMessageDetailPrefixKey(userID), 'msg_1'], msgDetailFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    viewsFetch.mockClear();
    newslettersMsgsFetch.mockClear();
    newslettersConvsFetch.mockClear();
    invitesMsgsFetch.mockClear();
    convDetailFetch.mockClear();
    msgDetailFetch.mockClear();

    // Start in-flight active Inbox message and conversation fetches AFTER the stream opens.
    observeQuery(queryClient, ['mail', userID, 'messages', 'inbox'], messagesFetch);
    observeQuery(queryClient, ['mail', userID, 'conversations', 'inbox'], conversationsFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesFetch).toHaveBeenCalledTimes(1);
    expect(conversationsFetch).toHaveBeenCalledTimes(1);

    // 1. mail.counts_updated with views patches counts in place without refetching or cancelling active lists.
    conn.emit('mail.counts_updated', {
      account_id: 'mac_1',
      folders: [],
      views: [
        { view_id: 'invites', unread_messages: 3, unread_conversations: 2 },
        { view_id: 'newsletters', unread_messages: 0, unread_conversations: 0 },
      ],
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(queryClient.getQueryData<MailViewResource[]>(mailViewsKey(userID, false))).toEqual([
      expect.objectContaining({ id: 'invites', unread_messages: 3, unread_conversations: 2 }),
      expect.objectContaining({ id: 'newsletters', unread_messages: 0, unread_conversations: 0 }),
    ]);
    expect(viewsFetch).not.toHaveBeenCalled();
    expect(newslettersMsgsFetch).not.toHaveBeenCalled();
    expect(messagesAborted).toBe(false);
    expect(conversationsAborted).toBe(false);

    // 2. Targeted item.changed (mail_view) invalidates views list, targeted view lists, and open detail queries
    // without aborting or refetching active Inbox lists or unrelated views.
    conn.emit('item.changed', {
      pillar: 'mail',
      resource_type: 'mail_view',
      resource_id: 'newsletters',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(viewsFetch).toHaveBeenCalledTimes(1);
    expect(newslettersMsgsFetch).toHaveBeenCalledTimes(1);
    expect(newslettersConvsFetch).toHaveBeenCalledTimes(1);
    expect(invitesMsgsFetch).not.toHaveBeenCalled();
    expect(convDetailFetch).toHaveBeenCalledTimes(1);
    expect(msgDetailFetch).toHaveBeenCalledTimes(1);
    expect(messagesAborted).toBe(false);
    expect(conversationsAborted).toBe(false);
    expect(messagesFetch).toHaveBeenCalledTimes(1);
    expect(conversationsFetch).toHaveBeenCalledTimes(1);

    messagesDeferred.resolve('messages-v1');
    conversationsDeferred.resolve('conversations-v1');
    await vi.advanceTimersByTimeAsync(0);
  });

  it('handles item.changed mail_vip and contacts changes with targeted VIP invalidation without cancelling active Inbox lists', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    let inboxAborted = false;
    const inboxDeferred = createDeferred<string>();
    const inboxFetch = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener('abort', () => {
        inboxAborted = true;
      });
      return inboxDeferred.promise;
    });

    let cachedVIPs: { items: Array<{ id: string; kind: 'contact' | 'email' }>; resolved_emails: string[] } = {
      items: [],
      resolved_emails: [],
    };
    const vipsFetch = vi.fn(async () => cachedVIPs);
    const viewsFetch = vi.fn(async () => []);
    const vipMsgsFetch = vi.fn(async () => ({ items: [] }));
    const vipConvsFetch = vi.fn(async () => ({ items: [] }));
    const invitesMsgsFetch = vi.fn(async () => ({ items: [] }));
    const convDetailFetch = vi.fn(async () => ({ id: 'thr_open' }));

    observeQuery(queryClient, mailVIPsKey(userID), vipsFetch);
    observeQuery(queryClient, mailViewsKey(userID, false), viewsFetch);
    observeQuery(queryClient, mailViewMessagesKey(userID, 'vip', {}), vipMsgsFetch);
    observeQuery(queryClient, mailViewConversationsKey(userID, 'vip', {}), vipConvsFetch);
    observeQuery(queryClient, mailViewMessagesKey(userID, 'invites', {}), invitesMsgsFetch);
    observeQuery(queryClient, ['mail', userID, 'conversation', 'thr_open'], convDetailFetch);
    await vi.advanceTimersByTimeAsync(0);

    dispatcher.start();
    const conn = transport.latest();
    conn.open();
    await vi.advanceTimersByTimeAsync(200);
    vipsFetch.mockClear();
    viewsFetch.mockClear();
    vipMsgsFetch.mockClear();
    vipConvsFetch.mockClear();
    invitesMsgsFetch.mockClear();
    convDetailFetch.mockClear();

    observeQuery(queryClient, ['mail', userID, 'messages', 'inbox'], inboxFetch);
    await vi.advanceTimersByTimeAsync(0);
    expect(inboxFetch).toHaveBeenCalledTimes(1);

    // 1. item.changed (mail_vip) refreshes VIPs + VIP view + views list without cancelling Inbox or touching Invites.
    conn.emit('item.changed', {
      pillar: 'mail',
      resource_type: 'mail_vip',
      resource_id: 'mvp_1',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(vipsFetch).toHaveBeenCalledTimes(1);
    expect(viewsFetch).toHaveBeenCalledTimes(1);
    expect(vipMsgsFetch).toHaveBeenCalledTimes(1);
    expect(vipConvsFetch).toHaveBeenCalledTimes(1);
    expect(convDetailFetch).toHaveBeenCalledTimes(1);
    expect(invitesMsgsFetch).not.toHaveBeenCalled();
    expect(inboxAborted).toBe(false);
    expect(inboxFetch).toHaveBeenCalledTimes(1);

    // 2. Contact changes skip mail VIP refetches when the Workspace has no Contact-linked VIPs.
    conn.emit('item.changed', {
      pillar: 'contacts',
      resource_type: 'contact',
      resource_id: 'cnt_unrelated',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(vipsFetch).toHaveBeenCalledTimes(1);
    expect(viewsFetch).toHaveBeenCalledTimes(1);
    expect(vipMsgsFetch).toHaveBeenCalledTimes(1);
    expect(vipConvsFetch).toHaveBeenCalledTimes(1);
    expect(convDetailFetch).toHaveBeenCalledTimes(1);

    // 2b. contact_trash changes (e.g. restoring a trashed Contact VIP when active items are empty) still refresh VIPs.
    conn.emit('item.changed', {
      pillar: 'contacts',
      resource_type: 'contact_trash',
      resource_id: 'cnt_restored',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(vipsFetch).toHaveBeenCalledTimes(2);
    expect(viewsFetch).toHaveBeenCalledTimes(2);
    expect(vipMsgsFetch).toHaveBeenCalledTimes(2);
    expect(vipConvsFetch).toHaveBeenCalledTimes(2);
    expect(convDetailFetch).toHaveBeenCalledTimes(1);

    // 3. When a Contact VIP exists, Contact changes refresh VIP list + VIP views without refetching open mail details.
    cachedVIPs = {
      items: [{ id: 'mvp_1', kind: 'contact' }],
      resolved_emails: ['ada@example.test'],
    };
    queryClient.setQueryData(mailVIPsKey(userID), cachedVIPs);
    conn.emit('item.changed', {
      pillar: 'contacts',
      resource_type: 'contact',
      resource_id: 'cnt_1',
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(vipsFetch).toHaveBeenCalledTimes(3);
    expect(viewsFetch).toHaveBeenCalledTimes(3);
    expect(vipMsgsFetch).toHaveBeenCalledTimes(3);
    expect(vipConvsFetch).toHaveBeenCalledTimes(3);
    expect(convDetailFetch).toHaveBeenCalledTimes(1);
    expect(invitesMsgsFetch).not.toHaveBeenCalled();
    expect(inboxAborted).toBe(false);

    inboxDeferred.resolve('inbox-v1');
    await vi.advanceTimersByTimeAsync(0);
  });
});

describe('WorkspaceEventDispatcher — preferences live refresh & sequence-gated initial SSE catch-up', () => {
  it('cancels an in-flight initial preferences fetch (data === undefined) when item.changed arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const prefKey = preferencesQuery(userID).queryKey;
    const staleInitial = createDeferred<string>();
    const signals: AbortSignal[] = [];
    let calls = 0;

    const observer = observeQuery(queryClient, prefKey, async ({ signal }) => {
      calls += 1;
      signals.push(signal);
      if (calls === 1) {
        return await staleInitial.promise;
      }
      return 'dark-mode';
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(observer.getCurrentResult().data).toBeUndefined();

    dispatcher.start();
    const conn = transport.latest();
    conn.open({ latestSeq: 10n });

    // Another tab updates preferences while this tab's initial GET is still in flight.
    conn.emit('item.changed', {
      pillar: 'settings',
      resource_type: 'preferences',
      resource_id: userID,
    });

    await vi.advanceTimersByTimeAsync(120);
    expect(signals[0]?.aborted).toBe(true);
    expect(calls).toBe(2);
    expect(observer.getCurrentResult().data).toBe('dark-mode');

    // Resolving the aborted stale request afterward must not clobber fresh preferences.
    staleInitial.resolve('light-mode');
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('dark-mode');
  });

  it('skips initial preferences refetch when completed or in-flight preferences match the SSE sequence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const prefKey = preferencesQuery(userID).queryKey;
    const inFlightDeferred = createDeferred<string>();
    const signals: AbortSignal[] = [];
    const fetchPrefs = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      const value = await inFlightDeferred.promise;
      recordQuerySeqValue(queryClient, prefKey, 42n, { signal });
      return value;
    });

    observeQuery(queryClient, prefKey, fetchPrefs);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchPrefs).toHaveBeenCalledTimes(1);

    dispatcher.start();
    transport.latest().open({ latestSeq: 42n });
    await vi.advanceTimersByTimeAsync(250);

    // Pre-load in-flight preferences GET must NOT be canceled before its sequence is known.
    expect(fetchPrefs).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Resolving at the matching sequence must not trigger a redundant refetch.
    inFlightDeferred.resolve('light-mode');
    await vi.advanceTimersByTimeAsync(250);
    expect(fetchPrefs).toHaveBeenCalledTimes(1);
  });

  it('catches up completed preferences when SSE opens at a newer sequence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const prefKey = preferencesQuery(userID).queryKey;
    let calls = 0;
    const fetchPrefs = vi.fn(async () => {
      calls += 1;
      recordQuerySeqValue(queryClient, prefKey, calls === 1 ? 10n : 11n);
      return calls === 1 ? 'system-mode' : 'dark-mode';
    });

    const observer = observeQuery(queryClient, prefKey, fetchPrefs);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchPrefs).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().data).toBe('system-mode');

    // Another tab updated preferences (seq 11) before this tab's SSE stream registered.
    dispatcher.start();
    transport.latest().open({ latestSeq: 11n });
    await vi.advanceTimersByTimeAsync(120);

    expect(fetchPrefs).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toBe('dark-mode');

    // Once caught up to seq 11, no further refetches occur.
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchPrefs).toHaveBeenCalledTimes(2);
  });

  it('catches up an in-flight preferences query that resolves with an older sequence than initial SSE open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const prefKey = preferencesQuery(userID).queryKey;
    const staleResponse = createDeferred<string>();
    let calls = 0;

    const observer = observeQuery(queryClient, prefKey, async ({ signal }) => {
      calls += 1;
      if (calls === 1) {
        const value = await staleResponse.promise;
        recordQuerySeqValue(queryClient, prefKey, 10n, { signal });
        return value;
      }
      recordQuerySeqValue(queryClient, prefKey, 11n, { signal });
      return 'dark-mode';
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    dispatcher.start();
    transport.latest().open({ latestSeq: 11n });
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toBe(1);

    staleResponse.resolve('system-mode');
    await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe('system-mode');

    await vi.advanceTimersByTimeAsync(120);
    expect(calls).toBe(2);
    expect(observer.getCurrentResult().data).toBe('dark-mode');
  });

  it('falls back to queueIfStarted when initial SSE open omits X-Outpost-Latest-Seq', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const prefKey = preferencesQuery(userID).queryKey;
    let calls = 0;
    const observer = observeQuery(queryClient, prefKey, async () => {
      calls += 1;
      return `v${calls}`;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    dispatcher.start();
    transport.latest().open();
    await vi.advanceTimersByTimeAsync(120);

    expect(calls).toBe(2);
    expect(observer.getCurrentResult().data).toBe('v2');
  });
});

describe('WorkspaceEventDispatcher — push_device targeted invalidation', () => {
  it('invalidates pushDevicesQueryKey and pushSubscriptionsQueryKey without over-invalidating unrelated settings queries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const fetchDevices = vi.fn(async () => ({ items: [] }));
    const fetchSubs = vi.fn(async () => ({ items: [] }));
    const fetchOtherUserDevices = vi.fn(async () => ({ items: [] }));
    const fetchPrefs = vi.fn(async () => ({ theme: 'system' }));
    const fetchSyncConns = vi.fn(async () => ({ items: [] }));
    const fetchSessions = vi.fn(async () => ({ items: [] }));

    observeQuery(queryClient, pushDevicesQueryKey(userID), fetchDevices);
    observeQuery(queryClient, pushSubscriptionsQueryKey(userID), fetchSubs);
    observeQuery(queryClient, pushDevicesQueryKey('other-user'), fetchOtherUserDevices);
    observeQuery(queryClient, preferencesQuery(userID).queryKey, fetchPrefs);
    observeQuery(queryClient, syncConnectionsKey(userID), fetchSyncConns);
    observeQuery(queryClient, ['settings', 'sessions', userID], fetchSessions);
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchDevices).toHaveBeenCalledTimes(1);
    expect(fetchSubs).toHaveBeenCalledTimes(1);
    expect(fetchOtherUserDevices).toHaveBeenCalledTimes(1);
    expect(fetchPrefs).toHaveBeenCalledTimes(1);
    expect(fetchSyncConns).toHaveBeenCalledTimes(1);
    expect(fetchSessions).toHaveBeenCalledTimes(1);

    dispatcher.start();
    const conn = transport.latest();
    conn.open({ latestSeq: 1n });
    await vi.advanceTimersByTimeAsync(250);

    conn.emit('item.changed', {
      pillar: 'settings',
      resource_type: 'push_device',
      resource_id: 'mpd_01234567-89ab-7cde-8f01-23456789abcd',
      op: 'upsert',
    });
    await vi.advanceTimersByTimeAsync(250);

    expect(fetchDevices).toHaveBeenCalledTimes(2);
    expect(fetchSubs).toHaveBeenCalledTimes(2);
    expect(fetchOtherUserDevices).toHaveBeenCalledTimes(1);
    expect(fetchPrefs).toHaveBeenCalledTimes(1);
    expect(fetchSyncConns).toHaveBeenCalledTimes(1);
    expect(fetchSessions).toHaveBeenCalledTimes(1);
  });

  it('keeps fallback broad settings invalidation for unknown settings resource types', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { userID, queryClient, transport, dispatcher } = setupDispatcher();

    const fetchSessions = vi.fn(async () => ({ items: [] }));
    observeQuery(queryClient, ['settings', 'sessions', userID], fetchSessions);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSessions).toHaveBeenCalledTimes(1);

    dispatcher.start();
    const conn = transport.latest();
    conn.open({ latestSeq: 1n });
    await vi.advanceTimersByTimeAsync(0);

    conn.emit('item.changed', {
      pillar: 'settings',
      resource_type: 'other_setting',
      resource_id: userID,
      op: 'upsert',
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchSessions).toHaveBeenCalledTimes(2);
  });
});
