import { newIdempotencyKey } from '@outpost/api-client';

import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import type { ForegroundAppState } from '../core/contracts';
import type { PendingChangeRecord } from '../storage/durable-db';
import type {
  DurableWave2StagingStore,
  PendingWave2EntityLink,
} from '../storage/durable-wave2-staging';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

const MAX_LWW_CONFLICT_RETRIES = 2;

export const CALENDAR_PENDING_ACTIONS = {
  EVENT_CREATE: 'calendar.event.create',
  EVENT_PATCH: 'calendar.event.patch',
  EVENT_DELETE: 'calendar.event.delete',
  EVENT_RESPOND: 'calendar.event.respond',
} as const;

export type CalendarPendingAction =
  (typeof CALENDAR_PENDING_ACTIONS)[keyof typeof CALENDAR_PENDING_ACTIONS];

/**
 * Actions that MUST remain strictly online-only in Wave 2 (ADR-0036 / #1113):
 * recurring series/occurrence edits, recurring RSVPs, counter-proposals
 * (`POST /api/v1/calendar/events/{id}/counter`), event duplication, and
 * Calendar collection mutations never register replay rules.
 */
export const ONLINE_ONLY_CALENDAR_ACTIONS: readonly string[] = [
  'calendar.event.create_recurring',
  'calendar.event.patch_recurring',
  'calendar.event.delete_recurring',
  'calendar.event.respond_recurring',
  'calendar.event.counter',
  'calendar.event.duplicate',
  'calendar.collection.create',
  'calendar.collection.patch',
  'calendar.collection.delete',
] as const;

const ONLINE_ONLY_CALENDAR_ACTION_SET: ReadonlySet<string> = new Set(ONLINE_ONLY_CALENDAR_ACTIONS);

export const CALENDAR_QUEUE_ERROR_CODES = {
  CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY:
    'capability_required:calendar_response_idempotency',
  ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION:
    'calendar_attendee_notify_requires_foreground_confirmation',
  RECURRING_ONLINE_ONLY: 'calendar_recurring_online_only',
  EVENT_NOT_CREATED: 'calendar_event_not_created',
  EMPTY_PATCH: 'calendar_empty_patch',
  INVALID_RESPONSE_STATUS: 'calendar_invalid_response_status',
  INVALID_EVENT_RESPONSE: 'calendar_invalid_event_response',
} as const;

export class OnlineOnlyCalendarActionError extends Error {
  readonly action: string;

  constructor(action: string, message?: string) {
    super(
      message ??
        `Calendar action "${action}" is online-only and cannot be queued in Pending Changes.`,
    );
    this.name = 'OnlineOnlyCalendarActionError';
    this.action = action;
  }
}

export class CalendarResponseCapabilityRequiredError extends Error {
  readonly capability = MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY;
  readonly notice: string;

  constructor(notice: string) {
    super(`${notice}. Calendar RSVP remains online-only until the server supports idempotent responses.`);
    this.name = 'CalendarResponseCapabilityRequiredError';
    this.notice = notice;
  }
}

export function isOnlineOnlyCalendarAction(action: string): boolean {
  return ONLINE_ONLY_CALENDAR_ACTION_SET.has(action.trim());
}

export function assertCalendarActionQueueable(action: string): void {
  const normalized = action.trim();
  if (isOnlineOnlyCalendarAction(normalized)) {
    throw new OnlineOnlyCalendarActionError(normalized);
  }
}

export function canQueueCalendarEventResponse(capabilities: CapabilitySource): boolean {
  return hasCapability(capabilities, MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY);
}

export function getCalendarResponseCapabilityNotice(
  capabilities: CapabilitySource,
  capabilityMinServerVersions?: Readonly<Record<string, string>>,
): string | null {
  if (canQueueCalendarEventResponse(capabilities)) {
    return null;
  }
  return capabilityNoticeFor(
    MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
    capabilityMinServerVersions,
  );
}

export interface CalendarEventAlarmOffsetPayload {
  readonly [key: string]: unknown;
}

export interface CalendarEventCreateFieldsPayload {
  readonly calendar_id: string;
  readonly summary?: string;
  readonly start?: string;
  readonly end?: string;
  readonly timezone?: string;
  readonly description?: string;
  readonly location?: string;
  readonly availability?: 'busy' | 'free';
  readonly attendees?: readonly string[] | null;
  readonly alarm_offsets?: readonly CalendarEventAlarmOffsetPayload[] | null;
  readonly conference_url?: string;
  readonly url?: string;
  readonly linked_email_id?: string;
  readonly icalendar?: string;
}

export interface CalendarAttendeeNotificationEnqueueFields {
  /**
   * Whether this offline create/edit/delete intends to email external guests.
   *
   * Fail-closed policy (ADR-0036):
   * - Setting `notifyAttendees: true` or `sendInvitationsFrom` ALWAYS holds in
   *   `waiting_user` until explicitly confirmed in the foreground.
   * - When attendees are present (non-empty create `attendees`, a patch setting
   *   `attendees`, or `hasExternalAttendees: true`), omitting `notifyAttendees`
   *   ALSO holds in `waiting_user` unless `notifyAttendees: false` is explicitly
   *   passed on a **local** calendar.
   * - On a synced calendar (`isSyncedCalendar: true`), the remote provider emails
   *   attendees automatically on save, so attendee-bearing mutations ALWAYS hold
   *   for foreground confirmation and cannot be resolved via "save without notifying".
   */
  readonly notifyAttendees?: boolean;
  /** True when the target event being edited or deleted has external attendees. */
  readonly hasExternalAttendees?: boolean;
  /** True when the target Calendar is synced (CalDAV/Google/iCloud) and emails guests server-side. */
  readonly isSyncedCalendar?: boolean;
  /** Optional local Sending Identity (`sid_...`) passed as `send_invitations_from`. */
  readonly sendInvitationsFrom?: string;
  /** Optional explicit attendee subset passed as repeated `send_invitations_to`. */
  readonly sendInvitationsTo?: readonly string[];
}

export interface CalendarAttendeeNotificationFields
  extends CalendarAttendeeNotificationEnqueueFields {
  /**
   * Explicit user confirmation captured while the app is in the foreground.
   * May ONLY be set by `confirmForegroundAttendeeNotification` (never at offline
   * enqueue time). Required alongside `getAppState() === 'foreground'` before
   * replaying any attendee-notifying mutation.
   */
  readonly foregroundNotifyConfirmed?: boolean;
}

