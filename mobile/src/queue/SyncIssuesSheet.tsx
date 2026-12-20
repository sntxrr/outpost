import * as Clipboard from 'expo-clipboard';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  FileDiff,
  Mail,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { formatCapabilityGateMessage } from '../auth/capabilities';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  type ForegroundAppState,
} from '../core';
import type { PendingChangeRecord } from '../storage/durable-db';
import type {
  DurableWave2StagingStore,
  TaskDescriptionConflictSnapshot,
} from '../storage/durable-wave2-staging';
import { HairlineDivider, shadowTokenToStyle } from '../surfaces';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
  type PaletteColors,
  type PaletteShadows,
  type SurfaceStyle,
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
import type { PendingChangesEngine } from './engine';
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

/**
 * Extracts best-effort `EnqueueCalendarEventCreateInput` from a failed `404`
 * Calendar event patch when a target `calendar_id` is available.
 */
export function buildDefaultSaveAsNewCalendarEventInput(
  record: PendingChangeRecord,
  fallbackCalendarId?: string | null,
): EnqueueCalendarEventCreateInput | null {
  if (record.action !== CALENDAR_PENDING_ACTIONS.EVENT_PATCH) {
    return null;
  }
  const payload = record.payload as CalendarEventPatchPayload | null | undefined;
  const patch = payload?.patch;
  const calendarId = patch?.calendar_id?.trim() || fallbackCalendarId?.trim() || '';
  if (!calendarId) {
    return null;
  }
  const summary =
    (typeof patch?.summary === 'string' && patch.summary.trim()) ||
    cleanDisplayLabelTitle(record.displayLabel, 'Recovered event');
  const eventFields: CalendarEventCreateFieldsPayload = {
    calendar_id: calendarId,
    summary,
    ...(patch?.start !== undefined ? { start: patch.start } : {}),
    ...(patch?.end !== undefined ? { end: patch.end } : {}),
    ...(patch?.timezone !== undefined ? { timezone: patch.timezone } : {}),
    ...(patch?.description !== undefined ? { description: patch.description } : {}),
    ...(patch?.location !== undefined ? { location: patch.location } : {}),
    ...(patch?.availability !== undefined ? { availability: patch.availability } : {}),
    ...(patch?.attendees !== undefined ? { attendees: patch.attendees } : {}),
    ...(patch?.alarm_offsets !== undefined ? { alarm_offsets: patch.alarm_offsets } : {}),
    ...(patch?.conference_url !== undefined ? { conference_url: patch.conference_url } : {}),
    ...(patch?.url !== undefined ? { url: patch.url } : {}),
    ...(typeof patch?.linked_email_id === 'string'
      ? { linked_email_id: patch.linked_email_id }
      : {}),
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

function resolveTabletSheetSurfaceStyle(
  surface: SurfaceStyle,
  colors: PaletteColors,
  shadows: PaletteShadows,
  radii: { readonly none: number; readonly sheet: number; readonly lg: number },
): ViewStyle {
  if (surface === 'inset') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      backgroundColor: colors.bgSubtle,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.borderHairline,
    };
  }
  if (surface === 'hybrid') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      backgroundColor: colors.bgCanvas,
      borderRadius: radii.sheet,
      borderWidth: 1,
      borderColor: colors.borderHairline,
    };
  }
  return {
    backgroundColor: colors.bgCanvas,
    borderRadius: radii.none,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  };
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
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
  ) => EnqueueCalendarEventCreateInput | null;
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
 * - Full surface parity across all 3 tablet `Surface style`s (`inset`, `hybrid`, `flat`)
 *   and single `Phone look` in Light & Dark modes.
 */
