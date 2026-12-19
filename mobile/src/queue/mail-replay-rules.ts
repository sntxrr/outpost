import { newIdempotencyKey } from '@outpost/api-client';

import { sha256Bytes } from '../core/sha256';
import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import type { ForegroundAppState } from '../core/contracts';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import type {
  DurableMailStagingStore,
  StagedMailAttachmentRecord,
} from '../storage/durable-staging';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

/**
 * 24-hour auto-replay ceiling for queued email sends (ADR-0036).
 * Past 24 hours, queued sends transition to `waiting_user` for explicit manual
 * re-confirmation reusing the recorded server draft ID.
 */
export const MAIL_SEND_AUTO_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1_000;

export const MAIL_PENDING_ACTIONS = {
  MARK_READ: 'mail.triage.mark_read',
  MARK_UNREAD: 'mail.triage.mark_unread',
  PIN: 'mail.triage.pin',
  UNPIN: 'mail.triage.unpin',
  STAR: 'mail.triage.star',
  UNSTAR: 'mail.triage.unstar',
  ARCHIVE: 'mail.triage.archive',
  MOVE: 'mail.triage.move',
  SNOOZE: 'mail.triage.snooze',
  TRASH: 'mail.triage.trash',
  MARK_SPAM: 'mail.triage.mark_spam',
  DRAFT_CREATE: 'mail.draft.create',
  DRAFT_UPDATE: 'mail.draft.update',
  DRAFT_SEND: 'mail.draft.send',
  INVITATION_RESPOND: 'mail.invitation.respond',
} as const;

export type MailPendingAction =
  (typeof MAIL_PENDING_ACTIONS)[keyof typeof MAIL_PENDING_ACTIONS];

export type MailTriageSimpleAction =
  | typeof MAIL_PENDING_ACTIONS.MARK_READ
  | typeof MAIL_PENDING_ACTIONS.MARK_UNREAD
  | typeof MAIL_PENDING_ACTIONS.PIN
  | typeof MAIL_PENDING_ACTIONS.UNPIN
  | typeof MAIL_PENDING_ACTIONS.STAR
  | typeof MAIL_PENDING_ACTIONS.UNSTAR
  | typeof MAIL_PENDING_ACTIONS.ARCHIVE
  | typeof MAIL_PENDING_ACTIONS.MOVE
  | typeof MAIL_PENDING_ACTIONS.TRASH
  | typeof MAIL_PENDING_ACTIONS.MARK_SPAM;

/**
 * Actions that MUST remain strictly online-only in Wave 1 (ADR-0036 / #1088):
 * destructive bulk actions and multi-step invitation counter-proposal flows
 * never register replay rules and are explicitly refused if passed to enqueue helpers.
 */
export const ONLINE_ONLY_MAIL_ACTIONS: readonly string[] = [
  'mail.triage.delete_forever',
  'mail.folder.empty_trash',
  'mail.folder.empty_spam',
  'mail.invitation.counter',
  'mail.invitation.counter_accept',
  'mail.invitation.counter_decline',
] as const;

const ONLINE_ONLY_MAIL_ACTION_SET: ReadonlySet<string> = new Set(ONLINE_ONLY_MAIL_ACTIONS);

export const MAIL_QUEUE_ERROR_CODES = {
  CAPABILITY_REQUIRED_DRAFT_IDEMPOTENCY: 'capability_required:mail_draft_idempotency',
  CAPABILITY_REQUIRED_INVITATION_IDEMPOTENCY: 'capability_required:mail_invitation_idempotency',
  UNCONFIRMED_CREATE_WITHOUT_IDEMPOTENCY: 'unconfirmed_draft_create_without_idempotency',
  SEND_EXPIRED_24H: 'mail_send_expired_24h',
  SCHEDULE_TIME_PASSED: 'mail_schedule_time_passed',
  SNOOZE_TIME_PASSED: 'mail_snooze_time_passed',
  CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION:
    'calendar_invite_requires_foreground_confirmation',
  CONVERSATION_IDS_FORBIDDEN: 'mail_conversation_ids_forbidden',
  EMPTY_MESSAGE_IDS: 'mail_empty_message_ids',
  DESTINATION_FOLDER_REQUIRED: 'mail_destination_folder_required',
  DRAFT_NOT_CREATED: 'mail_draft_not_created',
  STAGED_FILE_MISSING: 'mail_staged_file_missing',
  RECURRING_INVITATION_ONLINE_ONLY: 'mail_recurring_invitation_online_only',
  INVALID_INVITATION_STATUS: 'mail_invalid_invitation_status',
} as const;

export class OnlineOnlyMailActionError extends Error {
  readonly action: string;

  constructor(action: string) {
    super(`Mail action "${action}" is online-only and cannot be queued in Pending Changes.`);
    this.name = 'OnlineOnlyMailActionError';
    this.action = action;
  }
}

export function isOnlineOnlyMailAction(action: string): boolean {
  return ONLINE_ONLY_MAIL_ACTION_SET.has(action.trim());
}