export interface CalendarEventCreatePayload extends CalendarAttendeeNotificationFields {
  readonly localEventId: string;
  readonly event: CalendarEventCreateFieldsPayload;
  /** Must be false or omitted; recurring event creation stays online-only. */
  readonly isRecurring?: false;
}

export interface CalendarEventPatchFieldsPayload {
  readonly summary?: string;
  readonly start?: string;
  readonly end?: string;
  readonly timezone?: string;
  readonly description?: string;
  readonly location?: string;
  readonly availability?: 'busy' | 'free';
  readonly attendees?: readonly string[] | null;
  readonly alarm_offsets?: readonly CalendarEventAlarmOffsetPayload[] | null;
  readonly conference_url?: string;
  readonly url?: string;
  readonly calendar_id?: string;
  readonly linked_email_id?: string | null;
}

export interface CalendarEventPatchPayload extends CalendarAttendeeNotificationFields {
  readonly localEventId?: string;
  readonly serverEventId?: string;
  /** Strictly the field delta changed offline (never full-object overwrite). */
  readonly patch: CalendarEventPatchFieldsPayload;
  /** Must be false; recurring event edits stay online-only. */
  readonly isRecurring?: false;
}

export type CalendarFollowingTasksAction = 'keep' | 'delete';

export interface CalendarEventDeletePayload extends CalendarAttendeeNotificationFields {
  readonly localEventId?: string;
  readonly serverEventId?: string;
  readonly followingTasksAction?: CalendarFollowingTasksAction;
  /** Must be false; recurring event deletes stay online-only. */
  readonly isRecurring?: false;
}

export type CalendarEventResponseStatus = 'accepted' | 'tentative' | 'declined';

export interface CalendarEventRespondPayload {
  readonly localEventId?: string;
  readonly serverEventId?: string;
  readonly status: CalendarEventResponseStatus;
  /** Must be false; recurring event RSVPs stay online-only. */
  readonly isRecurring?: false;
}

export interface CalendarReplayRulesDeps {
  readonly stagingStore: DurableWave2StagingStore;
  readonly getCapabilities: () => CapabilitySource;
  /**
   * Current app lifecycle state (`'foreground' | 'background'`). Defaults to
   * `'foreground'` when omitted.
   */
  readonly getAppState?: () => ForegroundAppState;
  /** Optional custom server version lookup for capability gate messages. */
  readonly capabilityMinServerVersions?: Readonly<Record<string, string>>;
}

const ICAL_RECURRENCE_LINE_REGEX = /(?:^|\r?\n)\s*(?:RRULE|RDATE)\s*[:;]/im;

function capabilityNoticeFor(
  capability: string,
  overrides?: Readonly<Record<string, string>>,
): string {
  const override = overrides?.[capability];
  return formatCapabilityGateMessage(capability, override);
}

function hasRecurringFields(fields: unknown): boolean {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return false;
  }
  const obj = fields as Record<string, unknown>;
  if ('recurrence' in obj && obj.recurrence !== undefined && obj.recurrence !== null) {
    return true;
  }
  if (typeof obj.icalendar === 'string' && ICAL_RECURRENCE_LINE_REGEX.test(obj.icalendar)) {
    return true;
  }
  return false;
}

