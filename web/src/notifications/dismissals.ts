import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  closeNotificationsByTags,
  sweepStaleOSNotifications,
  type OSSweepKind,
} from './web-push';

export type NotificationDismissal = components['schemas']['NotificationDismissal'];
export type NotificationDismissalInput = components['schemas']['NotificationDismissalInput'];

export const NON_DISMISSIBLE_INSECURE_HTTP_ID = 'admin:insecure-http';

const osSweepCoalesceMs = 200;

export function notificationDismissalsQueryKey(userID: string) {
  return ['notifications', 'dismissals', userID] as const;
}

export function notificationDismissalsQuery(userID: string) {
  return queryOptions({
    queryKey: notificationDismissalsQueryKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/me/notifications/dismissals', { signal }));
      return data.items ?? [];
    },
  });
}

export function isServerDismissibleID(itemID: string): boolean {
  const trimmed = itemID.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== NON_DISMISSIBLE_INSECURE_HTTP_ID;
}

export function dismissalsToRevisionMap(items: readonly NotificationDismissal[] | undefined): Record<string, string> {
  if (!items?.length) return {};
  const map: Record<string, string> = {};
  for (const item of items) {
    map[item.item_id] = item.revision;
  }
  return map;
}

/**
 * Maps each dismissed `notification_tag` to the latest `dismissed_at` epoch
 * timestamp (ms) among all dismissal rows carrying that tag, so OS notification
 * sweeps only close notifications shown at or before that dismissal.
 */
export function dismissalsToTagMap(items: readonly NotificationDismissal[] | undefined): Map<string, number> {
  const tags = new Map<string, number>();
  if (!items?.length) return tags;
  for (const item of items) {
    const tag = item.notification_tag?.trim();
    if (!tag) continue;
    const parsed = Date.parse(item.dismissed_at);
    const ts = Number.isFinite(parsed) ? parsed : 0;
    const prev = tags.get(tag);
    if (prev === undefined || ts > prev) {
      tags.set(tag, ts);
    }
  }
  return tags;
}

export function mergeDismissalsCache(
  current: readonly NotificationDismissal[] | undefined,
  upserted: readonly NotificationDismissal[],
): NotificationDismissal[] {
  const byID = new Map<string, NotificationDismissal>();
  for (const existing of current ?? []) {
    byID.set(existing.item_id, existing);
  }
  for (const next of upserted) {
    byID.set(next.item_id, next);
  }
  return [...byID.values()];
}

export function removeDismissalsFromCache(
  current: readonly NotificationDismissal[] | undefined,
  itemIDs: readonly string[],
): NotificationDismissal[] {
  if (!current?.length || itemIDs.length === 0) return current ? [...current] : [];
  const removeSet = new Set(itemIDs);
  return current.filter((item) => !removeSet.has(item.item_id));
}

/**
 * Optimistically records one or more Notification Bell / reminder dismissals in
 * the TanStack Query cache (cancelling any in-flight refetch first so stale
 * responses never clobber rapid dismissals), closes matching OS notifications
 * immediately, and persists the batch via `PUT /api/v1/me/notifications/dismissals`.
 */
export async function upsertNotificationDismissals(
  queryClient: QueryClient,
  userID: string,
  inputs: readonly NotificationDismissalInput[],
): Promise<void> {
  const deduped = new Map<string, NotificationDismissalInput>();
  for (const raw of inputs) {
    const itemID = raw.item_id.trim();
    if (!isServerDismissibleID(itemID)) continue;
    if (!raw.revision.trim()) continue;
    const tag = raw.notification_tag?.trim() || undefined;
    deduped.set(itemID, {
      item_id: itemID,
      revision: raw.revision,
      ...(tag ? { notification_tag: tag } : {}),
    });
  }
  const batch = [...deduped.values()];
  if (batch.length === 0) return;

  const tags = batch.map((item) => item.notification_tag).filter((t): t is string => Boolean(t));
  if (tags.length > 0) {
    void closeNotificationsByTags(tags, userID);
  }

  const key = notificationDismissalsQueryKey(userID);
  await queryClient.cancelQueries({ queryKey: key });

  const nowISO = new Date().toISOString();
  const optimistic: NotificationDismissal[] = batch.map((item) => ({
    item_id: item.item_id,
    revision: item.revision,
    ...(item.notification_tag ? { notification_tag: item.notification_tag } : {}),
    dismissed_at: nowISO,
  }));
  queryClient.setQueryData<NotificationDismissal[]>(key, (current) => mergeDismissalsCache(current, optimistic));

  try {
    const data = requireData(await apiClient.PUT('/api/v1/me/notifications/dismissals', {
      body: { items: batch },
    }));
    if (data.items?.length) {
      queryClient.setQueryData<NotificationDismissal[]>(key, (current) => mergeDismissalsCache(current, data.items));
    }
  } catch {
    void queryClient.invalidateQueries({ queryKey: key });
  }
}

/**
 * Optimistically restores the named active Bell dismissal IDs (cancelling any
 * in-flight refetch first) and deletes them on the server via
 * `DELETE /api/v1/me/notifications/dismissals` without touching old Calendar or
 * Task reminder dismissals.
 */