export function SyncIssuesSheet({
  visible,
  onClose,
  engine: explicitEngine,
  stagingStore: explicitStagingStore,
  snapshot: explicitSnapshot,
  appState: explicitAppState,
  taskDescriptionConflicts: providedConflicts,
  defaultCalendarId,
  buildSaveAsNewTaskInput,
  buildSaveAsNewCalendarEventInput,
  copyToClipboard,
  onOpenDescriptionConflict,
  onTaskDescriptionReloaded,
  testID = 'sync-issues-sheet',
}: SyncIssuesSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const insets = useSafeAreaInsets();
  const { theme, surface, isPhone } = useTheme();
  const { colors, shadows, spacing, radii, typography } = theme;

  const engine =
    explicitEngine !== undefined ? explicitEngine : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);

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
  const [busyIds, setBusyIds] = useState<Record<string, string>>({});
  const busyIdsRef = useRef<Set<string>>(new Set());
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});
  const [copiedIds, setCopiedIds] = useState<Record<string, boolean>>({});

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

  useEffect(() => {
    if (!visible || !stagingStore) {
      return;
    }
    const targetIds = issues
      .filter((item) => {
        const kind = classifySyncIssueKind(item);
        return kind === 'task_description_conflict' || kind === 'task_404_not_found';
      })
      .map((item) => item.id);

    if (targetIds.length === 0) {
      setLoadedConflicts({});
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
  }, [visible, stagingStore, conflictRelevantIdsKey, issues]);

  const conflictsByPendingId = useMemo(
    () => ({
      ...loadedConflicts,
      ...(providedConflicts ?? {}),
    }),
    [loadedConflicts, providedConflicts],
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

  const handleDiscard = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'discard', async () => {
        if (record.entityType === 'task' && stagingStore) {
          await resolveTaskSyncIssueDiscard(engine, stagingStore, record.id);
        } else {
          await engine.discardItem(record.id);
        }
      });
    },
    [busyIds, engine, runItemAction, stagingStore],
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
      });
    },
    [
      buildSaveAsNewTaskInput,
      busyIds,
      conflictsByPendingId,
      engine,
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
        const input =
          buildSaveAsNewCalendarEventInput?.(record) ??
          buildDefaultSaveAsNewCalendarEventInput(record, defaultCalendarId);
        if (!input) {
          throw new Error('Choose a calendar or discard this offline event edit.');
        }
        await enqueueCalendarEventCreate(engine, stagingStore, input);
        await engine.discardItem(record.id);
      });
    },
    [
      buildSaveAsNewCalendarEventInput,
      busyIds,
      defaultCalendarId,
      engine,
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
        onTaskDescriptionReloaded?.(result);
      });
    },
    [busyIds, engine, onTaskDescriptionReloaded, runItemAction, stagingStore],
  );

  const handleOverwriteDescription = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || !stagingStore || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'overwrite', async () => {
        await resolveTaskDescriptionConflictOverwrite(engine, stagingStore, record.id);
      });
    },
    [busyIds, engine, runItemAction, stagingStore],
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
      });
    },
    [busyIds, engine, runItemAction],
  );

  const handleSendCalendarUpdates = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'send_updates', async () => {
        await confirmForegroundAttendeeNotification(engine, record.id, () => appState);
      });
    },
    [appState, busyIds, engine, runItemAction],
  );

  const handleSaveCalendarWithoutEmailing = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id] || isSyncedCalendarPendingItem(record)) {
        return;
      }
      void runItemAction(record.id, 'save_silent', async () => {
        await confirmSaveWithoutNotifyingAttendees(engine, record.id);
      });
    },
    [busyIds, engine, runItemAction],
  );

  const handleRetryItem = useCallback(
    (record: PendingChangeRecord) => {
      if (!engine || busyIds[record.id]) {
        return;
      }
      void runItemAction(record.id, 'retry', async () => {
        await engine.retryItem(record.id);
      });
    },
    [busyIds, engine, runItemAction],
  );

  if (!visible) {
    return null;
  }

  const isTabletInsetCards = !isPhone && surface === 'inset';
  const buttonRadius = !isPhone && surface === 'flat' ? radii.none : radii.sm;
  const horizontalPad = isPhone ? spacing.md : spacing.lg;

  const renderIssueItem = (record: PendingChangeRecord, index: number) => {
    const kind = classifySyncIssueKind(record);
    const badge = resolveStatusBadge(kind, colors);
    const title = resolveItemTitle(record);
    const busyKey = busyIds[record.id] ?? null;
    const isBusy = busyKey !== null;
    const errorText = itemErrors[record.id] ?? null;
    const isLast = index === issues.length - 1;
    const isSyncedCalendar = isSyncedCalendarPendingItem(record);
    const conflict = conflictsByPendingId[record.id] ?? null;
    const isCopied = Boolean(copiedIds[record.id]);

    const itemContainerStyle: ViewStyle = isTabletInsetCards
      ? {
          backgroundColor: colors.bgElevated,
          borderRadius: radii.md,
          borderWidth: 1,
          borderColor: colors.borderHairline,
          marginHorizontal: spacing.md,
          marginBottom: isLast ? 0 : spacing.sm,
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.md,
        }
      : {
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
    const canSaveCalendarAsNew =
      kind === 'calendar_404_not_found' &&
      Boolean(
        buildSaveAsNewCalendarEventInput?.(record) ??
          buildDefaultSaveAsNewCalendarEventInput(record, defaultCalendarId),
      );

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
                borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.xs,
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
              : ' Discard this offline edit to clear the queue.'}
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
        ) : kind === 'capability_required' ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {resolveCapabilityNotice(record)}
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
          ) : (
            <>
              {kind !== 'generic_conflict' ? (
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
        <Pressable
          testID="sync-issues-close"
          onPress={onClose}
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
        </Pressable>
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
          <Pressable
            testID="sync-issues-done"
            onPress={onClose}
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
          </Pressable>
        </View>
      ) : (
        <ScrollView
          testID="sync-issues-list"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingVertical: isTabletInsetCards ? spacing.md : 0,
            paddingBottom: isPhone ? Math.max(insets.bottom, spacing.lg) : spacing.lg,
          }}
        >
          {issues.map(renderIssueItem)}
        </ScrollView>
      )}
    </>
  );

  if (isPhone) {
    return (
      <Modal
        visible
        transparent
        animationType="fade"
        onRequestClose={onClose}
      >
        <View
          testID={testID}
          accessibilityViewIsModal
          style={styles.phoneBackdropWrap}
        >
          <Pressable
            testID="sync-issues-backdrop"
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close Sync issues"
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            testID="sync-issues-phone-sheet"
            style={[
              styles.phoneSheet,
              {
                backgroundColor: colors.bgCanvas,
                borderTopColor: colors.borderHairline,
                borderTopLeftRadius: radii.xl,
                borderTopRightRadius: radii.xl,
                borderBottomLeftRadius: 0,
                borderBottomRightRadius: 0,
                marginTop: insets.top + spacing.lg,
                paddingLeft: insets.left,
                paddingRight: insets.right,
              },
            ]}
          >
            {sheetBody}
          </View>
        </View>
      </Modal>
    );
  }

  const tabletSurfaceStyle = resolveTabletSheetSurfaceStyle(
    surface,
    colors,
    shadows,
    radii,
  );

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View
        testID={testID}
        accessibilityViewIsModal
        style={[
          styles.tabletBackdropWrap,
          {
            paddingTop: Math.max(insets.top, spacing.lg),
            paddingBottom: Math.max(insets.bottom, spacing.lg),
            paddingLeft: Math.max(insets.left, spacing.lg),
            paddingRight: Math.max(insets.right, spacing.lg),
          },
        ]}
      >
        <Pressable
          testID="sync-issues-backdrop"
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close Sync issues"
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          testID="sync-issues-tablet-sheet"
          style={[styles.tabletSheet, tabletSurfaceStyle]}
        >
          {sheetBody}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  phoneBackdropWrap: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  phoneSheet: {
    width: '100%',
    maxHeight: '88%',
    borderTopWidth: 1,
    overflow: 'hidden',
  },
  tabletBackdropWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabletSheet: {
    width: '100%',
    maxWidth: 600,
    maxHeight: '85%',
    overflow: 'hidden',
  },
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
    alignItems: 'center',
    justifyContent: 'center',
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