function hasRecurringGuardViolation(payload: unknown, fields?: unknown): boolean {
  if (hasRecurringFields(fields)) {
    return true;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  if (obj.isRecurring === true || obj.recurring === true) {
    return true;
  }
  if (typeof obj.scope === 'string' && obj.scope.trim().length > 0) {
    return true;
  }
  if (
    (typeof obj.recurrenceId === 'string' && obj.recurrenceId.trim().length > 0) ||
    (typeof obj.recurrence_id === 'string' && obj.recurrence_id.trim().length > 0)
  ) {
    return true;
  }
  if ('recurrence' in obj && obj.recurrence !== undefined && obj.recurrence !== null) {
    return true;
  }
  return false;
}

function hasNonEmptyAttendees(attendees: readonly string[] | null | undefined): boolean {
  return Array.isArray(attendees) && attendees.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
}

function createHasAttendees(payload: CalendarEventCreatePayload): boolean {
  return Boolean(payload.hasExternalAttendees) || hasNonEmptyAttendees(payload.event?.attendees);
}

function patchTouchesOrHasAttendees(payload: CalendarEventPatchPayload): boolean {
  if (payload.hasExternalAttendees) {
    return true;
  }
  const patch = payload.patch;
  if (!patch || typeof patch !== 'object') {
    return false;
  }
  // Modifying attendees (including clearing them to cancel invites) can email guests.
  return 'attendees' in patch && patch.attendees !== undefined;
}

function deleteHasAttendees(payload: CalendarEventDeletePayload): boolean {
  return Boolean(payload.hasExternalAttendees);
}

/**
 * Fail-closed check determining whether an offline Calendar create/edit/delete
 * may notify external attendees and therefore requires explicit foreground
 * confirmation (ADR-0036).
 */
function requiresAttendeeForegroundConfirmation(
  payload: CalendarAttendeeNotificationFields,
  hasAttendees: boolean,
): boolean {
  if (payload.notifyAttendees === true || Boolean(payload.sendInvitationsFrom?.trim())) {
    return true;
  }
  if (!hasAttendees) {
    return false;
  }
  // Synced calendar providers notify attendees server-side even without send_invitations_from.
  if (payload.isSyncedCalendar === true) {
    return true;
  }
  // Fail closed on local calendars unless the caller explicitly opted out with notifyAttendees: false.
  return payload.notifyAttendees !== false;
}

/**
 * `true` for an offline create, edit or delete of a personal, single (non-recurring)
 * Calendar event: no attendees and nothing that could email anyone. Background refresh only replays these;
 * anything that may notify attendees, or any recurring change, waits for the
 * foreground (ADR-0036).
 */
export function isPersonalSingleCalendarChange(action: string, payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  switch (action) {
    case CALENDAR_PENDING_ACTIONS.EVENT_CREATE: {
      const create = payload as CalendarEventCreatePayload;
      return (
        !hasRecurringGuardViolation(create, create.event) &&
        !createHasAttendees(create) &&
        !requiresAttendeeForegroundConfirmation(create, false)
      );
    }
    case CALENDAR_PENDING_ACTIONS.EVENT_PATCH: {
      const patch = payload as CalendarEventPatchPayload;
      return (
        !hasRecurringGuardViolation(patch, patch.patch) &&
        !patchTouchesOrHasAttendees(patch) &&
        !requiresAttendeeForegroundConfirmation(patch, false)
      );
    }
    case CALENDAR_PENDING_ACTIONS.EVENT_DELETE: {
      const del = payload as CalendarEventDeletePayload;
      return (
        !hasRecurringGuardViolation(del) &&
        !deleteHasAttendees(del) &&
        !requiresAttendeeForegroundConfirmation(del, false)
      );
    }
    default:
      return false;
  }
}

function checkForegroundAttendeeHold(
  payload: CalendarAttendeeNotificationFields,
  hasAttendees: boolean,
  getAppState: () => ForegroundAppState,
): PendingReplayOutcome | null {
  if (!requiresAttendeeForegroundConfirmation(payload, hasAttendees)) {
    return null;
  }
  if (!payload.foregroundNotifyConfirmed || getAppState() !== 'foreground') {
    return {
      kind: 'waiting_user',
      code: CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
      message:
        'Offline Calendar changes that notify external attendees never send automatically. Review and confirm while Outpost is open.',
    };
  }
  return null;
}

function assertNotPreconfirmedAtEnqueue(input: unknown): void {
  if (
    input &&
    typeof input === 'object' &&
    'foregroundNotifyConfirmed' in input &&
    (input as { readonly foregroundNotifyConfirmed?: unknown }).foregroundNotifyConfirmed === true
  ) {
    throw new Error(
      'foregroundNotifyConfirmed cannot be set at enqueue time; call confirmForegroundAttendeeNotification while Outpost is in the foreground.',
    );
  }
}

function appendCalendarQueryParams(
  basePath: string,
  options: {
    readonly notify?: CalendarAttendeeNotificationFields;
    readonly hasAttendees?: boolean;
    readonly followingTasksAction?: CalendarFollowingTasksAction;
  } = {},
): string {
  const params = new URLSearchParams();
  const notify = options.notify;
  if (
    notify &&
    requiresAttendeeForegroundConfirmation(notify, Boolean(options.hasAttendees)) &&
    notify.foregroundNotifyConfirmed
  ) {
    const fromId = notify.sendInvitationsFrom?.trim();
    if (fromId) {
      params.set('send_invitations_from', fromId);
      if (Array.isArray(notify.sendInvitationsTo)) {
        for (const addr of notify.sendInvitationsTo) {
          if (typeof addr === 'string' && addr.trim()) {
            params.append('send_invitations_to', addr.trim());
          }
        }
      }
    }
  }
  if (options.followingTasksAction === 'keep' || options.followingTasksAction === 'delete') {
    params.set('following_tasks_action', options.followingTasksAction);
  }
  const qs = params.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

function extractEventMetadata(
  data: unknown,
  etagHeader: string | null | undefined,
): {
  readonly id: string | null;
  readonly etag: string | null;
  readonly recurring: boolean;
} {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { id: null, etag: etagHeader?.trim() || null, recurring: false };
  }
  const obj = data as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : null;
  const bodyEtag = typeof obj.etag === 'string' && obj.etag.trim() ? obj.etag.trim() : null;
  return {
    id,
    etag: etagHeader?.trim() || bodyEtag,
    recurring: obj.recurring === true,
  };
}

function sanitizeFieldDeltaPatch(
  patch: unknown,
): Record<string, unknown> | null {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

type FetchFreshEventResult =
  | { readonly kind: 'ok'; readonly etag: string | null }
  | { readonly kind: 'already_deleted'; readonly statusCode: number }
  | { readonly kind: 'failed'; readonly outcome: PendingReplayOutcome };

async function fetchFreshCalendarEvent(
  ctx: PendingReplayContext<unknown>,
  stagingStore: DurableWave2StagingStore,
  serverEventId: string,
  localEventId: string | null,
  options: { readonly treatNotFoundAsDeleted?: boolean } = {},
): Promise<FetchFreshEventResult> {
  const response = await ctx.sendRequest(
    `/api/v1/calendar/events/${encodeURIComponent(serverEventId)}`,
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
  const meta = extractEventMetadata(outcome.data, outcome.etag);
  if (meta.recurring) {
    return {
      kind: 'failed',
      outcome: {
        kind: 'permanent_failed',
        code: CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY,
        message: 'Recurring Calendar event changes are online-only and cannot be replayed offline.',
      },
    };
  }
  if (localEventId) {
    await stagingStore.upsertEntityLink({
      entityType: 'calendar_event',
      localId: localEventId,
      serverId: serverEventId,
      etag: meta.etag,
      etagTrusted: Boolean(meta.etag),
    });
  }
  return { kind: 'ok', etag: meta.etag };
}

/**
 * Registers all Wave 2 written Calendar `Pending Changes` replay rules on
 * `registry` (ADR-0036 / #1113):
 * - Single non-recurring event create (`POST /api/v1/calendar/events` with UUID `Idempotency-Key`)
 * - Single non-recurring field-delta `PATCH` (`If-Match`, `412` LWW re-reading fresh ETag)
 * - Single non-recurring `DELETE` (`404`/`410` treated as clean success, not a Sync issue)
 * - Single-event RSVP (`POST /api/v1/calendar/events/{id}/response` with UUID `Idempotency-Key`,
 *   capability-gated on `calendar_response_idempotency`; on `412`, re-reads the event and retries
 *   with the new ETag and the **same** `Idempotency-Key`)
 * - Strict fail-closed foreground-only `waiting_user` hold on any offline mutation that would
 *   notify external attendees so reconnect never silently emails attendees
 * - Online-only guard rejecting recurring edits, recurring RSVPs, and counter-proposals
 */
export function registerCalendarReplayRules(
  registry: PendingChangesRegistry,
  deps: CalendarReplayRulesDeps,
): () => void {
  const { stagingStore, getCapabilities, capabilityMinServerVersions } = deps;
  const getAppState = deps.getAppState ?? (() => 'foreground' as const);

  const rules: PendingActionReplayRule<unknown>[] = [
    // 1. Single non-recurring event create (POST /api/v1/calendar/events with Idempotency-Key)
    ({
      action: CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
      description:
        'Creates a single non-recurring Calendar event via POST /api/v1/calendar/events with a UUID Idempotency-Key and persists localEventId -> serverEventId in durable.db.',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key on retry so dropped responses never create duplicate events. A retried create marks etagTrusted = false so a chained PATCH fetches a fresh ETag via GET before writing. Any create notifying external attendees holds strictly in waiting_user until confirmed in the foreground.',
      conflictPolicy:
        'Recurring payloads fail with calendar_recurring_online_only. Attendee-notifying creates hold in waiting_user until confirmed in foreground. 4xx validation/permission errors mark only this item failed without blocking other queued items.',
      execute: async (ctx: PendingReplayContext<CalendarEventCreatePayload>) => {
        const payload = ctx.record.payload;
        if (hasRecurringGuardViolation(payload, payload?.event)) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY,
            message: 'Recurring Calendar event creation is online-only and cannot be queued.',
          };
        }
        const localEventId = payload?.localEventId?.trim();
        const calendarId = payload?.event?.calendar_id?.trim();
        if (!localEventId || !calendarId) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'calendar.event.create requires non-empty localEventId and event.calendar_id.',
          };
        }

        const hasAttendees = createHasAttendees(payload);
        const hold = checkForegroundAttendeeHold(payload, hasAttendees, getAppState);
        if (hold) {
          return hold;
        }

        const existingLink = await stagingStore.getEntityLink('calendar_event', localEventId);
        if (existingLink?.serverId) {
          // Server already committed the event prior to a crash before queue removal.
          return {
            kind: 'succeeded',
            data: { id: existingLink.serverId, etag: existingLink.etag },
            etag: existingLink.etag,
          };
        }

        const alreadyDispatchedBefore = existingLink?.createDispatched === true;
        await stagingStore.upsertEntityLink({
          entityType: 'calendar_event',
          localId: localEventId,
          createDispatched: true,
          createIdempotencyKey: ctx.record.idempotencyKey,
        });

        const pathWithQuery = appendCalendarQueryParams('/api/v1/calendar/events', {
          notify: payload,
          hasAttendees,
        });
        const response = await ctx.sendRequest(pathWithQuery, {
          method: 'POST',
          includeIdempotencyKey: true,
          includeIfMatch: false,
          jsonBody: payload.event,
        });
        const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
        if (outcome.kind !== 'succeeded') {
          return outcome;
        }

        const { id: createdEventId, etag: createdEtag } = extractEventMetadata(
          outcome.data,
          outcome.etag,
        );
        if (!createdEventId) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.INVALID_EVENT_RESPONSE,
            message: 'Server event creation response did not include an event id.',
          };
        }

        const etagTrusted = !alreadyDispatchedBefore && Boolean(createdEtag);
        await stagingStore.upsertEntityLink({
          entityType: 'calendar_event',
          localId: localEventId,
          serverId: createdEventId,
          etag: etagTrusted ? createdEtag : null,
          etagTrusted,
        });

        return outcome;
      },
    } satisfies PendingActionReplayRule<CalendarEventCreatePayload>) as PendingActionReplayRule<unknown>,

    // 2. Single non-recurring event field-delta PATCH (If-Match, 412 LWW)
    ({
      action: CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
      description:
        'Applies a field-delta PATCH to a single non-recurring Calendar event via PATCH /api/v1/calendar/events/{id} with If-Match and last-write-wins 412 replay.',
      lateReplayPolicy:
        'Sends only the fields edited offline. On 412 Precondition Failed, re-reads GET /api/v1/calendar/events/{id} (verifying the event was not deleted or turned recurring) and retries PATCH with the new ETag and the same field delta so unrelated fields changed on another device are preserved. Any edit notifying external attendees holds strictly in waiting_user until confirmed in the foreground.',
      conflictPolicy:
        '404/410 routes to Sync issues (failed) so deleted events are never silently resurrected. Recurring events fail with calendar_recurring_online_only. Attendee-notifying edits hold in waiting_user until foreground confirmation.',
      execute: async (ctx: PendingReplayContext<CalendarEventPatchPayload>) => {
        const payload = ctx.record.payload;
        if (hasRecurringGuardViolation(payload, payload?.patch)) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY,
            message: 'Recurring Calendar event edits are online-only and cannot be queued.',
          };
        }

        const sanitizedPatch = sanitizeFieldDeltaPatch(payload?.patch);
        if (!sanitizedPatch) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.EMPTY_PATCH,
            message: 'calendar.event.patch requires at least one changed field.',
          };
        }

        const hasAttendees = patchTouchesOrHasAttendees(payload);
        const hold = checkForegroundAttendeeHold(payload, hasAttendees, getAppState);
        if (hold) {
          return hold;
        }

        const localEventId = payload.localEventId?.trim() || null;
        const linkByLocal = localEventId
          ? await stagingStore.getEntityLink('calendar_event', localEventId)
          : null;
        const resolvedServerId =
          payload.serverEventId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.EVENT_NOT_CREATED,
            message: 'Calendar event has no server ID yet; create the event before editing.',
          };
        }

        const link =
          linkByLocal ??
          (await stagingStore.getEntityLinkByServerId('calendar_event', resolvedServerId));
        const effectiveLocalKey = localEventId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        // If `isRecurring` was not explicitly confirmed as `false` at enqueue time,
        // verify non-recurring against the live server before mutating even when ETag is present.
        if (!effectiveEtag || payload.isRecurring !== false) {
          const fresh = await fetchFreshCalendarEvent(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
          );
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (fresh.kind === 'ok' && !effectiveEtag) {
            effectiveEtag = fresh.etag;
          }
        }

        const pathWithQuery = appendCalendarQueryParams(
          `/api/v1/calendar/events/${encodeURIComponent(resolvedServerId)}`,
          { notify: payload, hasAttendees },
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'precondition_failed',
          message: 'Event changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_LWW_CONFLICT_RETRIES; attempt += 1) {
          const recheckHold = checkForegroundAttendeeHold(payload, hasAttendees, getAppState);
          if (recheckHold) {
            return recheckHold;
          }

          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'PATCH',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: sanitizedPatch,
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const { etag: savedEtag } = extractEventMetadata(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'calendar_event',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: savedEtag,
                etagTrusted: Boolean(savedEtag),
              });
            }
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_LWW_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshCalendarEvent(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok' && fresh.etag) {
              effectiveEtag = fresh.etag;
              continue;
            }
          }

          break;
        }

        if (lastOutcome.kind === 'conflict' && effectiveLocalKey) {
          await stagingStore.upsertEntityLink({
            entityType: 'calendar_event',
            localId: effectiveLocalKey,
            serverId: resolvedServerId,
            etag: lastOutcome.currentEtag ?? null,
            etagTrusted: false,
          });
        }
        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<CalendarEventPatchPayload>) as PendingActionReplayRule<unknown>,

    // 3. Single non-recurring event delete (404/410 treated as clean success)
    ({
      action: CALENDAR_PENDING_ACTIONS.EVENT_DELETE,
      description:
        'Deletes a single non-recurring Calendar event via DELETE /api/v1/calendar/events/{id} with If-Match and optional following_tasks_action.',
      lateReplayPolicy:
        'Treats HTTP 404 and 410 (already deleted on another device) as clean success rather than a Sync issue. On 412, re-reads GET /api/v1/calendar/events/{id} (treating 404/410 as clean success and rejecting recurring series) and retries DELETE with the fresh ETag. Any delete notifying external attendees holds strictly in waiting_user until confirmed in the foreground.',
      conflictPolicy:
        '404/410 reconcile quietly as succeeded. Recurring deletes fail with calendar_recurring_online_only. Attendee-notifying deletes hold in waiting_user until foreground confirmation.',
      execute: async (ctx: PendingReplayContext<CalendarEventDeletePayload>) => {
        const payload = ctx.record.payload;
        if (hasRecurringGuardViolation(payload)) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY,
            message: 'Recurring Calendar event deletes are online-only and cannot be queued.',
          };
        }

        const hasAttendees = deleteHasAttendees(payload);
        const hold = checkForegroundAttendeeHold(payload, hasAttendees, getAppState);
        if (hold) {
          return hold;
        }

        const localEventId = payload.localEventId?.trim() || null;
        const linkByLocal = localEventId
          ? await stagingStore.getEntityLink('calendar_event', localEventId)
          : null;
        const resolvedServerId =
          payload.serverEventId?.trim() || linkByLocal?.serverId || null;

        if (!resolvedServerId) {
          if (localEventId) {
            await stagingStore.deleteEntityLink('calendar_event', localEventId);
            return {
              kind: 'succeeded',
              statusCode: 204,
              data: { alreadyDeleted: true },
            };
          }
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.EVENT_NOT_CREATED,
            message: 'calendar.event.delete requires a serverEventId or localEventId.',
          };
        }

        const link =
          linkByLocal ??
          (await stagingStore.getEntityLinkByServerId('calendar_event', resolvedServerId));
        const effectiveLocalKey = localEventId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        if (!effectiveEtag || payload.isRecurring !== false) {
          const fresh = await fetchFreshCalendarEvent(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
            { treatNotFoundAsDeleted: true },
          );
          if (fresh.kind === 'already_deleted') {
            if (effectiveLocalKey) {
              await stagingStore.deleteEntityLink('calendar_event', effectiveLocalKey);
            }
            return {
              kind: 'succeeded',
              statusCode: fresh.statusCode,
              data: { alreadyDeleted: true },
            };
          }
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (!effectiveEtag) {
            effectiveEtag = fresh.etag;
          }
        }

        const pathWithQuery = appendCalendarQueryParams(
          `/api/v1/calendar/events/${encodeURIComponent(resolvedServerId)}`,
          {
            notify: payload,
            hasAttendees,
            followingTasksAction: payload.followingTasksAction,
          },
        );

        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'precondition_failed',
          message: 'Event changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_LWW_CONFLICT_RETRIES; attempt += 1) {
          const recheckHold = checkForegroundAttendeeHold(payload, hasAttendees, getAppState);
          if (recheckHold) {
            return recheckHold;
          }

          const response = await ctx.sendRequest(pathWithQuery, {
            method: 'DELETE',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
          });
          if (response.status === 404 || response.status === 410) {
            if (effectiveLocalKey) {
              await stagingStore.deleteEntityLink('calendar_event', effectiveLocalKey);
            }
            return {
              kind: 'succeeded',
              statusCode: response.status,
              data: { alreadyDeleted: true },
            };
          }

          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              await stagingStore.deleteEntityLink('calendar_event', effectiveLocalKey);
            }
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_LWW_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshCalendarEvent(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
              { treatNotFoundAsDeleted: true },
            );
            if (fresh.kind === 'already_deleted') {
              if (effectiveLocalKey) {
                await stagingStore.deleteEntityLink('calendar_event', effectiveLocalKey);
              }
              return {
                kind: 'succeeded',
                statusCode: fresh.statusCode,
                data: { alreadyDeleted: true },
              };
            }
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.etag) {
              effectiveEtag = fresh.etag;
              continue;
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<CalendarEventDeletePayload>) as PendingActionReplayRule<unknown>,

    // 4. Single-event RSVP (POST /api/v1/calendar/events/{id}/response, capability-gated, 412 re-read + same Idempotency-Key)
    ({
      action: CALENDAR_PENDING_ACTIONS.EVENT_RESPOND,
      description:
        'Replies to a single non-recurring Calendar invitation via POST /api/v1/calendar/events/{id}/response with a UUID Idempotency-Key and If-Match, gated on calendar_response_idempotency.',
      lateReplayPolicy:
        'Sends the same UUID Idempotency-Key within 24 hours so retries return the stored 200 response and never email the organizer twice. On 412 Precondition Failed, re-reads GET /api/v1/calendar/events/{id} and retries POST /response with the new ETag and the exact same Idempotency-Key. Recurring RSVPs and counter-proposals stay online-only.',
      conflictPolicy:
        'Missing calendar_response_idempotency transitions cleanly to waiting_user with "Needs Outpost server 1.1.0 or later" and never dispatches without idempotency support. 404/409/422 mark only this item failed without blocking other queued items.',
      execute: async (ctx: PendingReplayContext<CalendarEventRespondPayload>) => {
        const payload = ctx.record.payload;
        if (hasRecurringGuardViolation(payload)) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY,
            message: 'Recurring Calendar invitation replies are online-only and cannot be queued.',
          };
        }

        const status = payload?.status;
        if (status !== 'accepted' && status !== 'tentative' && status !== 'declined') {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.INVALID_RESPONSE_STATUS,
            message: `Invalid calendar invitation response status "${String(status)}".`,
          };
        }

        const localEventId = payload.localEventId?.trim() || null;
        const linkByLocal = localEventId
          ? await stagingStore.getEntityLink('calendar_event', localEventId)
          : null;
        const resolvedServerId =
          payload.serverEventId?.trim() || linkByLocal?.serverId || null;
        if (!resolvedServerId) {
          return {
            kind: 'permanent_failed',
            code: CALENDAR_QUEUE_ERROR_CODES.EVENT_NOT_CREATED,
            message: 'calendar.event.respond requires a non-empty serverEventId.',
          };
        }

        const supportsResponseIdempotency = hasCapability(
          getCapabilities(),
          MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
        );
        if (!supportsResponseIdempotency) {
          const gateNotice = capabilityNoticeFor(
            MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
            capabilityMinServerVersions,
          );
          return {
            kind: 'waiting_user',
            code: CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY,
            message: `${gateNotice}. Offline calendar RSVP requires idempotency support to prevent duplicate organizer emails.`,
          };
        }

        const link =
          linkByLocal ??
          (await stagingStore.getEntityLinkByServerId('calendar_event', resolvedServerId));
        const effectiveLocalKey = localEventId || link?.localId || null;

        let effectiveEtag: string | null =
          ctx.record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
        if (!effectiveEtag || payload.isRecurring !== false) {
          const fresh = await fetchFreshCalendarEvent(
            ctx,
            stagingStore,
            resolvedServerId,
            effectiveLocalKey,
          );
          if (fresh.kind === 'failed') {
            return fresh.outcome;
          }
          if (fresh.kind === 'ok' && !effectiveEtag) {
            effectiveEtag = fresh.etag;
          }
        }

        const responsePath = `/api/v1/calendar/events/${encodeURIComponent(resolvedServerId)}/response`;
        let lastOutcome: PendingReplayOutcome = {
          kind: 'conflict',
          statusCode: 412,
          code: 'precondition_failed',
          message: 'Event changed on server.',
        };

        for (let attempt = 0; attempt <= MAX_LWW_CONFLICT_RETRIES; attempt += 1) {
          // ALWAYS send the exact same ctx.record.idempotencyKey across 412 re-read retries!
          const response = await ctx.sendRequest(responsePath, {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: { status },
          });
          const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
          lastOutcome = outcome;

          if (outcome.kind === 'succeeded') {
            if (effectiveLocalKey) {
              const { etag: savedEtag } = extractEventMetadata(outcome.data, outcome.etag);
              await stagingStore.upsertEntityLink({
                entityType: 'calendar_event',
                localId: effectiveLocalKey,
                serverId: resolvedServerId,
                etag: savedEtag,
                etagTrusted: Boolean(savedEtag),
              });
            }
            return outcome;
          }

          if (
            outcome.kind === 'conflict' &&
            outcome.statusCode === 412 &&
            attempt < MAX_LWW_CONFLICT_RETRIES
          ) {
            const fresh = await fetchFreshCalendarEvent(
              ctx,
              stagingStore,
              resolvedServerId,
              effectiveLocalKey,
            );
            if (fresh.kind === 'failed') {
              return fresh.outcome;
            }
            if (fresh.kind === 'ok' && fresh.etag) {
              effectiveEtag = fresh.etag;
              continue;
            }
          }

          break;
        }

        return lastOutcome;
      },
    } satisfies PendingActionReplayRule<CalendarEventRespondPayload>) as PendingActionReplayRule<unknown>,
  ];

  const unregisters = rules.map((rule) => registry.register(rule));
  return () => {
    for (const unregister of unregisters) {
      unregister();
    }
  };
}

