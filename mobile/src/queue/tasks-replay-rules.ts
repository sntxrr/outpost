import { newIdempotencyKey } from '@outpost/api-client';

import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  getCapabilityMinServerVersion,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import type {
  DurableWave2StagingStore,
  PendingWave2EntityLink,
  TaskDescriptionConflictSnapshot,
} from '../storage/durable-wave2-staging';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';
import {
  LOCAL_TASK_ID_PREFIX,
  isLocalTaskId,
  normalizeCanonicalTagKey,
  waitingOnKey,
} from './waiting-on-key';

const MAX_CONFLICT_RETRIES = 2;
const TASK_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;

export const TASK_PENDING_ACTIONS = {
  TASK_CREATE: 'tasks.task.create',
  TASK_PATCH: 'tasks.task.patch',
  TASK_LIST_OPS: 'tasks.task.list_ops',
  TASK_DESCRIPTION_UPDATE: 'tasks.task.description_update',
  TASK_COMPLETE: 'tasks.task.complete',
  TASK_UNCOMPLETE: 'tasks.task.uncomplete',
  TASK_MOVE: 'tasks.task.move',
  TASK_SNOOZE: 'tasks.task.snooze',
  TASK_ARCHIVE: 'tasks.task.archive',
  TASK_UNARCHIVE: 'tasks.task.unarchive',
  TASK_DELETE: 'tasks.task.delete',
} as const;

export type TaskPendingAction =
  (typeof TASK_PENDING_ACTIONS)[keyof typeof TASK_PENDING_ACTIONS];

/**
 * Actions that MUST remain strictly online-only in Wave 2 (ADR-0036 / #1117):
 * `Stage` (`column`) management (create, rename, reorder, delete, archive-done)
 * and destructive Trash operations never register offline replay rules.
 */
export const ONLINE_ONLY_TASK_ACTIONS: readonly string[] = [
  'tasks.stage.create',
  'tasks.stage.update',
  'tasks.stage.rename',
  'tasks.stage.reorder',
  'tasks.stage.delete',
  'tasks.stage.archive_done',
  'tasks.column.create',
  'tasks.column.update',
  'tasks.column.delete',
  'tasks.column.archive_done',
  'tasks.trash.empty',
  'tasks.task.permanent_delete',
] as const;

const ONLINE_ONLY_TASK_ACTION_SET: ReadonlySet<string> = new Set(ONLINE_ONLY_TASK_ACTIONS);

export const TASK_QUEUE_ERROR_CODES = {
  STAGE_ONLINE_ONLY: 'tasks_stage_online_only',
  TASK_NOT_CREATED: 'tasks_task_not_created',
  PARENT_NOT_CREATED: 'tasks_parent_not_created',
  DEPENDENCY_NOT_CREATED: 'tasks_dependency_not_created',
  EMPTY_PATCH: 'tasks_empty_patch',
  NON_SCALAR_PATCH_FIELD: 'tasks_non_scalar_patch_field',
  EMPTY_LIST_OPS: 'tasks_empty_list_ops',
  DESCRIPTION_CONFLICT: 'task_description_conflict',
  RECURRING_COMPLETION_AMBIGUOUS: 'task_recurring_completion_ambiguous',
  INVALID_TASK_RESPONSE: 'tasks_invalid_task_response',
  INVALID_SNOOZE_DUE_DATE: 'tasks_invalid_snooze_due_date',
  CAPABILITY_REQUIRED_WAITING_ON_EMAIL: 'tasks_capability_required_waiting_on_email',
} as const;

export function canUseTaskWaitingOnEmail(capabilities: CapabilitySource): boolean {
  return hasCapability(capabilities, MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL);
}

export function getTaskWaitingOnEmailCapabilityNotice(
  capabilities: CapabilitySource,
  minServerVersions?: Readonly<Record<string, string>>,
): string | null {
  if (canUseTaskWaitingOnEmail(capabilities)) {
    return null;
  }
  const override = minServerVersions
    ? getCapabilityMinServerVersion(MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL, minServerVersions)
    : null;
  return formatCapabilityGateMessage(MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL, override);
}

export class OnlineOnlyTaskActionError extends Error {
  readonly action: string;

  constructor(action: string, message?: string) {
    super(
      message ??
        `Tasks action "${action}" is online-only and cannot be queued in Pending Changes.`,
    );
    this.name = 'OnlineOnlyTaskActionError';
    this.action = action;
  }
}

export function isOnlineOnlyTaskAction(action: string): boolean {
  return ONLINE_ONLY_TASK_ACTION_SET.has(action.trim());
}

export function assertTaskActionQueueable(action: string): void {
  const normalized = action.trim();
  if (isOnlineOnlyTaskAction(normalized)) {
    throw new OnlineOnlyTaskActionError(normalized);
  }
}

export type TaskPriority = 'none' | 'low' | 'medium' | 'high';

export type TaskLinkKind = 'email' | 'event' | 'note' | 'file' | 'contact' | 'task';

export type TaskWaitingOnKind = 'task' | 'contact' | 'tag' | 'text' | 'email';

export interface TaskRecurrenceInputPayload {
  readonly frequency: 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';
  readonly interval?: number;
  readonly weekdays?: readonly string[];
  readonly show_days_before_due?: number | null;
}

export interface TaskReminderInputPayload {
  readonly kind: string;
  readonly offset_minutes?: number | null;
  readonly time?: string | null;
  readonly [key: string]: unknown;
}

export interface TaskFollowInputPayload {
  readonly kind: 'none' | 'event' | 'birthday';
  readonly event_id?: string;
  readonly contact_id?: string;
  readonly show_days_before_due?: number | null;
  readonly [key: string]: unknown;
}

export interface TaskLinkInputPayload {
  readonly kind: TaskLinkKind;
  readonly target_id: string;
}

export interface TaskWaitingOnInputPayload {
  readonly kind: TaskWaitingOnKind;
  readonly target_id?: string;
  readonly label?: string;
}

export interface TaskCreateFieldsPayload {
  readonly title: string;
  readonly description?: string;
  readonly column_id?: string;
  readonly parent_id?: string;
  readonly priority?: TaskPriority;
  readonly due_date?: string | null;
  readonly due_time?: string | null;
  readonly start_date?: string | null;
  readonly recurrence?: TaskRecurrenceInputPayload | null;
  readonly reminder?: TaskReminderInputPayload | null;
  readonly follow?: TaskFollowInputPayload | null;
  readonly tags?: readonly string[];
  readonly links?: readonly TaskLinkInputPayload[];
  readonly waiting_on?: readonly TaskWaitingOnInputPayload[];
  readonly position?: 'top' | 'bottom';
  readonly before_id?: string;
  readonly after_id?: string;
}

export interface TaskCreatePayload {
  readonly localTaskId: string;
  /**
   * Optional offline-created parent `localTaskId`. Resolved durably to the
   * parent's `serverId` via `wave2_pending_entity_links` before `POST /api/v1/tasks`.
   */
  readonly localParentTaskId?: string;
  readonly task: TaskCreateFieldsPayload;
  readonly timezone?: string;
}

export interface TaskScalarPatchFieldsPayload {
  readonly title?: string;
  readonly priority?: TaskPriority;
  readonly column_id?: string;
  readonly due_date?: string;
  readonly due_time?: string;
  readonly start_date?: string;
  readonly recurrence?: TaskRecurrenceInputPayload;
  readonly reminder?: TaskReminderInputPayload;
  readonly follow?: TaskFollowInputPayload;
}

export interface TaskScalarPatchPayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  /** Strictly changed scalar fields (never description, tags, links, or waiting_on). */
  readonly patch: TaskScalarPatchFieldsPayload;
  readonly timezone?: string;
}

export interface TaskTagListOps {
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
}

export interface TaskLinkListOps {
  readonly add?: readonly TaskLinkInputPayload[];
  readonly remove?: readonly TaskLinkInputPayload[];
}

export interface TaskWaitingOnListOps {
  readonly add?: readonly TaskWaitingOnInputPayload[];
  readonly remove?: readonly TaskWaitingOnInputPayload[];
}

export interface TaskListOpsPayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly tags?: TaskTagListOps;
  readonly links?: TaskLinkListOps;
  readonly waitingOn?: TaskWaitingOnListOps;
  /**
   * Optional baseline lists captured at enqueue time so an uncontested PATCH
   * can complete in one round-trip. Whenever a 412 occurs (or baselines/ETag
   * are absent), replay ALWAYS re-reads GET /api/v1/tasks/{id} and re-applies
   * the add/remove ops onto the latest server lists so concurrent additions on
   * another device are preserved.
   */
  readonly baseTags?: readonly string[];
  readonly baseLinks?: readonly TaskLinkInputPayload[];
  readonly baseWaitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly timezone?: string;
}

export interface TaskDescriptionUpdatePayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  /** User's typed offline Markdown prose (never silently overwritten on 412). */
  readonly description: string;
  /** Optional baseline Markdown captured before offline editing. */
  readonly baseDescription?: string | null;
  /**
   * Set ONLY by `resolveTaskDescriptionConflictOverwrite` after the User
   * explicitly reviews the two-version compare and chooses Overwrite.
   */
  readonly forceOverwrite?: boolean;
  readonly timezone?: string;
}

export interface TaskRecurringOccurrenceBaseline {
  /** True when the Task repeats (schedule recurrence or event/birthday follow). */
  readonly isRecurring?: boolean;
  /** Current `due_date` (YYYY-MM-DD) of the occurrence being completed. */
  readonly expectedDueDate?: string | null;
  /** Current `scheduled_due_date` (YYYY-MM-DD) before any Snooze. */
  readonly expectedScheduledDueDate?: string | null;
  /** `completion_count` observed before this completion. */
  readonly expectedCompletionCount?: number;
  /** `last_completed_at` RFC3339 timestamp observed before this completion (or null). */
  readonly expectedLastCompletedAt?: string | null;
}

export interface TaskCompletePayload extends TaskRecurringOccurrenceBaseline {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  /**
   * Set ONLY by `resolveTaskRecurringCompletionForceComplete` after the User
   * explicitly confirms completing an ambiguous recurring occurrence.
   */
  readonly forceCompleteConfirmed?: boolean;
  readonly timezone?: string;
}

export interface TaskUncompletePayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly restoreSubtaskIds?: readonly string[];
  readonly expectedCompletionCount?: number;
  readonly timezone?: string;
}

export interface TaskMovePayload extends TaskRecurringOccurrenceBaseline {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly columnId?: string;
  readonly beforeId?: string;
  readonly afterId?: string;
  /** Target parent ID, or `""` to promote a Subtask to top-level. */
  readonly parentId?: string;
  /** True when the move targets the Done Stage (triggers recurring completion guard on 412). */
  readonly movesIntoDone?: boolean;
  /**
   * Set ONLY by `resolveTaskRecurringCompletionForceComplete` after the User
   * explicitly confirms a recurring move into Done.
   */
  readonly forceCompleteConfirmed?: boolean;
  readonly timezone?: string;
}

export interface TaskSnoozePayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly dueDate: string;
  /** Optional HH:MM, or `""` to clear existing due_time; omit to preserve. */
  readonly dueTime?: string;
  readonly timezone?: string;
}

export interface TaskArchivePayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
}

export interface TaskUnarchivePayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
}

export interface TaskDeletePayload {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
}

export interface TaskReplayRulesDeps {
  readonly stagingStore: DurableWave2StagingStore;
  readonly durableStore?: DurableStore;
  readonly getCapabilities?: () => CapabilitySource;
  readonly capabilityMinServerVersions?: Readonly<Record<string, string>>;
}

const DISALLOWED_SCALAR_PATCH_KEYS: ReadonlySet<string> = new Set([
  'description',
  'tags',
  'links',
  'waiting_on',
  'waitingOn',
]);