export async function deleteNotificationDismissals(
  queryClient: QueryClient,
  userID: string,
  itemIDs: readonly string[],
): Promise<void> {
  const unique = [...new Set(itemIDs.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return;

  const key = notificationDismissalsQueryKey(userID);
  await queryClient.cancelQueries({ queryKey: key });
  queryClient.setQueryData<NotificationDismissal[]>(key, (current) => removeDismissalsFromCache(current, unique));

  try {
    checkResponse(await apiClient.DELETE('/api/v1/me/notifications/dismissals', {
      body: { item_ids: unique },
    }));
  } catch {
    void queryClient.invalidateQueries({ queryKey: key });
  }
}

type SweepListener = (kinds?: readonly OSSweepKind[]) => void;
const osSweepListeners = new Map<string, Set<SweepListener>>();

/** Requests a coalesced OS notification resolution sweep for `userID` on the active Workspace host. */
export function requestOSSweep(userID: string, kinds?: readonly OSSweepKind[]): void {
  const listeners = osSweepListeners.get(userID);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener(kinds);
  }
}

/**
 * Keeps server-backed notification dismissals hydrated, immediately closes
 * matching OS notifications when dismissals sync across devices, and runs
 * coalesced stale-OS-notification sweeps on app open, visibility return, and
 * live item resolution signals.
 */
export function useNotificationDismissalSync(userID: string): void {
  const dismissalsQuery = useQuery(notificationDismissalsQuery(userID));
  const previousRevisionsRef = useRef<Map<string, string> | null>(null);
  const dismissedAtByTagRef = useRef<Map<string, number>>(new Map());
  const sweptInitialRef = useRef(false);
  const sweepRunnerRef = useRef<{
    schedule: (kinds?: readonly OSSweepKind[], immediate?: boolean) => void;
    stop: () => void;
  } | null>(null);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let pendingKinds: Set<OSSweepKind> | 'all' | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = async () => {
      if (!active || inFlight || pendingKinds === null) return;
      const nextKinds = pendingKinds === 'all' ? undefined : [...pendingKinds];
      pendingKinds = null;
      inFlight = true;
      try {
        await sweepStaleOSNotifications({
          userID,
          dismissedAtByTag: dismissedAtByTagRef.current,
          kinds: nextKinds,
        });
      } finally {
        inFlight = false;
        if (active && pendingKinds !== null && timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            void flush();
          }, osSweepCoalesceMs);
        }
      }
    };

    const schedule = (kinds?: readonly OSSweepKind[], immediate = false) => {
      if (!active) return;
      if (!kinds || kinds.length === 0) {
        pendingKinds = 'all';
      } else if (pendingKinds !== 'all') {
        if (!pendingKinds) pendingKinds = new Set<OSSweepKind>();
        for (const k of kinds) pendingKinds.add(k);
      }
      if (immediate) {
        clearTimeout(timer);
        timer = undefined;
        void flush();
        return;
      }
      if (timer === undefined && !inFlight) {
        timer = setTimeout(() => {
          timer = undefined;
          void flush();
        }, osSweepCoalesceMs);
      }
    };

    const stop = () => {
      active = false;
      pendingKinds = null;
      clearTimeout(timer);
      timer = undefined;
    };

    sweepRunnerRef.current = { schedule, stop };
    previousRevisionsRef.current = null;
    dismissedAtByTagRef.current = new Map();
    sweptInitialRef.current = false;

    const onSweep: SweepListener = (kinds) => schedule(kinds, false);
    let bucket = osSweepListeners.get(userID);
    if (!bucket) {
      bucket = new Set();
      osSweepListeners.set(userID, bucket);
    }
    bucket.add(onSweep);

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      schedule(undefined, true);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      stop();
      sweepRunnerRef.current = null;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      const current = osSweepListeners.get(userID);
      if (current) {
        current.delete(onSweep);
        if (current.size === 0) osSweepListeners.delete(userID);
      }
    };
  }, [userID]);

  useEffect(() => {
    if (!dismissalsQuery.isSuccess) return;
    const rows = dismissalsQuery.data ?? [];
    const tagMap = dismissalsToTagMap(rows);
    dismissedAtByTagRef.current = tagMap;

    const currentRevs = new Map<string, string>();
    for (const row of rows) {
      currentRevs.set(row.item_id, row.revision);
    }
    const prevRevs = previousRevisionsRef.current;
    previousRevisionsRef.current = currentRevs;

    if (!sweptInitialRef.current) {
      sweptInitialRef.current = true;
      sweepRunnerRef.current?.schedule(undefined, true);
      return;
    }

    if (prevRevs) {
      const newlyDismissedTags: string[] = [];
      for (const row of rows) {
        const tag = row.notification_tag?.trim();
        if (!tag) continue;
        if (prevRevs.get(row.item_id) !== row.revision) {
          newlyDismissedTags.push(tag);
        }
      }
      if (newlyDismissedTags.length > 0) {
        void closeNotificationsByTags(newlyDismissedTags, userID);
      }
    }
  }, [dismissalsQuery.data, dismissalsQuery.isSuccess, userID]);
}
