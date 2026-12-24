import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import * as Sharing from 'expo-sharing';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  FileDiff,
  FilePlus2,
  Mail,
  PenLine,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';

import { formatCapabilityGateMessage } from '../auth/capabilities';
import { getDefaultDeviceMetadata } from '../auth/oauth';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  type ForegroundAppState,
} from '../core';
import type { CacheStore } from '../storage/cache-db';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import type {
  DriveConflictSnapshot,
  DurableDriveStagingStore,
} from '../storage/durable-drive-staging';
import { createExpoStorageFilesystem } from '../storage';
import { joinStoragePath } from '../storage/paths';
import type {
  DurableNotesStagingStore,
  NoteConflictSnapshot,
} from '../storage/durable-notes-staging';
import type {
  DurableWave2StagingStore,
  TaskDescriptionConflictSnapshot,
} from '../storage/durable-wave2-staging';
import {
  ConflictCompareSheet,
  HairlineDivider,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  useSwipeDismissSheet,
  type ConflictCompareExtraAction,
} from '../surfaces';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
  type PaletteColors,
} from '../theme';
import {
  CALENDAR_PENDING_ACTIONS,
  confirmForegroundAttendeeNotification,
  confirmSaveWithoutNotifyingAttendees,
  enqueueCalendarEventCreate,
  type CalendarEventCreateFieldsPayload,
  type CalendarEventPatchPayload,
  type EnqueueCalendarEventCreateInput,
} from './calendar-replay-rules';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  confirmDriveTrashRevokesShares,
  discardDrivePendingChangeWithDependents,
  driveConflictSupportsKeepMine,
  formatDriveAttributionLabel,
  isDriveConflictRecord,
  isHeldDriveTrashShareItem,
  listDependentDrivePendingChanges,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
  resolveDriveConflictKeepServer,
} from './drive-replay-rules';
import type { PendingChangesEngine } from './engine';
import { MAIL_QUEUE_ERROR_CODES } from './mail-replay-rules';
import {
  NOTE_PENDING_ACTIONS,
  NOTE_QUEUE_ERROR_CODES,
  confirmExpiredScratchpadAppend,
  confirmNoteDeleteRevokesShares,
  copyNoteConflictText,
  isHeldNoteDeleteShareItem,
  isHeldScratchpadAppend24hItem,
  isNoteSyncIssueNotFound,
  resolveNoteConflictOverwrite,
  resolveNoteConflictReloadLatest,
  resolveNoteConflictSaveAsCopy,
  resolveNoteRetitleRenameAnyway,
  resolveNoteRetitleWithTitle,
  resolveNoteSyncIssueDiscard,
  resolveNoteSyncIssueSaveAsNew,
  suggestAlternateNoteTitle,
  type NoteRetitlePayload,
  type NoteSavePayload,
} from './notes-replay-rules';
import {
  isHeldAttendeeNotifyCalendarItem,
  isSyncedCalendarPendingItem,
} from './PendingCalendarConfirmPrompt';
import {
  TASK_PENDING_ACTIONS,
  TASK_QUEUE_ERROR_CODES,
  copyTaskDescriptionConflictText,
  isTaskSyncIssueNotFound,
  resolveTaskDescriptionConflictOverwrite,
  resolveTaskDescriptionConflictReloadLatest,
  resolveTaskRecurringCompletionForceComplete,
  resolveTaskSyncIssueDiscard,
  resolveTaskSyncIssueSaveAsNew,
  type EnqueueTaskCreateInput,
  type ReloadLatestTaskDescriptionResult,
  type TaskCreateFieldsPayload,
  type TaskDescriptionUpdatePayload,
  type TaskListOpsPayload,
  type TaskMovePayload,
  type TaskScalarPatchPayload,
  type TaskSnoozePayload,
} from './tasks-replay-rules';
import type { PendingChangesSnapshot } from './types';

const SYNC_ISSUES_SHEET_DETENTS = [460, 'max'] as const;

const EMPTY_SNAPSHOT: PendingChangesSnapshot = {
  engineState: 'idle',
  items: [],
  counts: {
    total: 0,
    pending: 0,
    inFlight: 0,
    waitingRetry: 0,
    failed: 0,
    conflict: 0,
    waitingUser: 0,
    stuck: 0,
  },
  inFlightCount: 0,
  nextRetryAt: null,
  lastDrainAt: null,
  appTooOldDetails: null,
};

export type SyncIssueKind =
  | 'task_404_not_found'
  | 'calendar_404_not_found'
  | 'task_description_conflict'
  | 'task_recurring_completion_ambiguous'
  | 'calendar_attendee_notify_hold'
  | 'note_content_conflict'
  | 'scratchpad_content_conflict'
  | 'note_404_not_found'
  | 'note_retitle_conflict'
  | 'note_name_collision'
  | 'note_delete_share_hold'
  | 'drive_delete_share_hold'
  | 'drive_file_conflict'
  | 'drive_structural_conflict'
  | 'scratchpad_append_24h_hold'
  | 'capability_required'
  | 'generic_conflict'
  | 'generic_waiting_user'
  | 'generic_failed';

function isNotFoundErrorCode(code: string | null | undefined): boolean {
  const normalized = code?.trim().toLowerCase() ?? '';
  return normalized === 'not_found' || normalized === 'http_404' || normalized === 'http_410';
}

/**
 * Returns `true` when a `Pending Changes` record needs user attention in
 * `SyncIssuesSheet` (`conflict`, `failed`, or `waiting_user`).
 */
export function isSyncIssueRecord(record: PendingChangeRecord): boolean {
  return (
    record.status === 'conflict' ||
    record.status === 'failed' ||
    record.status === 'waiting_user'
  );
}

export function listSyncIssueRecords(
  snapshot: PendingChangesSnapshot,
): PendingChangeRecord[] {
  return snapshot.items.filter(isSyncIssueRecord);
}

export function classifySyncIssueKind(record: PendingChangeRecord): SyncIssueKind {
  if (isHeldAttendeeNotifyCalendarItem(record)) {
    return 'calendar_attendee_notify_hold';
  }
  if (isHeldDriveTrashShareItem(record)) {
    return 'drive_delete_share_hold';
  }
  if (isHeldNoteDeleteShareItem(record)) {
    return 'note_delete_share_hold';
  }
  if (isDriveConflictRecord(record)) {
    if (
      record.action === DRIVE_PENDING_ACTIONS.ITEM_MOVE ||
      record.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH ||
      record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.MOVE_CONFLICT ||
      record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.TRASH_CONFLICT
    ) {
      return 'drive_structural_conflict';
    }
    return 'drive_file_conflict';
  }
  if (isHeldScratchpadAppend24hItem(record)) {
    return 'scratchpad_append_24h_hold';
  }
  if (record.status === 'conflict' && record.entityType === 'scratchpad') {
    return 'scratchpad_content_conflict';
  }
  if (record.status === 'conflict' && record.entityType === 'note') {
    if (record.lastErrorCode === NOTE_QUEUE_ERROR_CODES.NAME_COLLISION) {
      return 'note_name_collision';
    }
    if (
      record.lastErrorCode === NOTE_QUEUE_ERROR_CODES.RETITLE_CONFLICT ||
      record.action === NOTE_PENDING_ACTIONS.NOTE_RETITLE
    ) {
      return 'note_retitle_conflict';
    }
    if (
      record.lastErrorCode === NOTE_QUEUE_ERROR_CODES.CONTENT_CONFLICT ||
      record.action === NOTE_PENDING_ACTIONS.NOTE_SAVE
    ) {
      return 'note_content_conflict';
    }
  }
  if (
    (record.action === NOTE_PENDING_ACTIONS.NOTE_SAVE ||
      record.action === NOTE_PENDING_ACTIONS.NOTE_RETITLE) &&
    isNoteSyncIssueNotFound(record)
  ) {
    return 'note_404_not_found';
  }
  if (
    record.status === 'conflict' &&
    (record.lastErrorCode === TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT ||
      record.action === TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE)
  ) {
    return 'task_description_conflict';
  }
  if (
    record.status === 'conflict' &&
    record.lastErrorCode === TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS
  ) {
    return 'task_recurring_completion_ambiguous';
  }
  if (record.entityType === 'task' && isTaskSyncIssueNotFound(record)) {
    return 'task_404_not_found';
  }
  if (
    record.entityType === 'calendar_event' &&
    record.status === 'failed' &&
    isNotFoundErrorCode(record.lastErrorCode)
  ) {
    return 'calendar_404_not_found';
  }
  if (
    record.status === 'waiting_user' &&
    (record.lastErrorCode?.startsWith('capability_required:') ?? false)
  ) {
    return 'capability_required';
  }
  if (record.status === 'conflict') {
    return 'generic_conflict';
  }
  if (record.status === 'waiting_user') {
    return 'generic_waiting_user';
  }
  return 'generic_failed';
}

