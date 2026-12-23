import type { QueryClient } from '@tanstack/react-query';
import type { EventSourceMessage } from 'eventsource-parser/stream';
import { preferencesQuery } from '../api/queries';
import { mailAccountsKey } from '../mail/accounts-query';
import { applyMailCounts, mailFoldersKey, mailRulesKey, type MailFolder } from '../mail/api';
import { applyMailFollowUpCounts, invalidateFollowUpQueries } from '../mail/follow-ups-api';
import { applyMailViewCounts, invalidateMailViewQueries } from '../mail/views-api';
import { invalidateMailVIPQueries, invalidateMailVIPQueriesOnContactChange } from '../mail/vips-api';
import { mailRuleRunsKey } from '../mail/rule-runs-query';
import {
  mailMessageDetailPrefixKey,
  mailUnsubscribesKey,
  notifyMailUnsubscribeEvent,
} from '../mail/unsubscribe-api';
import { notificationDismissalsQueryKey, requestOSSweep } from '../notifications/dismissals';
import { pushDevicesQueryKey, pushSubscriptionsQueryKey } from '../notifications/web-push';
import { storageUsageKey } from '../settings/storage-queries';
import { syncConnectionsKey } from '../settings/sync-queries';
import { hasFlaggedEventDeletedNotices } from '../tasks/api/cache';
import { getQuerySeq, subscribeQuerySeq } from '../api/query-seq';
import {
  connectEvents,
  startEventStream,
  type ConnectionStatus,
  type EventStreamConnect,
  type EventStreamOpenInfo,
} from './events';

export interface NoteRefreshSignal {
  readonly itemID?: string;
  readonly reconnect: boolean;
}

export type NoteRefreshSubscribe = (
  itemID: string,
  onRefresh: (reconnect: boolean) => void,
) => () => void;

export type PillarChangeEventName = 'item.changed' | 'sync.status';

export interface PillarChangePayload {
  readonly pillar: string;
  readonly resource_type?: unknown;
  readonly resource_id?: unknown;
}

export interface PillarEventContext {
  readonly userID: string;
  readonly queryClient: QueryClient;
  queueDriveRefresh: () => void;
  queueMailRefresh: () => void;
  queueBirthdayRefresh: () => void;
  queueTasksRefresh: () => void;
  queueEventDeletedNoticesRefresh: () => void;
  queueEventDeletedNoticesIfFlagged: () => void;
  queuePreferencesRefresh: () => void;
  invalidateStorageUsage: () => void;
  notifyNoteRefresh: (signal: NoteRefreshSignal) => void;
}

export type PillarChangeHandler = (
  eventName: PillarChangeEventName,
  payload: PillarChangePayload,
  context: PillarEventContext,
) => void;

export type PillarEventHandlerRegistry = Record<string, PillarChangeHandler>;

export interface WorkspaceEventDispatcherOptions {
  userID: string;
  queryClient: QueryClient;
  connect?: EventStreamConnect;
  onSessionEnded?: () => void;
  pillarHandlers?: PillarEventHandlerRegistry;
}

export interface WorkspaceEventDispatcher {
  readonly userID: string;
  getStatus: () => ConnectionStatus;
  subscribeStatus: (listener: () => void) => () => void;
  subscribeNoteRefresh: NoteRefreshSubscribe;
  start: () => void;
  stop: () => void;
}

interface CoalescedRefresher {
  queue: () => void;
  queueIfStarted: () => void;
  stop: () => void;
}

const coalescedRefreshDelayMs = 120;
const mailArchiveRefreshMaxWaitMs = 600;
const searchRefreshDelayMs = 100;
const storageUsageRefreshDelayMs = 200;