export function assertMailActionQueueable(action: string): void {
  const normalized = action.trim();
  if (isOnlineOnlyMailAction(normalized)) {
    throw new OnlineOnlyMailActionError(normalized);
  }
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

/**
 * Deterministically derives a valid RFC 4122 UUID (version 5 / variant 1) for a
 * named step in a multi-step replay chain (e.g. `create` vs `send`).
 *
 * Outpost's `httpx.ParseIdempotencyKey` requires canonical 36-character UUIDs,
 * and every step in a create -> send chain MUST use a distinct UUID.
 */
export function deriveStepIdempotencyKey(baseKey: string, step: string): string {
  const cleanBase = baseKey.trim();
  const cleanStep = step.trim();
  if (!cleanBase || !cleanStep) {
    throw new Error('deriveStepIdempotencyKey requires non-empty baseKey and step');
  }
  const digest = sha256Bytes(`outpost:mail-replay:v1:${cleanBase}:${cleanStep}`).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x50; // RFC 4122 version 5
  digest[8] = (digest[8]! & 0x3f) | 0x80; // RFC 4122 variant 10xx
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface MailTriageActionPayload {
  /** Explicit snapshot of message IDs (`msg_...`). Never `conversation_ids`. */
  readonly messageIds: readonly string[];
  /** Target folder ID (`mfl_...`), required only for `mail.triage.move`. */
  readonly destinationFolderId?: string;
}

export interface MailSnoozePayload {
  /** Explicit snapshot of message IDs (`msg_...`). Never `conversation_ids`. */
  readonly messageIds: readonly string[];
  /** Future RFC 3339 wake timestamp. */
  readonly wakeAt: string;
}

export interface MailDraftAddress {
  readonly address: string;
  readonly name?: string;
}

export interface MailDraftAttachmentRefPayload {
  readonly id?: string;
  readonly source_part_id?: string;
}

export interface MailDraftBodyPayload {
  readonly account_id: string;
  readonly identity_id?: string;
  readonly to?: readonly MailDraftAddress[];
  readonly cc?: readonly MailDraftAddress[];
  readonly bcc?: readonly MailDraftAddress[];
  readonly subject?: string;
  readonly body_html?: string;
  readonly quote_html?: string;
  readonly source_message_id?: string;
  readonly source_kind?: 'reply' | 'reply_all' | 'forward';
  readonly attachments?: readonly MailDraftAttachmentRefPayload[];
  readonly plain_text?: boolean;
  readonly body_text?: string;
  readonly calendar_invite?: Record<string, unknown> | null;
  readonly follow_up?: Record<string, unknown> | null;
}

export interface MailDraftCreatePayload {
  readonly localDraftId: string;
  readonly draft: MailDraftBodyPayload;
  /**
   * Set ONLY by explicit user confirmation (`confirmManualCreateWithoutIdempotency`)
   * when talking to an older server lacking `mail_draft_idempotency`.
   */
  readonly manualConfirmWithoutIdempotency?: boolean;
}

export interface MailDraftUpdatePayload {
  readonly localDraftId?: string;
  readonly serverDraftId?: string;
  readonly draft: MailDraftBodyPayload;
}

export interface MailDraftSendPayload {
  readonly localDraftId?: string;
  readonly serverDraftId?: string;
  /** Optional scheduled delivery time (RFC 3339). Omit or null to send now. */
  readonly deliverAt?: string | null;
  /** Optional follow-up override matching `POST /api/v1/mail/drafts/{id}/send`. */
  readonly followUp?: Record<string, unknown> | null;
  readonly followUpSet?: boolean;
  /**
   * Marks drafts carrying `calendar_invite` so replay enforces ADR-0036's hard
   * foreground-only confirmation rule.
   */
  readonly hasCalendarInvite?: boolean;
  /**
   * Explicit user confirmation captured while the app is in the foreground.
   * Required alongside `getAppState() === 'foreground'` before sending any
   * draft carrying `calendar_invite`.
   */
  readonly foregroundSendConfirmed?: boolean;
  /**
   * ISO timestamp set when the User manually re-confirms sending a queued email
   * past the 24-hour auto-replay window (reusing the recorded server draft ID).
   */
  readonly manualReconfirmedAt?: string | null;
  /**
   * Optional draft body snapshot used to rewrite staged inline-image placeholders
   * and `PUT` the draft right before `POST /send` when no separate `mail.draft.update`
   * step preceded the send.
   */
  readonly draftForStagedFlush?: MailDraftBodyPayload;
}

export type MailInvitationResponseStatus = 'accepted' | 'tentative' | 'declined';

export interface MailInvitationRespondPayload {
  readonly messageId: string;
  readonly status: MailInvitationResponseStatus;
  readonly calendarId?: string;
  /** Must be false or omitted; recurring event invitations remain online-only. */
  readonly isRecurring?: false;
  /**
   * Explicit manual user confirmation when talking to an older server lacking
   * `mail_invitation_idempotency`.
   */
  readonly manualConfirmWithoutIdempotency?: boolean;
}

export interface MailReplayRulesDeps {
  readonly durableStore: DurableStore;
  readonly stagingStore: DurableMailStagingStore;
  readonly getCapabilities: () => CapabilitySource;
  /**
   * Current app lifecycle state (`'foreground' | 'background'`). Defaults to
   * `'foreground'` when omitted.
   */
  readonly getAppState?: () => ForegroundAppState;
  /** Optional custom server version lookup for capability gate messages. */
  readonly capabilityMinServerVersions?: Readonly<Record<string, string>>;
}

function normalizeMessageIdsSnapshot(payload: unknown): {
  readonly ok: true;
  readonly messageIds: string[];
} | {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
} {
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      code: MAIL_QUEUE_ERROR_CODES.EMPTY_MESSAGE_IDS,
      message: 'Mail triage action requires a non-empty snapshot of explicit message_ids.',
    };
  }
  const obj = payload as Record<string, unknown>;
  if (
    ('conversationIds' in obj && obj.conversationIds !== undefined && obj.conversationIds !== null) ||
    ('conversation_ids' in obj &&
      obj.conversation_ids !== undefined &&
      obj.conversation_ids !== null)
  ) {
    return {
      ok: false,
      code: MAIL_QUEUE_ERROR_CODES.CONVERSATION_IDS_FORBIDDEN,
      message:
        'Queued Mail triage actions must snapshot explicit message_ids and never send conversation_ids.',
    };
  }
  const rawIds = Array.isArray(obj.messageIds) ? obj.messageIds : [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of rawIds) {
    if (typeof item !== 'string') {
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  if (normalized.length === 0) {
    return {
      ok: false,
      code: MAIL_QUEUE_ERROR_CODES.EMPTY_MESSAGE_IDS,
      message: 'Mail triage action requires at least one explicit message_ids entry.',
    };
  }
  return { ok: true, messageIds: normalized };
}

function hasDraftCalendarInvite(draft: MailDraftBodyPayload | undefined): boolean {
  return draft?.calendar_invite !== undefined && draft.calendar_invite !== null;
}

/**
 * Rewrites staged inline-image placeholders in `bodyHtml` to their uploaded
 * server `content_url` paths (`/api/v1/mail/drafts/{id}/attachments/{att_id}`).
 */
export function rewriteStagedInlinePlaceholders(
  bodyHtml: string,
  stagedAttachments: readonly StagedMailAttachmentRecord[],
): string {
  let rewritten = bodyHtml;
  for (const item of stagedAttachments) {
    if (!item.isInline || !item.placeholderId || !item.serverContentUrl) {
      continue;
    }
    rewritten = rewritten.split(item.placeholderId).join(item.serverContentUrl);
  }
  return rewritten;
}

function mergeUploadedAttachmentRefs(
  existingRefs: readonly MailDraftAttachmentRefPayload[] | undefined,
  stagedAttachments: readonly StagedMailAttachmentRecord[],
): MailDraftAttachmentRefPayload[] | undefined {
  const uploadedRegular = stagedAttachments.filter(
    (item) => !item.isInline && item.serverAttachmentId,
  );
  if (uploadedRegular.length === 0) {
    return existingRefs ? [...existingRefs] : undefined;
  }
  const merged: MailDraftAttachmentRefPayload[] = existingRefs ? [...existingRefs] : [];
  const seenIds = new Set(
    merged
      .map((ref) => ref.id?.trim())
      .filter((id): id is string => Boolean(id)),
  );
  for (const item of uploadedRegular) {
    const attId = item.serverAttachmentId!;
    if (!seenIds.has(attId)) {
      seenIds.add(attId);
      merged.push({ id: attId });
    }
  }
  return merged;
}

function applyStagedUploadsToDraftBody(
  draft: MailDraftBodyPayload,
  stagedAttachments: readonly StagedMailAttachmentRecord[],
): MailDraftBodyPayload {
  const rewrittenBodyHtml =
    draft.body_html !== undefined
      ? rewriteStagedInlinePlaceholders(draft.body_html, stagedAttachments)
      : undefined;
  const mergedAttachments = mergeUploadedAttachmentRefs(draft.attachments, stagedAttachments);
  return {
    ...draft,
    ...(rewrittenBodyHtml !== undefined ? { body_html: rewrittenBodyHtml } : {}),
    ...(mergedAttachments !== undefined ? { attachments: mergedAttachments } : {}),
  };
}

function extractDraftIdAndEtag(
  data: unknown,
  etagHeader: string | null | undefined,
): { readonly id: string | null; readonly etag: string | null } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { id: null, etag: etagHeader ?? null };
  }
  const record = data as Record<string, unknown>;
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : null;
  const bodyEtag =
    typeof record.etag === 'string' && record.etag.trim() ? record.etag.trim() : null;
  return {
    id,
    etag: etagHeader?.trim() || bodyEtag,
  };
}

function extractUploadedAttachment(
  data: unknown,
): { readonly id: string; readonly contentUrl: string } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }
  const obj = data as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : null;
  const contentUrl =
    typeof obj.content_url === 'string' && obj.content_url.trim() ? obj.content_url.trim() : null;
  if (!id || !contentUrl) {
    return null;
  }
  return { id, contentUrl };
}

