import {
  isAPIError,
  newIdempotencyKey,
  requireData,
  type OutpostApiClient,
  type components,
} from '@outpost/api-client';
import type { QuickAddKnownContact } from '@outpost/tasks-quick-add';
import type { QueryClient } from '@tanstack/react-query';

import { getDeviceTimeZone } from '../../calendar-primitives/timezone';
import {
  allDayExclusiveEndToInclusive,
  allDayInclusiveEndToExclusive,
  combineWallDateTime,
  nextWholeHourWallRange,
  splitWallDateTime,
} from '../../calendar-primitives/wall-clock';
import {
  enqueueAddToTaskLink,
  enqueueTaskCreate,
  enqueueTaskListOps,
  isLocalTaskId,
  type PendingChangesEngine,
  type TaskFollowInputPayload,
  type TaskLinkInputPayload,
  type TaskLinkKind,
  type TaskWaitingOnInputPayload,
} from '../../queue';
import type { DurableWave2StagingStore, PendingChangeRecord } from '../../storage';
import { normalizeTagList } from '../../tags/normalize-tag-list';

import { TASKS_QUERY_KEYS } from './query-keys';
import type { TaskLinkResource, TaskResource } from './types';

export type CrossAppTaskLinkKind = Exclude<TaskLinkKind, 'task'>;
export type MailCalendarSuggestionResource = components['schemas']['MailCalendarSuggestionResource'];
export type CalendarCreateEventBody = components['schemas']['CreateCalendarEventInputBody'];
export type CalendarEventDocument = components['schemas']['CalendarEventDocument'];

export interface AddToTasksTarget {
  readonly kind: CrossAppTaskLinkKind;
  readonly id: string;
  readonly title: string;
  /** True when triggered from a Calendar Birthday entry (attaches birthday follow & title, not "Waiting on @Name"). */
  readonly isBirthday?: boolean;
  /** Optional due date (`YYYY-MM-DD`) for Calendar event or Birthday one-way following. */
  readonly dueDate?: string;
  /** Optional due time (`HH:MM`) for timed Calendar event following. */
  readonly dueTime?: string;
  /** Optional default `"Shows"` lead time in days (defaults to 1 for events, 7 for birthdays). */
  readonly followLeadDays?: number;
}

export interface AddToTasksQuickAddPrefill {
  readonly initialText: string;
  readonly initialLinks: readonly TaskLinkInputPayload[];
  readonly initialWaitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly initialDueDate?: string;
  readonly initialDueTime?: string;
  readonly initialFollow?: TaskFollowInputPayload;
  readonly initialAttachmentLabel: string;
}

export interface PartitionedLinkedTasks {
  readonly waitingTasks: readonly TaskResource[];
  readonly linkedTasks: readonly TaskResource[];
}

export interface MailCalendarQuickSeed {
  readonly summary: string;
  readonly allDay?: boolean;
  readonly date?: string;
  readonly endDate?: string;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly timezone?: string;
  readonly location?: string;
  readonly url?: string;
  readonly inferred?: boolean;
  readonly linkedEmail?: {
    readonly messageId: string;
    readonly subject?: string;
    readonly sender?: string;
  } | null;
}

export const MAX_MULTI_LINKED_TARGET_IDS = 15;

export const CROSS_APP_TASKS_QUERY_KEYS = {
  root: TASKS_QUERY_KEYS.root,
  linked: TASKS_QUERY_KEYS.linked,
  linkedMulti: TASKS_QUERY_KEYS.linkedMulti,
} as const;

export function defaultTargetTitle(kind: CrossAppTaskLinkKind): string {
  switch (kind) {
    case 'email':
      return '(No subject)';
    case 'event':
      return 'Untitled event';
    case 'contact':
      return 'Unnamed contact';
    case 'note':
      return 'Untitled note';
    case 'file':
      return 'Untitled file';
  }
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchSingleTokenContact(
  rawToken: string,
  contacts: readonly QuickAddKnownContact[],
): { label: string; contactQuery: string; contactId: string } | null {
  const clean = rawToken.replace(/^@+/, '').trim();
  if (!clean || contacts.length === 0) {
    return null;
  }
  const lower = clean.toLowerCase();
  const exactFull = contacts.find((c) => c.label.trim().toLowerCase() === lower);
  if (exactFull) {
    return {
      label: `@${exactFull.label.trim()}`,
      contactQuery: exactFull.label.trim(),
      contactId: exactFull.id,
    };
  }
  const firstMatches = contacts.filter((c) => {
    const first = c.label.trim().split(/\s+/)[0]?.toLowerCase();
    return first === lower;
  });
  if (firstMatches.length === 1 && firstMatches[0]) {
    const chosen = firstMatches[0];
    return {
      label: `@${chosen.label.trim()}`,
      contactQuery: chosen.label.trim(),
      contactId: chosen.id,
    };
  }
  return null;
}

function isLikelyNetworkError(err: unknown): boolean {
  if (isAPIError(err)) {
    return false;
  }
  if (err instanceof TypeError) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('offline') ||
    msg.includes('timed out') ||
    msg.includes('connection')
  );
}