function parseJSONObject(data: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function createDefaultPillarHandlers(): PillarEventHandlerRegistry {
  return {
    mail(eventName, payload, context) {
      if (eventName === 'item.changed' && payload.resource_type === 'mail_rule_run') {
        void context.queryClient.invalidateQueries({ queryKey: mailRuleRunsKey(context.userID) });
        void context.queryClient.invalidateQueries({ queryKey: mailRulesKey(context.userID) });
        return;
      }
      if (eventName === 'item.changed' && payload.resource_type === 'mail_unsubscribe') {
        void context.queryClient.invalidateQueries({ queryKey: mailUnsubscribesKey(context.userID) });
        void context.queryClient.invalidateQueries({ queryKey: mailMessageDetailPrefixKey(context.userID) });
        notifyMailUnsubscribeEvent(
          context.userID,
          typeof payload.resource_id === 'string' ? payload.resource_id : undefined,
        );
        return;
      }
      if (eventName === 'item.changed' && payload.resource_type === 'mail_follow_up') {
        invalidateFollowUpQueries(context.queryClient, context.userID);
        requestOSSweep(context.userID, ['mail']);
        return;
      }
      if (eventName === 'item.changed' && payload.resource_type === 'mail_view') {
        invalidateMailViewQueries(
          context.queryClient,
          context.userID,
          typeof payload.resource_id === 'string' && payload.resource_id ? payload.resource_id : undefined,
        );
        return;
      }
      if (eventName === 'item.changed' && payload.resource_type === 'mail_vip') {
        invalidateMailVIPQueries(context.queryClient, context.userID);
        return;
      }
      context.queueMailRefresh();
      requestOSSweep(context.userID, ['mail']);
    },
    calendar(_eventName, _payload, context) {
      void context.queryClient.invalidateQueries({ queryKey: ['calendar'] });
      context.queueEventDeletedNoticesRefresh();
      requestOSSweep(context.userID, ['calendar']);
    },
    contacts(_eventName, payload, context) {
      void context.queryClient.invalidateQueries({ queryKey: ['contacts'] });
      invalidateMailVIPQueriesOnContactChange(context.queryClient, context.userID, payload.resource_type);
      context.queueBirthdayRefresh();
      context.queueEventDeletedNoticesRefresh();
    },
    notifications(_eventName, _payload, context) {
      void context.queryClient.invalidateQueries({ queryKey: notificationDismissalsQueryKey(context.userID) });
    },
    drive(eventName, payload, context) {
      context.queueDriveRefresh();
      // Open Drive lightboxes read etag/change checks from preview-metadata and
      // preview-version-check keys outside ['drive', userID].
      void context.queryClient.invalidateQueries({ queryKey: ['drive', 'preview-metadata', context.userID] });
      void context.queryClient.invalidateQueries({ queryKey: ['drive', 'preview-version-check'] });
      // Drive mutations (moves, renames, deletes, uploads) affect Notes backed by Drive items.
      void context.queryClient.invalidateQueries({ queryKey: ['notes'] });
      void context.queryClient.invalidateQueries({ queryKey: ['tags'] });
      if (eventName !== 'item.changed') return;

      context.invalidateStorageUsage();
      void context.queryClient.invalidateQueries({
        queryKey: ['note-attachments', context.userID],
        // A note's own autosave does not change the files it links to.
        predicate: ({ queryKey }) => queryKey[2] !== payload.resource_id,
      });
      if (payload.resource_type === 'storage') {
        void context.queryClient.invalidateQueries({ queryKey: ['capabilities'] });
        context.notifyNoteRefresh({ reconnect: true });
      } else if (payload.resource_type === 'item' && typeof payload.resource_id === 'string') {
        context.notifyNoteRefresh({ itemID: payload.resource_id, reconnect: false });
      }
    },
    notes(eventName, payload, context) {
      if (eventName === 'item.changed' && payload.resource_type === 'scratchpad') {
        context.notifyNoteRefresh({ itemID: 'scratchpad', reconnect: false });
        return;
      }
      void context.queryClient.invalidateQueries({ queryKey: ['notes'] });
      // Note edits and folder changes are backed by Drive files and folders.
      context.queueDriveRefresh();
      void context.queryClient.invalidateQueries({ queryKey: ['drive', 'preview-metadata', context.userID] });
      void context.queryClient.invalidateQueries({ queryKey: ['drive', 'preview-version-check'] });
      void context.queryClient.invalidateQueries({ queryKey: ['tags'] });
      if (eventName === 'item.changed' && payload.resource_type === 'note_folder') {
        context.notifyNoteRefresh({ reconnect: false });
      }
    },
    tasks(_eventName, _payload, context) {
      context.queueTasksRefresh();
      context.queueEventDeletedNoticesIfFlagged();
      void context.queryClient.invalidateQueries({ queryKey: ['tags'] });
      requestOSSweep(context.userID, ['task']);
    },
    settings(eventName, payload, context) {
      if (eventName === 'item.changed' && payload.resource_type === 'preferences') {
        context.queuePreferencesRefresh();
        return;
      }
      if (eventName === 'item.changed' && payload.resource_type === 'push_device') {
        void context.queryClient.invalidateQueries({ queryKey: pushDevicesQueryKey(context.userID) });
        void context.queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(context.userID) });
        return;
      }
      void context.queryClient.invalidateQueries({ queryKey: ['settings'] });
    },
  };
}