interface ServerTaskSnapshot {
  readonly id: string | null;
  readonly etag: string | null;
  readonly description: string;
  readonly tags: readonly string[];
  readonly links: readonly TaskLinkInputPayload[];
  readonly waitingOn: readonly TaskWaitingOnInputPayload[];
  readonly dueDate: string | null;
  readonly scheduledDueDate: string | null;
  readonly completedAt: string | null;
  readonly archivedAt: string | null;
  readonly completionCount: number;
  readonly lastCompletedAt: string | null;
  readonly isRecurring: boolean;
  readonly raw: Record<string, unknown> | null;
}

function appendTimezoneQuery(basePath: string, timezone?: string): string {
  const tz = timezone?.trim();
  if (!tz) {
    return basePath;
  }
  const params = new URLSearchParams({ timezone: tz });
  return `${basePath}?${params.toString()}`;
}

function normalizeLinkInput(raw: unknown): TaskLinkInputPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : '';
  const targetId = typeof obj.target_id === 'string' ? obj.target_id.trim() : '';
  if (
    !targetId ||
    (kind !== 'email' &&
      kind !== 'event' &&
      kind !== 'note' &&
      kind !== 'file' &&
      kind !== 'contact' &&
      kind !== 'task')
  ) {
    return null;
  }
  return { kind, target_id: targetId };
}

function normalizeWaitingOnInput(raw: unknown): TaskWaitingOnInputPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : '';
  const rawTarget = typeof obj.target_id === 'string' ? obj.target_id.trim() : '';
  const rawLabel = typeof obj.label === 'string' ? obj.label.trim() : '';

  if (kind === 'task' || kind === 'contact' || kind === 'email') {
    if (!rawTarget) {
      return null;
    }
    return { kind, target_id: rawTarget };
  }
  if (kind === 'tag') {
    const normTag = normalizeCanonicalTagKey(rawTarget || rawLabel);
    if (!normTag) {
      return null;
    }
    return { kind: 'tag', target_id: normTag };
  }
  if (kind === 'text') {
    const text = rawLabel || rawTarget;
    if (!text) {
      return null;
    }
    return { kind: 'text', target_id: text, label: text };
  }
  return null;
}

function linkKey(item: TaskLinkInputPayload): string {
  return `${item.kind}:${item.target_id.trim()}`;
}

type ResolveLocalEntityIdResult =
  | { readonly kind: 'resolved'; readonly id: string }
  | { readonly kind: 'blocked'; readonly outcome: PendingReplayOutcome };

type LocalEntityResolver = (
  entityType: 'task' | 'calendar_event',
  rawId: string,
  options?: { readonly errorCode?: string; readonly requireStaged?: boolean },
) => Promise<ResolveLocalEntityIdResult>;

async function resolveLinkTargetId(
  resolveEntityId: LocalEntityResolver,
  item: TaskLinkInputPayload,
): Promise<
  | { readonly kind: 'resolved'; readonly item: TaskLinkInputPayload }
  | { readonly kind: 'blocked'; readonly outcome: PendingReplayOutcome }
> {
  if (item.kind === 'task') {
    const res = await resolveEntityId('task', item.target_id);
    if (res.kind === 'blocked') {
      return res;
    }
    return { kind: 'resolved', item: { kind: 'task', target_id: res.id } };
  }
  if (item.kind === 'event') {
    const res = await resolveEntityId('calendar_event', item.target_id);
    if (res.kind === 'blocked') {
      return res;
    }
    return { kind: 'resolved', item: { kind: 'event', target_id: res.id } };
  }
  return { kind: 'resolved', item };
}

async function resolveWaitingOnTargetId(
  resolveEntityId: LocalEntityResolver,
  item: TaskWaitingOnInputPayload,
): Promise<
  | { readonly kind: 'resolved'; readonly item: TaskWaitingOnInputPayload }
  | { readonly kind: 'blocked'; readonly outcome: PendingReplayOutcome }
> {
  if (item.kind === 'task' && item.target_id) {
    const res = await resolveEntityId('task', item.target_id);
    if (res.kind === 'blocked') {
      return res;
    }
    return { kind: 'resolved', item: { kind: 'task', target_id: res.id } };
  }
  return { kind: 'resolved', item };
}