export function cleanPrefilledWaitingTitle(
  title: string,
  waitingContacts: readonly TaskWaitingOnInputPayload[],
): string {
  let out = title;
  for (const item of waitingContacts) {
    if (item.kind !== 'contact') continue;
    const label = item.label?.trim();
    if (!label) continue;
    const re = new RegExp(`(^|\\s)@(${escapeRegExp(label)})(?=$|\\s|[,.;:!?])`, 'gi');
    out = out.replace(re, '$1$2');
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function sanitizeWaitingOnForApi(
  items: readonly TaskWaitingOnInputPayload[] | undefined,
): TaskWaitingOnInputPayload[] | undefined {
  if (!items || items.length === 0) {
    return undefined;
  }
  const out: TaskWaitingOnInputPayload[] = [];
  for (const item of items) {
    if (item.kind === 'text') {
      const label = (item.label ?? item.target_id ?? '').trim();
      if (label) {
        out.push({ kind: 'text', target_id: label, label });
      }
    } else {
      const targetId = (item.target_id ?? '').trim();
      if (targetId) {
        out.push({ kind: item.kind, target_id: targetId });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

export function buildAddToTasksQuickAddPrefill(
  target: AddToTasksTarget,
): AddToTasksQuickAddPrefill {
  const cleanTitle = target.title.trim() || defaultTargetTitle(target.kind);

  if (target.kind === 'contact' && !target.isBirthday) {
    return {
      initialText: `Waiting on @${cleanTitle}`,
      initialLinks: [{ kind: 'contact', target_id: target.id }],
      initialWaitingOn: [{ kind: 'contact', target_id: target.id, label: cleanTitle }],
      initialAttachmentLabel: `Waiting on @${cleanTitle}`,
    };
  }

  if (target.kind === 'contact' && target.isBirthday) {
    return {
      initialText: cleanTitle,
      initialLinks: [{ kind: 'contact', target_id: target.id }],
      ...(target.dueDate ? { initialDueDate: target.dueDate } : {}),
      initialFollow: {
        kind: 'birthday',
        contact_id: target.id,
        show_days_before: target.followLeadDays ?? 7,
      },
      initialAttachmentLabel: cleanTitle,
    };
  }

  if (target.kind === 'event') {
    return {
      initialText: cleanTitle,
      initialLinks: [{ kind: 'event', target_id: target.id }],
      ...(target.dueDate ? { initialDueDate: target.dueDate } : {}),
      ...(target.dueDate && target.dueTime ? { initialDueTime: target.dueTime } : {}),
      initialFollow: {
        kind: 'event',
        event_id: target.id,
        show_days_before: target.followLeadDays ?? 1,
      },
      initialAttachmentLabel: cleanTitle,
    };
  }

  return {
    initialText: cleanTitle,
    initialLinks: [{ kind: target.kind, target_id: target.id }],
    initialAttachmentLabel: cleanTitle,
  };
}

/**
 * Partitions linked Tasks for a Contact into `"Waiting on <Name>"` blockers
 * and directly linked Tasks, matching web (`web/src/tasks/linked-tasks.tsx`).
 */
export function partitionLinkedTasks(
  tasks: readonly TaskResource[],
  kind: TaskLinkKind,
  targetId?: string | null,
): PartitionedLinkedTasks {
  const trimmed = targetId?.trim();
  if (kind !== 'contact' || !trimmed) {
    return { waitingTasks: [], linkedTasks: [...tasks] };
  }
  const waitingTasks: TaskResource[] = [];
  const linkedTasks: TaskResource[] = [];
  for (const task of tasks) {
    const isWaitingOnTarget = (task.waiting_on ?? []).some(
      (blocker) => blocker.kind === 'contact' && blocker.target_id === trimmed,
    );
    if (isWaitingOnTarget) {
      waitingTasks.push(task);
    } else {
      linkedTasks.push(task);
    }
  }
  return { waitingTasks, linkedTasks };
}

export function normalizeTaskLinkInputs(
  links: readonly Pick<TaskLinkInputPayload, 'kind' | 'target_id'>[],
): TaskLinkInputPayload[] {
  const seen = new Set<string>();
  const out: TaskLinkInputPayload[] = [];
  for (const link of links) {
    const targetId = link.target_id.trim();
    if (!targetId) continue;
    const key = `${link.kind}:${targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: link.kind, target_id: targetId });
  }
  return out;
}

export function appendTaskLink(
  existing: readonly Pick<TaskLinkInputPayload, 'kind' | 'target_id'>[],
  addition: TaskLinkInputPayload,
): { readonly links: TaskLinkInputPayload[]; readonly alreadyPresent: boolean } {
  const normalized = normalizeTaskLinkInputs(existing);
  const targetId = addition.target_id.trim();
  const alreadyPresent = normalized.some(
    (entry) => entry.kind === addition.kind && entry.target_id === targetId,
  );
  if (alreadyPresent || !targetId) {
    return { links: normalized, alreadyPresent };
  }
  return {
    links: normalizeTaskLinkInputs([...normalized, { kind: addition.kind, target_id: targetId }]),
    alreadyPresent: false,
  };
}

export function removeTaskLink(
  existing: readonly Pick<TaskLinkInputPayload, 'kind' | 'target_id'>[],
  target: TaskLinkInputPayload,
): TaskLinkInputPayload[] {
  const targetId = target.target_id.trim();
  return normalizeTaskLinkInputs(
    existing.filter((entry) => !(entry.kind === target.kind && entry.target_id === targetId)),
  );
}

/**
 * Selects up to `maxCount` deduplicated target IDs favoring the newest entries
 * (tail of chronological thread lists) while always guaranteeing `primaryTargetId`
 * is included when provided.
 */
export function selectLinkedTargetIds(
  targetIds: readonly string[],
  primaryTargetId?: string | null,
  maxCount = MAX_MULTI_LINKED_TARGET_IDS,
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of targetIds) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  const cap = Math.max(1, maxCount);
  const selected = unique.length > cap ? unique.slice(-cap) : [...unique];
  const primary = primaryTargetId?.trim();
  if (primary && !selected.includes(primary)) {
    if (selected.length >= cap) {
      selected.shift();
    }
    selected.push(primary);
  }
  return selected;
}

/**
 * Returns true strictly when a `['tasks', 'linked', kind, 'multi', joinedIds]`
 * TanStack Query key contains `targetId` as an exact comma-separated member.
 */
export function doesMultiLinkedQueryContainTarget(
  queryKey: readonly unknown[],
  kind: TaskLinkKind,
  targetId: string,
): boolean {
  if (
    queryKey[0] !== 'tasks' ||
    queryKey[1] !== 'linked' ||
    queryKey[2] !== kind ||
    queryKey[3] !== 'multi' ||
    typeof queryKey[4] !== 'string'
  ) {
    return false;
  }
  const cleanTarget = targetId.trim();
  if (!cleanTarget) return false;
  return queryKey[4].split(',').includes(cleanTarget);
}

/**
 * Fetches active Tasks linked to a workspace item (`GET /api/v1/tasks/linked`).
 * Returns `[]` on 404 (matching web when a target was deleted or not yet indexed).
 */
export async function fetchLinkedTasks(
  apiClient: OutpostApiClient,
  kind: TaskLinkKind,
  targetId: string,
  signal?: AbortSignal,
): Promise<TaskResource[]> {
  const trimmed = targetId.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const data = requireData(
      await apiClient.GET('/api/v1/tasks/linked', {
        signal,
        params: {
          query: {
            kind,
            target_id: trimmed,
          },
        },
      }),
    );
    return data.items ?? [];
  } catch (err) {
    if (isAPIError(err) && err.status === 404) {
      return [];
    }
    throw err;
  }
}

export async function fetchMultiLinkedTasks(
  apiClient: OutpostApiClient,
  kind: TaskLinkKind,
  targetIds: readonly string[],
  signal?: AbortSignal,
  primaryTargetId?: string | null,
): Promise<TaskResource[]> {
  const uniqueIds = selectLinkedTargetIds(targetIds, primaryTargetId);
  if (uniqueIds.length === 0) {
    return [];
  }
  const lists = await Promise.all(
    uniqueIds.map((id) => fetchLinkedTasks(apiClient, kind, id, signal)),
  );
  const seen = new Set<string>();
  const merged: TaskResource[] = [];
  for (const list of lists) {
    for (const task of list) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      merged.push(task);
    }
  }
  return merged;
}

function patchTaskAcrossCaches(
  queryClient: QueryClient,
  taskId: string,
  updater: (task: TaskResource) => TaskResource | null,
): void {
  const applyToTask = (item: TaskResource): TaskResource | null => {
    if (item.id === taskId) {
      return updater(item);
    }
    if (item.subtasks && item.subtasks.some((sub) => sub.id === taskId)) {
      const nextSubtasks: TaskResource[] = [];
      for (const sub of item.subtasks) {
        if (sub.id === taskId) {
          const updatedSub = updater(sub);
          if (updatedSub) nextSubtasks.push(updatedSub);
        } else {
          nextSubtasks.push(sub);
        }
      }
      return { ...item, subtasks: nextSubtasks };
    }
    return item;
  };

  for (const keyPrefix of [TASKS_QUERY_KEYS.listRoot, TASKS_QUERY_KEYS.linkedRoot] as const) {
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: keyPrefix },
      (prev) => {
        if (!prev) return prev;
        const next: TaskResource[] = [];
        for (const item of prev) {
          const updated = applyToTask(item);
          if (updated) next.push(updated);
        }
        return next;
      },
    );
  }
  queryClient.setQueriesData<TaskResource | undefined>(
    { queryKey: TASKS_QUERY_KEYS.detailRoot },
    (prev) => {
      if (!prev) return prev;
      return applyToTask(prev) ?? prev;
    },
  );
}

export interface CrossAppTaskMutationDeps {
  readonly apiClient: OutpostApiClient | null;
  readonly queueEngine: PendingChangesEngine | null;
  readonly stagingStore: DurableWave2StagingStore | null;
  readonly isOffline: boolean;
  readonly queryClient: QueryClient;
}

export type CrossAppTaskCreateOutcome =
  | { readonly status: 'sent'; readonly data: TaskResource }
  | { readonly status: 'queued'; readonly record: PendingChangeRecord; readonly data: TaskResource }
  | { readonly status: 'error'; readonly message: string };

/**
 * Creates a Task from an `AddToTasksTarget` prefill (Email, Contact, Calendar event,
 * or Birthday) online via `POST /api/v1/tasks` or offline via `#1117` `enqueueTaskCreate`.
 */
export async function executeCrossAppNewTask(
  input: CrossAppTaskMutationDeps & {
    readonly target: AddToTasksTarget;
    readonly titleOverride?: string;
    readonly columnId?: string;
    readonly tags?: readonly string[];
    readonly timezone: string;
  },
): Promise<CrossAppTaskCreateOutcome> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    target,
    titleOverride,
    columnId,
    tags,
    timezone,
    queryClient,
  } = input;

  const prefill = buildAddToTasksQuickAddPrefill(target);
  const rawTitle = titleOverride ?? prefill.initialText;
  const cleanedTitle = cleanPrefilledWaitingTitle(rawTitle, prefill.initialWaitingOn ?? []);
  if (!cleanedTitle) {
    return { status: 'error', message: 'Enter a task title.' };
  }
  const normalizedTags = normalizeTagList(tags);
  const sanitizedWaitingOn = sanitizeWaitingOnForApi(prefill.initialWaitingOn);
  const idempotencyKey = newIdempotencyKey();

  const insertIntoCaches = (created: TaskResource) => {
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: TASKS_QUERY_KEYS.listView('all') },
      (prev) => (prev ? [created, ...prev] : [created]),
    );
    const matchingTargets = new Set<string>();
    for (const link of created.links ?? []) {
      if (link.target_id.trim()) matchingTargets.add(`${link.kind}:${link.target_id.trim()}`);
    }
    for (const blocker of created.waiting_on ?? []) {
      if (blocker.kind === 'contact' && blocker.target_id.trim()) {
        matchingTargets.add(`contact:${blocker.target_id.trim()}`);
      }
    }
    for (const entry of matchingTargets) {
      const sep = entry.indexOf(':');
      const kind = entry.slice(0, sep) as TaskLinkKind;
      const targetId = entry.slice(sep + 1);
      queryClient.setQueryData<readonly TaskResource[]>(
        CROSS_APP_TASKS_QUERY_KEYS.linked(kind, targetId),
        (prev) => {
          if (!prev) return [created];
          if (prev.some((t) => t.id === created.id)) return prev;
          return [created, ...prev];
        },
      );
      queryClient.setQueriesData<readonly TaskResource[]>(
        {
          queryKey: TASKS_QUERY_KEYS.linkedMultiRoot(kind),
          predicate: (query) =>
            doesMultiLinkedQueryContainTarget(query.queryKey, kind, targetId),
        },
        (prev) => {
          if (!prev) return prev;
          if (prev.some((t) => t.id === created.id)) return prev;
          return [created, ...prev];
        },
      );
    }
  };

  const enqueueOffline = async (): Promise<CrossAppTaskCreateOutcome> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const res = await enqueueTaskCreate(queueEngine, stagingStore, {
      idempotencyKey,
      task: {
        title: cleanedTitle,
        ...(columnId ? { column_id: columnId } : {}),
        ...(prefill.initialDueDate ? { due_date: prefill.initialDueDate } : {}),
        ...(prefill.initialDueDate && prefill.initialDueTime
          ? { due_time: prefill.initialDueTime }
          : {}),
        ...(prefill.initialFollow ? { follow: prefill.initialFollow } : {}),
        ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
        ...(prefill.initialLinks.length > 0 ? { links: [...prefill.initialLinks] } : {}),
        ...(sanitizedWaitingOn ? { waiting_on: sanitizedWaitingOn } : {}),
      },
      timezone,
      displayLabel: `Create "${cleanedTitle}"`,
    });
    const ts = new Date().toISOString();
    const optimistic: TaskResource = {
      id: res.localTaskId,
      task_number: 0,
      ref: 'T-NEW',
      column_id: columnId ?? '',
      title: cleanedTitle,
      description: '',
      priority: 'none',
      position: '0',
      has_recurrence: false,
      ...(prefill.initialDueDate ? { due_date: prefill.initialDueDate } : {}),
      ...(prefill.initialDueDate && prefill.initialDueTime
        ? { due_time: prefill.initialDueTime }
        : {}),
      ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
      ...(prefill.initialLinks.length > 0
        ? {
            links: prefill.initialLinks.map((l) => ({
              kind: l.kind,
              target_id: l.target_id,
              title: target.title || l.target_id,
              status: 'live' as const,
            })),
          }
        : {}),
      ...(sanitizedWaitingOn
        ? {
            is_blocked: true,
            waiting_on: sanitizedWaitingOn.map((w) => ({
              kind: w.kind,
              target_id: w.target_id ?? '',
              label: target.title || w.target_id || '',
              status: 'live' as const,
            })),
          }
        : {}),
      created_at: ts,
      updated_at: ts,
      version: 1,
      etag: '',
    };
    insertIntoCaches(optimistic);
    return { status: 'queued', record: res.record, data: optimistic };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const created = requireData(
      await apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone },
          header: { 'Idempotency-Key': idempotencyKey },
        },
        body: {
          title: cleanedTitle,
          ...(columnId ? { column_id: columnId } : {}),
          ...(prefill.initialDueDate ? { due_date: prefill.initialDueDate } : {}),
          ...(prefill.initialDueDate && prefill.initialDueTime
            ? { due_time: prefill.initialDueTime }
            : {}),
          ...(prefill.initialFollow
            ? {
                follow: {
                  kind: prefill.initialFollow.kind,
                  ...(typeof prefill.initialFollow.event_id === 'string'
                    ? { event_id: prefill.initialFollow.event_id }
                    : {}),
                  ...(typeof prefill.initialFollow.contact_id === 'string'
                    ? { contact_id: prefill.initialFollow.contact_id }
                    : {}),
                  ...(typeof prefill.initialFollow.show_days_before === 'number'
                    ? { show_days_before: prefill.initialFollow.show_days_before }
                    : {}),
                },
              }
            : {}),
          ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
          ...(prefill.initialLinks.length > 0 ? { links: [...prefill.initialLinks] } : {}),
          ...(sanitizedWaitingOn ? { waiting_on: sanitizedWaitingOn } : {}),
        },
      }),
    );
    insertIntoCaches(created);
    void queryClient.invalidateQueries({ queryKey: CROSS_APP_TASKS_QUERY_KEYS.root });
    return { status: 'sent', data: created };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not create task.',
    };
  }
}