function capabilityNoticeFor(
  capability: string,
  overrides?: Readonly<Record<string, string>>,
): string {
  const override = overrides?.[capability];
  return formatCapabilityGateMessage(capability, override);
}

async function flushStagedAttachmentsForDraft(
  ctx: PendingReplayContext<unknown>,
  stagingStore: DurableMailStagingStore,
  localDraftId: string,
  serverDraftId: string,
): Promise<
  | { readonly ok: true; readonly attachments: StagedMailAttachmentRecord[]; readonly uploadedAny: boolean }
  | { readonly ok: false; readonly outcome: PendingReplayOutcome }
> {
  const initial = await stagingStore.listStagedAttachmentsForDraft(localDraftId);
  let uploadedAny = false;

  for (const item of initial) {
    if (item.status === 'uploaded' && item.serverAttachmentId && item.serverContentUrl) {
      continue;
    }

    const bytes = await stagingStore.readStagedAttachmentBytes(item.id);
    if (!bytes) {
      await stagingStore.markAttachmentFailed(item.id);
      return {
        ok: false,
        outcome: {
          kind: 'permanent_failed',
          code: MAIL_QUEUE_ERROR_CODES.STAGED_FILE_MISSING,
          message: `Staged file "${item.filename}" could not be found in persistent durable storage.`,
        },
      };
    }

    await stagingStore.markAttachmentUploading(item.id, serverDraftId);

    // Note on upload retry / harmless server orphan cleanup:
    // Outpost stores uploaded draft files staged (`attached = 0`) without bumping the
    // draft ETag. Only files referenced by the subsequent `PUT` (`attachments` list or
    // `body_html` `content_url`) are attached and sent; if a network drop forces an
    // upload retry after the server stored an earlier copy, the unreferenced orphan
    // row is harmlessly removed by the server's cleanup triggers when the draft is
    // sent or discarded.
    const uploadPath = `/api/v1/mail/drafts/${encodeURIComponent(serverDraftId)}/attachments?name=${encodeURIComponent(item.filename)}&inline=${item.isInline ? 'true' : 'false'}`;
    const bodyBytes = new Uint8Array(bytes.byteLength);
    bodyBytes.set(bytes);

    const response = await ctx.sendRequest(uploadPath, {
      method: 'POST',
      includeIdempotencyKey: false,
      includeIfMatch: false,
      headers: {
        'Content-Type': item.contentType,
      },
      body: bodyBytes,
    });
    const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
    if (outcome.kind !== 'succeeded') {
      if (outcome.kind === 'permanent_failed' || outcome.kind === 'conflict') {
        await stagingStore.markAttachmentFailed(item.id);
      }
      return { ok: false, outcome };
    }

    const uploaded = extractUploadedAttachment(outcome.data);
    if (!uploaded) {
      await stagingStore.markAttachmentFailed(item.id);
      return {
        ok: false,
        outcome: {
          kind: 'permanent_failed',
          code: 'invalid_attachment_response',
          message: 'Server returned an invalid draft attachment upload response.',
        },
      };
    }

    await stagingStore.markAttachmentUploaded(item.id, {
      serverDraftId,
      serverAttachmentId: uploaded.id,
      serverContentUrl: uploaded.contentUrl,
      // Retain local staged bytes until the subsequent draft PUT succeeds.
      deleteLocalBytes: false,
    });
    uploadedAny = true;
  }

  const all = await stagingStore.listStagedAttachmentsForDraft(localDraftId);
  return { ok: true, attachments: all, uploadedAny };
}

async function fetchFreshDraftEtag(
  ctx: PendingReplayContext<unknown>,
  stagingStore: DurableMailStagingStore,
  serverDraftId: string,
  localDraftId: string | null,
): Promise<
  | { readonly ok: true; readonly etag: string | null }
  | { readonly ok: false; readonly outcome: PendingReplayOutcome }
> {
  const response = await ctx.sendRequest(
    `/api/v1/mail/drafts/${encodeURIComponent(serverDraftId)}`,
    {
      method: 'GET',
      includeIdempotencyKey: false,
      includeIfMatch: false,
    },
  );
  const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
  if (outcome.kind !== 'succeeded') {
    return { ok: false, outcome };
  }
  const { etag } = extractDraftIdAndEtag(outcome.data, outcome.etag);
  if (localDraftId) {
    await stagingStore.upsertDraftLink({
      localDraftId,
      serverDraftId,
      etag,
      etagTrusted: Boolean(etag),
    });
  }
  return { ok: true, etag };
}

function buildSimpleTriageRule(config: {
  readonly action: MailTriageSimpleAction;
  readonly serverAction: string;
  readonly description: string;
  readonly lateReplayPolicy: string;
  readonly conflictPolicy: string;
  readonly requireDestinationFolder?: boolean;
}): PendingActionReplayRule<MailTriageActionPayload> {
  return {
    action: config.action,
    description: config.description,
    lateReplayPolicy: config.lateReplayPolicy,
    conflictPolicy: config.conflictPolicy,
    execute: async (ctx) => {
      const checked = normalizeMessageIdsSnapshot(ctx.record.payload);
      if (!checked.ok) {
        return {
          kind: 'permanent_failed',
          code: checked.code,
          message: checked.message,
        };
      }

      const destinationFolderId = ctx.record.payload.destinationFolderId?.trim();
      if (config.requireDestinationFolder && !destinationFolderId) {
        return {
          kind: 'permanent_failed',
          code: MAIL_QUEUE_ERROR_CODES.DESTINATION_FOLDER_REQUIRED,
          message: 'Mail move action requires a non-empty destinationFolderId.',
        };
      }

      const body: Record<string, unknown> = {
        action: config.serverAction,
        message_ids: checked.messageIds,
      };
      if (destinationFolderId) {
        body.destination_folder_id = destinationFolderId;
      }

      const response = await ctx.sendRequest('/api/v1/mail/messages/actions', {
        method: 'POST',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        jsonBody: body,
      });
      return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
    },
  };
}

/**
 * Registers all Wave 1 written Mail `Pending Changes` replay rules on `registry`
 * (ADR-0036 / #1088):
 * - Mail triage (absolute state, explicit snapshotted `message_ids`, never `conversation_ids`)
 * - Offline draft creation with `Idempotency-Key` + `mail_draft_idempotency` capability gate
 * - Draft update with chained staged attachment/inline-image upload, placeholder rewrite,
 *   and fresh `GET` ETag fetch after replayed creates
 * - Queued send with 24h auto-replay ceiling, ≥24h manual re-confirm reusing recorded draft ID,
 *   `ErrScheduleTimePassed` -> `waiting_user` Send now / Reschedule, and `calendar_invite`
 *   foreground-only confirmation hold
 * - Single-event invitation reply with `Idempotency-Key` + `mail_invitation_idempotency` gate
 *
 * Returns an unregister callback removing all registered Mail rules cleanly.
 */