interface ResolvedCalendarQueueTarget {
  readonly canonicalKeyId: string;
  readonly itemKey: string;
  readonly localEventId?: string;
  readonly serverEventId?: string;
  readonly link: PendingWave2EntityLink | null;
}

/**
 * Resolves the canonical per-event FIFO lane so mutations keyed by `serverEventId`
 * after an offline create serialize on the exact same `calendar_event:${link.localId}`
 * lane as pre-create edits.
 */
async function resolveCanonicalEventQueueTarget(
  stagingStore: DurableWave2StagingStore,
  ids: { readonly localEventId?: string; readonly serverEventId?: string },
): Promise<ResolvedCalendarQueueTarget> {
  const rawLocalId = ids.localEventId?.trim() || undefined;
  const rawServerId = ids.serverEventId?.trim() || undefined;
  if (!rawLocalId && !rawServerId) {
    throw new Error('Calendar event operation requires either localEventId or serverEventId.');
  }

  let link: PendingWave2EntityLink | null = null;
  if (rawLocalId) {
    link = await stagingStore.getEntityLink('calendar_event', rawLocalId);
  }
  if (!link && rawServerId) {
    link = await stagingStore.getEntityLinkByServerId('calendar_event', rawServerId);
  }

  const canonicalLocalId = rawLocalId ?? link?.localId;
  const canonicalServerId = rawServerId ?? link?.serverId ?? undefined;
  const canonicalKeyId = canonicalLocalId ?? canonicalServerId!;
  return {
    canonicalKeyId,
    itemKey: `calendar_event:${canonicalKeyId}`,
    ...(canonicalLocalId ? { localEventId: canonicalLocalId } : {}),
    ...(canonicalServerId ? { serverEventId: canonicalServerId } : {}),
    link,
  };
}