function applyTagListOps(
  current: readonly string[],
  ops: TaskTagListOps,
): string[] {
  const removeSet = new Set<string>();
  for (const tag of ops.remove ?? []) {
    const norm = normalizeCanonicalTagKey(tag);
    if (norm) {
      removeSet.add(norm);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of current) {
    const norm = normalizeCanonicalTagKey(tag);
    if (!norm || removeSet.has(norm) || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  for (const tag of ops.add ?? []) {
    const norm = normalizeCanonicalTagKey(tag);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

async function applyLinkListOps(
  resolveEntityId: LocalEntityResolver,
  current: readonly TaskLinkInputPayload[],
  ops: TaskLinkListOps,
): Promise<
  | { readonly kind: 'resolved'; readonly items: TaskLinkInputPayload[] }
  | { readonly kind: 'blocked'; readonly outcome: PendingReplayOutcome }
> {
  const removeKeys = new Set<string>();
  for (const raw of ops.remove ?? []) {
    const norm = normalizeLinkInput(raw);
    if (norm) {
      const res = await resolveLinkTargetId(resolveEntityId, norm);
      if (res.kind === 'blocked') {
        return res;
      }
      removeKeys.add(linkKey(res.item));
      removeKeys.add(linkKey(norm));
    }
  }
  const seen = new Set<string>();
  const out: TaskLinkInputPayload[] = [];
  for (const raw of current) {
    const norm = normalizeLinkInput(raw);
    if (!norm) {
      continue;
    }
    const res = await resolveLinkTargetId(resolveEntityId, norm);
    if (res.kind === 'blocked') {
      return res;
    }
    const key = linkKey(res.item);
    if (removeKeys.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(res.item);
  }
  for (const raw of ops.add ?? []) {
    const norm = normalizeLinkInput(raw);
    if (!norm) {
      continue;
    }
    const res = await resolveLinkTargetId(resolveEntityId, norm);
    if (res.kind === 'blocked') {
      return res;
    }
    const key = linkKey(res.item);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(res.item);
  }
  return { kind: 'resolved', items: out };
}

async function applyWaitingOnListOps(
  resolveEntityId: LocalEntityResolver,
  current: readonly TaskWaitingOnInputPayload[],
  ops: TaskWaitingOnListOps,
): Promise<
  | { readonly kind: 'resolved'; readonly items: TaskWaitingOnInputPayload[] }
  | { readonly kind: 'blocked'; readonly outcome: PendingReplayOutcome }
> {
  const removeKeys = new Set<string>();
  for (const raw of ops.remove ?? []) {
    const norm = normalizeWaitingOnInput(raw);
    if (norm) {
      const res = await resolveWaitingOnTargetId(resolveEntityId, norm);
      if (res.kind === 'blocked') {
        return res;
      }
      removeKeys.add(waitingOnKey(res.item));
      removeKeys.add(waitingOnKey(norm));
    }
  }
  const seen = new Set<string>();
  const out: TaskWaitingOnInputPayload[] = [];
  for (const raw of current) {
    const norm = normalizeWaitingOnInput(raw);
    if (!norm) {
      continue;
    }
    const res = await resolveWaitingOnTargetId(resolveEntityId, norm);
    if (res.kind === 'blocked') {
      return res;
    }
    const key = waitingOnKey(res.item);
    if (removeKeys.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(res.item);
  }
  for (const raw of ops.add ?? []) {
    const norm = normalizeWaitingOnInput(raw);
    if (!norm) {
      continue;
    }
    const res = await resolveWaitingOnTargetId(resolveEntityId, norm);
    if (res.kind === 'blocked') {
      return res;
    }
    const key = waitingOnKey(res.item);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(res.item);
  }
  return { kind: 'resolved', items: out };
}

function hasAnyListOps(payload: {
  readonly tags?: TaskTagListOps;
  readonly links?: TaskLinkListOps;
  readonly waitingOn?: TaskWaitingOnListOps;
}): boolean {
  const tagOps = (payload.tags?.add?.length ?? 0) + (payload.tags?.remove?.length ?? 0);
  const linkOps = (payload.links?.add?.length ?? 0) + (payload.links?.remove?.length ?? 0);
  const waitOps =
    (payload.waitingOn?.add?.length ?? 0) + (payload.waitingOn?.remove?.length ?? 0);
  return tagOps + linkOps + waitOps > 0;
}

function extractTaskSnapshot(
  data: unknown,
  etagHeader: string | null | undefined,
): ServerTaskSnapshot {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      id: null,
      etag: etagHeader?.trim() || null,
      description: '',
      tags: [],
      links: [],
      waitingOn: [],
      dueDate: null,
      scheduledDueDate: null,
      completedAt: null,
      archivedAt: null,
      completionCount: 0,
      lastCompletedAt: null,
      isRecurring: false,
      raw: null,
    };
  }
  const obj = data as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : null;
  const bodyEtag = typeof obj.etag === 'string' && obj.etag.trim() ? obj.etag.trim() : null;
  const description = typeof obj.description === 'string' ? obj.description : '';
  const tags = Array.isArray(obj.tags)
    ? obj.tags
        .filter((t): t is string => typeof t === 'string')
        .map(normalizeCanonicalTagKey)
        .filter(Boolean)
    : [];
  const links = Array.isArray(obj.links)
    ? obj.links
        .map(normalizeLinkInput)
        .filter((item): item is TaskLinkInputPayload => item !== null)
    : [];
  const waitingOn = Array.isArray(obj.waiting_on)
    ? obj.waiting_on
        .map(normalizeWaitingOnInput)
        .filter((item): item is TaskWaitingOnInputPayload => item !== null)
    : [];
  const dueDate = typeof obj.due_date === 'string' && obj.due_date.trim() ? obj.due_date.trim() : null;
  const scheduledDueDate =
    typeof obj.scheduled_due_date === 'string' && obj.scheduled_due_date.trim()
      ? obj.scheduled_due_date.trim()
      : null;
  const completedAt =
    typeof obj.completed_at === 'string' && obj.completed_at.trim()
      ? obj.completed_at.trim()
      : null;
  const archivedAt =
    typeof obj.archived_at === 'string' && obj.archived_at.trim() ? obj.archived_at.trim() : null;
  const completionCount =
    typeof obj.completion_count === 'number' && Number.isFinite(obj.completion_count)
      ? obj.completion_count
      : 0;
  const lastCompletedAt =
    typeof obj.last_completed_at === 'string' && obj.last_completed_at.trim()
      ? obj.last_completed_at.trim()
      : null;
  const isRecurring =
    obj.has_recurrence === true ||
    (obj.recurrence !== undefined && obj.recurrence !== null) ||
    (obj.follow !== undefined && obj.follow !== null);
  return {
    id,
    etag: etagHeader?.trim() || bodyEtag,
    description,
    tags,
    links,
    waitingOn,
    dueDate,
    scheduledDueDate,
    completedAt,
    archivedAt,
    completionCount,
    lastCompletedAt,
    isRecurring,
    raw: obj,
  };
}

type RecurringCompletionCheckResult =
  | 'already_completed'
  | 'safe_to_retry'
  | 'ambiguous_past_window';

/**
 * Verifies after a `412` (or pre-flight when `If-Match` is missing) on
 * `POST /complete` or a move into Done whether the intended occurrence of a
 * recurring (or non-recurring) Task was already completed so replaying past
 * the 24-hour `Idempotency-Key` window NEVER advances a recurring Task twice.
 *
 * Precedence:
 * 1. `completed_at != null` -> already completed.
 * 2. Authoritative completion history (`completion_count` and `last_completed_at`):
 *    if either advanced past the baseline, the occurrence was already completed;
 *    if a history baseline was provided and neither advanced, it was NOT completed
 *    even if `due_date` was rescheduled by another device!
 * 3. Fallback when both history baselines are absent: `last_completed_at >= createdAt`
 *    confirms completion; otherwise a moved `due_date` or a replay past 24h (or on a
 *    subsequent attempt) fails closed to `ambiguous_past_window` (`conflict`).
 */
function evaluateCompletionOn412(
  server: ServerTaskSnapshot,
  baseline: TaskRecurringOccurrenceBaseline,
  recordCreatedAt: string,
  nowMs: number,
  options: { readonly attemptCount?: number } = {},
): RecurringCompletionCheckResult {
  if (server.completedAt !== null) {
    return 'already_completed';
  }
  const recurring = server.isRecurring || baseline.isRecurring === true;
  if (!recurring) {
    return 'safe_to_retry';
  }

  const hasCountBaseline = baseline.expectedCompletionCount !== undefined;
  const hasLastCompletedBaseline = baseline.expectedLastCompletedAt !== undefined;

  if (hasCountBaseline && server.completionCount > baseline.expectedCompletionCount!) {
    return 'already_completed';
  }

  if (hasLastCompletedBaseline && server.lastCompletedAt !== null) {
    if (baseline.expectedLastCompletedAt === null) {
      return 'already_completed';
    }
    const serverLastMs = Date.parse(server.lastCompletedAt);
    const expectedLastMs = Date.parse(baseline.expectedLastCompletedAt!);
    if (
      server.lastCompletedAt !== baseline.expectedLastCompletedAt &&
      (!Number.isFinite(serverLastMs) ||
        !Number.isFinite(expectedLastMs) ||
        serverLastMs > expectedLastMs)
    ) {
      return 'already_completed';
    }
  }

  // Authoritative history baselines matched: NO completion occurred on the server,
  // even if another device rescheduled the open occurrence's due_date!
  if (hasCountBaseline || hasLastCompletedBaseline) {
    return 'safe_to_retry';
  }

  // Fallback when neither completion_count nor last_completed_at baseline was provided.
  if (server.lastCompletedAt !== null) {
    const serverLastMs = Date.parse(server.lastCompletedAt);
    const createdMs = Date.parse(recordCreatedAt);
    if (Number.isFinite(serverLastMs) && Number.isFinite(createdMs) && serverLastMs >= createdMs) {
      return 'already_completed';
    }
  }

  const expectedOccurrenceDate =
    baseline.expectedScheduledDueDate?.trim() || baseline.expectedDueDate?.trim() || null;
  const serverOccurrenceDate = server.scheduledDueDate || server.dueDate;
  if (expectedOccurrenceDate && serverOccurrenceDate && serverOccurrenceDate > expectedOccurrenceDate) {
    // Cannot distinguish "completed & returned" from "rescheduled" without history baseline.
    return 'ambiguous_past_window';
  }

  const createdMs = Date.parse(recordCreatedAt);
  const pastIdempotencyWindow =
    Number.isFinite(createdMs) && nowMs - createdMs >= TASK_IDEMPOTENCY_WINDOW_MS;
  const isRetryAttempt = (options.attemptCount ?? 0) > 0;

  if (pastIdempotencyWindow || isRetryAttempt) {
    return 'ambiguous_past_window';
  }

  return 'safe_to_retry';
}

function validateAndSanitizeScalarPatch(
  patch: unknown,
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {
      ok: false,
      code: TASK_QUEUE_ERROR_CODES.EMPTY_PATCH,
      message: 'tasks.task.patch requires at least one changed scalar field.',
    };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === undefined) {
      continue;
    }
    if (DISALLOWED_SCALAR_PATCH_KEYS.has(key)) {
      return {
        ok: false,
        code: TASK_QUEUE_ERROR_CODES.NON_SCALAR_PATCH_FIELD,
        message: `Field "${key}" cannot be sent in a scalar LWW PATCH; use dedicated description conflict or op-based list replay rules (ADR-0036).`,
      };
    }
    out[key] = value;
  }
  if (Object.keys(out).length === 0) {
    return {
      ok: false,
      code: TASK_QUEUE_ERROR_CODES.EMPTY_PATCH,
      message: 'tasks.task.patch requires at least one changed scalar field.',
    };
  }
  return { ok: true, value: out };
}

type FetchFreshTaskResult =
  | { readonly kind: 'ok'; readonly task: ServerTaskSnapshot }
  | { readonly kind: 'already_deleted'; readonly statusCode: number }
  | { readonly kind: 'failed'; readonly outcome: PendingReplayOutcome };

async function fetchFreshTask(
  ctx: PendingReplayContext<unknown>,
  stagingStore: DurableWave2StagingStore,
  serverTaskId: string,
  localTaskId: string | null,
  options: { readonly timezone?: string; readonly treatNotFoundAsDeleted?: boolean } = {},
): Promise<FetchFreshTaskResult> {
  const response = await ctx.sendRequest(
    appendTimezoneQuery(`/api/v1/tasks/${encodeURIComponent(serverTaskId)}`, options.timezone),
    {
      method: 'GET',
      includeIdempotencyKey: false,
      includeIfMatch: false,
    },
  );
  if (
    options.treatNotFoundAsDeleted &&
    (response.status === 404 || response.status === 410)
  ) {
    return { kind: 'already_deleted', statusCode: response.status };
  }
  const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
  if (outcome.kind !== 'succeeded') {
    return { kind: 'failed', outcome };
  }
  const task = extractTaskSnapshot(outcome.data, outcome.etag);
  if (localTaskId) {
    await stagingStore.upsertEntityLink({
      entityType: 'task',
      localId: localTaskId,
      serverId: serverTaskId,
      etag: task.etag,
      etagTrusted: Boolean(task.etag),
    });
  }
  return { kind: 'ok', task };
}

function awaitWithSignal(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.finally(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

export function registerTaskReplayRules(
  registry: PendingChangesRegistry,
  deps: TaskReplayRulesDeps,
): () => void {
  const { stagingStore, durableStore, getCapabilities, capabilityMinServerVersions } = deps;
  const inFlightCreatesByLocalId = new Map<string, Promise<void>>();

  const checkWaitingOnEmailCapability = (
    items: readonly (TaskWaitingOnInputPayload | unknown)[] | undefined,
  ): PendingReplayOutcome | null => {
    if (!items || items.length === 0 || !getCapabilities) {
      return null;
    }
    const usesEmail = items.some((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return false;
      }
      const kind = (raw as Record<string, unknown>).kind;
      return typeof kind === 'string' && kind.trim().toLowerCase() === 'email';
    });
    if (!usesEmail) {
      return null;
    }
    const gateNotice = getTaskWaitingOnEmailCapabilityNotice(
      getCapabilities(),
      capabilityMinServerVersions,
    );
    if (!gateNotice) {
      return null;
    }
    return {
      kind: 'waiting_user',
      code: TASK_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_WAITING_ON_EMAIL,
      message: `${gateNotice}.`,
    };
  };

  /**
   * Resolves a task or calendar event reference that may point to an offline-created
   * local entity (`wave2_pending_entity_links`). Never leaks raw local placeholder
   * IDs onto the network: awaits an in-flight sibling create, returns a retryable
   * wait while the dependency's create is still pending, or permanently fails if
   * the dependency's create failed or was discarded.
   */
  const createDependencyResolver = (signal: AbortSignal): LocalEntityResolver => {
    return async (entityType, rawId, options = {}) => {
      const trimmed = rawId.trim();
      const errorCode = options.errorCode ?? TASK_QUEUE_ERROR_CODES.DEPENDENCY_NOT_CREATED;
      if (!trimmed) {
        return { kind: 'resolved', id: trimmed };
      }
      let link = await stagingStore.getEntityLink(entityType, trimmed);
      if (!link) {
        const looksLocalPlaceholder =
          options.requireStaged === true ||
          (entityType === 'task' && isLocalTaskId(trimmed)) ||
          (entityType === 'calendar_event' && trimmed.startsWith('local_evt_'));
        if (looksLocalPlaceholder) {
          return {
            kind: 'blocked',
            outcome: {
              kind: 'permanent_failed',
              code: errorCode,
              message: `Referenced ${entityType} "${trimmed}" was not found in local staging.`,
            },
          };
        }
        return { kind: 'resolved', id: trimmed };
      }

      if (link.serverId) {
        return { kind: 'resolved', id: link.serverId };
      }

      if (entityType === 'task') {
        const inFlight = inFlightCreatesByLocalId.get(trimmed);
        if (inFlight) {
          await awaitWithSignal(inFlight, signal);
          if (signal.aborted) {
            return {
              kind: 'blocked',
              outcome: {
                kind: 'retryable',
                code: 'aborted',
                message: `Aborted while waiting for ${entityType} "${trimmed}" creation.`,
                affectsReachability: false,
              },
            };
          }
          link = await stagingStore.getEntityLink(entityType, trimmed);
          if (!link) {
            return {
              kind: 'blocked',
              outcome: {
                kind: 'permanent_failed',
                code: errorCode,
                message: `Referenced ${entityType} "${trimmed}" was discarded before creation.`,
              },
            };
          }
          if (link.serverId) {
            return { kind: 'resolved', id: link.serverId };
          }
        }
      }

      if (durableStore) {
        const depItemKey = `${entityType}:${trimmed}`;
        const depItems = await durableStore.listPendingChanges({ itemKey: depItemKey });
        const expectedCreateAction =
          entityType === 'task'
            ? TASK_PENDING_ACTIONS.TASK_CREATE
            : 'calendar.event.create';
        const depCreate = depItems.find((item) => item.action === expectedCreateAction);
        if (
          !depCreate ||
          depCreate.status === 'failed' ||
          depCreate.status === 'conflict' ||
          depCreate.status === 'waiting_user'
        ) {
          return {
            kind: 'blocked',
            outcome: {
              kind: 'permanent_failed',
              code: errorCode,
              message: `Referenced ${entityType} "${trimmed}" could not be created on the server.`,
            },
          };
        }
      }

      return {
        kind: 'blocked',
        outcome: {
          kind: 'retryable',
          code: errorCode,
          message: `Waiting for ${entityType} "${trimmed}" to finish creating.`,
          affectsReachability: false,
        },
      };
    };
  };

  const rules: PendingActionReplayRule<unknown>[] = [
    // 1. Task / Subtask create (POST /api/v1/tasks with UUID Idempotency-Key)
    ({
      action: TASK_PENDING_ACTIONS.TASK_CREATE,
      description:
        'Creates a Task or 1-level Subtask via POST /api/v1/tasks with a UUID Idempotency-Key and persists localTaskId -> serverTaskId in durable.db.',
      lateReplayPolicy:
        'Replays the exact same UUID Idempotency-Key across retries so dropped responses never create duplicate Tasks. Retried creates mark etagTrusted = false so chained edits fetch a fresh ETag via GET before writing. Subtask creation and local cross-references (parent_id, before_id, after_id, links, waiting_on) wait for offline-created dependencies to sync before POST.',
      conflictPolicy:
        '4xx validation or permission errors mark only this item failed without blocking unrelated Tasks. Missing or failed local parent/dependency creation fails cleanly with tasks_parent_not_created / tasks_dependency_not_created.',
      execute: async (ctx: PendingReplayContext<TaskCreatePayload>) => {
        const payload = ctx.record.payload;
        const localTaskId = payload?.localTaskId?.trim();
        const title = payload?.task?.title?.trim();
        if (!localTaskId || !title) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'tasks.task.create requires non-empty localTaskId and task.title.',
          };
        }

        const existingLink = await stagingStore.getEntityLink('task', localTaskId);
        if (existingLink?.serverId) {
          return {
            kind: 'succeeded',
            data: { id: existingLink.serverId, etag: existingLink.etag },
            etag: existingLink.etag,
          };
        }

        const resolveDep = createDependencyResolver(ctx.signal);

        // Resolve all local dependencies BEFORE marking createDispatched = true!
        let resolvedParentId: string | undefined;
        if (payload.localParentTaskId?.trim()) {
          const parentRes = await resolveDep('task', payload.localParentTaskId.trim(), {
            errorCode: TASK_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
            requireStaged: true,
          });
          if (parentRes.kind === 'blocked') {
            return parentRes.outcome;
          }
          resolvedParentId = parentRes.id;
        } else if (payload.task.parent_id?.trim()) {
          const parentRes = await resolveDep('task', payload.task.parent_id.trim(), {
            errorCode: TASK_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          });
          if (parentRes.kind === 'blocked') {
            return parentRes.outcome;
          }
          resolvedParentId = parentRes.id;
        }

        let resolvedBeforeId: string | undefined;
        if (payload.task.before_id?.trim()) {
          const beforeRes = await resolveDep('task', payload.task.before_id.trim());
          if (beforeRes.kind === 'blocked') {
            return beforeRes.outcome;
          }
          resolvedBeforeId = beforeRes.id;
        }

        let resolvedAfterId: string | undefined;
        if (payload.task.after_id?.trim()) {
          const afterRes = await resolveDep('task', payload.task.after_id.trim());
          if (afterRes.kind === 'blocked') {
            return afterRes.outcome;
          }
          resolvedAfterId = afterRes.id;
        }

        let resolvedLinks: TaskLinkInputPayload[] | undefined;
        if (Array.isArray(payload.task.links)) {
          resolvedLinks = [];
          for (const rawLink of payload.task.links) {
            const norm = normalizeLinkInput(rawLink);
            if (!norm) {
              continue;
            }
            const res = await resolveLinkTargetId(resolveDep, norm);
            if (res.kind === 'blocked') {
              return res.outcome;
            }
            resolvedLinks.push(res.item);
          }
        }

        let resolvedWaiting: TaskWaitingOnInputPayload[] | undefined;
        if (Array.isArray(payload.task.waiting_on)) {
          const capBlocked = checkWaitingOnEmailCapability(payload.task.waiting_on);
          if (capBlocked) {
            return capBlocked;
          }
          resolvedWaiting = [];
          for (const rawWait of payload.task.waiting_on) {
            const norm = normalizeWaitingOnInput(rawWait);
            if (!norm) {
              continue;
            }
            const res = await resolveWaitingOnTargetId(resolveDep, norm);
            if (res.kind === 'blocked') {
              return res.outcome;
            }
            resolvedWaiting.push(res.item);
          }
        }

        let settleInFlight!: () => void;
        const inFlightPromise = new Promise<void>((resolve) => {
          settleInFlight = resolve;
        });
        inFlightCreatesByLocalId.set(localTaskId, inFlightPromise);

        try {
          const alreadyDispatchedBefore = existingLink?.createDispatched === true;
          await stagingStore.upsertEntityLink({
            entityType: 'task',
            localId: localTaskId,
            createDispatched: true,
            createIdempotencyKey: ctx.record.idempotencyKey,
          });

          const body: Record<string, unknown> = {
            ...payload.task,
            title,
          };
          if (resolvedParentId !== undefined) {
            body.parent_id = resolvedParentId;
          }
          if (resolvedBeforeId !== undefined) {
            body.before_id = resolvedBeforeId;
          }
          if (resolvedAfterId !== undefined) {
            body.after_id = resolvedAfterId;
          }
          if (resolvedLinks !== undefined) {
            body.links = resolvedLinks;
          }
          if (resolvedWaiting !== undefined) {
            body.waiting_on = resolvedWaiting;
          }

          const response = await ctx.sendRequest(
            appendTimezoneQuery('/api/v1/tasks', payload.timezone),
            {
              method: 'POST',
              includeIdempotencyKey: true,
              includeIfMatch: false,
              jsonBody: body,
            },
          );
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          if (outcome.kind !== 'succeeded') {
            return outcome;
          }

          const created = extractTaskSnapshot(outcome.data, outcome.etag);
          if (!created.id) {
            return {
              kind: 'permanent_failed',
              code: TASK_QUEUE_ERROR_CODES.INVALID_TASK_RESPONSE,
              message: 'Server task creation response did not include a task id.',
            };
          }

          const etagTrusted = !alreadyDispatchedBefore && Boolean(created.etag);
          await stagingStore.upsertEntityLink({
            entityType: 'task',
            localId: localTaskId,
            serverId: created.id,
            etag: etagTrusted ? created.etag : null,
            etagTrusted,
          });

          return outcome;
        } finally {
          if (inFlightCreatesByLocalId.get(localTaskId) === inFlightPromise) {
            inFlightCreatesByLocalId.delete(localTaskId);
          }
          settleInFlight();
        }
      },
    } satisfies PendingActionReplayRule<TaskCreatePayload>) as PendingActionReplayRule<unknown>,

    // 2. Scalar field-delta PATCH (If-Match, 412 LWW replaying ONLY changed scalar fields)
    ({
      action: TASK_PENDING_ACTIONS.TASK_PATCH,
      description:
        'Applies a scalar field-delta PATCH via PATCH /api/v1/tasks/{id} with If-Match and last-write-wins 412 replay.',
      lateReplayPolicy:
        'Sends only the scalar fields changed offline (never description, tags, links, or waiting_on). On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id} to obtain the fresh ETag and replays the exact same scalar field delta so concurrent edits to other fields on another device are preserved.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) for Save as new / Discard without blocking unrelated Tasks. Non-scalar fields are rejected with tasks_non_scalar_patch_field.',
      execute: async (ctx: PendingReplayContext<TaskScalarPatchPayload>) => {
        const payload = ctx.record.payload;
        const checked = validateAndSanitizeScalarPatch(payload?.patch);
        if (!checked.ok) {
          return {
            kind: 'permanent_failed',
            code: checked.code,
            message: checked.message,
          };
        }

        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before editing.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        if (!effectiveEtag) {
          const fresh = await fetchFreshTask(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
            { timezone: payload.timezone },
          );
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (fresh.kind === 'ok') {
            effectiveEtag = fresh.task.etag;
          }
        }

        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}`,
          payload.timezone,
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'PATCH',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: checked.value,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok' && fresh.task.etag) {
              effectiveEtag = fresh.task.etag;
              continue;
            }
          }

          break;
        }

        if (lastOutcome.kind === 'conflict' && effectiveLocalKey) {
          await stagingStore.upsertEntityLink({
            entityType: 'task',
            localId: effectiveLocalKey,
            serverId: resolvedServerId,
            etag: lastOutcome.currentEtag ?? null,
            etagTrusted: false,
          });
        }
        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskScalarPatchPayload>) as PendingActionReplayRule<unknown>,

    // 3. Op-based list replay (add / remove) for tags, links, and waiting_on (+ Add to Tasks link ops)
    ({
      action: TASK_PENDING_ACTIONS.TASK_LIST_OPS,
      description:
        'Applies add/remove operations to Task tags, links, and/or waiting_on via PATCH /api/v1/tasks/{id} with If-Match.',
      lateReplayPolicy:
        'Stores operations (add/remove) instead of whole-list snapshots. On 412 Precondition Failed (or when baseline lists/ETag are absent), re-reads GET /api/v1/tasks/{id} and re-applies the add/remove operations onto the latest server lists so concurrent additions from another device are preserved instead of overwritten. Resolves offline-created local task/event IDs in links and waiting_on.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) for Save as new / Discard without blocking unrelated Tasks. 409 task_dependency_cycle marks only this item conflict without blocking other Tasks.',
      execute: async (ctx: PendingReplayContext<TaskListOpsPayload>) => {
        const payload = ctx.record.payload;
        if (!payload || !hasAnyListOps(payload)) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.EMPTY_LIST_OPS,
            message: 'tasks.task.list_ops requires at least one add or remove operation for tags, links, or waiting_on.',
          };
        }

        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before modifying lists.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        const touchesTags = Boolean(payload.tags && ((payload.tags.add?.length ?? 0) + (payload.tags.remove?.length ?? 0) > 0));
        const touchesLinks = Boolean(payload.links && ((payload.links.add?.length ?? 0) + (payload.links.remove?.length ?? 0) > 0));
        const touchesWaiting = Boolean(payload.waitingOn && ((payload.waitingOn.add?.length ?? 0) + (payload.waitingOn.remove?.length ?? 0) > 0));
        if (touchesWaiting && payload.waitingOn?.add && payload.waitingOn.add.length > 0) {
          const capBlocked = checkWaitingOnEmailCapability(payload.waitingOn.add);
          if (capBlocked) {
            return capBlocked;
          }
        }

        // ONLY skip the pre-flight GET when `record.ifMatch` itself was captured
        // alongside the baseline lists — NEVER pair stale baseline lists with a
        // newer `link.etag` bumped by an earlier queue operation!
        let effectiveEtag: string | null = ctx.record.ifMatch?.trim() || null;
        const hasAllBaselines =
          (!touchesTags || Array.isArray(payload.baseTags)) &&
          (!touchesLinks || Array.isArray(payload.baseLinks)) &&
          (!touchesWaiting || Array.isArray(payload.baseWaitingOn));

        let currentTags: readonly string[] = payload.baseTags ?? [];
        let currentLinks: readonly TaskLinkInputPayload[] = payload.baseLinks ?? [];
        let currentWaiting: readonly TaskWaitingOnInputPayload[] = payload.baseWaitingOn ?? [];

        const resolveDep = createDependencyResolver(ctx.signal);

        if (!effectiveEtag || !hasAllBaselines) {
          const fresh = await fetchFreshTask(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
            { timezone: payload.timezone },
          );
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (fresh.kind === 'ok') {
            effectiveEtag = fresh.task.etag;
            currentTags = fresh.task.tags;
            currentLinks = fresh.task.links;
            currentWaiting = fresh.task.waitingOn;
          }
        }

        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}`,
          payload.timezone,
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const patchBody: Record<string, unknown> = {};
          if (touchesTags && payload.tags) {
            patchBody.tags = applyTagListOps(currentTags, payload.tags);
          }
          if (touchesLinks && payload.links) {
            const mergedLinks = await applyLinkListOps(resolveDep, currentLinks, payload.links);
            if (mergedLinks.kind === 'blocked') {
              return mergedLinks.outcome;
            }
            patchBody.links = mergedLinks.items;
          }
          if (touchesWaiting && payload.waitingOn) {
            const mergedWaiting = await applyWaitingOnListOps(
              resolveDep,
              currentWaiting,
              payload.waitingOn,
            );
            if (mergedWaiting.kind === 'blocked') {
              return mergedWaiting.outcome;
            }
            patchBody.waiting_on = mergedWaiting.items;
          }

          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'PATCH',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: patchBody,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok' && fresh.task.etag) {
              effectiveEtag = fresh.task.etag;
              currentTags = fresh.task.tags;
              currentLinks = fresh.task.links;
              currentWaiting = fresh.task.waitingOn;
              continue;
            }
          }

          break;
        }

        if (lastOutcome.kind === 'conflict' && effectiveLocalKey) {
          await stagingStore.upsertEntityLink({
            entityType: 'task',
            localId: effectiveLocalKey,
            serverId: resolvedServerId,
            etag: lastOutcome.currentEtag ?? null,
            etagTrusted: false,
          });
        }
        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskListOpsPayload>) as PendingActionReplayRule<unknown>,

    // 4. Markdown description update with two-version conflict snapshot in durable.db (ADR-0036)
    ({
      action: TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE,
      description:
        'Updates a Task Markdown description via PATCH /api/v1/tasks/{id} with If-Match and preserves a two-version conflict snapshot in durable.db on 412.',
      lateReplayPolicy:
        'Never silently overwrites divergent server Markdown prose. On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id}: if the server description is already identical to local text it succeeds cleanly; if baseDescription proves no concurrent description edit occurred it retries with the fresh ETag; otherwise it persists both localDescription and serverDescription in task_description_conflicts and transitions the pending change to status = conflict until the User chooses Reload latest, Overwrite, or Copy unsaved text.',
      conflictPolicy:
        '412 divergence transitions to status = conflict with a durable two-version snapshot so typed prose is never silently lost. 404/410 cleans up any conflict snapshot and routes to Sync issues (Save as new / Discard) without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskDescriptionUpdatePayload>) => {
        const payload = ctx.record.payload;
        if (!payload || typeof payload.description !== 'string') {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'tasks.task.description_update requires a string description.',
          };
        }

        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before updating its description.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        const saveConflictAndReturn = async (
          serverTask: ServerTaskSnapshot,
        ): Promise<PendingReplayOutcome> => {
          await stagingStore.saveTaskDescriptionConflict({
            taskId: resolvedServerId,
            pendingChangeId: ctx.record.id,
            baseEtag: ctx.record.ifMatch ?? null,
            serverEtag: serverTask.etag,
            localDescription: payload.description,
            serverDescription: serverTask.description,
            baseDescription: payload.baseDescription ?? null,
          });
          if (effectiveLocalKey) {
            await stagingStore.upsertEntityLink({
              entityType: 'task',
              localId: effectiveLocalKey,
              serverId: resolvedServerId,
              etag: serverTask.etag,
              etagTrusted: false,
            });
          }
          return {
            kind: 'conflict',
            statusCode: 412,
            code: TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT,
            message:
              'Task description changed on another device. Review both versions to Reload latest, Overwrite, or Copy unsaved text.',
            currentEtag: serverTask.etag,
          };
        };

        // NEVER substitute a newer `link.etag` bumped by an earlier scalar/list op:
        // only `record.ifMatch` proves no concurrent description edit happened!
        // When `record.ifMatch` is absent, ALWAYS fetch fresh server state and compare
        // `baseDescription` against the live server prose (including after Overwrite).
        let effectiveEtag: string | null = ctx.record.ifMatch?.trim() || null;

        if (!effectiveEtag) {
          const fresh = await fetchFreshTask(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
            { timezone: payload.timezone },
          );
          if (fresh.kind === 'failed') {
            if (fresh.outcome.kind === 'permanent_failed' && fresh.outcome.statusCode === 404) {
              await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
            }
            return fresh.outcome;
          }
          if (fresh.kind === 'ok') {
            if (fresh.task.description === payload.description) {
              await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
              return {
                kind: 'succeeded',
                statusCode: 200,
                data: fresh.task.raw ?? { id: resolvedServerId, description: payload.description },
                etag: fresh.task.etag,
              };
            }
            if (
              typeof payload.baseDescription !== 'string' ||
              fresh.task.description !== payload.baseDescription
            ) {
              return saveConflictAndReturn(fresh.task);
            }
            effectiveEtag = fresh.task.etag;
          }
        }

        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}`,
          payload.timezone,
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT,
          message: 'Task description changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'PATCH',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: { description: payload.description },
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (outcome.kind === 'permanent_failed' && outcome.statusCode === 404) {
            await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
            return outcome;
          }

          if (outcome.kind === 'conflict' && outcome.statusCode === 412) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              if (fresh.outcome.kind === 'permanent_failed' && fresh.outcome.statusCode === 404) {
                await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
              }
              return fresh.outcome;
            }
            if (fresh.kind === 'ok') {
              if (fresh.task.description === payload.description) {
                await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: fresh.task.raw ?? { id: resolvedServerId, description: payload.description },
                  etag: fresh.task.etag,
                };
              }
              const canRetrySameDescription =
                attempt < MAX_CONFLICT_RETRIES &&
                Boolean(fresh.task.etag) &&
                typeof payload.baseDescription === 'string' &&
                fresh.task.description === payload.baseDescription;
              if (canRetrySameDescription) {
                effectiveEtag = fresh.task.etag;
                continue;
              }
              return saveConflictAndReturn(fresh.task);
            }
          }

          break;
        }

        return lastOutcome;
      },
      onDiscardCache: async (_cache, record) => {
        await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(record.id);
      },
    } satisfies PendingActionReplayRule<TaskDescriptionUpdatePayload>) as PendingActionReplayRule<unknown>,

    // 5. Complete task (Idempotency-Key + recurring post-24h 412 no-double-advance guard)
    ({
      action: TASK_PENDING_ACTIONS.TASK_COMPLETE,
      description:
        'Checks off a Task or Subtask via POST /api/v1/tasks/{id}/complete with a UUID Idempotency-Key and If-Match.',
      lateReplayPolicy:
        'Replays the exact same UUID Idempotency-Key across retries within the 24-hour server window. On 412 Precondition Failed (including replays past the 24-hour key window), re-reads GET /api/v1/tasks/{id} and verifies due_date / scheduled_due_date, completed_at, completion_count, and last_completed_at so a recurring Task occurrence that was already completed NEVER advances twice. If the server ETag changed for an unrelated reason (e.g. title edit) while the same occurrence is still open, retries POST /complete with the fresh ETag and the same Idempotency-Key.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) without blocking unrelated Tasks. Recurring completions past 24 hours with no occurrence baseline fail closed into status = conflict rather than risking a double-advance.',
      execute: async (ctx: PendingReplayContext<TaskCompletePayload>) => {
        const payload = ctx.record.payload ?? {};
        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before completing.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        // NEVER post blind without If-Match: the server treats If-Match as optional
        // on POST /complete, so posting without an ETag past 24h (or on retry) would
        // advance a recurring Task twice without ever triggering 412!
        let effectiveEtag: string | null = ctx.record.ifMatch?.trim() || null;
        if (!effectiveEtag) {
          const fresh = await fetchFreshTask(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
            { timezone: payload.timezone },
          );
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (fresh.kind === 'ok') {
            if (payload.forceCompleteConfirmed === true) {
              if (fresh.task.completedAt !== null) {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: {
                    ...(fresh.task.raw ?? { id: resolvedServerId }),
                    alreadyCompleted: true,
                  },
                  etag: fresh.task.etag,
                };
              }
            } else {
              const preflightVerdict = evaluateCompletionOn412(
                fresh.task,
                payload,
                ctx.record.createdAt,
                ctx.nowMs(),
                { attemptCount: ctx.record.attemptCount },
              );
              if (preflightVerdict === 'already_completed') {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: {
                    ...(fresh.task.raw ?? { id: resolvedServerId }),
                    alreadyCompleted: true,
                  },
                  etag: fresh.task.etag,
                };
              }
              if (preflightVerdict === 'ambiguous_past_window') {
                return {
                  kind: 'conflict',
                  statusCode: 412,
                  code: TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS,
                  message:
                    'Recurring task could not be verified as uncompleted without a matching ETag or history baseline; confirm completion explicitly so it does not advance twice.',
                  currentEtag: fresh.task.etag,
                };
              }
            }
            effectiveEtag = fresh.task.etag;
          }
        }
        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}/complete`,
          payload.timezone,
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (outcome.kind === 'conflict' && outcome.statusCode === 412) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok') {
              if (payload.forceCompleteConfirmed === true) {
                if (fresh.task.completedAt !== null) {
                  return {
                    kind: 'succeeded',
                    statusCode: 200,
                    data: {
                      ...(fresh.task.raw ?? { id: resolvedServerId }),
                      alreadyCompleted: true,
                    },
                    etag: fresh.task.etag,
                  };
                }
              } else {
                const verdict = evaluateCompletionOn412(
                  fresh.task,
                  payload,
                  ctx.record.createdAt,
                  ctx.nowMs(),
                  { attemptCount: ctx.record.attemptCount + attempt },
                );
                if (verdict === 'already_completed') {
                  return {
                    kind: 'succeeded',
                    statusCode: 200,
                    data: {
                      ...(fresh.task.raw ?? { id: resolvedServerId }),
                      alreadyCompleted: true,
                    },
                    etag: fresh.task.etag,
                  };
                }
                if (verdict === 'ambiguous_past_window') {
                  return {
                    kind: 'conflict',
                    statusCode: 412,
                    code: TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS,
                    message:
                      'Recurring task changed and could not be verified as uncompleted; review before retrying so it does not advance twice.',
                    currentEtag: fresh.task.etag,
                  };
                }
              }
              if (attempt < MAX_CONFLICT_RETRIES && fresh.task.etag) {
                effectiveEtag = fresh.task.etag;
                continue;
              }
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskCompletePayload>) as PendingActionReplayRule<unknown>,

    // 6. Uncomplete task (Idempotency-Key + 412 already-open check)
    ({
      action: TASK_PENDING_ACTIONS.TASK_UNCOMPLETE,
      description:
        'Unchecks a completed Task or Subtask via POST /api/v1/tasks/{id}/uncomplete with a UUID Idempotency-Key and If-Match.',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key on retry. On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id}: if the Task is already open (or a recurring completion was already reverted), reconciles cleanly as succeeded without double-reverting history; otherwise retries with the fresh ETag and the same Idempotency-Key.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskUncompletePayload>) => {
        const payload = ctx.record.payload ?? {};
        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before uncompleting.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}/uncomplete`,
          payload.timezone,
        );

        const resolveDep = createDependencyResolver(ctx.signal);
        let restoreIds: string[] | undefined;
        if (Array.isArray(payload.restoreSubtaskIds) && payload.restoreSubtaskIds.length > 0) {
          restoreIds = [];
          for (const rawSubId of payload.restoreSubtaskIds) {
            const trimmed = rawSubId.trim();
            if (!trimmed) {
              continue;
            }
            const res = await resolveDep('task', trimmed);
            if (res.kind === 'blocked') {
              return res.outcome;
            }
            restoreIds.push(res.id);
          }
        }
        const jsonBody =
          restoreIds && restoreIds.length > 0 ? { restore_subtask_ids: restoreIds } : undefined;

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            ...(jsonBody ? { jsonBody } : {}),
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (outcome.kind === 'conflict' && outcome.statusCode === 412) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok') {
              const alreadyOpen = fresh.task.completedAt === null;
              const alreadyRevertedHistory =
                payload.expectedCompletionCount !== undefined &&
                fresh.task.completionCount < payload.expectedCompletionCount;
              if (alreadyOpen || alreadyRevertedHistory) {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: {
                    ...(fresh.task.raw ?? { id: resolvedServerId }),
                    alreadyUncompleted: true,
                  },
                  etag: fresh.task.etag,
                };
              }
              if (attempt < MAX_CONFLICT_RETRIES && fresh.task.etag) {
                effectiveEtag = fresh.task.etag;
                continue;
              }
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskUncompletePayload>) as PendingActionReplayRule<unknown>,

    // 7. Move / reorder / reparent task (POST /api/v1/tasks/{id}/move, Idempotency-Key + 412 retry)
    ({
      action: TASK_PENDING_ACTIONS.TASK_MOVE,
      description:
        'Moves a Task between Stages (columns), reorders it, or changes its Subtask parent via POST /api/v1/tasks/{id}/move with a UUID Idempotency-Key and If-Match.',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key on retry and resolves any offline-created local sibling/parent task IDs via durable.db. On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id} (applying the recurring completion guard when moving a recurring Task into Done) and retries with the fresh ETag.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskMovePayload>) => {
        const payload = ctx.record.payload ?? {};
        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before moving.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        const resolveDep = createDependencyResolver(ctx.signal);
        const moveBody: Record<string, unknown> = {};
        if (payload.columnId !== undefined && payload.columnId.trim().length > 0) {
          moveBody.column_id = payload.columnId.trim();
        }
        if (payload.beforeId !== undefined && payload.beforeId.trim().length > 0) {
          const res = await resolveDep('task', payload.beforeId.trim());
          if (res.kind === 'blocked') {
            return res.outcome;
          }
          moveBody.before_id = res.id;
        }
        if (payload.afterId !== undefined && payload.afterId.trim().length > 0) {
          const res = await resolveDep('task', payload.afterId.trim());
          if (res.kind === 'blocked') {
            return res.outcome;
          }
          moveBody.after_id = res.id;
        }
        if (payload.parentId !== undefined) {
          if (payload.parentId === '') {
            moveBody.parent_id = '';
          } else {
            const res = await resolveDep('task', payload.parentId.trim());
            if (res.kind === 'blocked') {
              return res.outcome;
            }
            moveBody.parent_id = res.id;
          }
        }

        const isDoneMove = payload.movesIntoDone === true;
        let effectiveEtag: string | null = isDoneMove
          ? ctx.record.ifMatch?.trim() || null
          : ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;

        // Moving into Done completes recurring tasks too: NEVER post blind without
        // If-Match — fetch fresh state and run the occurrence guard first!
        if (isDoneMove && !effectiveEtag) {
          const fresh = await fetchFreshTask(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
            { timezone: payload.timezone },
          );
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (fresh.kind === 'ok') {
            if (payload.forceCompleteConfirmed === true) {
              if (fresh.task.completedAt !== null) {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: {
                    ...(fresh.task.raw ?? { id: resolvedServerId }),
                    alreadyCompleted: true,
                  },
                  etag: fresh.task.etag,
                };
              }
            } else {
              const preflightVerdict = evaluateCompletionOn412(
                fresh.task,
                payload,
                ctx.record.createdAt,
                ctx.nowMs(),
                { attemptCount: ctx.record.attemptCount },
              );
              if (preflightVerdict === 'already_completed') {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: {
                    ...(fresh.task.raw ?? { id: resolvedServerId }),
                    alreadyCompleted: true,
                  },
                  etag: fresh.task.etag,
                };
              }
              if (preflightVerdict === 'ambiguous_past_window') {
                return {
                  kind: 'conflict',
                  statusCode: 412,
                  code: TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS,
                  message:
                    'Recurring task move into Done could not be verified without a matching ETag or history baseline; confirm completion explicitly so it does not advance twice.',
                  currentEtag: fresh.task.etag,
                };
              }
            }
            effectiveEtag = fresh.task.etag;
          }
        }

        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}/move`,
          payload.timezone,
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: moveBody,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (outcome.kind === 'conflict' && outcome.statusCode === 412) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok') {
              if (isDoneMove) {
                if (payload.forceCompleteConfirmed === true) {
                  if (fresh.task.completedAt !== null) {
                    return {
                      kind: 'succeeded',
                      statusCode: 200,
                      data: {
                        ...(fresh.task.raw ?? { id: resolvedServerId }),
                        alreadyCompleted: true,
                      },
                      etag: fresh.task.etag,
                    };
                  }
                } else {
                  const verdict = evaluateCompletionOn412(
                    fresh.task,
                    payload,
                    ctx.record.createdAt,
                    ctx.nowMs(),
                    { attemptCount: ctx.record.attemptCount + attempt },
                  );
                  if (verdict === 'already_completed') {
                    return {
                      kind: 'succeeded',
                      statusCode: 200,
                      data: {
                        ...(fresh.task.raw ?? { id: resolvedServerId }),
                        alreadyCompleted: true,
                      },
                      etag: fresh.task.etag,
                    };
                  }
                  if (verdict === 'ambiguous_past_window') {
                    return {
                      kind: 'conflict',
                      statusCode: 412,
                      code: TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS,
                      message:
                        'Recurring task changed after moving to Done offline; review before retrying so it does not advance twice.',
                      currentEtag: fresh.task.etag,
                    };
                  }
                }
              }
              if (attempt < MAX_CONFLICT_RETRIES && fresh.task.etag) {
                effectiveEtag = fresh.task.etag;
                continue;
              }
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskMovePayload>) as PendingActionReplayRule<unknown>,

    // 8. Snooze task (POST /api/v1/tasks/{id}/snooze, Idempotency-Key + 412 retry)
    ({
      action: TASK_PENDING_ACTIONS.TASK_SNOOZE,
      description:
        'Snoozes a Task to a target due_date (and optional due_time) via POST /api/v1/tasks/{id}/snooze with a UUID Idempotency-Key and If-Match.',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key on retry. On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id} to obtain the fresh ETag and retries POST /snooze while preserving scheduled_due_date and recurrence.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskSnoozePayload>) => {
        const payload = ctx.record.payload;
        const dueDate = payload?.dueDate?.trim();
        if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.INVALID_SNOOZE_DUE_DATE,
            message: 'tasks.task.snooze requires dueDate in YYYY-MM-DD format.',
          };
        }

        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before snoozing.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        const pathWithQuery = appendTimezoneQuery(
          `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}/snooze`,
          payload.timezone,
        );
        const snoozeBody: Record<string, unknown> = {
          due_date: dueDate,
          ...(payload.dueTime !== undefined ? { due_time: payload.dueTime } : {}),
        };

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: snoozeBody,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { timezone: payload.timezone },
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok' && fresh.task.etag) {
              effectiveEtag = fresh.task.etag;
              continue;
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskSnoozePayload>) as PendingActionReplayRule<unknown>,

    // 9. Archive task (POST /api/v1/tasks/{id}/archive, Idempotency-Key + 412 idempotent check)
    ({
      action: TASK_PENDING_ACTIONS.TASK_ARCHIVE,
      description:
        'Archives a Task via POST /api/v1/tasks/{id}/archive with a UUID Idempotency-Key and If-Match.',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key on retry. On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id}: if archived_at is already set it reconciles cleanly as succeeded, otherwise retries with the fresh ETag.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskArchivePayload>) => {
        const payload = ctx.record.payload ?? {};
        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before archiving.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        const archivePath = `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}/archive`;

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(archivePath, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (outcome.kind === 'conflict' && outcome.statusCode === 412) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok') {
              if (fresh.task.archivedAt !== null) {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: { ...(fresh.task.raw ?? { id: resolvedServerId }), alreadyArchived: true },
                  etag: fresh.task.etag,
                };
              }
              if (attempt < MAX_CONFLICT_RETRIES && fresh.task.etag) {
                effectiveEtag = fresh.task.etag;
                continue;
              }
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskArchivePayload>) as PendingActionReplayRule<unknown>,

    // 10. Unarchive task (POST /api/v1/tasks/{id}/unarchive, Idempotency-Key + 412 idempotent check)
    ({
      action: TASK_PENDING_ACTIONS.TASK_UNARCHIVE,
      description:
        'Returns an archived Task to the Board via POST /api/v1/tasks/{id}/unarchive with a UUID Idempotency-Key and If-Match.',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key on retry. On 412 Precondition Failed, re-reads GET /api/v1/tasks/{id}: if archived_at is already cleared it reconciles cleanly as succeeded, otherwise retries with the fresh ETag.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskUnarchivePayload>) => {
        const payload = ctx.record.payload ?? {};
        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'Task has no server ID yet; create the task before unarchiving.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        const unarchivePath = `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}/unarchive`;

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(unarchivePath, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const saved = extractTaskSnapshot(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'task',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: saved.etag,
                etagTrusted: Boolean(saved.etag),
              });
            }
            return outcome;
          }

          if (outcome.kind === 'conflict' && outcome.statusCode === 412) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok') {
              if (fresh.task.archivedAt === null) {
                return {
                  kind: 'succeeded',
                  statusCode: 200,
                  data: {
                    ...(fresh.task.raw ?? { id: resolvedServerId }),
                    alreadyUnarchived: true,
                  },
                  etag: fresh.task.etag,
                };
              }
              if (attempt < MAX_CONFLICT_RETRIES && fresh.task.etag) {
                effectiveEtag = fresh.task.etag;
                continue;
              }
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskUnarchivePayload>) as PendingActionReplayRule<unknown>,

    // 11. Delete task (DELETE /api/v1/tasks/{id}, 404/410 treated as clean success)
    ({
      action: TASK_PENDING_ACTIONS.TASK_DELETE,
      description:
        'Soft-deletes a Task (moving it to Trash) via DELETE /api/v1/tasks/{id} with If-Match.',
      lateReplayPolicy:
        'Treats HTTP 404 and 410 (already deleted on another device) as clean success rather than a Sync issue, and removes any persisted entity link and task_description_conflicts rows. On 412, re-reads GET /api/v1/tasks/{id} (treating 404/410 as clean success) and retries DELETE with the fresh ETag.',
      conflictPolicy:
        '404/410 reconcile quietly as succeeded without blocking unrelated Tasks.',
      execute: async (ctx: PendingReplayContext<TaskDeletePayload>) => {
        const payload = ctx.record.payload ?? {};
        const localTaskId = payload.localTaskId?.trim() || null;
        const linkByLocal = localTaskId
          ? await stagingStore.getEntityLink('task', localTaskId)
          : null;
        const resolvedServerId = payload.serverTaskId?.trim() || linkByLocal?.serverId || null;

        const cleanupAfterDelete = async (
          effectiveLocalKey: string | null,
          serverId: string | null,
        ) => {
          if (effectiveLocalKey) {
            await stagingStore.deleteEntityLink('task', effectiveLocalKey);
            await stagingStore.deleteTaskDescriptionConflict(effectiveLocalKey);
          }
          if (serverId) {
            await stagingStore.deleteTaskDescriptionConflict(serverId);
          }
          await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(ctx.record.id);
        };

        if (!resolvedServerId) {
          if (localTaskId) {
            await cleanupAfterDelete(localTaskId, null);
            return {
              kind: 'succeeded',
              statusCode: 204,
              data: { alreadyDeleted: true },
            };
          }
          return {
            kind: 'permanent_failed',
            code: TASK_QUEUE_ERROR_CODES.TASK_NOT_CREATED,
            message: 'tasks.task.delete requires a serverTaskId or localTaskId.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getEntityLinkByServerId('task', resolvedServerId));
        const effectiveLocalKey = localTaskId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        const deletePath = `/api/v1/tasks/${encodeURIComponent(resolvedServerId)}`;

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'version_conflict',
          message: 'Task changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const response = await ctx.sendRequest(deletePath, {
            method: 'DELETE',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
          });
          if (response.status === 404 || response.status === 410) {
            await cleanupAfterDelete(effectiveLocalKey, resolvedServerId);
            return {
              kind: 'succeeded',
              statusCode: response.status,
              data: { alreadyDeleted: true },
            };
          }

          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            await cleanupAfterDelete(effectiveLocalKey, resolvedServerId);
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshTask(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { treatNotFoundAsDeleted: true },
            );
            if (fresh.kind === 'already_deleted') {
              await cleanupAfterDelete(effectiveLocalKey, resolvedServerId);
              return {
                kind: 'succeeded',
                statusCode: fresh.statusCode,
                data: { alreadyDeleted: true },
              };
            }
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.task.etag) {
              effectiveEtag = fresh.task.etag;
              continue;
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<TaskDeletePayload>) as PendingActionReplayRule<unknown>,
  ];

  const unregisters = rules.map((rule) => registry.register(rule));
  return () => {
    for (const unregister of unregisters) {
      unregister();
    }
  };
}