function cleanDisplayLabelTitle(label: string | null | undefined, fallback: string): string {
  const trimmed = label?.trim() ?? '';
  if (!trimmed) {
    return fallback;
  }
  const strippedPrefix = trimmed.replace(
    /^(?:Update description for|Update|Edit|Move|Snooze|Complete|Archive|Delete|Create)\s+/i,
    '',
  );
  const unquoted = strippedPrefix.replace(/^["“']+|["”']+$/g, '').trim();
  return unquoted || trimmed;
}

/**
 * Extracts best-effort `EnqueueTaskCreateInput` from a failed `404` Task content
 * edit so **Save as new** durably recreates the User's typed fields via
 * `resolveTaskSyncIssueSaveAsNew`.
 */
export function buildDefaultSaveAsNewTaskInput(
  record: PendingChangeRecord,
  conflictSnapshot?: TaskDescriptionConflictSnapshot | null,
): EnqueueTaskCreateInput {
  const rawPayload = (record.payload ?? {}) as Record<string, unknown>;
  const timezone = typeof rawPayload.timezone === 'string' ? rawPayload.timezone : undefined;

  let title = cleanDisplayLabelTitle(record.displayLabel, 'Recovered task');
  let description = conflictSnapshot?.localDescription;
  let column_id: string | undefined;
  let priority: TaskCreateFieldsPayload['priority'];
  let due_date: string | null | undefined;
  let due_time: string | null | undefined;
  let start_date: string | null | undefined;
  let recurrence: TaskCreateFieldsPayload['recurrence'];
  let reminder: TaskCreateFieldsPayload['reminder'];
  let follow: TaskCreateFieldsPayload['follow'];
  let tags: readonly string[] | undefined;
  let links: TaskCreateFieldsPayload['links'];
  let waiting_on: TaskCreateFieldsPayload['waiting_on'];

  if (record.action === TASK_PENDING_ACTIONS.TASK_PATCH) {
    const patch = (rawPayload as unknown as TaskScalarPatchPayload).patch;
    if (patch && typeof patch === 'object') {
      if (typeof patch.title === 'string' && patch.title.trim()) {
        title = patch.title.trim();
      }
      if (patch.priority !== undefined) priority = patch.priority;
      if (patch.column_id !== undefined) column_id = patch.column_id;
      if (patch.due_date !== undefined) due_date = patch.due_date;
      if (patch.due_time !== undefined) due_time = patch.due_time;
      if (patch.start_date !== undefined) start_date = patch.start_date;
      if (patch.recurrence !== undefined) recurrence = patch.recurrence;
      if (patch.reminder !== undefined) reminder = patch.reminder;
      if (patch.follow !== undefined) follow = patch.follow;
    }
  } else if (record.action === TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE) {
    const payload = rawPayload as unknown as TaskDescriptionUpdatePayload;
    if (typeof payload.description === 'string') {
      description = payload.description;
    }
  } else if (record.action === TASK_PENDING_ACTIONS.TASK_LIST_OPS) {
    const payload = rawPayload as unknown as TaskListOpsPayload;
    if (payload.tags?.add && payload.tags.add.length > 0) {
      tags = [...payload.tags.add];
    }
    if (payload.links?.add && payload.links.add.length > 0) {
      links = [...payload.links.add];
    }
    if (payload.waitingOn?.add && payload.waitingOn.add.length > 0) {
      waiting_on = [...payload.waitingOn.add];
    }
  } else if (record.action === TASK_PENDING_ACTIONS.TASK_SNOOZE) {
    const payload = rawPayload as unknown as TaskSnoozePayload;
    if (typeof payload.dueDate === 'string' && payload.dueDate.trim()) {
      due_date = payload.dueDate.trim();
    }
  } else if (record.action === TASK_PENDING_ACTIONS.TASK_MOVE) {
    const payload = rawPayload as unknown as TaskMovePayload;
    if (typeof payload.columnId === 'string' && payload.columnId.trim()) {
      column_id = payload.columnId.trim();
    }
  }

  return {
    task: {
      title,
      ...(description !== undefined ? { description } : {}),
      ...(column_id !== undefined ? { column_id } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(due_date !== undefined ? { due_date } : {}),
      ...(due_time !== undefined ? { due_time } : {}),
      ...(start_date !== undefined ? { start_date } : {}),
      ...(recurrence !== undefined ? { recurrence } : {}),
      ...(reminder !== undefined ? { reminder } : {}),
      ...(follow !== undefined ? { follow } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(links !== undefined ? { links } : {}),
      ...(waiting_on !== undefined ? { waiting_on } : {}),
    },
    ...(timezone ? { timezone } : {}),
    displayLabel: `Create "${title}"`,
  };
}

export interface CachedCalendarEventSnapshot {
  readonly calendar_id?: string | null;
  readonly summary?: string | null;
  readonly start?: string | null;
  readonly end?: string | null;
  readonly timezone?: string | null;
  readonly description?: string | null;
  readonly location?: string | null;
  readonly availability?: 'busy' | 'free' | null;
  readonly attendees?: readonly string[] | null;
  readonly conference_url?: string | null;
  readonly url?: string | null;
  readonly linked_email_id?: string | null;
}

export interface BuildSaveAsNewCalendarEventOptions {
  readonly cachedEvent?: CachedCalendarEventSnapshot | null;
  readonly fallbackCalendarId?: string | null;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseAttendeesList(raw: unknown): readonly string[] | undefined {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const entry of raw) {
      if (typeof entry === 'string' && entry.trim()) {
        out.push(entry.trim());
      } else if (entry && typeof entry === 'object') {
        const email = asNonEmptyString((entry as Record<string, unknown>).email);
        if (email) {
          out.push(email);
        }
      }
    }
    return out;
  }
  return undefined;
}

function extractCalendarEventFromObject(
  candidate: unknown,
  targetEventIds: ReadonlySet<string>,
): CachedCalendarEventSnapshot | null {
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const found = extractCalendarEventFromObject(item, targetEventIds);
      if (found) {
        return found;
      }
    }
    return null;
  }

  const obj = candidate as Record<string, unknown>;
  const id = asNonEmptyString(obj.event_id) ?? asNonEmptyString(obj.id);
  const start = asNonEmptyString(obj.start) ?? asNonEmptyString(obj.starts_at);
  const calendarId = asNonEmptyString(obj.calendar_id);
  if (id && targetEventIds.has(id) && (start || calendarId)) {
    const rawAvailability = obj.availability;
    const availability =
      rawAvailability === 'busy' || rawAvailability === 'free' ? rawAvailability : undefined;
    return {
      calendar_id: calendarId ?? null,
      summary: asNonEmptyString(obj.summary) ?? null,
      start: start ?? null,
      end: asNonEmptyString(obj.end) ?? asNonEmptyString(obj.ends_at) ?? null,
      timezone: asNonEmptyString(obj.timezone) ?? null,
      description: typeof obj.description === 'string' ? obj.description : null,
      location: typeof obj.location === 'string' ? obj.location : null,
      availability: availability ?? null,
      attendees: parseAttendeesList(obj.attendees) ?? null,
      conference_url: asNonEmptyString(obj.conference_url) ?? null,
      url: asNonEmptyString(obj.url) ?? null,
      linked_email_id: asNonEmptyString(obj.linked_email_id) ?? null,
    };
  }

  for (const key of ['items', 'events', 'occurrences', 'data', 'event', 'pages'] as const) {
    if (key in obj && obj[key] && typeof obj[key] === 'object') {
      const found = extractCalendarEventFromObject(obj[key], targetEventIds);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function lookupCachedCalendarEventInQueryClient(
  queryClient: QueryClient | null | undefined,
  record: PendingChangeRecord,
): CachedCalendarEventSnapshot | null {
  if (!queryClient) {
    return null;
  }
  const payload = record.payload as CalendarEventPatchPayload | null | undefined;
  const targetIds = new Set<string>();
  if (payload?.serverEventId?.trim()) {
    targetIds.add(payload.serverEventId.trim());
  }
  if (payload?.localEventId?.trim()) {
    targetIds.add(payload.localEventId.trim());
  }
  if (record.entityId.trim()) {
    targetIds.add(record.entityId.trim());
  }
  if (targetIds.size === 0) {
    return null;
  }

  const queries = queryClient.getQueriesData({ queryKey: ['calendar'] });
  for (const [, data] of queries) {
    const found = extractCalendarEventFromObject(data, targetIds);
    if (found) {
      return found;
    }
  }
  return null;
}

async function lookupCachedCalendarEventInCacheDb(
  cacheStore: CacheStore | null | undefined,
  record: PendingChangeRecord,
): Promise<CachedCalendarEventSnapshot | null> {
  if (!cacheStore) {
    return null;
  }
  const payload = record.payload as CalendarEventPatchPayload | null | undefined;
  const eventId = payload?.serverEventId?.trim() || record.entityId.trim();
  if (!eventId) {
    return null;
  }
  try {
    const row = await cacheStore.withDatabase((db) =>
      db.getFirst<{
        readonly calendar_id: string;
        readonly summary: string;
        readonly location: string;
        readonly description: string;
        readonly attendees_json: string;
        readonly starts_at: string;
        readonly ends_at: string;
        readonly timezone: string;
      }>(
        `SELECT calendar_id, summary, location, description, attendees_json, starts_at, ends_at, timezone
         FROM calendar_search_items
         WHERE event_id = ?
         ORDER BY recurrence_id ASC
         LIMIT 1`,
        [eventId],
      ),
    );
    if (!row) {
      return null;
    }
    let parsedAttendees: readonly string[] | undefined;
    try {
      parsedAttendees = parseAttendeesList(JSON.parse(row.attendees_json));
    } catch {
      parsedAttendees = undefined;
    }
    return {
      calendar_id: asNonEmptyString(row.calendar_id) ?? null,
      summary: asNonEmptyString(row.summary) ?? null,
      start: asNonEmptyString(row.starts_at) ?? null,
      end: asNonEmptyString(row.ends_at) ?? null,
      timezone: asNonEmptyString(row.timezone) ?? null,
      description: row.description || null,
      location: row.location || null,
      attendees: parsedAttendees ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * Extracts a server-valid `EnqueueCalendarEventCreateInput` from a failed `404`
 * Calendar event patch by merging the offline field delta onto the cached event.
 *
 * Returns `null` unless BOTH `calendar_id` AND `start` are present (the Outpost
 * API rejects `POST /api/v1/calendar/events` without `summary` and `start`), so
 * callers never discard a user's offline edit in exchange for an invalid create.
 */
export function buildDefaultSaveAsNewCalendarEventInput(
  record: PendingChangeRecord,
  optionsOrFallback?: string | null | BuildSaveAsNewCalendarEventOptions,
): EnqueueCalendarEventCreateInput | null {
  if (record.action !== CALENDAR_PENDING_ACTIONS.EVENT_PATCH) {
    return null;
  }
  const options: BuildSaveAsNewCalendarEventOptions =
    typeof optionsOrFallback === 'string' || optionsOrFallback == null
      ? { fallbackCalendarId: optionsOrFallback ?? null }
      : optionsOrFallback;

  const payload = record.payload as CalendarEventPatchPayload | null | undefined;
  const patch = payload?.patch;
  const cached = options.cachedEvent ?? null;

  const calendarId =
    asNonEmptyString(patch?.calendar_id) ??
    asNonEmptyString(cached?.calendar_id) ??
    asNonEmptyString(options.fallbackCalendarId);
  const start = asNonEmptyString(patch?.start) ?? asNonEmptyString(cached?.start);
  if (!calendarId || !start) {
    return null;
  }

  const summary =
    asNonEmptyString(patch?.summary) ??
    asNonEmptyString(cached?.summary) ??
    cleanDisplayLabelTitle(record.displayLabel, 'Recovered event');
  const end =
    patch?.end !== undefined ? patch.end : (asNonEmptyString(cached?.end) ?? undefined);
  const timezone =
    patch?.timezone !== undefined
      ? patch.timezone
      : (asNonEmptyString(cached?.timezone) ?? undefined);
  const description =
    patch?.description !== undefined
      ? patch.description
      : (cached?.description ?? undefined);
  const location =
    patch?.location !== undefined ? patch.location : (cached?.location ?? undefined);
  const availability =
    patch?.availability !== undefined
      ? patch.availability
      : (cached?.availability ?? undefined);
  const attendees =
    patch?.attendees !== undefined ? patch.attendees : (cached?.attendees ?? undefined);
  const conferenceUrl =
    patch?.conference_url !== undefined
      ? patch.conference_url
      : (asNonEmptyString(cached?.conference_url) ?? undefined);
  const url =
    patch?.url !== undefined ? patch.url : (asNonEmptyString(cached?.url) ?? undefined);
  const linkedEmailId =
    patch?.linked_email_id !== undefined
      ? typeof patch.linked_email_id === 'string'
        ? patch.linked_email_id
        : undefined
      : (asNonEmptyString(cached?.linked_email_id) ?? undefined);

  const eventFields: CalendarEventCreateFieldsPayload = {
    calendar_id: calendarId,
    summary,
    start,
    ...(end !== undefined ? { end } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(location !== undefined ? { location } : {}),
    ...(availability !== undefined ? { availability } : {}),
    ...(attendees !== undefined ? { attendees } : {}),
    ...(patch?.alarm_offsets !== undefined ? { alarm_offsets: patch.alarm_offsets } : {}),
    ...(conferenceUrl !== undefined ? { conference_url: conferenceUrl } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(linkedEmailId !== undefined ? { linked_email_id: linkedEmailId } : {}),
  };

  return {
    event: eventFields,
    isRecurring: false,
    ...(payload?.notifyAttendees !== undefined
      ? { notifyAttendees: payload.notifyAttendees }
      : {}),
    ...(payload?.hasExternalAttendees !== undefined
      ? { hasExternalAttendees: payload.hasExternalAttendees }
      : {}),
    ...(payload?.isSyncedCalendar !== undefined
      ? { isSyncedCalendar: payload.isSyncedCalendar }
      : {}),
    ...(payload?.sendInvitationsFrom !== undefined
      ? { sendInvitationsFrom: payload.sendInvitationsFrom }
      : {}),
    ...(payload?.sendInvitationsTo !== undefined
      ? { sendInvitationsTo: payload.sendInvitationsTo }
      : {}),
    displayLabel: `Create "${summary}"`,
  };
}

function isSnoozeTimePassedRecord(record: PendingChangeRecord): boolean {
  return record.lastErrorCode?.trim() === MAIL_QUEUE_ERROR_CODES.SNOOZE_TIME_PASSED;
}

function requiresDiscardConfirmation(
  record: PendingChangeRecord,
  kind: SyncIssueKind,
): boolean {
  if (
    kind === 'generic_failed' ||
    kind === 'generic_waiting_user' ||
    kind === 'generic_conflict'
  ) {
    return true;
  }
  return record.entityType.startsWith('mail') || record.entityType === 'email';
}

function resolveStatusBadge(
  kind: SyncIssueKind,
  colors: PaletteColors,
): { readonly label: string; readonly color: string } {
  switch (kind) {
    case 'task_404_not_found':
    case 'calendar_404_not_found':
      return { label: 'Deleted on server', color: colors.statusErr };
    case 'task_description_conflict':
      return { label: 'Description conflict', color: colors.statusWarn };
    case 'task_recurring_completion_ambiguous':
      return { label: 'Recurring conflict', color: colors.statusWarn };
    case 'calendar_attendee_notify_hold':
      return { label: 'Awaiting confirmation', color: colors.statusWarn };
    case 'note_404_not_found':
      return { label: 'Deleted on server', color: colors.statusErr };
    case 'note_content_conflict':
    case 'scratchpad_content_conflict':
      return { label: 'Edited elsewhere', color: colors.statusWarn };
    case 'note_retitle_conflict':
      return { label: 'Renamed elsewhere', color: colors.statusWarn };
    case 'note_name_collision':
      return { label: 'Title taken', color: colors.statusWarn };
    case 'note_delete_share_hold':
    case 'drive_delete_share_hold':
      return { label: 'Shared link', color: colors.statusWarn };
    case 'drive_file_conflict':
      return { label: 'File conflict', color: colors.statusWarn };
    case 'drive_structural_conflict':
      return { label: 'Sync conflict', color: colors.statusWarn };
    case 'capability_required':
      return { label: 'Server update needed', color: colors.statusWarn };
    case 'generic_conflict':
      return { label: 'Conflict', color: colors.statusWarn };
    case 'generic_waiting_user':
      return { label: 'Needs review', color: colors.statusWarn };
    case 'generic_failed':
    default:
      return { label: 'Couldn’t sync', color: colors.statusErr };
  }
}

function resolveItemTitle(record: PendingChangeRecord): string {
  const label = record.displayLabel?.trim();
  if (label) {
    return label;
  }
  return record.action.replace(/\./g, ' ');
}

function resolveCapabilityNotice(record: PendingChangeRecord): string {
  const rawMessage = record.lastError?.trim();
  if (rawMessage) {
    return rawMessage;
  }
  const code = record.lastErrorCode?.trim() ?? '';
  if (code.startsWith('capability_required:')) {
    const capName = code.slice('capability_required:'.length);
    return formatCapabilityGateMessage(capName);
  }
  return 'This action needs a newer Outpost server version.';
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

const CONFLICT_TIMESTAMP_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function formatConflictTimestamp(iso: string | null | undefined): string | null {
  if (!iso) {
    return null;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return CONFLICT_TIMESTAMP_FMT.format(date);
}

function formatByteSize(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) {
    return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  }
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function buildDriveVersionCompareText(options: {
  readonly contentText: string | null;
  readonly modifiedAt: string | null;
  readonly deviceLabel: string;
  readonly byteSize: number | null;
  readonly sha256: string | null;
  readonly missingMessage?: string;
}): string {
  if (options.contentText !== null) {
    return options.contentText;
  }
  if (options.missingMessage) {
    return options.missingMessage;
  }
  const lines: string[] = [];
  lines.push(`Device: ${options.deviceLabel}`);
  const ts = formatConflictTimestamp(options.modifiedAt);
  if (ts) {
    lines.push(`Modified: ${ts}`);
  }
  const size = formatByteSize(options.byteSize);
  if (size) {
    lines.push(`Size: ${size}`);
  }
  if (options.sha256) {
    lines.push(`SHA-256: ${options.sha256.slice(0, 16)}…`);
  }
  return lines.join('\n');
}

export interface SyncIssuesSheetProps {
  /** Controls visibility of the Sync issues sheet modal. */
  readonly visible: boolean;
  /** Called when the sheet closes (Close button, Done button, backdrop tap, or Android back). */
  readonly onClose: () => void;
  /** Live `PendingChangesEngine` (defaults to `useOptionalMobileRuntime()?.queueEngine`). */
  readonly engine?: PendingChangesEngine | null;
  /** Live `DurableWave2StagingStore` (defaults to `useOptionalMobileRuntime()?.wave2StagingStore`). */
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Live `DurableNotesStagingStore` (defaults to `useOptionalMobileRuntime()?.notesStagingStore`). */
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  /** Live `DurableDriveStagingStore` (defaults to `useOptionalMobileRuntime()?.driveStagingStore`). */
  readonly driveStagingStore?: DurableDriveStagingStore | null;
  /** Live `DurableStore` override for Keep both conflict copy enqueueing (defaults to `useOptionalMobileRuntime()?.storage?.durable`). */
  readonly durableStore?: DurableStore | null;
  /** Optional preloaded map of `pendingChangeId -> NoteConflictSnapshot` (Note and Scratchpad). */
  readonly noteConflicts?: Readonly<Record<string, NoteConflictSnapshot>>;
  /** Optional preloaded map of `pendingChangeId -> DriveConflictSnapshot`. */
  readonly driveConflicts?: Readonly<Record<string, DriveConflictSnapshot>>;
  /** Optional local device name stamped onto Drive Keep both conflict copies. */
  readonly localDeviceName?: string | null;
  /** Optional custom handler to open a dedicated Drive conflict compare view. */
  readonly onOpenDriveConflict?: (
    record: PendingChangeRecord,
    conflict: DriveConflictSnapshot | null,
  ) => void;
  /** Optional handler to open a staged binary Drive conflict copy (defaults to `expo-sharing`). */
  readonly onOpenStagedDriveFile?: (uri: string, label: string) => void | Promise<void>;
  /** Optional explicit snapshot override (primarily for tests). */
  readonly snapshot?: PendingChangesSnapshot;
  /** Explicit foreground app state (defaults to `useOptionalCoreRuntime()?.foregroundLifecycle.state ?? 'foreground'`). */
  readonly appState?: ForegroundAppState;
  /** Optional preloaded map of `pendingChangeId -> TaskDescriptionConflictSnapshot`. */
  readonly taskDescriptionConflicts?: Readonly<Record<string, TaskDescriptionConflictSnapshot>>;
  /** Optional fallback calendar ID used when saving a 404 Calendar edit as a new event. */
  readonly defaultCalendarId?: string | null;
  /** Optional custom builder for 404 Task "Save as new" payloads. */
  readonly buildSaveAsNewTaskInput?: (
    record: PendingChangeRecord,
    conflictSnapshot?: TaskDescriptionConflictSnapshot | null,
  ) => EnqueueTaskCreateInput | null;
  /** Optional custom builder for 404 Calendar "Save as new" payloads. */
  readonly buildSaveAsNewCalendarEventInput?: (
    record: PendingChangeRecord,
    cachedEvent?: CachedCalendarEventSnapshot | null,
  ) => EnqueueCalendarEventCreateInput | null;
  /** Optional resolver supplying cached Calendar event fields (`start`, `calendar_id`, etc.) for 404 merges. */
  readonly resolveCalendarEventForSaveAsNew?: (
    record: PendingChangeRecord,
  ) => CachedCalendarEventSnapshot | null | Promise<CachedCalendarEventSnapshot | null>;
  /** Optional clipboard writer override (defaults to `expo-clipboard`). */
  readonly copyToClipboard?: (text: string) => void | Promise<void>;
  /** Optional jump handler to open a dedicated full-screen description conflict compare view. */
  readonly onOpenDescriptionConflict?: (
    record: PendingChangeRecord,
    conflict: TaskDescriptionConflictSnapshot | null,
  ) => void;
  /** Optional callback fired after **Reload latest** clears a description conflict so callers can refetch the Task. */
  readonly onTaskDescriptionReloaded?: (result: ReloadLatestTaskDescriptionResult) => void;
  readonly testID?: string;
}

/**
 * User-facing Sync issues sheet (ADR-0036 / #1119):
 *
 * Surfaced from `OfflineIndicator` whenever any `Pending Changes` item enters
 * `conflict`, `failed` (`404` content edit), or `waiting_user`.
 * - Non-blocking per-item status: unrelated queued changes continue syncing normally.
 * - Parked `404` content edits: **Save as new** & **Discard**.
 * - Parked `412` `Task` Markdown `description` conflicts: shows both versions with
 *   **Reload latest**, **Overwrite**, and **Copy unsaved text** (plus optional compare jump).
 * - Ambiguous recurring completion conflicts: **Complete anyway** & **Discard**.
 * - Held Calendar attendee-notifying edits: **Send updates**, local-only
 *   **Save without emailing** (strictly disallowed for synced calendars), & **Discard**.
 * - Capability-missing Calendar RSVP notices: version notice, **Retry**, & **Discard**.
 * - Note `412` edits: both versions with **Reload latest**, **Save as Conflict Copy**,
 *   **Overwrite**, and **Copy unsaved text** (Scratchpad: **Save local copy as Note**).
 * - Note `404` edits: **Save as new** & **Discard**; offline renames that lost a race:
 *   **Rename anyway** / **Use suggested title** & **Discard**; deletes that would break an
 *   active Share Link: **Move to Trash anyway** & **Keep note**.
 * - Presented on the shared `SwipeDismissSheet` (swipe down, backdrop, Back, or Close).
 * - Full surface parity across all 3 tablet `Surface style`s (`inset`, `hybrid`, `flat`)
 *   and single `Phone look` in Light & Dark modes.
 */
export function SyncIssuesSheet({
  visible,
  onClose,
  engine: explicitEngine,
  stagingStore: explicitStagingStore,
  notesStagingStore: explicitNotesStagingStore,
  driveStagingStore: explicitDriveStagingStore,
  durableStore: explicitDurableStore,
  noteConflicts: providedNoteConflicts,
  driveConflicts: providedDriveConflicts,
  localDeviceName,
  onOpenDriveConflict,
  onOpenStagedDriveFile,
  snapshot: explicitSnapshot,
  appState: explicitAppState,
  taskDescriptionConflicts: providedConflicts,
  defaultCalendarId,
  buildSaveAsNewTaskInput,
  buildSaveAsNewCalendarEventInput,
  resolveCalendarEventForSaveAsNew,
  copyToClipboard,
  onOpenDescriptionConflict,
  onTaskDescriptionReloaded,
  testID = 'sync-issues-sheet',
}: SyncIssuesSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const { theme, effectiveSurface, isPhone } = useTheme();
  const { colors, spacing, radii, typography } = theme;

  const engine =
    explicitEngine !== undefined ? explicitEngine : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);
  const notesStagingStore =
    explicitNotesStagingStore !== undefined
      ? explicitNotesStagingStore
      : (mobileRuntime?.notesStagingStore ?? null);
  const driveStagingStore =
    explicitDriveStagingStore !== undefined
      ? explicitDriveStagingStore
      : (mobileRuntime?.driveStagingStore ?? null);
  const durableStore =
    explicitDurableStore !== undefined
      ? explicitDurableStore
      : (mobileRuntime?.storage?.durable ?? null);
  const cacheStore = mobileRuntime?.storage?.cache ?? null;
  const pendingUploadsDir = mobileRuntime?.storage?.layout.pendingUploadsDir ?? undefined;
  const storageFilesystem = useMemo(
    () => (pendingUploadsDir ? createExpoStorageFilesystem() : undefined),
    [pendingUploadsDir],
  );
  const resolvedLocalDeviceName = useMemo(() => {
    const explicit = localDeviceName?.trim();
    if (explicit) {
      return explicit;
    }
    try {
      return getDefaultDeviceMetadata().deviceName;
    } catch {
      return 'This device';
    }
  }, [localDeviceName]);

  const subscribe = useCallback(
    (listener: () => void) => (engine ? engine.subscribe(listener) : () => undefined),
    [engine],
  );
  const getSnapshot = useCallback(
    () => (engine ? engine.getSnapshot() : EMPTY_SNAPSHOT),
    [engine],
  );
  const subscribedSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const snapshot = explicitSnapshot ?? subscribedSnapshot;

  const appState: ForegroundAppState =
    explicitAppState ?? coreRuntime?.foregroundLifecycle.state ?? 'foreground';

  const issues = useMemo(() => listSyncIssueRecords(snapshot), [snapshot]);
  const activeSyncingCount =
    snapshot.counts.pending + snapshot.counts.inFlight + snapshot.counts.waitingRetry;

  const [loadedConflicts, setLoadedConflicts] = useState<
    Record<string, TaskDescriptionConflictSnapshot>
  >({});
  const [loadedNoteConflicts, setLoadedNoteConflicts] = useState<
    Record<string, NoteConflictSnapshot>
  >({});
  const [loadedDriveConflicts, setLoadedDriveConflicts] = useState<
    Record<string, DriveConflictSnapshot>
  >({});
  const [comparingDriveRecordId, setComparingDriveRecordId] = useState<string | null>(null);
  const [loadedCalendarEvents, setLoadedCalendarEvents] = useState<
    Record<string, CachedCalendarEventSnapshot | null>
  >({});
  const [busyIds, setBusyIds] = useState<Record<string, string>>({});
  const busyIdsRef = useRef<Set<string>>(new Set());
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});
  const [copiedIds, setCopiedIds] = useState<Record<string, boolean>>({});
  const [confirmDiscardIds, setConfirmDiscardIds] = useState<Record<string, boolean>>({});

  const issuesRef = useRef(issues);
  useEffect(() => {
    issuesRef.current = issues;
  }, [issues]);

  const conflictRelevantIdsKey = useMemo(
    () =>
      issues
        .filter((item) => {
          const kind = classifySyncIssueKind(item);
          return kind === 'task_description_conflict' || kind === 'task_404_not_found';
        })
        .map((item) => `${item.id}:${item.updatedAt}`)
        .join('|'),
    [issues],
  );

  const noteConflictIdsKey = useMemo(
    () =>
      issues
        .filter((item) => {
          const kind = classifySyncIssueKind(item);
          return kind === 'note_content_conflict' || kind === 'scratchpad_content_conflict';
        })
        .map((item) => `${item.id}:${item.updatedAt}`)
        .join('|'),
    [issues],
  );

  const driveConflictIdsKey = useMemo(
    () =>
      issues
        .filter((item) => {
          const kind = classifySyncIssueKind(item);
          return kind === 'drive_file_conflict' || kind === 'drive_structural_conflict';
        })
        .map((item) => `${item.id}:${item.updatedAt}`)
        .join('|'),
    [issues],
  );

  const calendar404IdsKey = useMemo(
    () =>
      issues
        .filter((item) => classifySyncIssueKind(item) === 'calendar_404_not_found')
        .map((item) => `${item.id}:${item.updatedAt}`)
        .join('|'),
    [issues],
  );

  // N1: Depend strictly on `conflictRelevantIdsKey` (not the whole `issues` array)
  // so unrelated queue updates never re-query `durable.db`.
  useEffect(() => {
    if (!visible || !stagingStore) {
      return;
    }
    const targetIds = conflictRelevantIdsKey
      ? conflictRelevantIdsKey
          .split('|')
          .map((entry) => entry.slice(0, entry.indexOf(':')))
          .filter(Boolean)
      : [];

    if (targetIds.length === 0) {
      return;
    }

    let cancelled = false;
    void (async () => {
      const next: Record<string, TaskDescriptionConflictSnapshot> = {};
      await Promise.all(
        targetIds.map(async (id) => {
          try {
            const snap = await stagingStore.getTaskDescriptionConflictByPendingChangeId(id);
            if (snap) {
              next[id] = snap;
            }
          } catch {
            // Keep graceful fallback when durable lookup fails.
          }
        }),
      );
      if (!cancelled) {
        setLoadedConflicts(next);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [visible, stagingStore, conflictRelevantIdsKey]);

  // Note and Scratchpad `412` snapshots live in `note_conflicts`; reload only when the
  // set of conflicted items (or their `updatedAt`) changes.
  useEffect(() => {
    if (!visible || !notesStagingStore || !noteConflictIdsKey) {
      return;
    }
    const targetIds = noteConflictIdsKey
      .split('|')
      .map((entry) => entry.slice(0, entry.indexOf(':')))
      .filter(Boolean);
    let cancelled = false;
    void (async () => {
      const next: Record<string, NoteConflictSnapshot> = {};
      await Promise.all(
        targetIds.map(async (id) => {
          try {
            const snap = await notesStagingStore.getConflictByPendingChangeId(id);
            if (snap) {
              next[id] = snap;
            }
          } catch {
            // Keep graceful fallback when durable lookup fails.
          }
        }),
      );
      if (!cancelled) {
        setLoadedNoteConflicts(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, notesStagingStore, noteConflictIdsKey]);

  useEffect(() => {
    if (!visible || !driveStagingStore || !driveConflictIdsKey) {
      return;
    }
    const targetIds = driveConflictIdsKey
      .split('|')
      .map((entry) => entry.slice(0, entry.indexOf(':')))
      .filter(Boolean);
    let cancelled = false;
    void (async () => {
      const next: Record<string, DriveConflictSnapshot> = {};
      await Promise.all(
        targetIds.map(async (id) => {
          try {
            const snap = await driveStagingStore.getConflictByPendingChangeId(id);
            if (snap) {
              next[id] = snap;
            }
          } catch {
            // Keep graceful fallback when durable lookup fails.
          }
        }),
      );
      if (!cancelled) {
        setLoadedDriveConflicts(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, driveStagingStore, driveConflictIdsKey]);

  // B1: Hydrate cached Calendar events (via custom resolver, QueryClient cache, or
  // cache.db `calendar_search_items`) for any Calendar 404 PATCH items so "Save as new"
  // merges the offline delta onto the original event's `start` and `calendar_id`.
  useEffect(() => {
    if (!visible || !calendar404IdsKey) {
      return;
    }
    const targetIdSet = new Set(
      calendar404IdsKey
        .split('|')
        .map((entry) => entry.slice(0, entry.indexOf(':')))
        .filter(Boolean),
    );
    const targetRecords = issuesRef.current.filter((item) => targetIdSet.has(item.id));
    if (targetRecords.length === 0) {
      return;
    }

    let cancelled = false;
    void (async () => {
      const next: Record<string, CachedCalendarEventSnapshot | null> = {};
      await Promise.all(
        targetRecords.map(async (record) => {
          let resolved: CachedCalendarEventSnapshot | null = null;
          if (resolveCalendarEventForSaveAsNew) {
            try {
              resolved = await resolveCalendarEventForSaveAsNew(record);
            } catch {
              resolved = null;
            }
          }
          if (!resolved) {
            resolved = lookupCachedCalendarEventInQueryClient(queryClient, record);
          }
          if (!resolved) {
            resolved = await lookupCachedCalendarEventInCacheDb(cacheStore, record);
          }
          next[record.id] = resolved;
        }),
      );
      if (!cancelled) {
        setLoadedCalendarEvents(next);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [visible, calendar404IdsKey, resolveCalendarEventForSaveAsNew, queryClient, cacheStore]);

  const conflictsByPendingId = useMemo(
    () => ({
      ...loadedConflicts,
      ...(providedConflicts ?? {}),
    }),
    [loadedConflicts, providedConflicts],
  );

  const noteConflictsByPendingId = useMemo(
    () => ({
      ...loadedNoteConflicts,
      ...(providedNoteConflicts ?? {}),
    }),
    [loadedNoteConflicts, providedNoteConflicts],
  );

  const driveConflictsByPendingId = useMemo(
    () => ({
      ...loadedDriveConflicts,
      ...(providedDriveConflicts ?? {}),
    }),
    [loadedDriveConflicts, providedDriveConflicts],
  );

  const runItemAction = useCallback(
    async (recordId: string, actionKey: string, task: () => Promise<void>) => {
      if (busyIdsRef.current.has(recordId)) {
        return;
      }
      busyIdsRef.current.add(recordId);
      setBusyIds((prev) => ({ ...prev, [recordId]: actionKey }));
      setItemErrors((prev) => {
        if (!(recordId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[recordId];
        return next;
      });
      try {
        await task();
      } catch (error) {
        setItemErrors((prev) => ({
          ...prev,
          [recordId]:
            error instanceof Error ? error.message : 'Unable to complete this action.',
        }));
      } finally {
        busyIdsRef.current.delete(recordId);
        setBusyIds((prev) => {
          if (!(recordId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[recordId];
          return next;
        });
      }
    },
    [],
  );

  const invalidateDomainQueries = useCallback(
    (entityType: string) => {
      if (!queryClient) {
        return;
      }
      if (entityType === 'task') {
        void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      } else if (entityType === 'calendar_event' || entityType === 'calendar') {
        void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      } else if (entityType === 'note' || entityType === 'scratchpad') {
        void queryClient.invalidateQueries({ queryKey: ['notes'] });
        void queryClient.invalidateQueries({ queryKey: ['scratchpad'] });
      } else if (entityType === 'drive') {
        void queryClient.invalidateQueries({ queryKey: ['drive'] });
      } else if (entityType === 'contact') {
        void queryClient.invalidateQueries({ queryKey: ['contacts'] });
      }
    },
    [queryClient],
  );

  const handleDiscard = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      setConfirmDiscardIds((prev) => {
        if (!prev[record.id]) {
          return prev;
        }
        const next = { ...prev };
        delete next[record.id];
        return next;
      });
      void runItemAction(record.id, 'discard', async () => {
        if (record.entityType === 'task' && stagingStore) {
          await resolveTaskSyncIssueDiscard(engine, stagingStore, record.id);
        } else if (
          (record.entityType === 'note' || record.entityType === 'scratchpad') &&
          notesStagingStore
        ) {
          await resolveNoteSyncIssueDiscard(engine, notesStagingStore, record.id);
        } else if (record.entityType === 'drive' && driveStagingStore) {
          await discardDrivePendingChangeWithDependents(engine, driveStagingStore, record.id, {
            filesystem: storageFilesystem,
            pendingUploadsDir,
          });
        } else {
          await engine.discardItem(record.id);
        }
        invalidateDomainQueries(record.entityType);
      });
    },
    [
      busyIds,
      driveStagingStore,
      engine,
      invalidateDomainQueries,
      notesStagingStore,
      pendingUploadsDir,
      runItemAction,
      stagingStore,
      storageFilesystem,
    ],
  );

  const handleSaveAsNewTask = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !stagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'save_as_new', async () => {
        const conflict = conflictsByPendingId[record.id] ?? null;
        const input =
          buildSaveAsNewTaskInput?.(record, conflict) ??
          buildDefaultSaveAsNewTaskInput(record, conflict);
        if (!input) {
          throw new Error('Could not build a new task from this offline edit.');
        }
        await resolveTaskSyncIssueSaveAsNew(engine, stagingStore, record.id, input);
        invalidateDomainQueries('task');
      });
    },
    [
      buildSaveAsNewTaskInput,
      busyIds,
      conflictsByPendingId,
      engine,
      invalidateDomainQueries,
      runItemAction,
      stagingStore,
    ],
  );

  const handleSaveAsNewCalendarEvent = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !stagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'save_as_new', async () => {
        const cachedEvent =
          loadedCalendarEvents[record.id] ??
          lookupCachedCalendarEventInQueryClient(queryClient, record);
        const input =
          buildSaveAsNewCalendarEventInput?.(record, cachedEvent) ??
          buildDefaultSaveAsNewCalendarEventInput(record, {
            cachedEvent,
            fallbackCalendarId: defaultCalendarId,
          });
        if (!input || !input.event.calendar_id?.trim() || !input.event.start?.trim()) {
          throw new Error(
            'Original event timing and calendar are unavailable on this device. Discard this edit and recreate the event in Calendar.',
          );
        }
        // Enqueue the replacement create durably FIRST; discard the 404 edit ONLY after create succeeds.
        await enqueueCalendarEventCreate(engine, stagingStore, input);
        await engine.discardItem(record.id);
        invalidateDomainQueries('calendar');
      });
    },
    [
      buildSaveAsNewCalendarEventInput,
      busyIds,
      defaultCalendarId,
      engine,
      invalidateDomainQueries,
      loadedCalendarEvents,
      queryClient,
      runItemAction,
      stagingStore,
    ],
  );

  const handleReloadLatestDescription = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !stagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'reload_latest', async () => {
        const result = await resolveTaskDescriptionConflictReloadLatest(
          engine,
          stagingStore,
          record.id,
        );
        invalidateDomainQueries('task');
        onTaskDescriptionReloaded?.(result);
      });
    },
    [
      busyIds,
      engine,
      invalidateDomainQueries,
      onTaskDescriptionReloaded,
      runItemAction,
      stagingStore,
    ],
  );

  const handleOverwriteDescription = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !stagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'overwrite', async () => {
        await resolveTaskDescriptionConflictOverwrite(engine, stagingStore, record.id);
        invalidateDomainQueries('task');
      });
    },
    [busyIds, engine, invalidateDomainQueries, runItemAction, stagingStore],
  );

  const handleCopyUnsavedDescription = useCallback(
    (record: PendingChangeRecord) => {
      if (busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'copy', async () => {
        const writeClipboard =
          copyToClipboard ??
          (async (text: string) => {
            await Clipboard.setStringAsync(text);
          });
        if (stagingStore) {
          await copyTaskDescriptionConflictText(stagingStore, record.id, writeClipboard);
        } else {
          const fallbackText =
            conflictsByPendingId[record.id]?.localDescription ??
            ((record.payload as TaskDescriptionUpdatePayload | null)?.description ?? '');
          await writeClipboard(fallbackText);
        }
        setCopiedIds((prev) => ({ ...prev, [record.id]: true }));
      });
    },
    [busyIds, conflictsByPendingId, copyToClipboard, runItemAction, stagingStore],
  );

  const handleCompleteAnyway = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'complete_anyway', async () => {
        await resolveTaskRecurringCompletionForceComplete(engine, record.id);
        invalidateDomainQueries('task');
      });
    },
    [busyIds, engine, invalidateDomainQueries, runItemAction],
  );

  const handleSendCalendarUpdates = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'send_updates', async () => {
        await confirmForegroundAttendeeNotification(engine, record.id, () => appState);
        invalidateDomainQueries('calendar');
      });
    },
    [appState, busyIds, engine, invalidateDomainQueries, runItemAction],
  );

  const handleSaveCalendarWithoutEmailing = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id] || isSyncedCalendarPendingItem(record)) {
        return;
      }
      void runItemAction(record.id, 'save_silent', async () => {
        await confirmSaveWithoutNotifyingAttendees(engine, record.id);
        invalidateDomainQueries('calendar');
      });
    },
    [busyIds, engine, invalidateDomainQueries, runItemAction],
  );

  /** Runs one Note/Scratchpad resolver against the live engine + `note_conflicts` store. */
  const runNoteAction = useCallback(
    (
      record: PendingChangeRecord,
      actionKey: string,
      task: (engine: PendingChangesEngine, store: DurableNotesStagingStore) => Promise<unknown>,
    ) => {
      if (!engine || !notesStagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, actionKey, async () => {
        await task(engine, notesStagingStore);
        invalidateDomainQueries(record.entityType);
      });
    },
    [busyIds, engine, invalidateDomainQueries, notesStagingStore, runItemAction],
  );

  const handleCopyUnsavedNote = useCallback(
    (record: PendingChangeRecord) => {
      if (busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'copy', async () => {
        const writeClipboard =
          copyToClipboard ??
          (async (text: string) => {
            await Clipboard.setStringAsync(text);
          });
        if (notesStagingStore) {
          await copyNoteConflictText(notesStagingStore, record.id, writeClipboard);
        } else {
          const fallbackText =
            noteConflictsByPendingId[record.id]?.localContent ??
            ((record.payload as NoteSavePayload | null)?.content ?? '');
          await writeClipboard(fallbackText);
        }
        setCopiedIds((prev) => ({ ...prev, [record.id]: true }));
      });
    },
    [busyIds, copyToClipboard, noteConflictsByPendingId, notesStagingStore, runItemAction],
  );

  const handleRetryItem = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'retry', async () => {
        await engine.retryItem(record.id);
        invalidateDomainQueries(record.entityType);
      });
    },
    [busyIds, engine, invalidateDomainQueries, runItemAction],
  );

  const handleDriveKeepMine = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !driveStagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'drive_keep_mine', async () => {
        await resolveDriveConflictKeepMine(engine, driveStagingStore, record.id);
        setComparingDriveRecordId((prev) => (prev === record.id ? null : prev));
        invalidateDomainQueries('drive');
      });
    },
    [busyIds, driveStagingStore, engine, invalidateDomainQueries, runItemAction],
  );

  const handleDriveKeepServer = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !driveStagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'drive_keep_server', async () => {
        await resolveDriveConflictKeepServer(engine, driveStagingStore, record.id, {
          filesystem: storageFilesystem,
          pendingUploadsDir,
        });
        setComparingDriveRecordId((prev) => (prev === record.id ? null : prev));
        invalidateDomainQueries('drive');
      });
    },
    [
      busyIds,
      driveStagingStore,
      engine,
      invalidateDomainQueries,
      pendingUploadsDir,
      runItemAction,
      storageFilesystem,
    ],
  );

  const handleDriveKeepBoth = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !driveStagingStore || !durableStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'drive_keep_both', async () => {
        await resolveDriveConflictKeepBoth(engine, driveStagingStore, record.id, {
          durableStore,
          localDeviceName: resolvedLocalDeviceName,
          filesystem: storageFilesystem,
          pendingUploadsDir,
        });
        setComparingDriveRecordId((prev) => (prev === record.id ? null : prev));
        invalidateDomainQueries('drive');
      });
    },
    [
      busyIds,
      driveStagingStore,
      durableStore,
      engine,
      invalidateDomainQueries,
      pendingUploadsDir,
      resolvedLocalDeviceName,
      runItemAction,
      storageFilesystem,
    ],
  );

  const openStagedDriveVersion = useCallback(
    (relPath: string, label: string) => {
      const fullPath =
        pendingUploadsDir && !relPath.startsWith('/') && !relPath.startsWith('file://')
          ? joinStoragePath(pendingUploadsDir, relPath)
          : relPath;
      const uri = fullPath.startsWith('/') ? `file://${fullPath}` : fullPath;
      if (onOpenStagedDriveFile) {
        void onOpenStagedDriveFile(uri, label);
        return;
      }
      void Sharing.shareAsync(uri, { dialogTitle: label }).catch(() => undefined);
    },
    [onOpenStagedDriveFile, pendingUploadsDir],
  );

  const buttonRadius = effectiveSurface === 'flat' ? radii.none : radii.sm;
  const horizontalPad = isPhone ? spacing.md : spacing.lg;

  const renderActionButton = (options: {
    readonly testID: string;
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly onPress: () => void;
    readonly variant: 'primary' | 'outline' | 'danger';
    readonly disabled: boolean;
    readonly busy?: boolean;
    readonly icon?: React.ReactNode;
  }) => {
    const isPrimary = options.variant === 'primary';
    const textColor = isPrimary
      ? colors.accentFg
      : options.variant === 'danger'
        ? colors.statusErr
        : colors.textPrimary;
    return (
      <Pressable
        testID={options.testID}
        onPress={options.onPress}
        disabled={options.disabled}
        accessibilityRole="button"
        accessibilityLabel={options.accessibilityLabel}
        accessibilityState={{ disabled: options.disabled, busy: options.busy ?? false }}
        style={({ pressed }) => [
          styles.actionBtn,
          isPrimary ? null : styles.outlineBtn,
          isPrimary
            ? {
                borderRadius: buttonRadius,
                backgroundColor: pressed ? colors.accentHover : colors.accent,
                opacity: options.disabled ? 0.6 : 1,
              }
            : {
                borderRadius: buttonRadius,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: options.disabled ? 0.55 : 1,
              },
        ]}
      >
        {options.busy ? <ActivityIndicator size="small" color={textColor} /> : options.icon}
        <Text style={[typography.caption, styles.btnTextStrong, { color: textColor }]}>
          {options.label}
        </Text>
      </Pressable>
    );
  };

  const renderVersionBox = (options: {
    readonly testID: string;
    readonly label: string;
    readonly text: string | null;
    readonly emphasized: boolean;
  }) => (
    <View
      style={[
        styles.versionBox,
        {
          borderRadius: buttonRadius,
          borderColor: colors.borderHairline,
          backgroundColor: colors.bgSubtle,
          padding: spacing.sm,
        },
      ]}
    >
      <Text
        style={[
          typography.micro,
          styles.versionLabel,
          { color: options.emphasized ? colors.accentText : colors.textSecondary },
        ]}
      >
        {options.label}
      </Text>
      <Text
        testID={options.testID}
        numberOfLines={8}
        style={[typography.caption, { color: colors.textPrimary }]}
      >
        {options.text === null ? 'Loading latest version…' : options.text || '(Empty)'}
      </Text>
    </View>
  );

  const renderIssueItem = (record: PendingChangeRecord) => {
    const kind = classifySyncIssueKind(record);
    const badge = resolveStatusBadge(kind, colors);
    const title = resolveItemTitle(record);
    const busyKey = busyIds[record.id] ?? null;
    const isBusy = busyKey !== null;
    const errorText = itemErrors[record.id] ?? null;
    const isSyncedCalendar = isSyncedCalendarPendingItem(record);
    const conflict = conflictsByPendingId[record.id] ?? null;
    const isCopied = Boolean(copiedIds[record.id]);

    const itemContainerStyle: ViewStyle = {
      backgroundColor: colors.bgCanvas,
      borderRadius: 0,
      borderBottomWidth: 1,
      borderBottomColor: colors.borderHairline,
      paddingHorizontal: horizontalPad,
      paddingVertical: spacing.md,
    };

    const localDescriptionPreview =
      conflict?.localDescription ??
      (kind === 'task_description_conflict'
        ? ((record.payload as TaskDescriptionUpdatePayload | null)?.description ?? '')
        : '');
    const serverDescriptionPreview = conflict?.serverDescription ?? null;
    const canOverwrite = Boolean(conflict?.serverEtag?.trim());
    const cachedCalendarEvent =
      kind === 'calendar_404_not_found'
        ? (loadedCalendarEvents[record.id] ??
          lookupCachedCalendarEventInQueryClient(queryClient, record))
        : null;
    const calendarSaveAsNewCandidate =
      kind === 'calendar_404_not_found'
        ? (buildSaveAsNewCalendarEventInput?.(record, cachedCalendarEvent) ??
          buildDefaultSaveAsNewCalendarEventInput(record, {
            cachedEvent: cachedCalendarEvent,
            fallbackCalendarId: defaultCalendarId,
          }))
        : null;
    const canSaveCalendarAsNew = Boolean(
      calendarSaveAsNewCandidate &&
        calendarSaveAsNewCandidate.event.calendar_id?.trim() &&
        calendarSaveAsNewCandidate.event.start?.trim(),
    );
    const isSnoozeExpired = isSnoozeTimePassedRecord(record);
    const driveDependents =
      record.entityType === 'drive'
        ? listDependentDrivePendingChanges(snapshot.items, record.id)
        : [];
    const needsDiscardConfirm =
      requiresDiscardConfirmation(record, kind) || driveDependents.length > 0;
    const isConfirmingDiscard = Boolean(confirmDiscardIds[record.id]);
    const noteConflict = noteConflictsByPendingId[record.id] ?? null;
    const driveConflict = driveConflictsByPendingId[record.id] ?? null;
    const noteActionsDisabled = isBusy || !engine || !notesStagingStore;
    const driveActionsDisabled = isBusy || !engine || !driveStagingStore;
    const driveSupportsKeepMine = driveConflictSupportsKeepMine(record, driveConflict);
    const driveSupportsKeepBoth =
      record.action === DRIVE_PENDING_ACTIONS.FILE_EDIT ||
      record.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
      record.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE ||
      record.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME;
    const retitlePayload =
      kind === 'note_retitle_conflict' || kind === 'note_name_collision'
        ? (record.payload as NoteRetitlePayload | null)
        : null;
    const suggestedTitle =
      kind === 'note_name_collision' && retitlePayload?.title
        ? suggestAlternateNoteTitle(retitlePayload.title)
        : null;
    const incomingLinksNote = retitlePayload?.updatesIncomingLinks
      ? ' Links to it from other notes update too.'
      : '';
    const deletePayload =
      kind === 'note_delete_share_hold' || kind === 'drive_delete_share_hold'
        ? (record.payload as { observedActiveShareCount?: number } | null)
        : null;
    const heldShareCount = Math.max(1, deletePayload?.observedActiveShareCount ?? 1);
    const driveServerAttribution = driveConflict
      ? formatDriveAttributionLabel(
          driveConflict.serverModifiedDeviceName,
          driveConflict.serverModifiedSource,
        )
      : null;
    const driveServerTime = formatConflictTimestamp(driveConflict?.serverModifiedAt);
    const driveLocalTime = formatConflictTimestamp(driveConflict?.localModifiedAt);
    const driveLocalDevice =
      driveConflict?.localDeviceName?.trim() || resolvedLocalDeviceName;

    return (
      <View
        key={record.id}
        testID={`sync-issue-item-${record.id}`}
        style={[styles.issueItem, itemContainerStyle]}
      >
        <View style={styles.issueHeader}>
          <View style={styles.issueTitleWrap}>
            {kind === 'task_description_conflict' ? (
              <FileDiff size={16} color={badge.color} strokeWidth={2} />
            ) : kind === 'calendar_attendee_notify_hold' ? (
              <CalendarClock size={16} color={badge.color} strokeWidth={2} />
            ) : kind === 'note_content_conflict' ||
              kind === 'scratchpad_content_conflict' ||
              kind === 'drive_file_conflict' ||
              kind === 'drive_structural_conflict' ? (
              <FileDiff size={16} color={badge.color} strokeWidth={2} />
            ) : kind === 'note_retitle_conflict' || kind === 'note_name_collision' ? (
              <PenLine size={16} color={badge.color} strokeWidth={2} />
            ) : (
              <AlertTriangle size={16} color={badge.color} strokeWidth={2} />
            )}
            <Text
              numberOfLines={2}
              style={[typography.bodyMedium, styles.issueTitle, { color: colors.textPrimary }]}
            >
              {title}
            </Text>
          </View>
          <View
            testID={`sync-issue-status-${record.id}`}
            style={[
              styles.statusPill,
              {
                borderRadius: effectiveSurface === 'flat' ? radii.none : radii.xs,
                borderColor: badge.color,
                backgroundColor: colors.bgSubtle,
              },
            ]}
          >
            <Text style={[typography.micro, { color: badge.color, fontWeight: '600' }]}>
              {badge.label}
            </Text>
          </View>
        </View>

        {kind === 'task_404_not_found' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            This task was deleted on the server while you were offline. Save your offline edits as a new task, or discard them.
          </Text>
        ) : kind === 'calendar_404_not_found' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            This calendar event was deleted on the server while you were offline.
            {canSaveCalendarAsNew
              ? ' Save your edits as a new event, or discard them.'
              : ' Original event timing isn’t cached on this device. Discard this offline edit and recreate the event in Calendar.'}
          </Text>
        ) : kind === 'task_description_conflict' ? (
          <View style={[styles.conflictCompareWrap, { gap: spacing.sm }]}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              This task’s description was edited on another device while you were offline. Choose which version to keep, or copy your unsaved text first.
            </Text>
            <View
              style={[
                styles.versionBox,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                  padding: spacing.sm,
                },
              ]}
            >
              <Text style={[typography.micro, styles.versionLabel, { color: colors.accentText }]}>
                Your unsaved version
              </Text>
              <Text
                testID={`sync-issue-local-desc-${record.id}`}
                style={[typography.caption, { color: colors.textPrimary }]}
              >
                {localDescriptionPreview || '(Empty description)'}
              </Text>
            </View>
            <View
              style={[
                styles.versionBox,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                  padding: spacing.sm,
                },
              ]}
            >
              <Text style={[typography.micro, styles.versionLabel, { color: colors.textSecondary }]}>
                Latest on server
              </Text>
              <Text
                testID={`sync-issue-server-desc-${record.id}`}
                style={[typography.caption, { color: colors.textPrimary }]}
              >
                {serverDescriptionPreview !== null
                  ? serverDescriptionPreview || '(Empty description)'
                  : 'Loading latest server version…'}
              </Text>
            </View>
          </View>
        ) : kind === 'task_recurring_completion_ambiguous' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            This repeating task changed while you were offline past the 24-hour safety window. Confirm to complete the current occurrence anyway, or discard so it isn’t advanced twice.
          </Text>
        ) : kind === 'calendar_attendee_notify_hold' ? (
          <View style={{ gap: spacing.xs }}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              Held so stale offline edits don’t email external guests without your confirmation.
            </Text>
            {isSyncedCalendar ? (
              <View style={styles.syncedInlineNotice}>
                <ShieldAlert size={13} color={colors.statusWarn} strokeWidth={2} />
                <Text style={[typography.caption, styles.syncedInlineText, { color: colors.textSecondary }]}>
                  Synced calendars notify guests automatically on save. Send updates or discard.
                </Text>
              </View>
            ) : null}
          </View>
        ) : kind === 'note_content_conflict' || kind === 'scratchpad_content_conflict' ? (
          <View style={[styles.conflictCompareWrap, { gap: spacing.sm }]}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {kind === 'scratchpad_content_conflict'
                ? 'Your Scratchpad was edited on another device while you were offline. Keep one version, save yours as a new Note, or copy it first.'
                : 'This note was edited on another device while you were offline. Keep one version, save yours as a Conflict Copy, or copy it first.'}
            </Text>
            {renderVersionBox({
              testID: `sync-issue-server-content-${record.id}`,
              label: 'Latest in storage',
              text: noteConflict ? noteConflict.serverContent : null,
              emphasized: false,
            })}
            {renderVersionBox({
              testID: `sync-issue-local-content-${record.id}`,
              label: 'Your draft',
              text:
                noteConflict?.localContent ??
                ((record.payload as NoteSavePayload | null)?.content ?? ''),
              emphasized: true,
            })}
          </View>
        ) : kind === 'note_404_not_found' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {record.action === NOTE_PENDING_ACTIONS.NOTE_SAVE
              ? 'This note was deleted while you were offline. Save your edits as a new note, or discard them.'
              : 'This note was deleted while you were offline, so it can’t be renamed.'}
          </Text>
        ) : kind === 'note_retitle_conflict' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {`This note was renamed on another device while you were offline. Rename it to “${
              retitlePayload?.title ?? ''
            }” anyway, or keep the other name.${incomingLinksNote}`}
          </Text>
        ) : kind === 'note_name_collision' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {`Another note in this folder is already called “${retitlePayload?.title ?? ''}”.${
              suggestedTitle ? ` Use “${suggestedTitle}” instead, or keep the old name.` : ''
            }${incomingLinksNote}`}
          </Text>
        ) : kind === 'note_delete_share_hold' || kind === 'drive_delete_share_hold' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {`${kind === 'drive_delete_share_hold' ? 'This item' : 'This note'} has ${
              heldShareCount === 1 ? 'an active Share Link' : `${heldShareCount} active Share Links`
            }. Moving it to Trash stops ${
              heldShareCount === 1 ? 'that link' : 'those links'
            } from working.`}
          </Text>
        ) : kind === 'drive_file_conflict' || kind === 'drive_structural_conflict' ? (
          <View style={[styles.conflictCompareWrap, { gap: spacing.xs }]}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {record.lastError?.trim() ||
                'This Drive item changed on another device while you were offline. Compare both versions and choose which to keep.'}
            </Text>
            <View
              testID={`sync-issue-drive-attribution-${record.id}`}
              style={[
                styles.versionBox,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                  padding: spacing.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                {`Your version (${driveLocalDevice})${driveLocalTime ? ` · ${driveLocalTime}` : ''}`}
              </Text>
              {driveConflict?.conflictKind === 'edit_vs_remote_delete' ? (
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  Server version · Deleted on server
                </Text>
              ) : (
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  {`Server version (${driveServerAttribution ?? 'Another device'})${
                    driveServerTime ? ` · ${driveServerTime}` : ''
                  }`}
                </Text>
              )}
            </View>
          </View>
        ) : kind === 'scratchpad_append_24h_hold' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            This Scratchpad append has been waiting for over 24 hours. Confirm to append it now, or discard it so duplicate text is not added.
          </Text>
        ) : kind === 'capability_required' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {resolveCapabilityNotice(record)}
          </Text>
        ) : isSnoozeExpired ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            Snooze time already passed — discard here and re-snooze from Mail.
          </Text>
        ) : (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {record.lastError?.trim() || 'This offline change could not be synced automatically.'}
          </Text>
        )}

        {errorText ? (
          <View
            testID={`sync-issue-error-${record.id}`}
            accessibilityRole="alert"
            style={[
              styles.inlineError,
              {
                borderRadius: buttonRadius,
                borderColor: colors.statusErr,
                backgroundColor: colors.bgSubtle,
                padding: spacing.xs,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.statusErr }]}>{errorText}</Text>
          </View>
        ) : null}

        <View style={[styles.actionsWrap, { gap: spacing.xs, marginTop: spacing.xs }]}>
          {kind === 'task_404_not_found' ? (
            <>
              <Pressable
                testID={`sync-issue-save-as-new-${record.id}`}
                onPress={() => handleSaveAsNewTask(record)}
                disabled={isBusy || !engine || !stagingStore}
                accessibilityRole="button"
                accessibilityLabel={`Save as new for ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: buttonRadius,
                    backgroundColor: pressed ? colors.accentHover : colors.accent,
                    opacity: isBusy || !engine || !stagingStore ? 0.6 : 1,
                  },
                ]}
              >
                {busyKey === 'save_as_new' ? (
                  <ActivityIndicator size="small" color={colors.accentFg} />
                ) : (
                  <PlusCircle size={15} color={colors.accentFg} strokeWidth={2} />
                )}
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
                  Save as new
                </Text>
              </Pressable>

              <Pressable
                testID={`sync-issue-discard-${record.id}`}
                onPress={() => handleDiscard(record)}
                disabled={isBusy || !engine}
                accessibilityRole="button"
                accessibilityLabel={`Discard ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.outlineBtn,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: isBusy || !engine ? 0.6 : 1,
                  },
                ]}
              >
                <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.statusErr }]}>
                  Discard
                </Text>
              </Pressable>
            </>
          ) : kind === 'calendar_404_not_found' ? (
            <>
              {canSaveCalendarAsNew ? (
                <Pressable
                  testID={`sync-issue-save-as-new-${record.id}`}
                  onPress={() => handleSaveAsNewCalendarEvent(record)}
                  disabled={isBusy || !engine || !stagingStore}
                  accessibilityRole="button"
                  accessibilityLabel={`Save as new for ${title}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderRadius: buttonRadius,
                      backgroundColor: pressed ? colors.accentHover : colors.accent,
                      opacity: isBusy || !engine || !stagingStore ? 0.6 : 1,
                    },
                  ]}
                >
                  <PlusCircle size={15} color={colors.accentFg} strokeWidth={2} />
                  <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
                    Save as new
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                testID={`sync-issue-discard-${record.id}`}
                onPress={() => handleDiscard(record)}
                disabled={isBusy || !engine}
                accessibilityRole="button"
                accessibilityLabel={`Discard ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.outlineBtn,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: isBusy || !engine ? 0.6 : 1,
                  },
                ]}
              >
                <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.statusErr }]}>
                  Discard
                </Text>
              </Pressable>
            </>
          ) : kind === 'task_description_conflict' ? (
            <>
              <Pressable
                testID={`sync-issue-reload-latest-${record.id}`}
                onPress={() => handleReloadLatestDescription(record)}
                disabled={isBusy || !engine || !stagingStore || !conflict}
                accessibilityRole="button"
                accessibilityLabel={`Reload latest for ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: buttonRadius,
                    backgroundColor: pressed ? colors.accentHover : colors.accent,
                    opacity: isBusy || !engine || !stagingStore || !conflict ? 0.6 : 1,
                  },
                ]}
              >
                <RotateCcw size={14} color={colors.accentFg} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
                  Reload latest
                </Text>
              </Pressable>

              <Pressable
                testID={`sync-issue-overwrite-${record.id}`}
                onPress={() => handleOverwriteDescription(record)}
                disabled={isBusy || !engine || !stagingStore || !canOverwrite}
                accessibilityRole="button"
                accessibilityLabel={`Overwrite ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.outlineBtn,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: isBusy || !engine || !stagingStore || !canOverwrite ? 0.55 : 1,
                  },
                ]}
              >
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.textPrimary }]}>
                  Overwrite
                </Text>
              </Pressable>

              <Pressable
                testID={`sync-issue-copy-unsaved-${record.id}`}
                onPress={() => handleCopyUnsavedDescription(record)}
                disabled={isBusy}
                accessibilityRole="button"
                accessibilityLabel={`Copy unsaved text for ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.outlineBtn,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: isBusy ? 0.6 : 1,
                  },
                ]}
              >
                {isCopied ? (
                  <Check size={14} color={colors.accentText} strokeWidth={2} />
                ) : (
                  <Copy size={14} color={colors.accentText} strokeWidth={2} />
                )}
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentText }]}>
                  {isCopied ? 'Copied' : 'Copy unsaved text'}
                </Text>
              </Pressable>

              {onOpenDescriptionConflict ? (
                <Pressable
                  testID={`sync-issue-compare-${record.id}`}
                  onPress={() => onOpenDescriptionConflict(record, conflict)}
                  disabled={isBusy}
                  accessibilityRole="button"
                  accessibilityLabel={`Compare versions for ${title}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    styles.outlineBtn,
                    {
                      borderRadius: buttonRadius,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    },
                  ]}
                >
                  <Text style={[typography.caption, styles.btnTextStrong, { color: colors.textSecondary }]}>
                    Open compare
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : kind === 'task_recurring_completion_ambiguous' ? (
            <>
              <Pressable
                testID={`sync-issue-complete-anyway-${record.id}`}
                onPress={() => handleCompleteAnyway(record)}
                disabled={isBusy || !engine}
                accessibilityRole="button"
                accessibilityLabel={`Complete anyway for ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: buttonRadius,
                    backgroundColor: pressed ? colors.accentHover : colors.accent,
                    opacity: isBusy || !engine ? 0.6 : 1,
                  },
                ]}
              >
                <CheckCircle2 size={14} color={colors.accentFg} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
                  Complete anyway
                </Text>
              </Pressable>

              <Pressable
                testID={`sync-issue-discard-${record.id}`}
                onPress={() => handleDiscard(record)}
                disabled={isBusy || !engine}
                accessibilityRole="button"
                accessibilityLabel={`Discard ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.outlineBtn,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: isBusy || !engine ? 0.6 : 1,
                  },
                ]}
              >
                <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.statusErr }]}>
                  Discard
                </Text>
              </Pressable>
            </>
          ) : kind === 'calendar_attendee_notify_hold' ? (
            <>
              <Pressable
                testID={`sync-issue-send-updates-${record.id}`}
                onPress={() => handleSendCalendarUpdates(record)}
                disabled={isBusy || !engine || appState !== 'foreground'}
                accessibilityRole="button"
                accessibilityLabel={`Send updates for ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: buttonRadius,
                    backgroundColor: pressed ? colors.accentHover : colors.accent,
                    opacity: isBusy || !engine || appState !== 'foreground' ? 0.6 : 1,
                  },
                ]}
              >
                <Mail size={14} color={colors.accentFg} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
                  Send updates
                </Text>
              </Pressable>

              {!isSyncedCalendar ? (
                <Pressable
                  testID={`sync-issue-save-without-emailing-${record.id}`}
                  onPress={() => handleSaveCalendarWithoutEmailing(record)}
                  disabled={isBusy || !engine}
                  accessibilityRole="button"
                  accessibilityLabel={`Save without emailing for ${title}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    styles.outlineBtn,
                    {
                      borderRadius: buttonRadius,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                      opacity: isBusy || !engine ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={[typography.caption, styles.btnTextStrong, { color: colors.textPrimary }]}>
                    Save without emailing
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                testID={`sync-issue-discard-${record.id}`}
                onPress={() => handleDiscard(record)}
                disabled={isBusy || !engine}
                accessibilityRole="button"
                accessibilityLabel={`Discard ${title}`}
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.outlineBtn,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    opacity: isBusy || !engine ? 0.6 : 1,
                  },
                ]}
              >
                <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />
                <Text style={[typography.caption, styles.btnTextStrong, { color: colors.statusErr }]}>
                  Discard
                </Text>
              </Pressable>
            </>
          ) : kind === 'note_content_conflict' || kind === 'scratchpad_content_conflict' ? (
            <>
              {renderActionButton({
                testID: `sync-issue-reload-latest-${record.id}`,
                label: 'Reload latest',
                accessibilityLabel: `Reload latest for ${title}`,
                variant: 'primary',
                disabled: noteActionsDisabled || !noteConflict,
                busy: busyKey === 'reload_latest',
                icon: <RotateCcw size={14} color={colors.accentFg} strokeWidth={2} />,
                onPress: () =>
                  runNoteAction(record, 'reload_latest', (eng, store) =>
                    resolveNoteConflictReloadLatest(eng, store, record.id),
                  ),
              })}
              {renderActionButton({
                testID:
                  kind === 'scratchpad_content_conflict'
                    ? `sync-issue-save-as-note-${record.id}`
                    : `sync-issue-save-conflict-copy-${record.id}`,
                label:
                  kind === 'scratchpad_content_conflict' ? 'Save local copy as Note' : 'Save as Conflict Copy',
                accessibilityLabel:
                  kind === 'scratchpad_content_conflict'
                    ? `Save local copy of ${title} as a Note`
                    : `Save ${title} as a Conflict Copy`,
                variant: 'outline',
                disabled: noteActionsDisabled || !noteConflict,
                busy: busyKey === 'save_copy',
                icon: <FilePlus2 size={14} color={colors.textPrimary} strokeWidth={2} />,
                onPress: () =>
                  runNoteAction(record, 'save_copy', (eng, store) =>
                    resolveNoteConflictSaveAsCopy(eng, store, record.id),
                  ),
              })}
              {renderActionButton({
                testID: `sync-issue-overwrite-${record.id}`,
                label: 'Overwrite',
                accessibilityLabel: `Overwrite ${title}`,
                variant: 'outline',
                disabled: noteActionsDisabled || !noteConflict?.serverEtag?.trim(),
                busy: busyKey === 'overwrite',
                onPress: () =>
                  runNoteAction(record, 'overwrite', (eng, store) =>
                    resolveNoteConflictOverwrite(eng, store, record.id),
                  ),
              })}
              {renderActionButton({
                testID: `sync-issue-copy-unsaved-${record.id}`,
                label: isCopied ? 'Copied' : 'Copy unsaved text',
                accessibilityLabel: `Copy unsaved text for ${title}`,
                variant: 'outline',
                disabled: isBusy,
                busy: busyKey === 'copy',
                icon: isCopied ? (
                  <Check size={14} color={colors.textPrimary} strokeWidth={2} />
                ) : (
                  <Copy size={14} color={colors.textPrimary} strokeWidth={2} />
                ),
                onPress: () => handleCopyUnsavedNote(record),
              })}
            </>
          ) : kind === 'note_404_not_found' ? (
            <>
              {record.action === NOTE_PENDING_ACTIONS.NOTE_SAVE && renderActionButton({
                testID: `sync-issue-save-as-new-${record.id}`,
                label: 'Save as new',
                accessibilityLabel: `Save as new for ${title}`,
                variant: 'primary',
                disabled: noteActionsDisabled,
                busy: busyKey === 'save_as_new',
                icon: <PlusCircle size={15} color={colors.accentFg} strokeWidth={2} />,
                onPress: () =>
                  runNoteAction(record, 'save_as_new', (eng, store) =>
                    resolveNoteSyncIssueSaveAsNew(eng, store, record.id),
                  ),
              })}
              {renderActionButton({
                testID: `sync-issue-discard-${record.id}`,
                label: 'Discard',
                accessibilityLabel: `Discard ${title}`,
                variant: 'danger',
                disabled: isBusy || !engine,
                icon: <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />,
                onPress: () => handleDiscard(record),
              })}
            </>
          ) : kind === 'note_retitle_conflict' || kind === 'note_name_collision' ? (
            <>
              {kind === 'note_retitle_conflict'
                ? renderActionButton({
                    testID: `sync-issue-rename-anyway-${record.id}`,
                    label: 'Rename anyway',
                    accessibilityLabel: `Rename anyway for ${title}`,
                    variant: 'primary',
                    disabled: isBusy || !engine,
                    busy: busyKey === 'rename_anyway',
                    icon: <PenLine size={14} color={colors.accentFg} strokeWidth={2} />,
                    onPress: () => {
                      if (!engine || busyIds[record.id]) {
                        return;
                      }
                      void runItemAction(record.id, 'rename_anyway', async () => {
                        await resolveNoteRetitleRenameAnyway(engine, record.id);
                        invalidateDomainQueries('note');
                      });
                    },
                  })
                : suggestedTitle
                  ? renderActionButton({
                      testID: `sync-issue-use-suggested-title-${record.id}`,
                      label: `Use “${suggestedTitle}”`,
                      accessibilityLabel: `Rename to ${suggestedTitle}`,
                      variant: 'primary',
                      disabled: isBusy || !engine,
                      busy: busyKey === 'use_suggested_title',
                      icon: <PenLine size={14} color={colors.accentFg} strokeWidth={2} />,
                      onPress: () => {
                        if (!engine || busyIds[record.id]) {
                          return;
                        }
                        void runItemAction(record.id, 'use_suggested_title', async () => {
                          await resolveNoteRetitleWithTitle(engine, record.id, suggestedTitle);
                          invalidateDomainQueries('note');
                        });
                      },
                    })
                  : null}
              {renderActionButton({
                testID: `sync-issue-discard-${record.id}`,
                label: 'Keep old name',
                accessibilityLabel: `Discard rename of ${title}`,
                variant: 'danger',
                disabled: isBusy || !engine,
                icon: <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />,
                onPress: () => handleDiscard(record),
              })}
            </>
          ) : kind === 'scratchpad_append_24h_hold' ? (
            <>
              {renderActionButton({
                testID: `sync-issue-confirm-scratchpad-append-${record.id}`,
                label: 'Append now',
                accessibilityLabel: `Confirm ${title}`,
                variant: 'primary',
                disabled: isBusy || !engine,
                busy: busyKey === 'confirm_scratchpad_append',
                icon: <Check size={14} color={colors.accentFg} strokeWidth={2} />,
                onPress: () => {
                  if (!engine || busyIds[record.id]) {
                    return;
                  }
                  void runItemAction(record.id, 'confirm_scratchpad_append', async () => {
                    await confirmExpiredScratchpadAppend(engine, record.id);
                    invalidateDomainQueries('note');
                  });
                },
              })}
              {renderActionButton({
                testID: `sync-issue-discard-${record.id}`,
                label: 'Discard',
                accessibilityLabel: `Discard ${title}`,
                variant: 'danger',
                disabled: isBusy || !engine,
                icon: <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />,
                onPress: () => handleDiscard(record),
              })}
            </>
          ) : kind === 'note_delete_share_hold' || kind === 'drive_delete_share_hold' ? (
            <>
              {renderActionButton({
                testID: `sync-issue-delete-anyway-${record.id}`,
                label: 'Move to Trash anyway',
                accessibilityLabel: `Move ${title} to Trash anyway`,
                variant: 'danger',
                disabled: isBusy || !engine,
                busy: busyKey === 'delete_anyway',
                icon: <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />,
                onPress: () => {
                  if (!engine || busyIds[record.id]) {
                    return;
                  }
                  void runItemAction(record.id, 'delete_anyway', async () => {
                    if (isHeldDriveTrashShareItem(record)) {
                      await confirmDriveTrashRevokesShares(engine, record.id);
                      invalidateDomainQueries('drive');
                    } else {
                      await confirmNoteDeleteRevokesShares(engine, record.id);
                      invalidateDomainQueries('note');
                    }
                  });
                },
              })}
              {renderActionButton({
                testID:
                  kind === 'drive_delete_share_hold'
                    ? `sync-issue-keep-item-${record.id}`
                    : `sync-issue-keep-note-${record.id}`,
                label: kind === 'drive_delete_share_hold' ? 'Keep item' : 'Keep note',
                accessibilityLabel: `Keep ${title}`,
                variant: 'outline',
                disabled: isBusy || !engine,
                onPress: () => handleDiscard(record),
              })}
            </>
          ) : kind === 'drive_file_conflict' || kind === 'drive_structural_conflict' ? (
            <>
              {renderActionButton({
                testID: `sync-issue-drive-compare-${record.id}`,
                label: 'Open to compare',
                accessibilityLabel: `Compare versions for ${title}`,
                variant: 'outline',
                disabled: isBusy,
                icon: <FileDiff size={14} color={colors.textPrimary} strokeWidth={2} />,
                onPress: () => {
                  if (onOpenDriveConflict) {
                    onOpenDriveConflict(record, driveConflict);
                  } else {
                    setComparingDriveRecordId(record.id);
                  }
                },
              })}
              {driveSupportsKeepMine
                ? renderActionButton({
                    testID: `sync-issue-drive-keep-mine-${record.id}`,
                    label: 'Keep mine',
                    accessibilityLabel: `Keep mine for ${title}`,
                    variant: 'primary',
                    disabled: driveActionsDisabled,
                    busy: busyKey === 'drive_keep_mine',
                    onPress: () => handleDriveKeepMine(record),
                  })
                : null}
              {renderActionButton({
                testID: `sync-issue-drive-keep-server-${record.id}`,
                label: 'Keep the server’s',
                accessibilityLabel: `Keep the server’s version for ${title}`,
                variant: 'outline',
                disabled: driveActionsDisabled,
                busy: busyKey === 'drive_keep_server',
                onPress: () => handleDriveKeepServer(record),
              })}
              {driveSupportsKeepBoth && durableStore
                ? renderActionButton({
                    testID: `sync-issue-drive-keep-both-${record.id}`,
                    label: 'Keep both',
                    accessibilityLabel: `Keep both versions for ${title}`,
                    variant: 'outline',
                    disabled: driveActionsDisabled,
                    busy: busyKey === 'drive_keep_both',
                    icon: <FilePlus2 size={14} color={colors.textPrimary} strokeWidth={2} />,
                    onPress: () => handleDriveKeepBoth(record),
                  })
                : null}
            </>
          ) : (
            <>
              {kind !== 'generic_conflict' && !isSnoozeExpired ? (
                <Pressable
                  testID={`sync-issue-retry-${record.id}`}
                  onPress={() => handleRetryItem(record)}
                  disabled={isBusy || !engine}
                  accessibilityRole="button"
                  accessibilityLabel={`Retry ${title}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    styles.outlineBtn,
                    {
                      borderRadius: buttonRadius,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                      opacity: isBusy || !engine ? 0.6 : 1,
                    },
                  ]}
                >
                  <RefreshCw size={14} color={colors.accentText} strokeWidth={2} />
                  <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentText }]}>
                    Retry
                  </Text>
                </Pressable>
              ) : null}

              {needsDiscardConfirm && isConfirmingDiscard ? (
                <>
                  <Pressable
                    testID={`sync-issue-confirm-discard-${record.id}`}
                    onPress={() => handleDiscard(record)}
                    disabled={isBusy || !engine}
                    accessibilityRole="button"
                    accessibilityLabel={`Confirm discard ${title}`}
                    style={({ pressed }) => [
                      styles.actionBtn,
                      {
                        borderRadius: buttonRadius,
                        backgroundColor: pressed ? colors.bgHover : colors.statusErr,
                        opacity: isBusy || !engine ? 0.6 : 1,
                      },
                    ]}
                  >
                    <Trash2 size={14} color={colors.accentFg} strokeWidth={2} />
                    <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
                      {driveDependents.length > 0
                        ? `Confirm discard (+${driveDependents.length} dependent)`
                        : 'Confirm discard'}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`sync-issue-cancel-discard-${record.id}`}
                    onPress={() =>
                      setConfirmDiscardIds((prev) => {
                        const next = { ...prev };
                        delete next[record.id];
                        return next;
                      })
                    }
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={`Cancel discard ${title}`}
                    style={({ pressed }) => [
                      styles.actionBtn,
                      styles.outlineBtn,
                      {
                        borderRadius: buttonRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, styles.btnTextStrong, { color: colors.textSecondary }]}>
                      Cancel
                    </Text>
                  </Pressable>
                </>
              ) : (
                <Pressable
                  testID={`sync-issue-discard-${record.id}`}
                  onPress={() => {
                    if (needsDiscardConfirm) {
                      setConfirmDiscardIds((prev) => ({ ...prev, [record.id]: true }));
                    } else {
                      handleDiscard(record);
                    }
                  }}
                  disabled={isBusy || !engine}
                  accessibilityRole="button"
                  accessibilityLabel={`Discard ${title}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    styles.outlineBtn,
                    {
                      borderRadius: buttonRadius,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                      opacity: isBusy || !engine ? 0.6 : 1,
                    },
                  ]}
                >
                  <Trash2 size={14} color={colors.statusErr} strokeWidth={2} />
                  <Text style={[typography.caption, styles.btnTextStrong, { color: colors.statusErr }]}>
                    Discard
                  </Text>
                </Pressable>
              )}
            </>
          )}
        </View>
      </View>
    );
  };

  const sheetBody = (
    <>
      <View
        style={[
          styles.sheetHeader,
          {
            paddingHorizontal: horizontalPad,
            paddingVertical: spacing.md,
          },
        ]}
      >
        <View style={styles.sheetHeaderCopy}>
          <Text
            accessibilityRole="header"
            style={[typography.heading, { color: colors.textPrimary }]}
          >
            Sync issues
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {issues.length > 0
              ? `${pluralize(issues.length, 'item')} need your attention · unrelated changes continue syncing normally`
              : 'All queued changes are clear'}
          </Text>
        </View>
        <SheetDismissPressable
          testID="sync-issues-close"
          onFallbackPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close Sync issues"
          hitSlop={8}
          style={({ pressed }) => [
            styles.closeBtn,
            {
              borderRadius: buttonRadius,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <X size={18} color={colors.textSecondary} strokeWidth={2} />
        </SheetDismissPressable>
      </View>
      <HairlineDivider />

      {activeSyncingCount > 0 ? (
        <View
          testID="sync-issues-non-blocking-status"
          style={[
            styles.nonBlockingBar,
            {
              backgroundColor: colors.bgSubtle,
              paddingHorizontal: horizontalPad,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <RefreshCw size={14} color={colors.accentText} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            {`${pluralize(activeSyncingCount, 'other change')} ${
              activeSyncingCount === 1 ? 'continues' : 'continue'
            } syncing normally.`}
          </Text>
        </View>
      ) : null}

      {issues.length === 0 ? (
        <View
          testID="sync-issues-empty"
          style={[
            styles.emptyState,
            {
              paddingHorizontal: horizontalPad,
              paddingVertical: spacing.xxl,
              gap: spacing.sm,
            },
          ]}
        >
          <CheckCircle2 size={28} color={colors.accentText} strokeWidth={1.8} />
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            All sync issues resolved
          </Text>
          <SheetDismissPressable
            testID="sync-issues-done"
            onFallbackPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Done"
            style={({ pressed }) => [
              styles.actionBtn,
              {
                borderRadius: buttonRadius,
                backgroundColor: pressed ? colors.accentHover : colors.accent,
                marginTop: spacing.xs,
              },
            ]}
          >
            <Text style={[typography.caption, styles.btnTextStrong, { color: colors.accentFg }]}>
              Done
            </Text>
          </SheetDismissPressable>
        </View>
      ) : (
        <SwipeDismissSheetScrollView
          testID="sync-issues-list"
          style={styles.listScroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingVertical: 0,
            paddingBottom: spacing.lg,
          }}
        >
          {issues.map(renderIssueItem)}
        </SwipeDismissSheetScrollView>
      )}
    </>
  );

  const comparingDriveRecord = comparingDriveRecordId
    ? (issues.find((item) => item.id === comparingDriveRecordId) ?? null)
    : null;
  const comparingDriveConflict = comparingDriveRecord
    ? (driveConflictsByPendingId[comparingDriveRecord.id] ?? null)
    : null;
  const comparingDriveBusy = comparingDriveRecord
    ? Boolean(busyIds[comparingDriveRecord.id])
    : false;
  const comparingDriveSupportsKeepBoth = Boolean(
    comparingDriveRecord &&
      durableStore &&
      (comparingDriveRecord.action === DRIVE_PENDING_ACTIONS.FILE_EDIT ||
        comparingDriveRecord.action === DRIVE_PENDING_ACTIONS.FILE_CREATE ||
        comparingDriveRecord.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE ||
        comparingDriveRecord.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME),
  );

  const comparingDriveSupportsKeepMine = Boolean(
    comparingDriveRecord &&
      driveConflictSupportsKeepMine(comparingDriveRecord, comparingDriveConflict),
  );
  const comparingDriveBinaryOpenActions: ConflictCompareExtraAction[] = [];
  if (comparingDriveConflict) {
    if (comparingDriveConflict.localRelPath && !comparingDriveConflict.localContentText) {
      const localRel = comparingDriveConflict.localRelPath;
      comparingDriveBinaryOpenActions.push({
        id: 'open-local-file',
        testID: 'sync-issues-drive-open-local-file',
        label: 'Open your version',
        onPress: () =>
          openStagedDriveVersion(localRel, `Your version · ${comparingDriveConflict.itemName}`),
      });
    }
    if (comparingDriveConflict.serverRelPath && !comparingDriveConflict.serverContentText) {
      const serverRel = comparingDriveConflict.serverRelPath;
      comparingDriveBinaryOpenActions.push({
        id: 'open-server-file',
        testID: 'sync-issues-drive-open-server-file',
        label: 'Open server version',
        onPress: () =>
          openStagedDriveVersion(
            serverRel,
            `Server version · ${comparingDriveConflict.itemName}`,
          ),
      });
    }
  }

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onClose}
      testID={testID}
      sheetTestID={isPhone ? 'sync-issues-phone-sheet' : 'sync-issues-tablet-sheet'}
      backdropAccessibilityLabel="Close Sync issues"
      detents={SYNC_ISSUES_SHEET_DETENTS}
      tabletMaxWidth={600}
      maxHeightRatio={isPhone ? 0.88 : 0.85}
      avoidKeyboard={false}
    >
      {sheetBody}
      {comparingDriveRecord ? (
        <ConflictCompareSheet
          visible
          useModal={false}
          title={comparingDriveConflict?.itemName ?? resolveItemTitle(comparingDriveRecord)}
          subtitle={
            comparingDriveConflict
              ? `Server: ${formatDriveAttributionLabel(
                  comparingDriveConflict.serverModifiedDeviceName,
                  comparingDriveConflict.serverModifiedSource,
                )}${
                  formatConflictTimestamp(comparingDriveConflict.serverModifiedAt)
                    ? ` · ${formatConflictTimestamp(comparingDriveConflict.serverModifiedAt)}`
                    : ''
                }`
              : null
          }
          description={
            comparingDriveRecord.lastError?.trim() ||
            'Compare both versions and choose what to keep.'
          }
          remoteLabel={`Server version${
            comparingDriveConflict
              ? ` (${formatDriveAttributionLabel(
                  comparingDriveConflict.serverModifiedDeviceName,
                  comparingDriveConflict.serverModifiedSource,
                )})`
              : ''
          }`}
          remoteText={buildDriveVersionCompareText({
            contentText: comparingDriveConflict?.serverContentText ?? null,
            modifiedAt: comparingDriveConflict?.serverModifiedAt ?? null,
            deviceLabel: formatDriveAttributionLabel(
              comparingDriveConflict?.serverModifiedDeviceName,
              comparingDriveConflict?.serverModifiedSource,
            ),
            byteSize: comparingDriveConflict?.serverByteSize ?? null,
            sha256: comparingDriveConflict?.serverContentSha256 ?? null,
            missingMessage:
              comparingDriveConflict?.conflictKind === 'edit_vs_remote_delete'
                ? 'Deleted on the server while you were offline.'
                : undefined,
          })}
          localLabel={`Your version (${
            comparingDriveConflict?.localDeviceName?.trim() || resolvedLocalDeviceName
          })${
            formatConflictTimestamp(comparingDriveConflict?.localModifiedAt)
              ? ` · ${formatConflictTimestamp(comparingDriveConflict?.localModifiedAt)}`
              : ''
          }`}
          localText={buildDriveVersionCompareText({
            contentText: comparingDriveConflict?.localContentText ?? null,
            modifiedAt: comparingDriveConflict?.localModifiedAt ?? null,
            deviceLabel:
              comparingDriveConflict?.localDeviceName?.trim() || resolvedLocalDeviceName,
            byteSize: comparingDriveConflict?.localByteSize ?? null,
            sha256: comparingDriveConflict?.localContentSha256 ?? null,
          })}
          busy={comparingDriveBusy}
          error={itemErrors[comparingDriveRecord.id] ?? null}
          onReloadLatest={() => handleDriveKeepServer(comparingDriveRecord)}
          reloadLabel="Keep the server’s"
          onOverwrite={
            comparingDriveSupportsKeepMine
              ? () => handleDriveKeepMine(comparingDriveRecord)
              : undefined
          }
          overwriteLabel="Keep mine"
          onSaveCopy={
            comparingDriveSupportsKeepBoth
              ? () => handleDriveKeepBoth(comparingDriveRecord)
              : undefined
          }
          saveCopyLabel="Keep both"
          extraActions={
            comparingDriveBinaryOpenActions.length > 0
              ? comparingDriveBinaryOpenActions
              : undefined
          }
          onDismiss={() => setComparingDriveRecordId(null)}
          testID="sync-issues-drive-compare-sheet"
        />
      ) : null}
    </SwipeDismissSheet>
  );
}

/**
 * A Pressable that closes the enclosing `SwipeDismissSheet` with its normal close
 * animation (the sheet then calls `onDismiss`), or calls `onFallbackPress` outside one.
 */
function SheetDismissPressable({
  onFallbackPress,
  ...props
}: Omit<React.ComponentProps<typeof Pressable>, 'onPress'> & {
  readonly onFallbackPress: () => void;
}) {
  const sheet = useSwipeDismissSheet();
  return <Pressable {...props} onPress={() => (sheet ? sheet.dismiss() : onFallbackPress())} />;
}

const styles = StyleSheet.create({
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  sheetHeaderCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  closeBtn: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nonBlockingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listScroll: {
    flex: 1,
  },
  issueItem: {
    gap: 8,
  },
  issueHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  issueTitleWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  issueTitle: {
    flex: 1,
    fontWeight: '600',
  },
  statusPill: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
    flexShrink: 0,
  },
  conflictCompareWrap: {
    width: '100%',
  },
  versionBox: {
    borderWidth: 1,
    gap: 4,
  },
  versionLabel: {
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  syncedInlineNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  syncedInlineText: {
    flex: 1,
  },
  inlineError: {
    borderWidth: 1,
  },
  actionsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  actionBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  outlineBtn: {
    borderWidth: 1,
  },
  btnTextStrong: {
    fontWeight: '600',
  },
});