export function registerMailReplayRules(
  registry: PendingChangesRegistry,
  deps: MailReplayRulesDeps,
): () => void {
  const { stagingStore, getCapabilities, capabilityMinServerVersions } = deps;
  const getAppState = deps.getAppState ?? (() => 'foreground' as const);

  const rules: PendingActionReplayRule<unknown>[] = [
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.MARK_READ,
      serverAction: 'mark_read',
      description:
        'Marks an explicit snapshot of message_ids as read (absolute state, never toggle) via POST /api/v1/mail/messages/actions.',
      lateReplayPolicy:
        'Applies absolute mark_read only to the snapshotted message_ids; newly arrived replies in the same conversation stay unread. Already-read messages are a safe no-op.',
      conflictPolicy:
        '404/409/422 errors mark only this item stuck without blocking other queued mail changes.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.MARK_UNREAD,
      serverAction: 'mark_unread',
      description:
        'Marks an explicit snapshot of message_ids as unread (absolute state, never toggle) via POST /api/v1/mail/messages/actions.',
      lateReplayPolicy:
        'Applies absolute mark_unread only to the snapshotted message_ids; already-unread messages are a safe no-op.',
      conflictPolicy:
        '404/409/422 errors mark only this item stuck without blocking other queued mail changes.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.PIN,
      serverAction: 'pin',
      description:
        'Pins an explicit snapshot of message_ids via POST /api/v1/mail/messages/actions (action: "pin").',
      lateReplayPolicy:
        'Pins only the snapshotted message_ids; already-pinned messages are idempotent.',
      conflictPolicy:
        '404/409/422 errors mark only this item stuck without blocking other queued mail changes.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.UNPIN,
      serverAction: 'unpin',
      description:
        'Unpins an explicit snapshot of message_ids via POST /api/v1/mail/messages/actions (action: "unpin").',
      lateReplayPolicy:
        'Unpins only the snapshotted message_ids; already-unpinned messages are idempotent.',
      conflictPolicy:
        '404/409/422 errors mark only this item stuck without blocking other queued mail changes.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.STAR,
      serverAction: 'flag',
      description:
        'Stars (flags) an explicit snapshot of message_ids via POST /api/v1/mail/messages/actions (action: "flag").',
      lateReplayPolicy:
        'Applies absolute flag state only to the snapshotted message_ids; already-starred messages are idempotent.',
      conflictPolicy:
        '404/409/422 errors mark only this item stuck without blocking other queued mail changes.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.UNSTAR,
      serverAction: 'unflag',
      description:
        'Unstars (unflags) an explicit snapshot of message_ids via POST /api/v1/mail/messages/actions (action: "unflag").',
      lateReplayPolicy:
        'Clears flag state only on the snapshotted message_ids; already-unstarred messages are idempotent.',
      conflictPolicy:
        '404/409/422 errors mark only this item stuck without blocking other queued mail changes.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.ARCHIVE,
      serverAction: 'archive',
      description:
        'Archives an explicit snapshot of message_ids via POST /api/v1/mail/messages/actions (action: "archive"), never conversation_ids.',
      lateReplayPolicy:
        'Archives strictly the snapshotted message_ids so late replay never swallows newly arrived replies in the same conversation.',
      conflictPolicy:
        '404/409/422 (e.g. missing Archive role or concurrent move) marks only this item stuck without blocking other items.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.MOVE,
      serverAction: 'move',
      description:
        'Moves an explicit snapshot of message_ids to destination_folder_id via POST /api/v1/mail/messages/actions (action: "move").',
      lateReplayPolicy:
        'Moves strictly the snapshotted message_ids to destination_folder_id so newly arrived replies remain untouched.',
      conflictPolicy:
        '404 (deleted folder/message) or 409 (mail_message_moving) marks only this item stuck without blocking other items.',
      requireDestinationFolder: true,
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.TRASH,
      serverAction: 'trash',
      description:
        'Moves an explicit snapshot of message_ids to Trash via POST /api/v1/mail/messages/actions (action: "trash"), never Delete forever.',
      lateReplayPolicy:
        'Trashes strictly the snapshotted message_ids so newly arrived replies in the same thread are never trashed by a late replay.',
      conflictPolicy:
        '404/409/422 marks only this item stuck without blocking other items; permanent deletion stays online-only.',
    }) as PendingActionReplayRule<unknown>,
    buildSimpleTriageRule({
      action: MAIL_PENDING_ACTIONS.MARK_SPAM,
      serverAction: 'spam',
      description:
        'Marks an explicit snapshot of message_ids as spam via POST /api/v1/mail/messages/actions (action: "spam").',
      lateReplayPolicy:
        'Moves strictly the snapshotted message_ids to Spam without sweeping newly arrived replies.',
      conflictPolicy:
        '404/409/422 marks only this item stuck without blocking other items; Empty Spam stays online-only.',
    }) as PendingActionReplayRule<unknown>,

    // Snooze (explicit snapshotted message_ids -> POST /api/v1/mail/snoozes)
    ({
      action: MAIL_PENDING_ACTIONS.SNOOZE,
      description:
        'Snoozes an explicit snapshot of message_ids until wake_at via POST /api/v1/mail/snoozes (never conversation_ids).',
      lateReplayPolicy:
        'Snoozes strictly the snapshotted message_ids. If wake_at has already passed by the time replay runs (422 mail_snooze_time_passed), transitions to waiting_user so the User can pick a new time or discard.',
      conflictPolicy:
        '422 mail_snooze_time_passed transitions to waiting_user; 404/409/other 422 errors mark only this item stuck without blocking other items.',
      execute: async (ctx: PendingReplayContext<MailSnoozePayload>) => {
        const checked = normalizeMessageIdsSnapshot(ctx.record.payload);
        if (!checked.ok) {
          return {
            kind: 'permanent_failed',
            code: checked.code,
            message: checked.message,
          };
        }
        const wakeAt = ctx.record.payload.wakeAt?.trim();
        if (!wakeAt) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'Mail snooze action requires a valid RFC 3339 wakeAt timestamp.',
          };
        }
        const response = await ctx.sendRequest('/api/v1/mail/snoozes', {
          method: 'POST',
          includeIdempotencyKey: false,
          includeIfMatch: false,
          jsonBody: {
            message_ids: checked.messageIds,
            wake_at: wakeAt,
          },
        });
        const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
        if (
          outcome.kind === 'permanent_failed' &&
          outcome.statusCode === 422 &&
          outcome.code === MAIL_QUEUE_ERROR_CODES.SNOOZE_TIME_PASSED
        ) {
          return {
            kind: 'waiting_user',
            code: MAIL_QUEUE_ERROR_CODES.SNOOZE_TIME_PASSED,
            message: 'Snooze wake time has already passed. Pick a new time or discard.',
          };
        }
        return outcome;
      },
    } satisfies PendingActionReplayRule<MailSnoozePayload>) as PendingActionReplayRule<unknown>,

    // Draft create (POST /api/v1/mail/drafts with Idempotency-Key gated on mail_draft_idempotency)
    ({
      action: MAIL_PENDING_ACTIONS.DRAFT_CREATE,
      description:
        'Creates an offline Mail draft via POST /api/v1/mail/drafts with a UUID Idempotency-Key (gated on mail_draft_idempotency) and records its durable localDraftId -> serverDraftId mapping.',
      lateReplayPolicy:
        'On a server advertising mail_draft_idempotency, retries send the same UUID Idempotency-Key. Because a replayed create returns the creation-time draft copy, any retried/previously-dispatched create records the draft as "draft ID known, ETag unknown" (etagTrusted = false) so the next PUT fetches GET /api/v1/mail/drafts/{id} first. On an older server lacking mail_draft_idempotency, unconfirmed creates never auto-replay and wait for explicit user confirmation.',
      conflictPolicy:
        'Missing mail_draft_idempotency marks waiting_user with "Needs Outpost server X or later" and manual retry. Validation or 404/403 failures mark failed without blocking other items.',
      execute: async (ctx: PendingReplayContext<MailDraftCreatePayload>) => {
        const { localDraftId, draft, manualConfirmWithoutIdempotency } = ctx.record.payload;
        if (!localDraftId || !localDraftId.trim()) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'mail.draft.create requires a non-empty localDraftId.',
          };
        }

        const existingLink = await stagingStore.getDraftLink(localDraftId);
        if (existingLink?.serverDraftId) {
          // Already created on the server prior to a crash before queue removal.
          return {
            kind: 'succeeded',
            data: { id: existingLink.serverDraftId, etag: existingLink.etag },
            etag: existingLink.etag,
          };
        }

        const supportsDraftIdempotency = hasCapability(
          getCapabilities(),
          MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
        );
        // Only treat a prior attempt as having hit the server if `createDispatched`
        // was durably persisted right before an actual HTTP POST (not when a prior
        // attempt merely transitioned to `waiting_user` before dispatching).
        const alreadyDispatchedBefore = existingLink?.createDispatched === true;
        const hasInvite = hasDraftCalendarInvite(draft);

        if (!supportsDraftIdempotency) {
          const gateNotice = capabilityNoticeFor(
            MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
            capabilityMinServerVersions,
          );
          if (alreadyDispatchedBefore) {
            return {
              kind: 'waiting_user',
              code: MAIL_QUEUE_ERROR_CODES.UNCONFIRMED_CREATE_WITHOUT_IDEMPOTENCY,
              message: `${gateNotice}. Previous draft creation attempt was interrupted without idempotency protection; review before retrying manually.`,
            };
          }
          if (!manualConfirmWithoutIdempotency) {
            return {
              kind: 'waiting_user',
              code: MAIL_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_DRAFT_IDEMPOTENCY,
              message: `${gateNotice}. Confirm manual retry to save this offline draft without idempotency protection.`,
            };
          }
        }

        // Persist `createDispatched = true` BEFORE network dispatch so any mid-flight
        // crash or retry knows the next 201 may be a creation-time replay copy (or an
        // unconfirmed create on an older server).
        await stagingStore.upsertDraftLink({
          localDraftId,
          createDispatched: true,
          createIdempotencyKey: supportsDraftIdempotency ? ctx.record.idempotencyKey : null,
          hasCalendarInvite: hasInvite,
        });

        const response = await ctx.sendRequest('/api/v1/mail/drafts', {
          method: 'POST',
          includeIdempotencyKey: supportsDraftIdempotency,
          includeIfMatch: false,
          jsonBody: draft,
        });
        const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
        if (outcome.kind !== 'succeeded') {
          return outcome;
        }

        const { id: createdDraftId, etag: createdEtag } = extractDraftIdAndEtag(
          outcome.data,
          outcome.etag,
        );
        if (!createdDraftId) {
          return {
            kind: 'permanent_failed',
            code: 'invalid_draft_response',
            message: 'Server draft creation response did not include a draft id.',
          };
        }

        // Replayed create returns creation-time copy: treat as "draft ID known, ETag unknown"
        // so the next PUT fetches GET /api/v1/mail/drafts/{id} before overwriting.
        const etagTrusted = !alreadyDispatchedBefore && Boolean(createdEtag);
        await stagingStore.upsertDraftLink({
          localDraftId,
          serverDraftId: createdDraftId,
          etag: etagTrusted ? createdEtag : null,
          etagTrusted,
          hasCalendarInvite: hasInvite,
        });
        await stagingStore.bindStagedAttachmentsToServerDraft(localDraftId, createdDraftId);

        return outcome;
      },
    } satisfies PendingActionReplayRule<MailDraftCreatePayload>) as PendingActionReplayRule<unknown>,

    // Draft update + chained staged attachment/inline-image upload (PUT /api/v1/mail/drafts/{id})
    ({
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      description:
        'Uploads any durably staged inline images/attachments for a draft (POST .../attachments?inline=true), rewrites local inline placeholders in body_html, fetches a fresh ETag via GET /api/v1/mail/drafts/{id} when unknown, and saves via PUT /api/v1/mail/drafts/{id} with If-Match.',
      lateReplayPolicy:
        'Flushes un-uploaded staged files first (an interrupted upload retry may leave an unreferenced staged row on the server that Outpost cleans up harmlessly when the draft is sent or discarded), rewrites placeholders deterministically, fetches fresh ETag when etagTrusted is false, and applies the draft save with If-Match.',
      conflictPolicy:
        '412 marks conflict (and clears etagTrusted) with current_etag for resolution; 404 marks permanent_failed without blocking other queued items.',
      execute: async (ctx: PendingReplayContext<MailDraftUpdatePayload>) => {
        const { localDraftId, draft } = ctx.record.payload;
        const linkByLocal = localDraftId ? await stagingStore.getDraftLink(localDraftId) : null;
        const resolvedServerDraftId =
          ctx.record.payload.serverDraftId?.trim() || linkByLocal?.serverDraftId || null;

        if (!resolvedServerDraftId) {
          return {
            kind: 'permanent_failed',
            code: MAIL_QUEUE_ERROR_CODES.DRAFT_NOT_CREATED,
            message: 'Draft has no server draft ID yet; create the draft before updating.',
          };
        }

        const link =
          linkByLocal ?? (await stagingStore.getDraftLinkByServerId(resolvedServerDraftId));
        const effectiveLocalKey = localDraftId?.trim() || link?.localDraftId || null;

        let effectiveDraft = draft;
        if (effectiveLocalKey) {
          const flushResult = await flushStagedAttachmentsForDraft(
            ctx,
            stagingStore,
            effectiveLocalKey,
            resolvedServerDraftId,
          );
          if (!flushResult.ok) {
            return flushResult.outcome;
          }
          effectiveDraft = applyStagedUploadsToDraftBody(draft, flushResult.attachments);
        }

        let effectiveEtag: string | null = ctx.record.ifMatch?.trim() || null;
        if (!effectiveEtag) {
          if (link?.etag && link.etagTrusted) {
            effectiveEtag = link.etag;
          } else {
            const fresh = await fetchFreshDraftEtag(
              ctx,
              stagingStore,
              resolvedServerDraftId,
              effectiveLocalKey,
            );
            if (!fresh.ok) {
              return fresh.outcome;
            }
            effectiveEtag = fresh.etag;
          }
        }

        const response = await ctx.sendRequest(
          `/api/v1/mail/drafts/${encodeURIComponent(resolvedServerDraftId)}`,
          {
            method: 'PUT',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: effectiveEtag ? { 'If-Match': effectiveEtag } : undefined,
            jsonBody: effectiveDraft,
          },
        );
        const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });

        if (outcome.kind === 'conflict' && effectiveLocalKey) {
          await stagingStore.upsertDraftLink({
            localDraftId: effectiveLocalKey,
            serverDraftId: resolvedServerDraftId,
            etag: outcome.currentEtag ?? null,
            etagTrusted: false,
          });
        } else if (outcome.kind === 'succeeded' && effectiveLocalKey) {
          const { etag: savedEtag } = extractDraftIdAndEtag(outcome.data, outcome.etag);
          await stagingStore.deleteUploadedLocalBytesForDraft(effectiveLocalKey);
          await stagingStore.upsertDraftLink({
            localDraftId: effectiveLocalKey,
            serverDraftId: resolvedServerDraftId,
            etag: savedEtag,
            etagTrusted: Boolean(savedEtag),
            hasCalendarInvite: hasDraftCalendarInvite(effectiveDraft),
          });
        }

        return outcome;
      },
    } satisfies PendingActionReplayRule<MailDraftUpdatePayload>) as PendingActionReplayRule<unknown>,

    // Queued send (POST /api/v1/mail/drafts/{id}/send)
    ({
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      description:
        'Sends a queued draft via POST /api/v1/mail/drafts/{id}/send with a step-specific UUID Idempotency-Key (exact-once SMTP delivery) and optional If-Match.',
      lateReplayPolicy:
        'Auto-replays within 24 hours of enqueue. Past 24 hours, transitions to waiting_user for explicit manual re-confirmation reusing the recorded serverDraftId so no duplicate draft is ever created. Drafts carrying calendar_invite NEVER auto-send in the background or without explicit foreground confirmation (ADR-0036). Late scheduled sends hitting ErrScheduleTimePassed transition to waiting_user with Send now / Reschedule choices.',
      conflictPolicy:
        '412 marks conflict without blocking other items; 422 mail_schedule_time_passed, >=24h expiry, and calendar_invite holds transition cleanly to waiting_user; 404/other 4xx mark permanent_failed without blocking other items.',
      execute: async (ctx: PendingReplayContext<MailDraftSendPayload>) => {
        const payload = ctx.record.payload;
        const linkByLocal = payload.localDraftId
          ? await stagingStore.getDraftLink(payload.localDraftId)
          : null;
        const resolvedServerDraftId =
          payload.serverDraftId?.trim() || linkByLocal?.serverDraftId || null;
        const link =
          linkByLocal ??
          (resolvedServerDraftId
            ? await stagingStore.getDraftLinkByServerId(resolvedServerDraftId)
            : null);
        const effectiveLocalKey = payload.localDraftId?.trim() || link?.localDraftId || null;

        // Hard rule (ADR-0036): Drafts carrying calendar_invite NEVER auto-send in the
        // background and always require explicit foreground confirmation.
        const hasCalendarInvite = Boolean(
          payload.hasCalendarInvite ||
            link?.hasCalendarInvite ||
            hasDraftCalendarInvite(payload.draftForStagedFlush),
        );
        if (hasCalendarInvite) {
          if (!payload.foregroundSendConfirmed || getAppState() !== 'foreground') {
            return {
              kind: 'waiting_user',
              code: MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
              message:
                'Emails with calendar invites never send automatically. Review and confirm while Outpost is open.',
            };
          }
        }

        // 24-hour auto-replay ceiling: past 24 hours, wait for explicit manual re-confirm
        // reusing the recorded serverDraftId.
        const referenceIso = payload.manualReconfirmedAt?.trim() || ctx.record.createdAt;
        const referenceMs = Date.parse(referenceIso);
        if (
          Number.isFinite(referenceMs) &&
          ctx.nowMs() - referenceMs >= MAIL_SEND_AUTO_REPLAY_WINDOW_MS
        ) {
          return {
            kind: 'waiting_user',
            code: MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H,
            message:
              'This email has been waiting to send for over 24 hours. Review and confirm to send now.',
          };
        }

        if (!resolvedServerDraftId) {
          return {
            kind: 'permanent_failed',
            code: MAIL_QUEUE_ERROR_CODES.DRAFT_NOT_CREATED,
            message: 'Draft has no recorded server draft ID; create the draft before sending.',
          };
        }

        let currentEtag: string | null = ctx.record.ifMatch?.trim() || null;

        // If any staged inline images/attachments exist for this draft (including items
        // already uploaded on an earlier attempt whose PUT failed with a transient error),
        // finish uploading any pending files, rewrite placeholders, fetch a fresh ETag if
        // needed, and PUT the draft BEFORE calling POST /send. Only remove staged rows and
        // bytes after PUT succeeds so a 503 retry never skips PUT.
        if (effectiveLocalKey) {
          const existingStaged = await stagingStore.listStagedAttachmentsForDraft(effectiveLocalKey);
          if (existingStaged.length > 0) {
            const flushResult = await flushStagedAttachmentsForDraft(
              ctx,
              stagingStore,
              effectiveLocalKey,
              resolvedServerDraftId,
            );
            if (!flushResult.ok) {
              return flushResult.outcome;
            }
            if (payload.draftForStagedFlush) {
              let putEtag = currentEtag ?? (link?.etagTrusted ? link.etag : null);
              if (!putEtag) {
                const fresh = await fetchFreshDraftEtag(
                  ctx,
                  stagingStore,
                  resolvedServerDraftId,
                  effectiveLocalKey,
                );
                if (!fresh.ok) {
                  return fresh.outcome;
                }
                putEtag = fresh.etag;
              }
              const rewritten = applyStagedUploadsToDraftBody(
                payload.draftForStagedFlush,
                flushResult.attachments,
              );
              const putResp = await ctx.sendRequest(
                `/api/v1/mail/drafts/${encodeURIComponent(resolvedServerDraftId)}`,
                {
                  method: 'PUT',
                  includeIdempotencyKey: false,
                  includeIfMatch: false,
                  headers: putEtag ? { 'If-Match': putEtag } : undefined,
                  jsonBody: rewritten,
                },
              );
              const putOutcome = await classifyHttpReplayResponse(putResp, { nowMs: ctx.nowMs() });
              if (putOutcome.kind !== 'succeeded') {
                if (putOutcome.kind === 'conflict') {
                  await stagingStore.upsertDraftLink({
                    localDraftId: effectiveLocalKey,
                    serverDraftId: resolvedServerDraftId,
                    etag: putOutcome.currentEtag ?? null,
                    etagTrusted: false,
                  });
                }
                return putOutcome;
              }
              const { etag: savedEtag } = extractDraftIdAndEtag(putOutcome.data, putOutcome.etag);
              currentEtag = savedEtag;
              await stagingStore.upsertDraftLink({
                localDraftId: effectiveLocalKey,
                serverDraftId: resolvedServerDraftId,
                etag: savedEtag,
                etagTrusted: Boolean(savedEtag),
              });
              await stagingStore.cleanupDraftStaging(effectiveLocalKey, { keepDraftLink: true });
            }
          }
        }

        if (!currentEtag) {
          const latestLink = effectiveLocalKey
            ? await stagingStore.getDraftLink(effectiveLocalKey)
            : link;
          if (latestLink?.etag && latestLink.etagTrusted) {
            currentEtag = latestLink.etag;
          } else if (latestLink && !latestLink.etagTrusted) {
            const fresh = await fetchFreshDraftEtag(
              ctx,
              stagingStore,
              resolvedServerDraftId,
              effectiveLocalKey,
            );
            if (!fresh.ok) {
              return fresh.outcome;
            }
            currentEtag = fresh.etag;
          }
        }

        const sendBody: Record<string, unknown> = {};
        if (payload.deliverAt !== undefined && payload.deliverAt !== null && payload.deliverAt.trim()) {
          sendBody.deliver_at = payload.deliverAt.trim();
        }
        if (payload.followUpSet || payload.followUp !== undefined) {
          sendBody.follow_up = payload.followUp ?? null;
        }

        const response = await ctx.sendRequest(
          `/api/v1/mail/drafts/${encodeURIComponent(resolvedServerDraftId)}/send`,
          {
            method: 'POST',
            includeIdempotencyKey: true,
            includeIfMatch: false,
            headers: currentEtag ? { 'If-Match': currentEtag } : undefined,
            ...(Object.keys(sendBody).length > 0 ? { jsonBody: sendBody } : {}),
          },
        );
        const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });

        if (
          outcome.kind === 'permanent_failed' &&
          outcome.statusCode === 422 &&
          outcome.code === MAIL_QUEUE_ERROR_CODES.SCHEDULE_TIME_PASSED
        ) {
          return {
            kind: 'waiting_user',
            code: MAIL_QUEUE_ERROR_CODES.SCHEDULE_TIME_PASSED,
            message: 'The scheduled send time has passed. Choose Send now or Reschedule.',
          };
        }

        if (outcome.kind === 'conflict' && effectiveLocalKey) {
          await stagingStore.upsertDraftLink({
            localDraftId: effectiveLocalKey,
            serverDraftId: resolvedServerDraftId,
            etag: outcome.currentEtag ?? null,
            etagTrusted: false,
          });
        }

        if (outcome.kind === 'succeeded' && effectiveLocalKey) {
          await stagingStore.cleanupDraftStaging(effectiveLocalKey);
        }

        return outcome;
      },
    } satisfies PendingActionReplayRule<MailDraftSendPayload>) as PendingActionReplayRule<unknown>,

    // Single-event invitation reply (POST /api/v1/mail/messages/{id}/invitation/response)
    ({
      action: MAIL_PENDING_ACTIONS.INVITATION_RESPOND,
      description:
        'Replies to a single-event email calendar invitation via POST /api/v1/mail/messages/{id}/invitation/response with a UUID Idempotency-Key (gated on mail_invitation_idempotency).',
      lateReplayPolicy:
        'Replays the same UUID Idempotency-Key within 24 hours so retries return the stored response and never send duplicate organizer emails. Recurring invitations, counter-proposals (METHOD:COUNTER), and organizer accept/decline stay strictly online-only.',
      conflictPolicy:
        'Missing mail_invitation_idempotency transitions to waiting_user with "Needs Outpost server X or later". 404/409/422 errors mark only this item stuck without blocking other queued changes.',
      execute: async (ctx: PendingReplayContext<MailInvitationRespondPayload>) => {
        const { messageId, status, calendarId, isRecurring, manualConfirmWithoutIdempotency } =
          ctx.record.payload;
        if (isRecurring) {
          return {
            kind: 'permanent_failed',
            code: MAIL_QUEUE_ERROR_CODES.RECURRING_INVITATION_ONLINE_ONLY,
            message: 'Recurring calendar invitation replies are online-only and cannot be queued.',
          };
        }
        if (!messageId || !messageId.trim()) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'mail.invitation.respond requires a non-empty messageId.',
          };
        }
        if (status !== 'accepted' && status !== 'tentative' && status !== 'declined') {
          return {
            kind: 'permanent_failed',
            code: MAIL_QUEUE_ERROR_CODES.INVALID_INVITATION_STATUS,
            message: `Invalid invitation response status "${String(status)}".`,
          };
        }

        const supportsInvitationIdempotency = hasCapability(
          getCapabilities(),
          MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
        );
        if (!supportsInvitationIdempotency && !manualConfirmWithoutIdempotency) {
          const gateNotice = capabilityNoticeFor(
            MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
            capabilityMinServerVersions,
          );
          return {
            kind: 'waiting_user',
            code: MAIL_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_INVITATION_IDEMPOTENCY,
            message: `${gateNotice}. Offline invitation reply requires idempotency support to prevent duplicate organizer emails.`,
          };
        }

        const body: Record<string, unknown> = { status };
        if (calendarId && calendarId.trim()) {
          body.calendar_id = calendarId.trim();
        }

        const response = await ctx.sendRequest(
          `/api/v1/mail/messages/${encodeURIComponent(messageId.trim())}/invitation/response`,
          {
            method: 'POST',
            includeIdempotencyKey: supportsInvitationIdempotency,
            includeIfMatch: false,
            jsonBody: body,
          },
        );
        return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      },
    } satisfies PendingActionReplayRule<MailInvitationRespondPayload>) as PendingActionReplayRule<unknown>,
  ];

  const unregisters = rules.map((rule) => registry.register(rule));
  return () => {
    for (const unregister of unregisters) {
      unregister();
    }
  };
}