interface ResolvedTaskQueueTarget {
  readonly canonicalKeyId: string;
  readonly itemKey: string;
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly link: PendingWave2EntityLink | null;
}

/**
 * Resolves the canonical per-task FIFO lane so mutations keyed by `serverTaskId`
 * after an offline create serialize on the exact same `task:${link.localId}`
 * lane as pre-create edits.
 */
async function resolveCanonicalTaskQueueTarget(
  stagingStore: DurableWave2StagingStore,
  ids: { readonly localTaskId?: string; readonly serverTaskId?: string },
): Promise<ResolvedTaskQueueTarget> {
  const rawLocalId = ids.localTaskId?.trim() || undefined;
  const rawServerId = ids.serverTaskId?.trim() || undefined;
  if (!rawLocalId && !rawServerId) {
    throw new Error('Task operation requires either localTaskId or serverTaskId.');
  }

  let link: PendingWave2EntityLink | null = null;
  if (rawLocalId) {
    link = await stagingStore.getEntityLink('task', rawLocalId);
  }
  if (!link && rawServerId) {
    link = await stagingStore.getEntityLinkByServerId('task', rawServerId);
  }

  const canonicalLocalId = rawLocalId ?? link?.localId;
  const canonicalServerId = rawServerId ?? link?.serverId ?? undefined;
  const canonicalKeyId = canonicalLocalId ?? canonicalServerId!;
  return {
    canonicalKeyId,
    itemKey: `task:${canonicalKeyId}`,
    ...(canonicalLocalId ? { localTaskId: canonicalLocalId } : {}),
    ...(canonicalServerId ? { serverTaskId: canonicalServerId } : {}),
    link,
  };
}

