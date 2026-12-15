import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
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

export function dismissalsToTagSet(items: readonly NotificationDismissal[] | undefined): Set<string> {
  const tags = new Set<string>();
  if (!items?.length) return tags;
  for (const item of items) {
    const tag = item.notification_tag?.trim();
    if (tag) tags.add(tag);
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
 * the TanStack Query cache, closes any matching OS notifications immediately,
 * and persists the batch via `PUT /api/v1/me/notifications/dismissals`.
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
    void closeNotificationsByTags(tags);
  }

  const key = notificationDismissalsQueryKey(userID);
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
 * Optimistically restores the named active Bell dismissal IDs and deletes them
 * on the server via `DELETE /api/v1/me/notifications/dismissals` without
 * touching old Calendar or Task reminder dismissals.
 */
export async function deleteNotificationDismissals(
  queryClient: QueryClient,
  userID: string,
  itemIDs: readonly string[],
): Promise<void> {
  const unique = [...new Set(itemIDs.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return;

  const key = notificationDismissalsQueryKey(userID);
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

/** Requests an OS notification resolution sweep for `userID` on the active Workspace host. */
export function requestOSSweep(userID: string, kinds?: readonly OSSweepKind[]): void {
  const listeners = osSweepListeners.get(userID);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener(kinds);
  }
}

/**
 * Keeps server-backed notification dismissals hydrated, immediately closes
 * matching OS notifications when dismissals sync across devices, and sweeps
 * stale OS notifications on initial app open, tab visibility return, and live
 * item resolution signals.
 */
export function useNotificationDismissalSync(userID: string): void {
  const queryClient = useQueryClient();
  const dismissalsQuery = useQuery(notificationDismissalsQuery(userID));
  const previousTagsRef = useRef<Set<string> | null>(null);
  const dismissedTagsRef = useRef<Set<string>>(new Set());
  const sweptInitialRef = useRef(false);

  useEffect(() => {
    previousTagsRef.current = null;
    dismissedTagsRef.current = new Set();
    sweptInitialRef.current = false;
  }, [userID]);

  useEffect(() => {
    if (!dismissalsQuery.isSuccess) return;
    const currentTags = dismissalsToTagSet(dismissalsQuery.data);
    dismissedTagsRef.current = currentTags;

    const prev = previousTagsRef.current;
    previousTagsRef.current = currentTags;

    if (!sweptInitialRef.current) {
      sweptInitialRef.current = true;
      void sweepStaleOSNotifications({
        queryClient,
        userID,
        dismissedTags: currentTags,
      });
      return;
    }

    if (prev) {
      const added: string[] = [];
      for (const tag of currentTags) {
        if (!prev.has(tag)) added.push(tag);
      }
      if (added.length > 0) {
        void closeNotificationsByTags(added);
      }
    }
  }, [dismissalsQuery.data, dismissalsQuery.isSuccess, queryClient, userID]);

  useEffect(() => {
    const onSweep: SweepListener = (kinds) => {
      void sweepStaleOSNotifications({
        queryClient,
        userID,
        dismissedTags: dismissedTagsRef.current,
        kinds,
      });
    };
    let bucket = osSweepListeners.get(userID);
    if (!bucket) {
      bucket = new Set();
      osSweepListeners.set(userID, bucket);
    }
    bucket.add(onSweep);

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      void sweepStaleOSNotifications({
        queryClient,
        userID,
        dismissedTags: dismissedTagsRef.current,
      });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      const current = osSweepListeners.get(userID);
      if (current) {
        current.delete(onSweep);
        if (current.size === 0) osSweepListeners.delete(userID);
      }
    };
  }, [queryClient, userID]);
}