export type AddToTaskLinkOutcome =
  | {
      readonly status: 'sent';
      readonly task: TaskResource;
      readonly alreadyPresent: boolean;
      readonly addedLink: TaskLinkInputPayload;
    }
  | {
      readonly status: 'queued';
      readonly task: TaskResource;
      readonly alreadyPresent: boolean;
      readonly addedLink: TaskLinkInputPayload;
      readonly record: PendingChangeRecord;
    }
  | {
      readonly status: 'error';
      readonly message: string;
    };

/**
 * Appends a cross-App link to an existing Task online (`PATCH /api/v1/tasks/{id}`)
 * or offline via `#1117`'s op-based `enqueueAddToTaskLink` so concurrent link edits
 * on another device are preserved across `412`.
 */
export async function executeAddToTaskLink(
  input: CrossAppTaskMutationDeps & {
    readonly task: Pick<TaskResource, 'id' | 'ref' | 'title' | 'etag' | 'links' | 'waiting_on'> &
      Partial<TaskResource>;
    readonly link: TaskLinkInputPayload;
    readonly linkTitle?: string;
    readonly waitingOnAdd?: TaskWaitingOnInputPayload;
    readonly timezone: string;
  },
): Promise<AddToTaskLinkOutcome> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    link,
    linkTitle,
    waitingOnAdd,
    timezone,
    queryClient,
  } = input;

  const targetId = link.target_id.trim();
  if (!targetId) {
    return { status: 'error', message: 'Missing link target.' };
  }
  const normalizedLink: TaskLinkInputPayload = { kind: link.kind, target_id: targetId };

  const applyOptimisticLink = (baseTask: TaskResource): TaskResource => {
    const existingLinks = baseTask.links ?? [];
    const hasLink = existingLinks.some(
      (entry) => entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id,
    );
    const nextLinks: TaskLinkResource[] = hasLink
      ? [...existingLinks]
      : [
          ...existingLinks,
          {
            kind: normalizedLink.kind,
            target_id: normalizedLink.target_id,
            title: linkTitle?.trim() || normalizedLink.target_id,
            status: 'live',
          },
        ];
    const updated: TaskResource = { ...baseTask, links: nextLinks };
    patchTaskAcrossCaches(queryClient, updated.id, () => updated);
    queryClient.setQueryData<readonly TaskResource[]>(
      CROSS_APP_TASKS_QUERY_KEYS.linked(normalizedLink.kind, normalizedLink.target_id),
      (prev) => {
        if (!prev) return [updated];
        if (prev.some((t) => t.id === updated.id)) {
          return prev.map((t) => (t.id === updated.id ? updated : t));
        }
        return [updated, ...prev];
      },
    );
    queryClient.setQueriesData<readonly TaskResource[]>(
      {
        queryKey: TASKS_QUERY_KEYS.linkedMultiRoot(normalizedLink.kind),
        predicate: (query) =>
          doesMultiLinkedQueryContainTarget(
            query.queryKey,
            normalizedLink.kind,
            normalizedLink.target_id,
          ),
      },
      (prev) => {
        if (!prev) return prev;
        if (prev.some((t) => t.id === updated.id)) {
          return prev.map((t) => (t.id === updated.id ? updated : t));
        }
        return [updated, ...prev];
      },
    );
    return updated;
  };

  const enqueueOffline = async (): Promise<AddToTaskLinkOutcome> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const baseLinks = normalizeTaskLinkInputs(task.links ?? []);
    const alreadyPresent = baseLinks.some(
      (entry) => entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id,
    );
    const fullTask: TaskResource = {
      task_number: 0,
      column_id: '',
      description: '',
      priority: 'none',
      position: '0',
      has_recurrence: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      version: 1,
      ...task,
    };
    if (alreadyPresent) {
      return {
        status: 'sent',
        task: fullTask,
        alreadyPresent: true,
        addedLink: normalizedLink,
      };
    }
    const record = await enqueueAddToTaskLink(queueEngine, stagingStore, {
      ...(isLocalTaskId(task.id) ? { localTaskId: task.id } : { serverTaskId: task.id }),
      ifMatch: task.etag || null,
      link: normalizedLink,
      baseLinks,
      ...(waitingOnAdd ? { waitingOnAdd } : {}),
      timezone,
      displayLabel: `Link to ${task.ref}`,
    });
    const optimistic = applyOptimisticLink(fullTask);
    return {
      status: 'queued',
      task: optimistic,
      alreadyPresent: false,
      addedLink: normalizedLink,
      record,
    };
  };

  if (isOffline || isLocalTaskId(task.id)) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const fresh = requireData(
      await apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: task.id }, query: { timezone } },
      }),
    );
    const { links: nextLinks, alreadyPresent } = appendTaskLink(fresh.links ?? [], normalizedLink);
    if (alreadyPresent) {
      return {
        status: 'sent',
        task: fresh,
        alreadyPresent: true,
        addedLink: normalizedLink,
      };
    }
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: fresh.id },
          query: { timezone },
          header: fresh.etag ? { 'If-Match': fresh.etag } : undefined,
        },
        body: {
          links: nextLinks,
        },
      }),
    );
    const resolvedLink =
      (updated.links ?? []).find(
        (entry) => entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id,
      ) ?? normalizedLink;
    applyOptimisticLink(updated);
    void queryClient.invalidateQueries({ queryKey: CROSS_APP_TASKS_QUERY_KEYS.root });
    return {
      status: 'sent',
      task: updated,
      alreadyPresent: false,
      addedLink: { kind: resolvedLink.kind, target_id: resolvedLink.target_id },
    };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not link to task.',
    };
  }
}