function buildAttendeeEnqueueFields(
  input: CalendarAttendeeNotificationEnqueueFields,
): CalendarAttendeeNotificationEnqueueFields {
  return {
    ...(input.notifyAttendees !== undefined ? { notifyAttendees: input.notifyAttendees } : {}),
    ...(input.hasExternalAttendees !== undefined
      ? { hasExternalAttendees: input.hasExternalAttendees }
      : {}),
    ...(input.isSyncedCalendar !== undefined ? { isSyncedCalendar: input.isSyncedCalendar } : {}),
    ...(input.sendInvitationsFrom?.trim()
      ? { sendInvitationsFrom: input.sendInvitationsFrom.trim() }
      : {}),
    ...(input.sendInvitationsTo !== undefined
      ? { sendInvitationsTo: [...input.sendInvitationsTo] }
      : {}),
  };
}

export interface EnqueueCalendarEventCreateInput
  extends CalendarAttendeeNotificationEnqueueFields {
  readonly localEventId?: string;
  readonly idempotencyKey?: string;
  readonly event: CalendarEventCreateFieldsPayload;
  readonly isRecurring?: false;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export interface EnqueueCalendarEventCreateResult {
  readonly localEventId: string;
  readonly itemKey: string;
  readonly idempotencyKey: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueCalendarEventCreate(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueCalendarEventCreateInput,
): Promise<EnqueueCalendarEventCreateResult> {
  assertNotPreconfirmedAtEnqueue(input);
  if (hasRecurringGuardViolation(input, input.event)) {
    throw new OnlineOnlyCalendarActionError(
      'calendar.event.create_recurring',
      'Recurring Calendar events are online-only and cannot be queued offline.',
    );
  }
  const calendarId = input.event?.calendar_id?.trim();
  if (!calendarId) {
    throw new Error('enqueueCalendarEventCreate requires a non-empty event.calendar_id.');
  }
  const localEventId = input.localEventId?.trim() || `local_evt_${newIdempotencyKey()}`;
  const idempotencyKey = input.idempotencyKey?.trim() || newIdempotencyKey();
  const itemKey = `calendar_event:${localEventId}`;

  await stagingStore.upsertEntityLink({
    entityType: 'calendar_event',
    localId: localEventId,
    createIdempotencyKey: idempotencyKey,
  });

  const record = await engine.enqueue<CalendarEventCreatePayload>({
    itemKey,
    entityType: 'calendar_event',
    entityId: localEventId,
    action: CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
    idempotencyKey,
    payload: {
      localEventId,
      event: input.event,
      isRecurring: false,
      ...buildAttendeeEnqueueFields(input),
    },
    displayLabel:
      input.displayLabel ??
      (input.event.summary ? `Create "${input.event.summary}"` : 'Create event'),
    onAfterDurableCommit: input.onAfterDurableCommit,
  });

  return {
    localEventId,
    itemKey,
    idempotencyKey,
    record,
  };
}

export interface EnqueueCalendarEventPatchInput
  extends CalendarAttendeeNotificationEnqueueFields {
  readonly localEventId?: string;
  readonly serverEventId?: string;
  readonly ifMatch?: string | null;
  readonly patch: CalendarEventPatchFieldsPayload;
  /** Caller MUST explicitly verify and pass `isRecurring: false` before queueing offline. */
  readonly isRecurring: boolean;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueCalendarEventPatch(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueCalendarEventPatchInput,
): Promise<PendingChangeRecord> {
  assertNotPreconfirmedAtEnqueue(input);
  if (input.isRecurring !== false || hasRecurringGuardViolation(input, input.patch)) {
    throw new OnlineOnlyCalendarActionError(
      'calendar.event.patch_recurring',
      'Recurring Calendar event edits are online-only and cannot be queued offline (pass isRecurring: false for verified single events).',
    );
  }
  const sanitizedPatch = sanitizeFieldDeltaPatch(input.patch);
  if (!sanitizedPatch) {
    throw new Error('enqueueCalendarEventPatch requires at least one changed field.');
  }

  const target = await resolveCanonicalEventQueueTarget(stagingStore, {
    localEventId: input.localEventId,
    serverEventId: input.serverEventId,
  });

  return engine.enqueue<CalendarEventPatchPayload>({
    itemKey: target.itemKey,
    entityType: 'calendar_event',
    entityId: target.canonicalKeyId,
    action: CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localEventId ? { localEventId: target.localEventId } : {}),
      ...(target.serverEventId ? { serverEventId: target.serverEventId } : {}),
      patch: sanitizedPatch as CalendarEventPatchFieldsPayload,
      isRecurring: false,
      ...buildAttendeeEnqueueFields(input),
    },
    displayLabel: input.displayLabel ?? 'Update event',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueCalendarEventDeleteInput
  extends CalendarAttendeeNotificationEnqueueFields {
  readonly localEventId?: string;
  readonly serverEventId?: string;
  readonly ifMatch?: string | null;
  readonly followingTasksAction?: CalendarFollowingTasksAction;
  /** Caller MUST explicitly verify and pass `isRecurring: false` before queueing offline. */
  readonly isRecurring: boolean;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

/**
 * Enqueues a single non-recurring Calendar event delete.
 *
 * If the target is an offline-created event whose `POST` was never dispatched
 * (`createDispatched === false` and `serverId === null`), immediately cancels
 * and discards its queued local create + patches and removes its staging link
 * locally — returning `null` so reconnect never creates, emails, and deletes
 * an event the User already deleted offline.
 */
export async function enqueueCalendarEventDelete(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueCalendarEventDeleteInput,
): Promise<PendingChangeRecord | null> {
  assertNotPreconfirmedAtEnqueue(input);
  if (input.isRecurring !== false || hasRecurringGuardViolation(input)) {
    throw new OnlineOnlyCalendarActionError(
      'calendar.event.delete_recurring',
      'Recurring Calendar event deletes are online-only and cannot be queued offline (pass isRecurring: false for verified single events).',
    );
  }

  const target = await resolveCanonicalEventQueueTarget(stagingStore, {
    localEventId: input.localEventId,
    serverEventId: input.serverEventId,
  });

  if (target.link && !target.link.serverId && !target.link.createDispatched) {
    const snap = await engine.refreshSnapshot();
    const localItems = snap.items.filter((row) => row.itemKey === target.itemKey);
    for (const item of localItems) {
      await engine.discardItem(item.id);
    }
    await stagingStore.deleteEntityLink('calendar_event', target.link.localId);
    return null;
  }

  return engine.enqueue<CalendarEventDeletePayload>({
    itemKey: target.itemKey,
    entityType: 'calendar_event',
    entityId: target.canonicalKeyId,
    action: CALENDAR_PENDING_ACTIONS.EVENT_DELETE,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localEventId ? { localEventId: target.localEventId } : {}),
      ...(target.serverEventId ? { serverEventId: target.serverEventId } : {}),
      ...(input.followingTasksAction ? { followingTasksAction: input.followingTasksAction } : {}),
      isRecurring: false,
      ...buildAttendeeEnqueueFields(input),
    },
    displayLabel: input.displayLabel ?? 'Move event to Trash',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueCalendarEventResponseInput {
  readonly localEventId?: string;
  readonly serverEventId?: string;
  readonly status: CalendarEventResponseStatus;
  readonly ifMatch?: string | null;
  /** Caller MUST explicitly verify and pass `isRecurring: false` before queueing offline. */
  readonly isRecurring: boolean;
  /**
   * Optional server capability set; when supplied and `calendar_response_idempotency`
   * is absent, throws `CalendarResponseCapabilityRequiredError` with
   * `"Needs Outpost server 1.1.0 or later"` so callers keep RSVP online-only cleanly.
   */
  readonly capabilities?: CapabilitySource;
  readonly capabilityMinServerVersions?: Readonly<Record<string, string>>;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueCalendarEventResponse(
  engine: PendingChangesEngine,
  stagingStore: DurableWave2StagingStore,
  input: EnqueueCalendarEventResponseInput,
): Promise<PendingChangeRecord> {
  if (input.isRecurring !== false || hasRecurringGuardViolation(input)) {
    throw new OnlineOnlyCalendarActionError(
      'calendar.event.respond_recurring',
      'Recurring Calendar invitation replies are online-only and cannot be queued offline (pass isRecurring: false for verified single events).',
    );
  }
  if (input.capabilities !== undefined) {
    const notice = getCalendarResponseCapabilityNotice(
      input.capabilities,
      input.capabilityMinServerVersions,
    );
    if (notice) {
      throw new CalendarResponseCapabilityRequiredError(notice);
    }
  }

  const target = await resolveCanonicalEventQueueTarget(stagingStore, {
    localEventId: input.localEventId,
    serverEventId: input.serverEventId,
  });

  return engine.enqueue<CalendarEventRespondPayload>({
    itemKey: target.itemKey,
    entityType: 'calendar_event',
    entityId: target.canonicalKeyId,
    action: CALENDAR_PENDING_ACTIONS.EVENT_RESPOND,
    ifMatch: input.ifMatch ?? null,
    payload: {
      ...(target.localEventId ? { localEventId: target.localEventId } : {}),
      ...(target.serverEventId ? { serverEventId: target.serverEventId } : {}),
      status: input.status,
      isRecurring: false,
    },
    displayLabel: input.displayLabel ?? `RSVP ${input.status}`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

const ATTENDEE_NOTIFY_ACTIONS: ReadonlySet<string> = new Set([
  CALENDAR_PENDING_ACTIONS.EVENT_CREATE,
  CALENDAR_PENDING_ACTIONS.EVENT_PATCH,
  CALENDAR_PENDING_ACTIONS.EVENT_DELETE,
]);

function requireAttendeeNotifyingCalendarItem(
  engine: PendingChangesEngine,
  recordId: string,
): PendingChangeRecord {
  const item = engine.getSnapshot().items.find((row) => row.id === recordId);
  if (!item) {
    throw new Error(`Pending change "${recordId}" not found.`);
  }
  if (!ATTENDEE_NOTIFY_ACTIONS.has(item.action)) {
    throw new Error(
      `Pending change "${recordId}" has action "${item.action}" which does not support attendee notification confirmation.`,
    );
  }
  return item;
}

export interface ConfirmForegroundAttendeeNotificationOptions {
  readonly sendInvitationsFrom?: string;
  readonly sendInvitationsTo?: readonly string[];
}

/**
 * Explicitly confirms an offline Calendar create/edit/delete that emails
 * external attendees. Enforces ADR-0036's foreground-only rule: refuses when
 * Outpost is in the background.
 */
export async function confirmForegroundAttendeeNotification(
  engine: PendingChangesEngine,
  recordId: string,
  getAppState: () => ForegroundAppState,
  options?: ConfirmForegroundAttendeeNotificationOptions,
): Promise<PendingChangeRecord | null> {
  if (getAppState() !== 'foreground') {
    throw new Error(
      'Calendar changes that notify external attendees can only be confirmed while Outpost is in the foreground (ADR-0036).',
    );
  }
  const existing = requireAttendeeNotifyingCalendarItem(engine, recordId);
  const payload = existing.payload as Record<string, unknown>;
  return engine.retryItem(recordId, {
    payload: {
      ...payload,
      foregroundNotifyConfirmed: true,
      ...(options?.sendInvitationsFrom !== undefined
        ? { sendInvitationsFrom: options.sendInvitationsFrom.trim() }
        : {}),
      ...(options?.sendInvitationsTo !== undefined
        ? { sendInvitationsTo: [...options.sendInvitationsTo] }
        : {}),
    },
  });
}

/**
 * Resolves a held `notify_attendees` local-Calendar mutation by clearing its
 * attendee-notification flags so the change saves without emailing guests.
 *
 * Refuses synced-calendar events (`isSyncedCalendar === true`) because the
 * external provider automatically emails attendees on save regardless of
 * `send_invitations_from` — callers must either confirm foreground notification
 * or discard the queued change.
 */
export async function confirmSaveWithoutNotifyingAttendees(
  engine: PendingChangesEngine,
  recordId: string,
): Promise<PendingChangeRecord | null> {
  const existing = requireAttendeeNotifyingCalendarItem(engine, recordId);
  const rawPayload = existing.payload as Record<string, unknown>;
  if (rawPayload.isSyncedCalendar === true) {
    throw new Error(
      'Cannot save a synced-calendar event without notifying attendees because the remote provider automatically emails guests. Confirm foreground notification or discard instead.',
    );
  }
  const {
    sendInvitationsFrom: _removedFrom,
    sendInvitationsTo: _removedTo,
    ...rest
  } = rawPayload;
  return engine.retryItem(recordId, {
    payload: {
      ...rest,
      notifyAttendees: false,
      foregroundNotifyConfirmed: false,
    },
  });
}