// A refetch started before a change can answer with data from before it, and TanStack
// reuses such an in-flight request instead of starting another one. These refreshers
// cancel it, refetch once the burst of events settles, and run again if more arrived.
function coalescedRefresher(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  options?: { preservePagination?: boolean; delayMs?: number; maxWaitMs?: number },
): CoalescedRefresher {
  const filters = { queryKey };
  const preservePagination = options?.preservePagination ?? false;
  const delayMs = options?.delayMs ?? coalescedRefreshDelayMs;
  const maxWaitMs = options?.maxWaitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let needed = false;
  let refreshing = false;
  let stopped = false;

  function clearTimers() {
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(maxTimer);
    maxTimer = undefined;
  }

  async function run() {
    clearTimers();
    if (refreshing || !needed || stopped) return;
    needed = false;
    refreshing = true;
    try {
      // For manual "Load more" infinite queries (such as Tasks Archive/Trash),
      // wait for an in-flight fetchNextPage/fetchPreviousPage so an SSE refresh
      // never cancels the user's click and drops the next page.
      if (preservePagination) {
        const paginating = queryClient
          .getQueryCache()
          .findAll({ ...filters, type: 'active' })
          .filter((query) => query.state.fetchStatus === 'fetching' && Boolean(query.state.fetchMeta?.fetchMore));
        if (paginating.length > 0) {
          await Promise.allSettled(paginating.map((query) => query.promise));
          if (stopped) return;
        }
      }
      await queryClient.cancelQueries({ ...filters, type: 'active' });
      if (stopped) return;
      await queryClient.invalidateQueries(filters, { cancelRefetch: false });
    } finally {
      refreshing = false;
      if (!stopped && timer === undefined && needed) void run();
    }
  }

  function queue() {
    if (stopped) return;
    needed = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
    if (maxWaitMs !== undefined && maxTimer === undefined) {
      maxTimer = setTimeout(() => {
        maxTimer = undefined;
        void run();
      }, maxWaitMs);
    }
  }

  return {
    queue,
    queueIfStarted() {
      if (stopped) return;
      const started = queryClient
        .getQueryCache()
        .findAll({ ...filters, type: 'active' })
        .some(({ state }) => state.fetchStatus === 'fetching' || state.dataUpdatedAt > 0);
      if (started) queue();
    },
    stop() {
      stopped = true;
      needed = false;
      clearTimers();
    },
  };
}