export type UndoAddToTaskLinkOutcome =
  | { readonly status: 'sent'; readonly data: TaskResource }
  | { readonly status: 'queued'; readonly record: PendingChangeRecord; readonly data: void }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'offline_blocked'; readonly message: string };

/**
 * Undoes an `"Add to a task…"` link both online and offline (via op-based `remove` list op).
 */
export async function executeUndoAddToTaskLink(
  input: CrossAppTaskMutationDeps & {
    readonly task: Pick<TaskResource, 'id' | 'ref' | 'etag' | 'links'>;
    readonly link: TaskLinkInputPayload;
    readonly timezone: string;
  },
): Promise<UndoAddToTaskLinkOutcome> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, link, timezone, queryClient } =
    input;
  const targetId = link.target_id.trim();
  if (!targetId) {
    return { status: 'error', message: 'Missing link target.' };
  }
  const normalizedLink: TaskLinkInputPayload = { kind: link.kind, target_id: targetId };

  const removeOptimisticLink = () => {
    patchTaskAcrossCaches(queryClient, task.id, (prev) => ({
      ...prev,
      links: (prev.links ?? []).filter(
        (entry) =>
          !(entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id),
      ),
    }));
    queryClient.setQueryData<readonly TaskResource[]>(
      CROSS_APP_TASKS_QUERY_KEYS.linked(normalizedLink.kind, normalizedLink.target_id),
      (prev) => prev?.filter((item) => item.id !== task.id),
    );
    queryClient.setQueriesData<readonly TaskResource[]>(
      {
        queryKey: TASKS_QUERY_KEYS.linkedMultiRoot(normalizedLink.kind),
        predicate: (query) =>
          doesMultiLinkedQueryContainTarget(
            query.queryKey,
            normalizedLink.kind,
            normalizedLink.target_id,
          ),
      },
      (prev) => prev?.filter((item) => item.id !== task.id),
    );
  };

  const enqueueOffline = async (): Promise<UndoAddToTaskLinkOutcome> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const baseLinks = normalizeTaskLinkInputs(task.links ?? []);
    const record = await enqueueTaskListOps(queueEngine, stagingStore, {
      ...(isLocalTaskId(task.id) ? { localTaskId: task.id } : { serverTaskId: task.id }),
      ifMatch: task.etag || null,
      links: { remove: [normalizedLink] },
      baseLinks,
      timezone,
      displayLabel: `Remove link from ${task.ref}`,
    });
    removeOptimisticLink();
    return { status: 'queued', record, data: undefined };
  };

  if (isOffline || isLocalTaskId(task.id)) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const latest = requireData(
      await apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: task.id }, query: { timezone } },
      }),
    );
    const revertedLinks = removeTaskLink(latest.links ?? [], normalizedLink);
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: latest.id },
          query: { timezone },
          header: latest.etag ? { 'If-Match': latest.etag } : undefined,
        },
        body: {
          links: revertedLinks,
        },
      }),
    );
    removeOptimisticLink();
    void queryClient.invalidateQueries({ queryKey: CROSS_APP_TASKS_QUERY_KEYS.root });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not undo link.',
    };
  }
}