export interface EnqueueTaskCreateInput {
  /** Optional explicit durable row ID (used by idempotent Share hand-off ingestion). */
  readonly id?: string;
  readonly localTaskId?: string;
  readonly localParentTaskId?: string;
  readonly idempotencyKey?: string;
  readonly task: TaskCreateFieldsPayload;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export interface EnqueueTaskCreateResult {
  readonly localTaskId: string;
  readonly itemKey: string;
  readonly idempotencyKey: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueTaskCreate(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskCreateInput,
): Promise<EnqueueTaskCreateResult> {
  const title = input.task?.title?.trim();
  if (!title) {
    throw new Error('enqueueTaskCreate requires a non-empty task.title.');
  }
  const localTaskId = input.localTaskId?.trim() || `${LOCAL_TASK_ID_PREFIX}${newIdempotencyKey()}`;
  const idempotencyKey = input.idempotencyKey?.trim() || newIdempotencyKey();
  const itemKey = `task:${localTaskId}`;

  await stagingStore.upsertEntityLink({
    entityType: 'task',
    localId: localTaskId,
    createIdempotencyKey: idempotencyKey,
  });

  const record = await engine.enqueue<TaskCreatePayload>({
    ...(input.id?.trim() ? { id: input.id.trim() } : {}),
    itemKey,
    entityType: 'task',
    entityId: localTaskId,
    action: TASK_PENDING_ACTIONS.TASK_CREATE,
    idempotencyKey,
    payload: {
      localTaskId,
      ...(input.localParentTaskId?.trim()
        ? { localParentTaskId: input.localParentTaskId.trim() }
        : {}),
      task: { ...input.task, title },
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? `Create "${title}"`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });

  return {
    localTaskId,
    itemKey,
    idempotencyKey,
    record,
  };
}

export interface EnqueueTaskScalarPatchInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly patch: TaskScalarPatchFieldsPayload;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskScalarPatch(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskScalarPatchInput,
): Promise<PendingChangeRecord> {
  const checked = validateAndSanitizeScalarPatch(input.patch);
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskScalarPatchPayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_PATCH,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      patch: checked.value as TaskScalarPatchFieldsPayload,
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Update task',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskListOpsInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly tags?: TaskTagListOps;
  readonly links?: TaskLinkListOps;
  readonly waitingOn?: TaskWaitingOnListOps;
  readonly baseTags?: readonly string[];
  readonly baseLinks?: readonly TaskLinkInputPayload[];
  readonly baseWaitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskListOps(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskListOpsInput,
): Promise<PendingChangeRecord> {
  if (!hasAnyListOps(input)) {
    throw new Error(
      'enqueueTaskListOps requires at least one add or remove operation for tags, links, or waitingOn.',
    );
  }
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskListOpsPayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_LIST_OPS,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      ...(input.tags ? { tags: input.tags } : {}),
      ...(input.links ? { links: input.links } : {}),
      ...(input.waitingOn ? { waitingOn: input.waitingOn } : {}),
      ...(input.baseTags !== undefined ? { baseTags: [...input.baseTags] } : {}),
      ...(input.baseLinks !== undefined ? { baseLinks: [...input.baseLinks] } : {}),
      ...(input.baseWaitingOn !== undefined ? { baseWaitingOn: [...input.baseWaitingOn] } : {}),
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Update task lists',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueAddToTaskLinkInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly link: TaskLinkInputPayload;
  readonly baseLinks?: readonly TaskLinkInputPayload[];
  /** Optional Waiting On blocker (e.g. Contact `@Name` when adding from Contacts). */
  readonly waitingOnAdd?: TaskWaitingOnInputPayload;
  readonly baseWaitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

/**
 * Queues an offline "Add to Tasks → Add to a task…" cross-App link operation
 * using op-based list replay so concurrent link/blocker edits on another device
 * are always preserved across `412`.
 */
export async function enqueueAddToTaskLink(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueAddToTaskLinkInput,
): Promise<PendingChangeRecord> {
  const normLink = normalizeLinkInput(input.link);
  if (!normLink) {
    throw new Error('enqueueAddToTaskLink requires a valid link with kind and target_id.');
  }
  return enqueueTaskListOps(engine, stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
    ifMatch: input.ifMatch,
    links: { add: [normLink] },
    ...(input.baseLinks !== undefined ? { baseLinks: input.baseLinks } : {}),
    ...(input.waitingOnAdd ? { waitingOn: { add: [input.waitingOnAdd] } } : {}),
    ...(input.baseWaitingOn !== undefined ? { baseWaitingOn: input.baseWaitingOn } : {}),
    timezone: input.timezone,
    displayLabel: input.displayLabel ?? `Link ${normLink.kind} to task`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskDescriptionUpdateInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly description: string;
  /** Optional pre-edit baseline description; omitted fails closed on any 412. */
  readonly baseDescription?: string | null;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskDescriptionUpdate(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskDescriptionUpdateInput,
): Promise<PendingChangeRecord> {
  if (
    'forceOverwrite' in input &&
    (input as { readonly forceOverwrite?: unknown }).forceOverwrite === true
  ) {
    throw new Error(
      'forceOverwrite cannot be set at enqueue time; call resolveTaskDescriptionConflictOverwrite after reviewing the conflict.',
    );
  }
  if (typeof input.description !== 'string') {
    throw new Error('enqueueTaskDescriptionUpdate requires a string description.');
  }
  const hasIfMatch = Boolean(input.ifMatch?.trim());
  const hasBaseDescription = typeof input.baseDescription === 'string';
  if (!hasIfMatch && !hasBaseDescription) {
    throw new Error(
      'enqueueTaskDescriptionUpdate requires either ifMatch or baseDescription so concurrent prose edits can never be silently overwritten (ADR-0036).',
    );
  }
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskDescriptionUpdatePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      description: input.description,
      ...(input.baseDescription !== undefined ? { baseDescription: input.baseDescription } : {}),
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Update task description',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface ReloadLatestTaskDescriptionResult {
  readonly taskId: string;
  readonly pendingChangeId: string;
  readonly serverDescription: string;
  readonly serverEtag: string | null;
  readonly discardedLocalDescription: string;
}

/**
 * Resolves a Task Markdown `description` `412` conflict via **Reload latest**
 * (ADR-0036): discards the conflicting pending change, deletes the persisted
 * `task_description_conflicts` row, and returns the conflict snapshot's captured
 * `serverDescription`/`serverEtag`. Callers should also invalidate/refetch the
 * Task query so the UI reflects any newer server edits made after detection.
 */
export async function resolveTaskDescriptionConflictReloadLatest(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  pendingChangeId: string,
): Promise<ReloadLatestTaskDescriptionResult> {
  const snapshot =
    await stagingStore.getTaskDescriptionConflictByPendingChangeId(pendingChangeId);
  if (!snapshot) {
    throw new Error(
      `No persisted Task description conflict found for pending change "${pendingChangeId}".`,
    );
  }
  await engine.discardItem(pendingChangeId);
  await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(pendingChangeId);
  return {
    taskId: snapshot.taskId,
    pendingChangeId: snapshot.pendingChangeId,
    serverDescription: snapshot.serverDescription,
    serverEtag: snapshot.serverEtag,
    discardedLocalDescription: snapshot.localDescription,
  };
}

export interface OverwriteTaskDescriptionConflictOptions {
  /** Optional merged/edited prose overriding the conflicted localDescription. */
  readonly description?: string;
  /** Optional newer non-empty ETag overriding the snapshot's serverEtag. */
  readonly serverEtag?: string;
}

/**
 * Resolves a Task Markdown `description` `412` conflict via **Overwrite**
 * (ADR-0036): removes the old `task_description_conflicts` row BEFORE retrying
 * (so a fast subsequent `412` never has its newly persisted snapshot deleted)
 * and retries the pending change anchored to the reviewed `serverEtag` and
 * `serverDescription` so any unreviewed third edit raises a fresh conflict.
 */
export async function resolveTaskDescriptionConflictOverwrite(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  pendingChangeId: string,
  options?: OverwriteTaskDescriptionConflictOptions,
): Promise<PendingChangeRecord | null> {
  const snapshot =
    await stagingStore.getTaskDescriptionConflictByPendingChangeId(pendingChangeId);
  if (!snapshot) {
    throw new Error(
      `No persisted Task description conflict found for pending change "${pendingChangeId}".`,
    );
  }
  let existing = engine.getSnapshot().items.find((row) => row.id === pendingChangeId);
  if (!existing) {
    const refreshed = await engine.refreshSnapshot();
    existing = refreshed.items.find((row) => row.id === pendingChangeId);
  }
  if (!existing) {
    throw new Error(`Pending change "${pendingChangeId}" not found.`);
  }
  if (existing.action !== TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE) {
    throw new Error(
      `Pending change "${pendingChangeId}" has action "${existing.action}", expected "${TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE}".`,
    );
  }

  const rawPayload = existing.payload as Record<string, unknown>;
  const nextDescription = options?.description ?? snapshot.localDescription;
  const rawTargetEtag =
    options?.serverEtag !== undefined ? options.serverEtag : snapshot.serverEtag;
  const targetEtag = typeof rawTargetEtag === 'string' ? rawTargetEtag.trim() : '';
  if (!targetEtag) {
    throw new Error(
      'resolveTaskDescriptionConflictOverwrite requires a non-empty serverEtag matching the reviewed server version.',
    );
  }

  // Delete the old conflict row BEFORE calling retryItem so a fast concurrent
  // drain that immediately hits a new 412 (e.g. v3) never has its fresh snapshot
  // clobbered by a trailing delete.
  await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(pendingChangeId);

  return engine.retryItem(pendingChangeId, {
    ifMatch: targetEtag,
    payload: {
      ...rawPayload,
      description: nextDescription,
      // Anchor baseDescription to the server version the User just reviewed so
      // a subsequent scalar-only edit still succeeds, while an unreviewed third
      // description rewrite triggers a fresh conflict instead of silent loss.
      baseDescription: snapshot.serverDescription,
      forceOverwrite: true,
    },
  });
}

export interface CopyTaskDescriptionConflictResult {
  readonly text: string;
  readonly snapshot: TaskDescriptionConflictSnapshot;
}

/**
 * Exposes the **Copy unsaved text** resolution helper (ADR-0036): reads the
 * preserved `localDescription` from `task_description_conflicts` (by
 * `pendingChangeId` or `taskId`) and optionally copies it via `copyToClipboard`
 * WITHOUT discarding or modifying the conflict snapshot.
 */
export async function copyTaskDescriptionConflictText(
  stagingStore: DurableWave2StagingStore,
  pendingChangeIdOrTaskId: string,
  copyToClipboard?: (text: string) => void | Promise<void>,
): Promise<CopyTaskDescriptionConflictResult> {
  const snapshot =
    (await stagingStore.getTaskDescriptionConflictByPendingChangeId(pendingChangeIdOrTaskId)) ??
    (await stagingStore.getTaskDescriptionConflict(pendingChangeIdOrTaskId));
  if (!snapshot) {
    throw new Error(
      `No persisted Task description conflict found for "${pendingChangeIdOrTaskId}".`,
    );
  }
  if (copyToClipboard) {
    await copyToClipboard(snapshot.localDescription);
  }
  return {
    text: snapshot.localDescription,
    snapshot,
  };
}

export interface EnqueueTaskCompleteInput extends TaskRecurringOccurrenceBaseline {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly idempotencyKey?: string;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskComplete(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskCompleteInput,
): Promise<PendingChangeRecord> {
  if (
    'forceCompleteConfirmed' in input &&
    (input as { readonly forceCompleteConfirmed?: unknown }).forceCompleteConfirmed === true
  ) {
    throw new Error(
      'forceCompleteConfirmed cannot be set at enqueue time; call resolveTaskRecurringCompletionForceComplete after reviewing the conflict.',
    );
  }
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskCompletePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_COMPLETE,
    idempotencyKey: input.idempotencyKey,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      ...(input.isRecurring !== undefined ? { isRecurring: input.isRecurring } : {}),
      ...(input.expectedDueDate !== undefined ? { expectedDueDate: input.expectedDueDate } : {}),
      ...(input.expectedScheduledDueDate !== undefined
        ? { expectedScheduledDueDate: input.expectedScheduledDueDate }
        : {}),
      ...(input.expectedCompletionCount !== undefined
        ? { expectedCompletionCount: input.expectedCompletionCount }
        : {}),
      ...(input.expectedLastCompletedAt !== undefined
        ? { expectedLastCompletedAt: input.expectedLastCompletedAt }
        : {}),
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Complete task',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskUncompleteInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly idempotencyKey?: string;
  readonly restoreSubtaskIds?: readonly string[];
  readonly expectedCompletionCount?: number;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskUncomplete(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskUncompleteInput,
): Promise<PendingChangeRecord> {
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskUncompletePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_UNCOMPLETE,
    idempotencyKey: input.idempotencyKey,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      ...(input.restoreSubtaskIds ? { restoreSubtaskIds: [...input.restoreSubtaskIds] } : {}),
      ...(input.expectedCompletionCount !== undefined
        ? { expectedCompletionCount: input.expectedCompletionCount }
        : {}),
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Reopen task',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskMoveInput extends TaskRecurringOccurrenceBaseline {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly idempotencyKey?: string;
  readonly columnId?: string;
  readonly beforeId?: string;
  readonly afterId?: string;
  readonly parentId?: string;
  readonly movesIntoDone?: boolean;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskMove(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskMoveInput,
): Promise<PendingChangeRecord> {
  if (
    'forceCompleteConfirmed' in input &&
    (input as { readonly forceCompleteConfirmed?: unknown }).forceCompleteConfirmed === true
  ) {
    throw new Error(
      'forceCompleteConfirmed cannot be set at enqueue time; call resolveTaskRecurringCompletionForceComplete after reviewing the conflict.',
    );
  }
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskMovePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_MOVE,
    idempotencyKey: input.idempotencyKey,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      ...(input.columnId !== undefined ? { columnId: input.columnId } : {}),
      ...(input.beforeId !== undefined ? { beforeId: input.beforeId } : {}),
      ...(input.afterId !== undefined ? { afterId: input.afterId } : {}),
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.movesIntoDone !== undefined ? { movesIntoDone: input.movesIntoDone } : {}),
      ...(input.isRecurring !== undefined ? { isRecurring: input.isRecurring } : {}),
      ...(input.expectedDueDate !== undefined ? { expectedDueDate: input.expectedDueDate } : {}),
      ...(input.expectedScheduledDueDate !== undefined
        ? { expectedScheduledDueDate: input.expectedScheduledDueDate }
        : {}),
      ...(input.expectedCompletionCount !== undefined
        ? { expectedCompletionCount: input.expectedCompletionCount }
        : {}),
      ...(input.expectedLastCompletedAt !== undefined
        ? { expectedLastCompletedAt: input.expectedLastCompletedAt }
        : {}),
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Move task',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskSnoozeInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly idempotencyKey?: string;
  readonly dueDate: string;
  readonly dueTime?: string;
  readonly timezone?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskSnooze(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskSnoozeInput,
): Promise<PendingChangeRecord> {
  const dueDate = input.dueDate?.trim();
  if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    throw new Error('enqueueTaskSnooze requires dueDate in YYYY-MM-DD format.');
  }
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskSnoozePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_SNOOZE,
    idempotencyKey: input.idempotencyKey,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
      dueDate,
      ...(input.dueTime !== undefined ? { dueTime: input.dueTime } : {}),
      ...(input.timezone?.trim() ? { timezone: input.timezone.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? `Snooze task to ${dueDate}`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskArchiveInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly idempotencyKey?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskArchive(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskArchiveInput,
): Promise<PendingChangeRecord> {
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskArchivePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_ARCHIVE,
    idempotencyKey: input.idempotencyKey,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
    },
    displayLabel: input.displayLabel ?? 'Archive task',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskUnarchiveInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly idempotencyKey?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueTaskUnarchive(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskUnarchiveInput,
): Promise<PendingChangeRecord> {
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  return engine.enqueue<TaskUnarchivePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_UNARCHIVE,
    idempotencyKey: input.idempotencyKey,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
    },
    displayLabel: input.displayLabel ?? 'Unarchive task',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueTaskDeleteInput {
  readonly localTaskId?: string;
  readonly serverTaskId?: string;
  readonly ifMatch?: string | null;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

/**
 * Enqueues a Task soft-delete (`DELETE /api/v1/tasks/{id}`).
 *
 * If the target is an offline-created Task whose `POST` was never dispatched
 * (`createDispatched === false` and `serverId === null`), immediately cancels
 * and discards its queued local create + edits, cleans up any persisted
 * `task_description_conflicts` rows, and deletes its staging link locally —
 * returning `null` without hitting the network.
 */
export async function enqueueTaskDelete(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueTaskDeleteInput,
): Promise<PendingChangeRecord | null> {
  const target = await resolveCanonicalTaskQueueTarget(stagingStore, {
    localTaskId: input.localTaskId,
    serverTaskId: input.serverTaskId,
  });

  if (target.link && !target.link.serverId && !target.link.createDispatched) {
    const snap = await engine.refreshSnapshot();
    const localItems = snap.items.filter((row) => row.itemKey === target.itemKey);
    const hasInFlight = localItems.some((row) => row.status === 'in_flight');
    const freshLink = await stagingStore.getEntityLink('task', target.link.localId);

    // Never take the local pre-dispatch shortcut while the create row is in_flight
    // (or once createDispatched/serverId flipped) — queue a real server delete instead.
    if (freshLink && !freshLink.serverId && !freshLink.createDispatched && !hasInFlight) {
      for (const item of localItems) {
        await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(item.id);
        await engine.discardItem(item.id);
      }
      // Re-verify after discarding in case a concurrent worker dispatched right before abort.
      const postDiscardLink = await stagingStore.getEntityLink('task', target.link.localId);
      if (!postDiscardLink || (!postDiscardLink.serverId && !postDiscardLink.createDispatched)) {
        await stagingStore.deleteTaskDescriptionConflict(target.link.localId);
        await stagingStore.deleteEntityLink('task', target.link.localId);
        return null;
      }
      // Concurrent dispatch occurred: fall through to enqueue a real server DELETE!
      return engine.enqueue<TaskDeletePayload>({
        itemKey: target.itemKey,
        entityType: 'task',
        entityId: target.canonicalKeyId,
        action: TASK_PENDING_ACTIONS.TASK_DELETE,
        ifMatch: input.ifMatch ?? null,
        payload: {
          localTaskId: postDiscardLink.localId,
          ...(postDiscardLink.serverId ? { serverTaskId: postDiscardLink.serverId } : {}),
        },
        displayLabel: input.displayLabel ?? 'Move task to Trash',
        onAfterDurableCommit: input.onAfterDurableCommit,
      });
    }
  }

  return engine.enqueue<TaskDeletePayload>({
    itemKey: target.itemKey,
    entityType: 'task',
    entityId: target.canonicalKeyId,
    action: TASK_PENDING_ACTIONS.TASK_DELETE,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localTaskId ? { localTaskId: target.localTaskId } : {}),
      ...(target.serverTaskId ? { serverTaskId: target.serverTaskId } : {}),
    },
    displayLabel: input.displayLabel ?? 'Move task to Trash',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export function isTaskSyncIssueNotFound(record: PendingChangeRecord): boolean {
  if (record.status !== 'failed') {
    return false;
  }
  const code = record.lastErrorCode?.trim().toLowerCase() ?? '';
  return code === 'not_found' || code === 'http_404' || code === 'http_410';
}

/**
 * Discards a stuck Task pending change (e.g. a 404 Sync issue or conflicted
 * description edit) and cleans up any associated `task_description_conflicts`
 * snapshot in `durable.db`.
 */
export async function resolveTaskSyncIssueDiscard(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  pendingChangeId: string,
): Promise<boolean> {
  await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(pendingChangeId);
  return engine.discardItem(pendingChangeId);
}

/**
 * Resolves a 404 Task Sync issue via "Save as new" (ADR-0036): durably enqueues
 * a brand-new `tasks.task.create` first, then cleans up any conflict snapshot
 * and discards the failed edit against the deleted server Task.
 */
export async function resolveTaskSyncIssueSaveAsNew(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  pendingChangeId: string,
  newTaskInput: EnqueueTaskCreateInput,
): Promise<EnqueueTaskCreateResult> {
  const created = await enqueueTaskCreate(engine, stagingStore, newTaskInput);
  await stagingStore.deleteTaskDescriptionConflictByPendingChangeId(pendingChangeId);
  await engine.discardItem(pendingChangeId);
  return created;
}

export interface ForceCompleteRecurringTaskOptions {
  /** Optional fresh server ETag to attach via If-Match on retry. */
  readonly serverEtag?: string | null;
}

/**
 * Resolves a `task_recurring_completion_ambiguous` conflict after the User
 * explicitly confirms completing the current occurrence of a recurring Task
 * (works for both `tasks.task.complete` and `tasks.task.move` into Done).
 */
export async function resolveTaskRecurringCompletionForceComplete(
  engine: PendingChangesEngine,
  pendingChangeId: string,
  options?: ForceCompleteRecurringTaskOptions,
): Promise<PendingChangeRecord | null> {
  let existing = engine.getSnapshot().items.find((row) => row.id === pendingChangeId);
  if (!existing) {
    const refreshed = await engine.refreshSnapshot();
    existing = refreshed.items.find((row) => row.id === pendingChangeId);
  }
  if (!existing) {
    throw new Error(`Pending change "${pendingChangeId}" not found.`);
  }
  if (
    existing.action !== TASK_PENDING_ACTIONS.TASK_COMPLETE &&
    existing.action !== TASK_PENDING_ACTIONS.TASK_MOVE
  ) {
    throw new Error(
      `Pending change "${pendingChangeId}" has action "${existing.action}", expected "${TASK_PENDING_ACTIONS.TASK_COMPLETE}" or "${TASK_PENDING_ACTIONS.TASK_MOVE}".`,
    );
  }
  const rawPayload = existing.payload as Record<string, unknown>;
  if (existing.action === TASK_PENDING_ACTIONS.TASK_MOVE && rawPayload.movesIntoDone !== true) {
    throw new Error(
      `Pending change "${pendingChangeId}" is a move that does not target Done and cannot use force-complete resolution.`,
    );
  }
  return engine.retryItem(pendingChangeId, {
    ifMatch: options?.serverEtag ?? null,
    payload: {
      ...rawPayload,
      forceCompleteConfirmed: true,
    },
  });
}