export interface EnqueueMailTriageInput {
  readonly action: MailTriageSimpleAction;
  /** Explicit snapshot of message IDs (`msg_...`). Never `conversation_ids`. */
  readonly messageIds: readonly string[];
  readonly destinationFolderId?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueMailTriageAction(
  engine: PendingChangesEngine,
  input: EnqueueMailTriageInput,
): Promise<PendingChangeRecord> {
  assertMailActionQueueable(input.action);
  const checked = normalizeMessageIdsSnapshot({ messageIds: input.messageIds });
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  if (input.action === MAIL_PENDING_ACTIONS.MOVE && !input.destinationFolderId?.trim()) {
    throw new Error('Mail move action requires a non-empty destinationFolderId.');
  }
  const primaryId = checked.messageIds[0]!;
  return engine.enqueue<MailTriageActionPayload>({
    itemKey: `mail_msg:${primaryId}`,
    entityType: 'mail_message',
    entityId: primaryId,
    action: input.action,
    payload: {
      messageIds: checked.messageIds,
      ...(input.destinationFolderId?.trim()
        ? { destinationFolderId: input.destinationFolderId.trim() }
        : {}),
    },
    displayLabel: input.displayLabel ?? null,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueMailSnoozeInput {
  readonly messageIds: readonly string[];
  readonly wakeAt: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueMailSnooze(
  engine: PendingChangesEngine,
  input: EnqueueMailSnoozeInput,
): Promise<PendingChangeRecord> {
  const checked = normalizeMessageIdsSnapshot({ messageIds: input.messageIds });
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  const wakeAt = input.wakeAt.trim();
  if (!wakeAt) {
    throw new Error('Mail snooze requires a non-empty wakeAt RFC 3339 timestamp.');
  }
  const primaryId = checked.messageIds[0]!;
  return engine.enqueue<MailSnoozePayload>({
    itemKey: `mail_msg:${primaryId}`,
    entityType: 'mail_message',
    entityId: primaryId,
    action: MAIL_PENDING_ACTIONS.SNOOZE,
    payload: {
      messageIds: checked.messageIds,
      wakeAt,
    },
    displayLabel: input.displayLabel ?? null,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueOfflineDraftChainInput {
  readonly localDraftId?: string;
  /** Optional chain seed UUID used to derive distinct create/send step UUIDs. */
  readonly chainSeedUuid?: string;
  readonly draft: MailDraftBodyPayload;
  /** When `true`, also queues `mail.draft.send` FIFO behind `mail.draft.create`. */
  readonly send?: boolean;
  readonly deliverAt?: string | null;
  readonly followUp?: Record<string, unknown> | null;
  readonly followUpSet?: boolean;
  readonly displayLabel?: string | null;
  readonly onAfterCreateDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
  readonly onAfterSendDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export interface EnqueueOfflineDraftChainResult {
  readonly localDraftId: string;
  readonly itemKey: string;
  readonly chainSeedUuid: string;
  readonly createIdempotencyKey: string;
  readonly sendIdempotencyKey: string;
  readonly createRecord: PendingChangeRecord;
  readonly sendRecord: PendingChangeRecord | null;
}

/**
 * Enqueues an offline draft create (and optional chained send) using distinct
 * deterministically-derived RFC 4122 UUID `Idempotency-Key` values per step and
 * durable local-draft link state.
 */
export async function enqueueOfflineDraftChain(
  engine: PendingChangesEngine,
  stagingStore: DurableMailStagingStore,
  input: EnqueueOfflineDraftChainInput,
): Promise<EnqueueOfflineDraftChainResult> {
  const localDraftId = input.localDraftId?.trim() || `local_drf_${newIdempotencyKey()}`;
  const chainSeedUuid = input.chainSeedUuid?.trim() || newIdempotencyKey();
  const createIdempotencyKey = deriveStepIdempotencyKey(chainSeedUuid, 'create');
  const sendIdempotencyKey = deriveStepIdempotencyKey(chainSeedUuid, 'send');
  const itemKey = `mail_draft:${localDraftId}`;
  const hasCalendarInvite = hasDraftCalendarInvite(input.draft);

  await stagingStore.upsertDraftLink({
    localDraftId,
    createIdempotencyKey,
    sendIdempotencyKey,
    hasCalendarInvite,
  });

  const createRecord = await engine.enqueue<MailDraftCreatePayload>({
    itemKey,
    entityType: 'mail_draft',
    entityId: localDraftId,
    action: MAIL_PENDING_ACTIONS.DRAFT_CREATE,
    idempotencyKey: createIdempotencyKey,
    payload: {
      localDraftId,
      draft: input.draft,
    },
    displayLabel: input.displayLabel ?? (input.draft.subject ? `Save "${input.draft.subject}"` : 'Save draft'),
    onAfterDurableCommit: input.onAfterCreateDurableCommit,
  });

  let sendRecord: PendingChangeRecord | null = null;
  if (input.send) {
    sendRecord = await engine.enqueue<MailDraftSendPayload>({
      itemKey,
      entityType: 'mail_draft',
      entityId: localDraftId,
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      idempotencyKey: sendIdempotencyKey,
      payload: {
        localDraftId,
        hasCalendarInvite,
        ...(input.deliverAt !== undefined ? { deliverAt: input.deliverAt } : {}),
        ...(input.followUp !== undefined ? { followUp: input.followUp } : {}),
        ...(input.followUpSet !== undefined ? { followUpSet: input.followUpSet } : {}),
        draftForStagedFlush: input.draft,
      },
      displayLabel:
        input.displayLabel ??
        (input.draft.subject ? `Send "${input.draft.subject}"` : 'Send email'),
      onAfterDurableCommit: input.onAfterSendDurableCommit,
    });
  }

  return {
    localDraftId,
    itemKey,
    chainSeedUuid,
    createIdempotencyKey,
    sendIdempotencyKey,
    createRecord,
    sendRecord,
  };
}

export interface EnqueueSingleEventInvitationReplyInput {
  readonly messageId: string;
  readonly status: MailInvitationResponseStatus;
  readonly calendarId?: string;
  readonly isRecurring?: false;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export async function enqueueSingleEventInvitationReply(
  engine: PendingChangesEngine,
  input: EnqueueSingleEventInvitationReplyInput,
): Promise<PendingChangeRecord> {
  if (input.isRecurring) {
    throw new Error('Recurring calendar invitation replies are online-only and cannot be queued.');
  }
  const messageId = input.messageId.trim();
  if (!messageId) {
    throw new Error('Invitation reply requires a non-empty messageId.');
  }
  return engine.enqueue<MailInvitationRespondPayload>({
    itemKey: `mail_invitation:${messageId}`,
    entityType: 'mail_invitation',
    entityId: messageId,
    action: MAIL_PENDING_ACTIONS.INVITATION_RESPOND,
    payload: {
      messageId,
      status: input.status,
      ...(input.calendarId?.trim() ? { calendarId: input.calendarId.trim() } : {}),
      isRecurring: false,
    },
    displayLabel: input.displayLabel ?? `RSVP ${input.status}`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

function requireQueuedItem(
  engine: PendingChangesEngine,
  recordId: string,
  expectedAction: MailPendingAction,
): PendingChangeRecord {
  const item = engine.getSnapshot().items.find((row) => row.id === recordId);
  if (!item) {
    throw new Error(`Pending change "${recordId}" not found.`);
  }
  if (item.action !== expectedAction) {
    throw new Error(
      `Pending change "${recordId}" has action "${item.action}" (expected "${expectedAction}").`,
    );
  }
  return item;
}

/**
 * Explicitly confirms sending a queued draft carrying `calendar_invite`.
 * Enforces ADR-0036's foreground-only rule: refuses if the app is in the background.
 */
export async function confirmForegroundCalendarInviteSend(
  engine: PendingChangesEngine,
  recordId: string,
  getAppState: () => ForegroundAppState,
): Promise<PendingChangeRecord | null> {
  if (getAppState() !== 'foreground') {
    throw new Error(
      'Calendar invite emails can only be confirmed and sent while Outpost is in the foreground (ADR-0036).',
    );
  }
  const existing = requireQueuedItem(engine, recordId, MAIL_PENDING_ACTIONS.DRAFT_SEND);
  const payload = existing.payload as MailDraftSendPayload;
  return engine.retryItem(recordId, {
    payload: {
      ...payload,
      foregroundSendConfirmed: true,
    } satisfies MailDraftSendPayload,
  });
}

/**
 * Explicitly re-confirms sending a queued email that aged past the 24-hour
 * auto-replay window, reusing the already-recorded server draft ID so no
 * duplicate draft is created.
 */
export async function confirmExpiredQueuedSend(
  engine: PendingChangesEngine,
  recordId: string,
  nowIso: string = new Date().toISOString(),
): Promise<PendingChangeRecord | null> {
  const existing = requireQueuedItem(engine, recordId, MAIL_PENDING_ACTIONS.DRAFT_SEND);
  const payload = existing.payload as MailDraftSendPayload;
  return engine.retryItem(recordId, {
    payload: {
      ...payload,
      manualReconfirmedAt: nowIso,
    } satisfies MailDraftSendPayload,
  });
}

/**
 * Resolves a late scheduled send (`mail_schedule_time_passed`) by sending immediately.
 */
export async function resolveScheduledSendNow(
  engine: PendingChangesEngine,
  recordId: string,
): Promise<PendingChangeRecord | null> {
  const existing = requireQueuedItem(engine, recordId, MAIL_PENDING_ACTIONS.DRAFT_SEND);
  const payload = existing.payload as MailDraftSendPayload;
  const { deliverAt: _removed, ...rest } = payload;
  return engine.retryItem(recordId, {
    payload: {
      ...rest,
      deliverAt: null,
    } satisfies MailDraftSendPayload,
  });
}

/**
 * Resolves a late scheduled send (`mail_schedule_time_passed`) by picking a new future `deliverAt`.
 */
export async function resolveScheduledSendReschedule(
  engine: PendingChangesEngine,
  recordId: string,
  newDeliverAtIso: string,
): Promise<PendingChangeRecord | null> {
  const trimmed = newDeliverAtIso.trim();
  if (!trimmed) {
    throw new Error('Reschedule requires a non-empty future RFC 3339 deliverAt timestamp.');
  }
  const existing = requireQueuedItem(engine, recordId, MAIL_PENDING_ACTIONS.DRAFT_SEND);
  const payload = existing.payload as MailDraftSendPayload;
  return engine.retryItem(recordId, {
    payload: {
      ...payload,
      deliverAt: trimmed,
    } satisfies MailDraftSendPayload,
  });
}

/**
 * Explicitly confirms a manual draft create retry against an older server that
 * lacks `mail_draft_idempotency`.
 */
export async function confirmManualCreateWithoutIdempotency(
  engine: PendingChangesEngine,
  recordId: string,
): Promise<PendingChangeRecord | null> {
  const existing = requireQueuedItem(engine, recordId, MAIL_PENDING_ACTIONS.DRAFT_CREATE);
  const payload = existing.payload as MailDraftCreatePayload;
  return engine.retryItem(recordId, {
    payload: {
      ...payload,
      manualConfirmWithoutIdempotency: true,
    } satisfies MailDraftCreatePayload,
  });
}