/**
 * Pure builder converting an Email message + optional server calendar suggestion
 * into a privacy-scoped Calendar event seed (never copying email body text into
 * `description`, always carrying the private Outpost-only `linkedEmail`).
 */
export function buildMailCalendarSeedFromSuggestion(options: {
  readonly messageId?: string | null;
  readonly subject?: string | null;
  readonly senderName?: string | null;
  readonly senderAddress?: string | null;
  readonly defaultTimeZone?: string;
  readonly suggestion?: MailCalendarSuggestionResource | null;
}): MailCalendarQuickSeed {
  const cleanSubject = options.subject?.trim() || '(No subject)';
  const senderLabel =
    options.senderName?.trim() || options.senderAddress?.trim() || undefined;
  const cleanMsgId = options.messageId?.trim() || '';
  const linkedEmail = cleanMsgId
    ? {
        messageId: cleanMsgId,
        subject: cleanSubject,
        ...(senderLabel ? { sender: senderLabel } : {}),
      }
    : null;
  const prefTimezone = options.defaultTimeZone || getDeviceTimeZone();
  const suggestion = options.suggestion;

  const startRaw = suggestion?.start?.trim();
  const endRaw = suggestion?.end?.trim();
  const isAllDay = Boolean(startRaw && suggestion?.all_day);
  let date: string | undefined;
  let endDate: string | undefined;
  let startTime: string | undefined;
  let endTime: string | undefined;

  if (startRaw) {
    if (isAllDay || startRaw.length === 10) {
      date = startRaw.slice(0, 10);
      endDate = endRaw ? allDayExclusiveEndToInclusive(endRaw.slice(0, 10)) || date : date;
    } else {
      const startParts = splitWallDateTime(startRaw);
      date = startParts.date || undefined;
      startTime = startParts.time ? startParts.time.slice(0, 5) : undefined;
      if (endRaw) {
        const endParts = splitWallDateTime(endRaw);
        endDate = endParts.date || date;
        endTime = endParts.time ? endParts.time.slice(0, 5) : undefined;
      }
    }
  }

  return {
    summary: cleanSubject,
    allDay: isAllDay,
    date,
    endDate,
    startTime,
    endTime,
    timezone: !isAllDay ? suggestion?.timezone?.trim() || prefTimezone : prefTimezone,
    location: suggestion?.location?.trim() || undefined,
    url: suggestion?.url?.trim() || undefined,
    inferred: Boolean(suggestion?.inferred && (startRaw || suggestion?.location || suggestion?.url)),
    linkedEmail,
  };
}