export function createWorkspaceEventDispatcher(
  options: WorkspaceEventDispatcherOptions,
): WorkspaceEventDispatcher {
  const {
    userID,
    queryClient,
    connect = connectEvents,
    onSessionEnded,
    pillarHandlers = createDefaultPillarHandlers(),
  } = options;

  let status: ConnectionStatus = 'connecting';
  const statusListeners = new Set<() => void>();
  const noteRefreshListeners = new Set<{ itemID: string; onRefresh: (reconnect: boolean) => void }>();
  let stopActiveRun: (() => void) | null = null;

  function setStatus(next: ConnectionStatus) {
    if (status === next) return;
    status = next;
    for (const listener of [...statusListeners]) {
      if (statusListeners.has(listener)) listener();
    }
  }

  function notifyNoteRefresh(signal: NoteRefreshSignal) {
    for (const subscriber of [...noteRefreshListeners]) {
      if (!noteRefreshListeners.has(subscriber)) continue;
      if (signal.itemID === undefined || signal.itemID === subscriber.itemID) {
        subscriber.onRefresh(signal.reconnect);
      }
    }
  }

  function start() {
    if (stopActiveRun !== null) return;

    const birthdays = coalescedRefresher(queryClient, ['calendar-birthdays', userID]);
    const drive = coalescedRefresher(queryClient, ['drive', userID], { preservePagination: true });
    const mail = coalescedRefresher(queryClient, ['mail', userID]);
    const mailAccounts = coalescedRefresher(queryClient, mailAccountsKey(userID), {
      maxWaitMs: mailArchiveRefreshMaxWaitMs,
    });
    const tasks = coalescedRefresher(queryClient, ['tasks'], { preservePagination: true });
    const eventDeletedNotices = coalescedRefresher(queryClient, ['task-event-deleted-notices', userID]);
    const preferencesKey = preferencesQuery(userID).queryKey;
    const preferences = coalescedRefresher(queryClient, preferencesKey);
    // Reconciliation and folder operations can emit batches of item changes.
    const storageUsage = coalescedRefresher(queryClient, storageUsageKey(userID), { delayMs: storageUsageRefreshDelayMs });
    let searchRefresh: ReturnType<typeof setTimeout> | undefined;
    let initialOpenSeq: bigint | undefined;
    let active = true;

    function isPreferencesQueryKey(queryKey: readonly unknown[]) {
      return (
        queryKey.length === preferencesKey.length
        && queryKey[0] === preferencesKey[0]
        && queryKey[1] === preferencesKey[1]
        && queryKey[2] === preferencesKey[2]
      );
    }

    function triggerDriveInitialCatchUp() {
      drive.queue();
      void queryClient.invalidateQueries({ queryKey: ['drive', 'preview-metadata', userID] });
      void queryClient.invalidateQueries({ queryKey: ['drive', 'preview-version-check'] });
    }

    // Catches Drive and preferences queries that were still in-flight when the
    // initial SSE stream opened and resolved with an older Workspace sequence snapshot.
    const unsubQuerySeq = subscribeQuerySeq(queryClient, (queryKey, observedSeq) => {
      if (!active || initialOpenSeq === undefined) return;
      if (observedSeq >= initialOpenSeq) return;
      if (queryKey[0] === 'drive' && queryKey[1] === userID) {
        const query = queryClient.getQueryCache().find({ queryKey, exact: true });
        if (query && query.getObserversCount() === 0) {
          void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
        } else {
          triggerDriveInitialCatchUp();
        }
        return;
      }
      if (isPreferencesQueryKey(queryKey)) {
        const query = queryClient.getQueryCache().find({ queryKey, exact: true });
        if (query && query.getObserversCount() === 0) {
          void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
        } else {
          preferences.queue();
        }
      }
    });

    function catchUpOnInitialOpen(latestSeq: bigint) {
      initialOpenSeq = latestSeq;
      let hasStaleActiveDrive = false;
      const staleInactiveDriveHashes = new Set<string>();
      for (const query of queryClient.getQueryCache().findAll({ queryKey: ['drive', userID] })) {
        const observedSeq = getQuerySeq(queryClient, query.queryHash);
        if (observedSeq === undefined || observedSeq >= latestSeq) continue;
        if (query.getObserversCount() > 0) {
          hasStaleActiveDrive = true;
          break;
        }
        staleInactiveDriveHashes.add(query.queryHash);
      }
      if (hasStaleActiveDrive) {
        triggerDriveInitialCatchUp();
      } else if (staleInactiveDriveHashes.size > 0) {
        void queryClient.invalidateQueries({
          queryKey: ['drive', userID],
          refetchType: 'none',
          predicate: (query) => staleInactiveDriveHashes.has(query.queryHash),
        });
      }

      const prefQuery = queryClient.getQueryCache().find({ queryKey: preferencesKey, exact: true });
      if (prefQuery) {
        const observedSeq = getQuerySeq(queryClient, prefQuery.queryHash);
        if (observedSeq !== undefined && observedSeq < latestSeq) {
          if (prefQuery.getObserversCount() > 0) {
            preferences.queue();
          } else {
            void queryClient.invalidateQueries({ queryKey: preferencesKey, exact: true, refetchType: 'none' });
          }
        }
      }
    }

    function cleanupResources() {
      active = false;
      initialOpenSeq = undefined;
      unsubQuerySeq();
      clearTimeout(searchRefresh);
      searchRefresh = undefined;
      birthdays.stop();
      drive.stop();
      mail.stop();
      mailAccounts.stop();
      tasks.stop();
      eventDeletedNotices.stop();
      preferences.stop();
      storageUsage.stop();
    }

    function refreshAll() {
      birthdays.queue();
      drive.queue();
      mail.queue();
      tasks.queue();
      eventDeletedNotices.queue();
      preferences.queue();
      storageUsage.queue();
      void queryClient.invalidateQueries({
        refetchType: 'active',
        predicate: ({ queryKey }) =>
          queryKey[0] !== 'calendar-birthdays'
          && !(queryKey[0] === 'drive' && queryKey[1] === userID)
          && queryKey[0] !== 'mail'
          && queryKey[0] !== 'tasks'
          && queryKey[0] !== 'task-event-deleted-notices'
          && !isPreferencesQueryKey(queryKey)
          && queryKey[0] !== 'storage-usage',
      });
      requestOSSweep(userID);
    }

    function queueEventDeletedNoticesIfFlagged() {
      if (hasFlaggedEventDeletedNotices(queryClient, userID)) eventDeletedNotices.queue();
    }

    const pillarContext: PillarEventContext = {
      userID,
      queryClient,
      queueDriveRefresh: drive.queue,
      queueMailRefresh: mail.queue,
      queueBirthdayRefresh: birthdays.queue,
      queueTasksRefresh: tasks.queue,
      queueEventDeletedNoticesRefresh: eventDeletedNotices.queue,
      queueEventDeletedNoticesIfFlagged,
      queuePreferencesRefresh: preferences.queue,
      invalidateStorageUsage: storageUsage.queue,
      notifyNoteRefresh,
    };

    function handleJobUpdated(data: string) {
      void queryClient.invalidateQueries({ queryKey: ['jobs'] });
      const job = parseJSONObject(data);
      if (!job) return;
      if (job.kind === 'sync.calendar_feed') {
        void queryClient.invalidateQueries({ queryKey: syncConnectionsKey(userID) });
      }
      if (job.kind === 'mail.auto_apply_calendar_invite' && job.status === 'succeeded') {
        void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'invitation'] });
      }
      if (
        job.kind === 'maintenance.mail_search_archive_backfill'
        || job.kind === 'maintenance.mail_search_archive_purge'
      ) {
        mailAccounts.queue();
      }
      if (
        job.status === 'succeeded'
        && (job.kind === 'drive.search.extract' || job.kind === 'drive.search.rebuild')
      ) {
        clearTimeout(searchRefresh);
        searchRefresh = setTimeout(() => {
          searchRefresh = undefined;
          if (!active) return;
          void queryClient.invalidateQueries({ queryKey: ['drive', userID, 'search'] });
        }, searchRefreshDelayMs);
      }
    }

    function handlePreviewReady(data: string) {
      const preview = parseJSONObject(data);
      if (!preview || typeof preview.item_id !== 'string') return;
      const variant = preview.variant === 'thumb'
        ? (preview.display_preview ? 'preview' : 'thumbnail')
        : undefined;
      if (variant) {
        void queryClient.invalidateQueries({
          queryKey: ['drive', variant, userID, preview.item_id],
          predicate: ({ state }) =>
            !!state.data && typeof state.data === 'object' && 'retryAfter' in state.data,
        });
      }
      if (variant === 'thumbnail') {
        void queryClient.invalidateQueries({
          queryKey: ['drive', 'preview-metadata', userID, preview.item_id],
          predicate: ({ state }) =>
            !!state.data
            && typeof state.data === 'object'
            && 'video_metadata_pending' in state.data
            && (state.data as { video_metadata_pending?: unknown }).video_metadata_pending === true,
        });
      }
    }

    function handleMailCountsUpdated(data: string) {
      const update = parseJSONObject(data);
      if (!update) return;
      const folders = Array.isArray(update.folders) ? update.folders : null;
      const hasFollowUps = applyMailFollowUpCounts(queryClient, userID, update.follow_ups);
      const hasViews = applyMailViewCounts(queryClient, userID, update.views);
      if (!folders && !hasFollowUps && !hasViews) return;
      if (folders && folders.length > 0) {
        try {
          queryClient.setQueryData<MailFolder[]>(mailFoldersKey(userID), (folders) =>
            applyMailCounts(
              folders,
              update as Parameters<typeof applyMailCounts>[1],
            ),
          );
        } catch {
          // The next folder refetch carries the counts.
        }
      }
      if ((folders && folders.length > 0) || hasFollowUps) {
        requestOSSweep(userID, ['mail']);
      }
    }

    function handlePillarChange(eventName: PillarChangeEventName, data: string) {
      const payload = parseJSONObject(data);
      if (!payload || typeof payload.pillar !== 'string') return;
      const pillar = payload.pillar;
      if (Object.hasOwn(pillarHandlers, pillar)) {
        pillarHandlers[pillar]!(
          eventName,
          { pillar, resource_type: payload.resource_type, resource_id: payload.resource_id },
          pillarContext,
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: [pillar] });
      }
    }

    function handleEvent({ event, data }: EventSourceMessage) {
      if (!active) return;
      switch (event) {
        case 'resync.required':
          initialOpenSeq = undefined;
          refreshAll();
          notifyNoteRefresh({ reconnect: true });
          break;
        case 'job.updated':
          handleJobUpdated(data);
          break;
        case 'preview.ready':
          handlePreviewReady(data);
          break;
        case 'mail.counts_updated':
          handleMailCountsUpdated(data);
          break;
        case 'item.changed':
        case 'sync.status':
          handlePillarChange(event, data);
          break;
      }
    }

    setStatus('connecting');
    const stopStream = startEventStream(connect, {
      status(next) {
        if (!active) return;
        if (next !== 'connected') {
          initialOpenSeq = undefined;
        }
        setStatus(next);
      },
      opened(reconnected, info?: EventStreamOpenInfo) {
        if (!active) return;
        if (reconnected) {
          initialOpenSeq = undefined;
          refreshAll();
        } else {
          // Only refetch Drive and preferences on initial open if a query
          // observed an older Workspace change sequence than the newly
          // registered SSE stream. If the stream omitted X-Outpost-Latest-Seq
          // (degraded server or header-stripping proxy), fall back to
          // queueIfStarted so changes in the startup window are never missed.
          if (info?.latestSeq !== undefined) {
            catchUpOnInitialOpen(info.latestSeq);
          } else {
            drive.queueIfStarted();
            preferences.queueIfStarted();
          }
          // A query that already started may have missed a change before the stream opened.
          birthdays.queueIfStarted();
          mail.queueIfStarted();
          tasks.queueIfStarted();
          eventDeletedNotices.queueIfStarted();
          storageUsage.queueIfStarted();
        }
        notifyNoteRefresh({ reconnect: reconnected });
      },
      event: handleEvent,
      ended() {
        if (!active) return;
        cleanupResources();
        stopActiveRun = null;
        onSessionEnded?.();
      },
    });

    if (active) {
      stopActiveRun = () => {
        cleanupResources();
        stopStream();
      };
    }
  }

  function stop() {
    if (stopActiveRun === null) return;
    const stopCurrent = stopActiveRun;
    stopActiveRun = null;
    stopCurrent();
  }

  return {
    userID,
    getStatus: () => status,
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    subscribeNoteRefresh(itemID, onRefresh) {
      const entry = { itemID, onRefresh };
      noteRefreshListeners.add(entry);
      return () => {
        noteRefreshListeners.delete(entry);
      };
    },
    start,
    stop,
  };
}