/**
 * Fetches `GET /api/v1/mail/messages/{id}/calendar-suggestion` when online
 * (falling back gracefully on error/offline) and returns the privacy-scoped
 * Calendar quick-create seed for `"Add to calendar"`.
 */
export async function prepareMailAddToCalendarSeed(options: {
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly messageId?: string | null;
  readonly subject?: string | null;
  readonly senderName?: string | null;
  readonly senderAddress?: string | null;
  readonly timezone?: string;
  readonly signal?: AbortSignal;
}): Promise<MailCalendarQuickSeed> {
  const prefTimezone = options.timezone || getDeviceTimeZone();
  const cleanMsgId = options.messageId?.trim() || '';
  let suggestion: MailCalendarSuggestionResource | undefined;

  if (options.apiClient && !options.isOffline && cleanMsgId) {
    try {
      const res = await options.apiClient.GET('/api/v1/mail/messages/{id}/calendar-suggestion', {
        signal: options.signal,
        params: {
          path: { id: cleanMsgId },
          query: prefTimezone ? { timezone: prefTimezone } : undefined,
        },
      });
      if (res.response.ok && res.data) {
        suggestion = res.data;
      }
    } catch {
      // Graceful fallback to basic subject + private linkedEmail seed.
    }
  }

  return buildMailCalendarSeedFromSuggestion({
    messageId: cleanMsgId,
    subject: options.subject,
    senderName: options.senderName,
    senderAddress: options.senderAddress,
    defaultTimeZone: prefTimezone,
    suggestion,
  });
}

/**
 * Builds the exact `POST /api/v1/calendar/events` request payload from a
 * `MailCalendarQuickSeed`, matching `CalendarQuickCreateSheet` (using next whole hour
 * when the email didn't yield an inferred start/end, and never setting `description`).
 */
export function buildCalendarEventBodyFromMailSeed(options: {
  readonly calendarId: string;
  readonly seed: MailCalendarQuickSeed;
  readonly now?: Date;
}): CalendarCreateEventBody {
  const tz = options.seed.timezone || getDeviceTimeZone();
  const fallbackRange = nextWholeHourWallRange(options.now ?? new Date(), tz);
  const fallbackStart = splitWallDateTime(fallbackRange.start);
  const fallbackEnd = splitWallDateTime(fallbackRange.end);

  const startDate = options.seed.date || fallbackStart.date || '2026-12-09';
  const endDate = options.seed.endDate || startDate;

  let start: string;
  let end: string;
  if (options.seed.allDay) {
    start = startDate;
    end = allDayInclusiveEndToExclusive(endDate);
  } else {
    const startTime = options.seed.startTime || fallbackStart.time || '09:00';
    const endTime = options.seed.endTime || fallbackEnd.time || '10:00';
    const startWall = combineWallDateTime(startDate, startTime);
    const endWall = combineWallDateTime(endDate, endTime);
    start = startWall.length === 16 ? `${startWall}:00` : startWall;
    end = endWall.length === 16 ? `${endWall}:00` : endWall;
  }

  return {
    calendar_id: options.calendarId,
    summary: options.seed.summary,
    start,
    end,
    ...(!options.seed.allDay ? { timezone: tz } : {}),
    ...(options.seed.location?.trim() ? { location: options.seed.location.trim() } : {}),
    ...(options.seed.url?.trim() ? { url: options.seed.url.trim() } : {}),
    ...(options.seed.linkedEmail?.messageId
      ? { linked_email_id: options.seed.linkedEmail.messageId }
      : {}),
  };
}

/**
 * Creates a Calendar event from an Email seed via `POST /api/v1/calendar/events`
 * with `Idempotency-Key`, returning the created `EventDocument`.
 */
export async function createCalendarEventFromMailSeed(options: {
  readonly apiClient: OutpostApiClient;
  readonly calendarId: string;
  readonly seed: MailCalendarQuickSeed;
  readonly idempotencyKey?: string;
  readonly now?: Date;
}): Promise<CalendarEventDocument> {
  const body = buildCalendarEventBodyFromMailSeed({
    calendarId: options.calendarId,
    seed: options.seed,
    now: options.now,
  });
  return requireData(
    await options.apiClient.POST('/api/v1/calendar/events', {
      params: {
        header: {
          'Idempotency-Key': options.idempotencyKey ?? newIdempotencyKey(),
        },
      },
      body,
    }),
  );
}
