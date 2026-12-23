import { IDEMPOTENCY_KEY_HEADER } from '@outpost/api-client';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import {
  mergeCapabilities,
  normalizeCapabilities,
  type CapabilitySource,
} from '../auth/capabilities';
import {
  AUTH_LOCK_TIMEOUT_ERROR_CODE,
  createAuthStore,
  type RefreshSessionOptions,
} from '../auth/store';
import {
  createFileWipeInProgressMarkerStore,
  createSessionMetadataStore,
} from '../auth/wipe';
import type {
  AppTooOldDetails,
  OutpostRuntimeIdentity,
  RefreshTokenResult,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  isAbortError,
  normalizeInstanceUrl,
  parseAppTooOldResponse,
} from '../core/http';
import {
  buildStorageLayout,
  createDiskFullGuard,
  createDurableMailStagingStore,
  createDurableNotesStagingStore,
  createDurableWave2StagingStore,
  createExpoBinaryFileStore,
  createExpoSqliteDriver,
  createExpoStorageFilesystem,
  createExpoTextFileStore,
  getDefaultExpoStorageRoots,
  openCacheDatabase,
  openDurableDatabase,
  type CacheStore,
  type DurableMailStagingStore,
  type DurableStore,
  type PendingChangeRecord,
} from '../storage';
import { createSystemSyncClock, type SyncClock } from '../sync/types';
import {
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  registerMailReplayRules,
  type MailDraftCreatePayload,
  type MailDraftSendPayload,
  type MailDraftUpdatePayload,
} from './mail-replay-rules';
import {
  BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
  isSafeBackgroundReplay,
  parseBackgroundRefreshTrigger,
  parsePushNewMailWakePayload,
  readDeviceBackgroundConditions,
  runBackgroundRefresh,
  type BackgroundRefreshBudget,
  type BackgroundRefreshConditions,
  type BackgroundRefreshResult,
  type BackgroundRefreshStepHandlers,
  type BackgroundRefreshTrigger,
  type PushNewMailWakePayload,
} from './background-refresh';
import { registerCalendarReplayRules } from './calendar-replay-rules';
import { registerContactsReplayRules } from './contacts-replay-rules';
import { registerDriveReplayRules } from './drive-replay-rules';
import { createPendingChangesEngine } from './engine';
import { registerNoteReplayRules } from './notes-replay-rules';
import { createPendingChangesRegistry } from './registry';
import { registerTaskReplayRules } from './tasks-replay-rules';
import type { PendingReplayContext, PendingReplayOutcome, QueueAuthSession } from './types';
import {
  cancelAllWaitingMailReminders,
  cancelWaitingMailReminder,
  createExpoNotificationsAdapter,
  type WaitingMailReminderController,
  type WaitingReminderNotificationsAdapter,
} from './waiting-reminder';

export const BACKGROUND_MAIL_SEND_TASK_NAME = 'outpost-background-mail-send';
export const DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES = 15;
export const DEFAULT_BACKGROUND_PROCESSING_INTERVAL_MINUTES = 60;

/** Mirrors `outpost-background-refresh`'s status enum without eager native imports. */
export const BACKGROUND_TASK_STATUS = {
  Restricted: 1,
  Available: 2,
} as const;

/** Result codes returned from JS task execution back to `expo-task-manager` / native schedulers. */
export const BACKGROUND_TASK_RESULT = {
  Success: 1,
  Failed: 2,
} as const;

export type BackgroundTaskResultCode =
  (typeof BACKGROUND_TASK_RESULT)[keyof typeof BACKGROUND_TASK_RESULT];

export interface BackgroundTaskExecutionBody {
  readonly data?: unknown;
  readonly error?: unknown;
  readonly executionInfo?: {
    readonly eventId?: string;
    readonly taskName?: string;
    readonly appState?: string;
  };
}

export interface BackgroundTaskRegisterOptions {
  readonly minimumInterval?: number;
  readonly processingInterval?: number;
  readonly processingRequiresExternalPower?: boolean;
}

export interface BackgroundTaskExpirationEvent {
  readonly trigger?: string;
  readonly reference?: string;
}

export interface BackgroundMailSendTaskAdapter {
  defineTask(
    taskName: string,
    executor: (body?: BackgroundTaskExecutionBody) => Promise<number>,
  ): void;
  isTaskDefined(taskName: string): boolean;
  getStatusAsync(): Promise<number>;
  isTaskRegisteredAsync(taskName: string): Promise<boolean>;
  getTaskOptionsAsync?(taskName: string): Promise<BackgroundTaskRegisterOptions | null>;
  registerTaskAsync(
    taskName: string,
    options?: BackgroundTaskRegisterOptions,
  ): Promise<void>;
  unregisterTaskAsync(taskName: string): Promise<void>;
  addExpirationListener?(
    listener: (event?: BackgroundTaskExpirationEvent) => void,
  ): { remove(): void };
}

export interface BackgroundAuthSession {
  readonly state: QueueAuthSession['state'];
  readonly getAccessToken: QueueAuthSession['getAccessToken'];
  readonly refreshSession: (options?: RefreshSessionOptions) => Promise<RefreshTokenResult>;
}

export interface RunBackgroundMailSendPassOptions {
  readonly instanceUrl: string;
  readonly durableStore: DurableStore;
  readonly stagingStore: DurableMailStagingStore;
  readonly authSession: BackgroundAuthSession;
  readonly getCapabilities?: () => CapabilitySource;
  readonly fetchImpl?: typeof fetch;
  readonly clock?: SyncClock;
  readonly protocolRevision?: number;
  readonly signal?: AbortSignal;
  /** Cancels the ~2h local notification immediately when a queued email sends in background. */
  readonly reminderController?: Pick<
    WaitingMailReminderController,
    'cancelForQueuedEmail'
  > | null;
  /** Fallback notifications adapter used when `reminderController` is omitted (e.g. headless wakeup). */
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter | null;
  /** Invoked on HTTP 426 `app_too_old` (local data is preserved untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  /** Invoked on terminal auth revocation (`refresh_rejected` / `auth_revoked`). */
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
  /** Invoked when any row in `durable.db` was mutated so a mounted foreground queue can refresh. */
  readonly onQueueMutated?: () => void | Promise<void>;
}

export type BackgroundMailSendHaltReason =
  | 'app_too_old'
  | 'terminal_rejected'
  | 'transient_auth_error'
  | 'auth_lock_busy'
  | 'aborted'
  | null;

export interface BackgroundMailSendPassResult {
  readonly taskResult: 'success' | 'failed';
  readonly refreshedToken: boolean;
  readonly sentIds: readonly string[];
  readonly expiredIds: readonly string[];
  readonly skippedCalendarInviteIds: readonly string[];
  readonly waitingUserIds: readonly string[];
  readonly conflictIds: readonly string[];
  readonly failedIds: readonly string[];
  readonly retryableIds: readonly string[];
  readonly haltedReason: BackgroundMailSendHaltReason;
}

export type ActiveBackgroundMailSendProvider = () =>
  | RunBackgroundMailSendPassOptions
  | null
  | Promise<RunBackgroundMailSendPassOptions | null>;

interface ExpoTaskManagerLike {
  defineTask(
    taskName: string,
    executor: (body?: BackgroundTaskExecutionBody) => Promise<unknown>,
  ): void;
  isTaskDefined(taskName: string): boolean;
  isTaskRegisteredAsync(taskName: string): Promise<boolean>;
  getTaskOptionsAsync?(taskName: string): Promise<BackgroundTaskRegisterOptions | null>;
}

interface OutpostBackgroundRefreshLike {
  getStatusAsync(): Promise<number>;
  registerTaskAsync(
    taskName: string,
    options?: BackgroundTaskRegisterOptions,
  ): Promise<void>;
  unregisterTaskAsync(taskName: string): Promise<void>;
  addExpirationListener?(
    listener: (event?: BackgroundTaskExpirationEvent) => void,
  ): { remove(): void };
}

export interface PushNewMailWakeStepContext {
  readonly signal: AbortSignal;
  /** Same session, with every refresh bounded by the 3-second lock timeout. */
  readonly authSession: BackgroundAuthSession;
  readonly wake: PushNewMailWakePayload;
  readonly isForeground: () => boolean;
}

/**
 * Extra steps the mounted live runtime adds to each background wakeup: delta
 * catch-up, read prefetch, safe Pending Changes flush, new-mail push wake
 * prefetch, and foreground deferral (`ADR-0036` single SQLite writer). The
 * 24-hour mail send pass is always added by the task itself.
 */
export interface ActiveBackgroundRefreshSteps {
  readonly steps: Omit<BackgroundRefreshStepHandlers, 'mail_send'>;
  /** Lightweight new-mail push wake handler reusing the live runtime's open `cache.db` + `QueryClient`. */
  readonly runPushNewMailWake?: (
    context: PushNewMailWakeStepContext,
  ) => Promise<void | 'success' | 'failed'>;
  readonly readConditions?: () => Promise<BackgroundRefreshConditions>;
  /** When `true`, the app is open in the foreground and this wakeup defers to the active foreground sync engine. */
  readonly isForeground?: () => boolean;
  /** Optional nudge invoked when deferring to the active foreground sync engine. */
  readonly onDeferToForeground?: () => void | Promise<void>;
  /**
   * Called before the first step and after the last, around the whole wakeup, so
   * the live runtime can hold back anything unsafe (sends, invitations, guest
   * notices) its own queue might start while the wakeup runs, and bound sign-in
   * refreshes to the 3-second lock limit.
   */
  readonly begin?: () => void;
  readonly end?: () => void;
}

export type ActiveBackgroundRefreshProvider = () => ActiveBackgroundRefreshSteps | null;

let activeRuntimeProvider: ActiveBackgroundMailSendProvider | null = null;
let activeRefreshProvider: ActiveBackgroundRefreshProvider | null = null;
let backgroundForegroundStateReader: (() => boolean) | null = null;

function readDefaultAppStateIsForeground(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      readonly AppState?: { readonly currentState?: string };
    };
    return rn?.AppState?.currentState === 'active';
  } catch {
    return false;
  }
}

/**
 * Overrides the foreground-state check used by background task wakeups
 * (primarily for deterministic unit tests). When `null`, falls back to the
 * active refresh provider's `isForeground()` or React Native `AppState.currentState === 'active'`.
 */
export function setBackgroundForegroundStateReader(
  reader: (() => boolean) | null,
): void {
  backgroundForegroundStateReader = reader;
}

function isBackgroundWakeForeground(extra: ActiveBackgroundRefreshSteps | null): boolean {
  if (backgroundForegroundStateReader) {
    return backgroundForegroundStateReader();
  }
  if (extra?.isForeground) {
    return extra.isForeground();
  }
  return readDefaultAppStateIsForeground();
}

export function setActiveBackgroundRefreshProvider(
  provider: ActiveBackgroundRefreshProvider | null,
): void {
  activeRefreshProvider = provider;
}
let inFlightBackgroundPass: Promise<BackgroundTaskResultCode> | null = null;
let inFlightBackgroundPassKind: 'periodic' | 'push_new_mail' | null = null;
let liveStorageOpeningCount = 0;
let activeHeadlessStorageWork: Promise<void> | null = null;

/**
 * Signals that the mounted live runtime is opening `durable.db` / `cache.db`.
 * While active, headless background wakeups defer cleanly instead of opening a
 * second SQLite connection (`ADR-0036` single SQLite writer). Returns an
 * idempotent release callback.
 */
export function markLiveStorageOpening(): () => void {
  liveStorageOpeningCount += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    liveStorageOpeningCount = Math.max(0, liveStorageOpeningCount - 1);
  };
}

export function isLiveStorageOpening(): boolean {
  return liveStorageOpeningCount > 0;
}

/**
 * Waits for any in-flight headless background SQLite connection to close before
 * the live runtime opens `durable.db` / `cache.db` (`ADR-0036`).
 */
export async function waitForHeadlessStorageIdle(): Promise<void> {
  while (activeHeadlessStorageWork) {
    await activeHeadlessStorageWork.catch(() => undefined);
  }
}

async function trackHeadlessStorageWork<T>(work: () => Promise<T>): Promise<T> {
  let resolveTracked!: () => void;
  const tracked = new Promise<void>((resolve) => {
    resolveTracked = resolve;
  });
  const previous = activeHeadlessStorageWork;
  activeHeadlessStorageWork = previous ? previous.then(() => tracked) : tracked;
  try {
    return await work();
  } finally {
    resolveTracked();
    if (activeHeadlessStorageWork === tracked) {
      activeHeadlessStorageWork = null;
    }
  }
}

/**
 * Registers the currently mounted live runtime's `durable.db` + `OutpostAuthStore`
 * provider so a background task invocation inside an active process reuses the open
 * SQLite handle and refreshes the mounted `PendingChangesEngine` snapshot cleanly.
 */
export function setActiveBackgroundMailSendProvider(
  provider: ActiveBackgroundMailSendProvider | null,
): void {
  activeRuntimeProvider = provider;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) {
    return error;
  }
  return 'Network request failed';
}

function buildWipeEvent(
  baseUrl: string,
  authSession: BackgroundAuthSession,
  reason: TerminalWipeReason,
): TerminalWipeEvent {
  const familyId =
    authSession.state.status === 'signed_in' ? authSession.state.familyId : undefined;
  return {
    reason,
    instanceUrl: baseUrl,
    ...(familyId ? { familyId } : {}),
  };
}

function extractLocalDraftId(payload: MailDraftSendPayload): string | null {
  return typeof payload.localDraftId === 'string' && payload.localDraftId.trim()
    ? payload.localDraftId.trim()
    : null;
}

function extractServerDraftId(payload: MailDraftSendPayload): string | null {
  return typeof payload.serverDraftId === 'string' && payload.serverDraftId.trim()
    ? payload.serverDraftId.trim()
    : null;
}

function isSendExpired24h(record: PendingChangeRecord, nowMs: number): boolean {
  const payload = (record.payload ?? {}) as MailDraftSendPayload;
  const referenceIso = payload.manualReconfirmedAt?.trim() || record.createdAt;
  const referenceMs = Date.parse(referenceIso);
  return Number.isFinite(referenceMs) && nowMs - referenceMs >= MAIL_SEND_AUTO_REPLAY_WINDOW_MS;
}

function hasDraftPayloadCalendarInvite(record: PendingChangeRecord): boolean {
  if (!record.payload || typeof record.payload !== 'object') {
    return false;
  }
  if (record.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
    const payload = record.payload as MailDraftSendPayload;
    return Boolean(
      payload.hasCalendarInvite ||
        (payload.draftForStagedFlush?.calendar_invite !== undefined &&
          payload.draftForStagedFlush?.calendar_invite !== null),
    );
  }
  if (
    record.action === MAIL_PENDING_ACTIONS.DRAFT_CREATE ||
    record.action === MAIL_PENDING_ACTIONS.DRAFT_UPDATE
  ) {
    const payload = record.payload as MailDraftCreatePayload | MailDraftUpdatePayload;
    return (
      payload.draft?.calendar_invite !== undefined && payload.draft?.calendar_invite !== null
    );
  }
  return false;
}

async function isQueuedSendCalendarInvite(
  record: PendingChangeRecord,
  chainForItem: readonly PendingChangeRecord[],
  stagingStore: DurableMailStagingStore,
): Promise<boolean> {
  if (hasDraftPayloadCalendarInvite(record)) {
    return true;
  }
  for (const item of chainForItem) {
    if (hasDraftPayloadCalendarInvite(item)) {
      return true;
    }
  }
  const payload = (record.payload ?? {}) as MailDraftSendPayload;
  const localDraftId = extractLocalDraftId(payload);
  if (localDraftId) {
    const link = await stagingStore.getDraftLink(localDraftId);
    if (link?.hasCalendarInvite) {
      return true;
    }
  }
  const serverDraftId = extractServerDraftId(payload);
  if (serverDraftId) {
    const link = await stagingStore.getDraftLinkByServerId(serverDraftId);
    if (link?.hasCalendarInvite) {
      return true;
    }
  }
  return false;
}

function buildReplayContext<TPayload>(options: {
  readonly baseUrl: string;
  readonly record: PendingChangeRecord;
  readonly accessToken: string;
  readonly protocolRevision: number;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
  readonly clock: SyncClock;
}): PendingReplayContext<TPayload> {
  const { baseUrl, record, accessToken, protocolRevision, signal, fetchImpl, clock } = options;

  const buildHeaders = (
    extra?: HeadersInit,
    headerOpts?: {
      readonly includeIdempotencyKey?: boolean;
      readonly includeIfMatch?: boolean;
    },
  ): Headers => {
    const headers = new Headers(extra);
    headers.set('Authorization', `Bearer ${accessToken}`);
    headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
    if (headerOpts?.includeIdempotencyKey !== false) {
      headers.set(IDEMPOTENCY_KEY_HEADER, record.idempotencyKey);
    }
    if (
      headerOpts?.includeIfMatch !== false &&
      record.ifMatch !== null &&
      record.ifMatch.trim().length > 0
    ) {
      headers.set('If-Match', record.ifMatch);
    }
    return headers;
  };

  const sendRequest: PendingReplayContext<TPayload>['sendRequest'] = async (
    requestPath,
    init = {},
  ) => {
    const {
      jsonBody,
      includeIdempotencyKey = true,
      includeIfMatch = true,
      headers: extraHeaders,
      body: rawBody,
      ...restInit
    } = init;
    const url = /^https?:\/\//i.test(requestPath)
      ? requestPath
      : `${baseUrl}${requestPath.startsWith('/') ? requestPath : `/${requestPath}`}`;
    const headers = buildHeaders(extraHeaders, {
      includeIdempotencyKey,
      includeIfMatch,
    });
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json');
    }
    let body = rawBody;
    if (jsonBody !== undefined) {
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      body = JSON.stringify(jsonBody);
    }
    return fetchImpl(url, {
      ...restInit,
      headers,
      body,
      signal,
      cache: 'no-store',
    });
  };

  return {
    instanceUrl: baseUrl,
    record: record as PendingChangeRecord & { readonly payload: TPayload },
    accessToken,
    protocolRevision,
    signal,
    fetchImpl,
    nowMs: () => clock.now(),
    buildHeaders: (extra) => buildHeaders(extra),
    sendRequest,
  };
}

async function fetchHeadlessCapabilities(options: {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly protocolRevision: number;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly kind: 'ok'; readonly capabilities: readonly string[] }
  | { readonly kind: 'app_too_old'; readonly details: AppTooOldDetails }
> {
  const { baseUrl, accessToken, protocolRevision, fetchImpl, signal } = options;
  const commonHeaders: Record<string, string> = {
    Accept: 'application/json',
    [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
  };

  try {
    const [metaRes, userCapsRes] = await Promise.all([
      fetchImpl(`${baseUrl}/api/v1/meta`, {
        method: 'GET',
        headers: commonHeaders,
        signal,
        cache: 'no-store',
      }).catch(() => null),
      fetchImpl(`${baseUrl}/api/v1/me/capabilities`, {
        method: 'GET',
        headers: {
          ...commonHeaders,
          Authorization: `Bearer ${accessToken}`,
        },
        signal,
        cache: 'no-store',
      }).catch(() => null),
    ]);

    if (metaRes?.status === 426) {
      return { kind: 'app_too_old', details: await parseAppTooOldResponse(metaRes) };
    }
    if (userCapsRes?.status === 426) {
      return { kind: 'app_too_old', details: await parseAppTooOldResponse(userCapsRes) };
    }

    let metaCaps: readonly string[] | null = null;
    if (metaRes?.ok) {
      const parsed = (await metaRes.json().catch(() => null)) as {
        readonly capabilities?: unknown;
      } | null;
      if (Array.isArray(parsed?.capabilities)) {
        metaCaps = parsed.capabilities.filter((item): item is string => typeof item === 'string');
      }
    }

    let userCaps: readonly string[] | null = null;
    if (userCapsRes?.ok) {
      const parsed = (await userCapsRes.json().catch(() => null)) as {
        readonly capabilities?: unknown;
      } | null;
      if (Array.isArray(parsed?.capabilities)) {
        userCaps = parsed.capabilities.filter((item): item is string => typeof item === 'string');
      }
    }

    return { kind: 'ok', capabilities: mergeCapabilities(metaCaps, userCaps) };
  } catch {
    return { kind: 'ok', capabilities: [] };
  }
}

async function cancelReminderAfterSend(
  record: PendingChangeRecord,
  reminderController: RunBackgroundMailSendPassOptions['reminderController'],
  notificationsAdapter: RunBackgroundMailSendPassOptions['notificationsAdapter'],
): Promise<void> {
  const payload = (record.payload ?? {}) as MailDraftSendPayload;
  const target = {
    pendingChangeId: record.id,
    localDraftId: extractLocalDraftId(payload),
    itemKey: record.itemKey,
  };
  try {
    if (reminderController) {
      await reminderController.cancelForQueuedEmail(target);
      return;
    }
    if (notificationsAdapter) {
      await cancelWaitingMailReminder(target, notificationsAdapter);
    }
  } catch {
    // Notification cancellation is best-effort and must never fail a completed send.
  }
}

/**
 * Executes a single background mail-send flush pass (ADR-0036 / #1089):
 * 1. Inspects queued `mail.draft.send` rows in `durable.db`.
 * 2. Strictly skips drafts carrying `calendar_invite` and leaves/transitions them
 *    in `waiting_user` without sending.
 * 3. Transitions any queued email `>= 24 hours` old to `waiting_user` without sending,
 *    preserving any recorded `serverDraftId` for manual re-confirmation.
 * 4. For eligible `< 24h` ordinary queued emails, safely refreshes credentials via
 *    `outpost-auth-store`'s serialized refresh (`authSession.refreshSession`), replays
 *    each eligible draft chain (`create`/`update` -> `send`) in FIFO order, and
 *    immediately cancels each sent email's ~2-hour local reminder notification.
 */
export async function runBackgroundMailSendPass(
  options: RunBackgroundMailSendPassOptions,
): Promise<BackgroundMailSendPassResult> {
  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const {
    durableStore,
    stagingStore,
    authSession,
    fetchImpl = globalThis.fetch,
    protocolRevision = DEFAULT_MOBILE_PROTOCOL_REVISION,
    reminderController,
    notificationsAdapter,
    onAppTooOld,
    onTerminalAuthRejection,
    onQueueMutated,
  } = options;
  const clock: SyncClock = options.clock ?? createSystemSyncClock();
  const controller = new AbortController();
  const outerSignal = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outerSignal?.aborted) {
    controller.abort();
  } else {
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  }

  const sentIds: string[] = [];
  const expiredIds: string[] = [];
  const skippedCalendarInviteIds: string[] = [];
  const waitingUserIds: string[] = [];
  const conflictIds: string[] = [];
  const failedIds: string[] = [];
  const retryableIds: string[] = [];
  let refreshedToken = false;
  let mutated = false;
  let haltedReason: BackgroundMailSendHaltReason = null;

  try {
    const allItems = await durableStore.listPendingChanges();
    const itemsByKey = new Map<string, PendingChangeRecord[]>();
    for (const item of allItems) {
      const list = itemsByKey.get(item.itemKey) ?? [];
      list.push(item);
      itemsByKey.set(item.itemKey, list);
    }

    const sendRecords = allItems.filter(
      (item) => item.action === MAIL_PENDING_ACTIONS.DRAFT_SEND,
    );
    if (sendRecords.length === 0) {
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: null,
      };
    }

    const eligibleSendRecords: PendingChangeRecord[] = [];
    for (const sendRecord of sendRecords) {
      if (sendRecord.status === 'failed' || sendRecord.status === 'conflict') {
        continue;
      }

      const chainForItem = itemsByKey.get(sendRecord.itemKey) ?? [sendRecord];
      const hasCalendarInvite = await isQueuedSendCalendarInvite(
        sendRecord,
        chainForItem,
        stagingStore,
      );

      if (hasCalendarInvite) {
        if (
          sendRecord.status !== 'waiting_user' ||
          sendRecord.lastErrorCode !==
            MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION
        ) {
          await durableStore.updatePendingChange(sendRecord.id, {
            status: 'waiting_user',
            lastErrorCode: MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
            lastError:
              'Emails with calendar invites never send automatically. Review and confirm while Outpost is open.',
            nextRetryAt: null,
            updatedAt: clock.nowIso(),
          });
          mutated = true;
        }
        skippedCalendarInviteIds.push(sendRecord.id);
        waitingUserIds.push(sendRecord.id);
        continue;
      }

      if (sendRecord.status === 'waiting_user') {
        waitingUserIds.push(sendRecord.id);
        continue;
      }

      if (isSendExpired24h(sendRecord, clock.now())) {
        await durableStore.updatePendingChange(sendRecord.id, {
          status: 'waiting_user',
          lastErrorCode: MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H,
          lastError:
            'This email has been waiting to send for over 24 hours. Review and confirm to send now.',
          nextRetryAt: null,
          updatedAt: clock.nowIso(),
        });
        mutated = true;
        expiredIds.push(sendRecord.id);
        waitingUserIds.push(sendRecord.id);
        continue;
      }

      eligibleSendRecords.push(sendRecord);
    }

    if (eligibleSendRecords.length === 0) {
      if (mutated) {
        await onQueueMutated?.();
      }
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: null,
      };
    }

    if (controller.signal.aborted) {
      return {
        taskResult: 'failed',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: 'aborted',
      };
    }

    // Safely refresh or validate tokens via outpost-auth-store's serialized refresh
    // before issuing any background mail HTTP requests.
    const refreshResult = await authSession.refreshSession({ force: false });
    if (refreshResult.status === 'app_too_old') {
      onAppTooOld?.(refreshResult);
      if (mutated) {
        await onQueueMutated?.();
      }
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: 'app_too_old',
      };
    }
    if (refreshResult.status === 'terminal_rejected') {
      await onTerminalAuthRejection?.(buildWipeEvent(baseUrl, authSession, refreshResult.reason));
      return {
        taskResult: 'success',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: 'terminal_rejected',
      };
    }
    if (refreshResult.status === 'transient_error') {
      if (mutated) {
        await onQueueMutated?.();
      }
      // Another refresh holds the sign-in lock: skip this pass, the next wakeup sends.
      const lockBusy = refreshResult.errorCode === AUTH_LOCK_TIMEOUT_ERROR_CODE;
      return {
        taskResult: lockBusy ? 'success' : 'failed',
        refreshedToken: false,
        sentIds,
        expiredIds,
        skippedCalendarInviteIds,
        waitingUserIds,
        conflictIds,
        failedIds,
        retryableIds,
        haltedReason: lockBusy ? 'auth_lock_busy' : 'transient_auth_error',
      };
    }

    let accessToken = refreshResult.accessToken;
    refreshedToken = true;

    // Resolve capabilities (falling back to /api/v1/meta + /api/v1/me/capabilities in
    // headless background wakeups when an eligible chain includes `mail.draft.create`).
    const getConfiguredCapabilities = (): readonly string[] => {
      if (options.getCapabilities) {
        return normalizeCapabilities(options.getCapabilities());
      }
      if (authSession.state.status === 'signed_in') {
        return normalizeCapabilities(authSession.state.capabilities);
      }
      return [];
    };

    let resolvedCapabilities = getConfiguredCapabilities();
    const needsCreateCapability = eligibleSendRecords.some((sendRecord) =>
      (itemsByKey.get(sendRecord.itemKey) ?? []).some(
        (item) =>
          item.action === MAIL_PENDING_ACTIONS.DRAFT_CREATE &&
          item.seq <= sendRecord.seq &&
          (item.status === 'pending' || item.status === 'in_flight'),
      ),
    );
    if (needsCreateCapability && resolvedCapabilities.length === 0) {
      const fetched = await fetchHeadlessCapabilities({
        baseUrl,
        accessToken,
        protocolRevision,
        fetchImpl,
        signal: controller.signal,
      });
      if (fetched.kind === 'app_too_old') {
        onAppTooOld?.(fetched.details);
        if (mutated) {
          await onQueueMutated?.();
        }
        return {
          taskResult: 'success',
          refreshedToken,
          sentIds,
          expiredIds,
          skippedCalendarInviteIds,
          waitingUserIds,
          conflictIds,
          failedIds,
          retryableIds,
          haltedReason: 'app_too_old',
        };
      }
      resolvedCapabilities = fetched.capabilities;
    }

    const registry = createPendingChangesRegistry();
    const unregisterMailRules = registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => resolvedCapabilities,
      // Defense-in-depth: force `'background'` app state so calendar_invite drafts
      // can NEVER pass foreground confirmation checks during background execution.
      getAppState: () => 'background',
    });

    try {
      const processedItemKeys = new Set<string>();

      for (const sendRecord of eligibleSendRecords) {
        if (controller.signal.aborted) {
          haltedReason = 'aborted';
          break;
        }
        if (haltedReason !== null) {
          break;
        }
        if (processedItemKeys.has(sendRecord.itemKey)) {
          continue;
        }
        processedItemKeys.add(sendRecord.itemKey);

        const freshChain = await durableStore.listPendingChangesForItem(sendRecord.itemKey);
        const stepsToRun = freshChain.filter((item) => item.seq <= sendRecord.seq);

        for (const step of stepsToRun) {
          if (controller.signal.aborted) {
            haltedReason = 'aborted';
            break;
          }
          if (step.status === 'conflict' || step.status === 'failed' || step.status === 'waiting_user') {
            break;
          }

          // Re-check 24h window and calendar_invite guard right before executing DRAFT_SEND.
          if (step.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
            if (await isQueuedSendCalendarInvite(step, freshChain, stagingStore)) {
              await durableStore.updatePendingChange(step.id, {
                status: 'waiting_user',
                lastErrorCode:
                  MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
                lastError:
                  'Emails with calendar invites never send automatically. Review and confirm while Outpost is open.',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              mutated = true;
              skippedCalendarInviteIds.push(step.id);
              waitingUserIds.push(step.id);
              break;
            }
            if (isSendExpired24h(step, clock.now())) {
              await durableStore.updatePendingChange(step.id, {
                status: 'waiting_user',
                lastErrorCode: MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H,
                lastError:
                  'This email has been waiting to send for over 24 hours. Review and confirm to send now.',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              mutated = true;
              expiredIds.push(step.id);
              waitingUserIds.push(step.id);
              break;
            }
          }

          const rule = registry.get(step.action);
          if (!rule) {
            break;
          }

          const attemptCount = step.attemptCount + 1;
          const inFlightRow = await durableStore.updatePendingChange(step.id, {
            status: 'in_flight',
            attemptCount,
            lastAttemptAt: clock.nowIso(),
            nextRetryAt: null,
            updatedAt: clock.nowIso(),
          });
          if (!inFlightRow) {
            break;
          }
          mutated = true;

          const runOnce = async (token: string): Promise<PendingReplayOutcome> => {
            try {
              return await rule.execute(
                buildReplayContext({
                  baseUrl,
                  record: inFlightRow,
                  accessToken: token,
                  protocolRevision,
                  signal: controller.signal,
                  fetchImpl,
                  clock,
                }),
              );
            } catch (error) {
              if (controller.signal.aborted || isAbortError(error)) {
                return { kind: 'retryable', message: 'Background task aborted', error };
              }
              return { kind: 'retryable', message: formatError(error), error };
            }
          };

          let outcome = await runOnce(accessToken);

          if (outcome.kind === 'unauthorized' && !controller.signal.aborted) {
            const retriedAuth = await authSession.refreshSession({
              force: true,
              staleAccessToken: accessToken,
            });
            if (retriedAuth.status === 'ok') {
              accessToken = retriedAuth.accessToken;
              outcome = await runOnce(accessToken);
            } else if (retriedAuth.status === 'app_too_old') {
              outcome = {
                kind: 'app_too_old',
                statusCode: 426,
                minMobileProtocolRevision: retriedAuth.minMobileProtocolRevision,
                serverVersion: retriedAuth.serverVersion,
              };
            } else if (retriedAuth.status === 'terminal_rejected') {
              outcome = {
                kind: 'terminal_revoked',
                reason:
                  retriedAuth.reason === 'auth_revoked' ? 'auth_revoked' : 'refresh_rejected',
                message: 'Session refresh rejected',
              };
            } else {
              outcome = {
                kind: 'retryable',
                message: formatError(retriedAuth.error),
                error: retriedAuth.error,
              };
            }
          }

          if (controller.signal.aborted) {
            await durableStore.updatePendingChange(step.id, {
              status: 'pending',
              nextRetryAt: null,
              updatedAt: clock.nowIso(),
            });
            haltedReason = 'aborted';
            break;
          }

          switch (outcome.kind) {
            case 'succeeded': {
              await durableStore.removePendingChange(step.id);
              if (step.action === MAIL_PENDING_ACTIONS.DRAFT_SEND) {
                sentIds.push(step.id);
                await cancelReminderAfterSend(step, reminderController, notificationsAdapter);
              }
              break;
            }
            case 'waiting_user': {
              await durableStore.updatePendingChange(step.id, {
                status: 'waiting_user',
                lastError: outcome.message,
                lastErrorCode: outcome.code,
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              waitingUserIds.push(step.id);
              if (outcome.code === MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H) {
                expiredIds.push(step.id);
              } else if (
                outcome.code ===
                MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION
              ) {
                skippedCalendarInviteIds.push(step.id);
              }
              break;
            }
            case 'conflict': {
              await durableStore.updatePendingChange(step.id, {
                status: 'conflict',
                lastError: outcome.message,
                lastErrorCode: outcome.code,
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              conflictIds.push(step.id);
              break;
            }
            case 'permanent_failed': {
              await durableStore.updatePendingChange(step.id, {
                status: 'failed',
                lastError: outcome.message,
                lastErrorCode: outcome.code,
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              failedIds.push(step.id);
              break;
            }
            case 'retryable':
            case 'unauthorized': {
              await durableStore.updatePendingChange(step.id, {
                status: 'pending',
                lastError: outcome.message ?? 'Retryable error',
                lastErrorCode: outcome.kind === 'retryable' ? (outcome.code ?? null) : 'unauthorized',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              retryableIds.push(step.id);
              break;
            }
            case 'app_too_old': {
              await durableStore.updatePendingChange(step.id, {
                status: 'pending',
                nextRetryAt: null,
                updatedAt: clock.nowIso(),
              });
              haltedReason = 'app_too_old';
              onAppTooOld?.({
                minMobileProtocolRevision: outcome.minMobileProtocolRevision,
                serverVersion: outcome.serverVersion,
              });
              break;
            }
            case 'terminal_revoked': {
              haltedReason = 'terminal_rejected';
              await onTerminalAuthRejection?.(
                buildWipeEvent(baseUrl, authSession, outcome.reason),
              );
              break;
            }
          }

          if (outcome.kind !== 'succeeded') {
            break;
          }
        }
      }
    } finally {
      unregisterMailRules();
    }

    if (mutated) {
      await onQueueMutated?.();
    }

    const failed = retryableIds.length > 0 || haltedReason === 'aborted';
    return {
      taskResult: failed ? 'failed' : 'success',
      refreshedToken,
      sentIds,
      expiredIds,
      skippedCalendarInviteIds,
      waitingUserIds,
      conflictIds,
      failedIds,
      retryableIds,
      haltedReason,
    };
  } finally {
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Creates a lazy adapter over `expo-task-manager` and Outpost's native
 * `outpost-background-refresh` scheduler (iOS `BGAppRefreshTask` +
 * `BGProcessingTask`; Android `PeriodicWorkRequest`).
 * Keeps module imports dynamic by default so Node integration tests stay
 * native-free; accepts optional pre-loaded native modules for synchronous
 * bundle-startup `defineTask`.
 */
export function createExpoBackgroundMailTaskAdapter(options?: {
  readonly taskManager?: ExpoTaskManagerLike | null;
  readonly backgroundTask?: OutpostBackgroundRefreshLike | null;
}): BackgroundMailSendTaskAdapter {
  let taskManagerPromise: Promise<ExpoTaskManagerLike | null> | null = options?.taskManager
    ? Promise.resolve(options.taskManager)
    : null;
  let backgroundTaskPromise: Promise<OutpostBackgroundRefreshLike | null> | null =
    options?.backgroundTask ? Promise.resolve(options.backgroundTask) : null;
  let syncDefined = false;

  const loadTaskManager = () => {
    if (!taskManagerPromise) {
      taskManagerPromise = import('expo-task-manager')
        .then((mod) => mod as unknown as ExpoTaskManagerLike)
        .catch(() => null);
    }
    return taskManagerPromise;
  };

  const loadBackgroundTask = () => {
    if (!backgroundTaskPromise) {
      backgroundTaskPromise = import('../../modules/outpost-background-refresh/src')
        .then((mod) => mod as unknown as OutpostBackgroundRefreshLike)
        .catch(() => null);
    }
    return backgroundTaskPromise;
  };

  return {
    defineTask(
      taskName: string,
      executor: (body?: BackgroundTaskExecutionBody) => Promise<number>,
    ): void {
      if (options?.taskManager) {
        if (!options.taskManager.isTaskDefined(taskName)) {
          options.taskManager.defineTask(taskName, executor);
        }
        syncDefined = true;
        return;
      }
      syncDefined = true;
      void loadTaskManager().then((tm) => {
        if (tm && !tm.isTaskDefined(taskName)) {
          tm.defineTask(taskName, executor);
        }
      });
    },

    isTaskDefined(taskName: string): boolean {
      if (options?.taskManager) {
        return options.taskManager.isTaskDefined(taskName);
      }
      return syncDefined;
    },

    async getStatusAsync(): Promise<number> {
      const bg = await loadBackgroundTask();
      if (!bg || typeof bg.getStatusAsync !== 'function') {
        return BACKGROUND_TASK_STATUS.Restricted;
      }
      try {
        return await bg.getStatusAsync();
      } catch {
        return BACKGROUND_TASK_STATUS.Restricted;
      }
    },

    async isTaskRegisteredAsync(taskName: string): Promise<boolean> {
      const tm = await loadTaskManager();
      if (!tm || typeof tm.isTaskRegisteredAsync !== 'function') {
        return false;
      }
      try {
        return await tm.isTaskRegisteredAsync(taskName);
      } catch {
        return false;
      }
    },

    async getTaskOptionsAsync(taskName: string): Promise<BackgroundTaskRegisterOptions | null> {
      const tm = await loadTaskManager();
      if (!tm || typeof tm.getTaskOptionsAsync !== 'function') {
        return null;
      }
      try {
        return (await tm.getTaskOptionsAsync(taskName)) ?? null;
      } catch {
        return null;
      }
    },

    async registerTaskAsync(
      taskName: string,
      taskOptions?: BackgroundTaskRegisterOptions,
    ): Promise<void> {
      const bg = await loadBackgroundTask();
      if (!bg || typeof bg.registerTaskAsync !== 'function') {
        return;
      }
      await bg.registerTaskAsync(taskName, taskOptions);
    },

    async unregisterTaskAsync(taskName: string): Promise<void> {
      const bg = await loadBackgroundTask();
      if (!bg || typeof bg.unregisterTaskAsync !== 'function') {
        return;
      }
      await bg.unregisterTaskAsync(taskName);
    },

    addExpirationListener(
      listener: (event?: BackgroundTaskExpirationEvent) => void,
    ): { remove(): void } {
      if (options?.backgroundTask?.addExpirationListener) {
        try {
          return options.backgroundTask.addExpirationListener(listener);
        } catch {
          return { remove: () => undefined };
        }
      }
      let removed = false;
      let inner: { remove(): void } | null = null;
      void loadBackgroundTask().then((bg) => {
        if (removed || !bg?.addExpirationListener) {
          return;
        }
        try {
          inner = bg.addExpirationListener(listener);
        } catch {
          inner = null;
        }
      });
      return {
        remove: () => {
          removed = true;
          inner?.remove();
          inner = null;
        },
      };
    },
  };
}

export const createOutpostBackgroundRefreshTaskAdapter = createExpoBackgroundMailTaskAdapter;

async function runHeadlessBackgroundMailSend(
  signal: AbortSignal,
  notificationsAdapter: WaitingReminderNotificationsAdapter,
  taskAdapter: BackgroundMailSendTaskAdapter,
  trigger: BackgroundRefreshTrigger,
  isForeground: () => boolean,
): Promise<BackgroundTaskResultCode> {
  try {
    if (isForeground()) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const [{ default: Constants }, { createNativeAuthStoreBridge, isNativeOutpostAuthStoreAvailable }] =
      await Promise.all([
        import('expo-constants'),
        import('../../modules/outpost-auth-store/src'),
      ]);

    if (isForeground() || !isNativeOutpostAuthStoreAvailable()) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const identity = Constants.expoConfig?.extra?.outpostIdentity as
      | OutpostRuntimeIdentity
      | undefined;
    const roots = await getDefaultExpoStorageRoots({ appGroup: identity?.ios?.appGroup });
    const filesystem = createExpoStorageFilesystem();
    const textFiles = createExpoTextFileStore();

    // Never open durable.db or send mail while a terminal device wipe is in progress.
    const markerStore = createFileWipeInProgressMarkerStore(roots, textFiles);
    if ((await markerStore.read()) !== null) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const bridge = createNativeAuthStoreBridge();
    const signInMarker = await bridge.getSignInMarker();
    if (!signInMarker.signedIn) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const creds = await bridge.readCredentials();
    if (creds.status !== 'ok') {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const sessionMeta = await createSessionMetadataStore(roots, textFiles).read();
    if (
      !sessionMeta ||
      sessionMeta.instanceUrl !== creds.record.instanceUrl ||
      sessionMeta.familyId !== creds.record.familyId
    ) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const layout = buildStorageLayout(roots, {
      instanceUrl: creds.record.instanceUrl,
      userId: sessionMeta.userId,
    });
    const durableExists = await filesystem.exists(layout.durableDbPath);
    if (!durableExists || isForeground() || isLiveStorageOpening()) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const driver = createExpoSqliteDriver({ filesystem });
    return await trackHeadlessStorageWork(async () => {
      if (isForeground() || isLiveStorageOpening()) {
        return BACKGROUND_TASK_RESULT.Success;
      }
      const durableStore = await openDurableDatabase({
        dbPath: layout.durableDbPath,
        driver,
      });

      try {
        const stagingStore = createDurableMailStagingStore({
          durableStore,
          binaryFiles: createExpoBinaryFileStore(),
          pendingUploadsDir: layout.pendingUploadsDir,
          durableFilesDir: layout.durableFilesDir,
          automaticCacheDir: layout.automaticCacheDir,
        });

        let fetchImpl: typeof fetch = globalThis.fetch;
        try {
          const expoFetchMod = (await import('expo/fetch')) as { fetch?: typeof fetch };
          if (typeof expoFetchMod.fetch === 'function') {
            fetchImpl = expoFetchMod.fetch;
          }
        } catch {
          // Fall back to globalThis.fetch.
        }

        const authStore = createAuthStore({
          bridge,
          fetchImpl,
          enableFreshInstallCheck: false,
          onBeforeClearCredentials: async (event) => {
            await markerStore.write(event);
          },
          onTerminalWipe: async (event) => {
            await markerStore.write(event);
            await cancelAllWaitingMailReminders(notificationsAdapter);
            await unregisterBackgroundMailSendTask({ adapter: taskAdapter }).catch(() => undefined);
          },
        });
        await authStore.initialize();
        // Every refresh in this wakeup, including token reads and retries, gives up
        // after 3 seconds if another process holds the sign-in lock.
        authStore.setDefaultLockTimeout?.(() => BACKGROUND_REFRESH_LOCK_TIMEOUT_MS);

        // Headless wakeups refresh saved text and run the User's own writes. They
        // skip the delta catch-up: changed Note text, offline files and search
        // indexes all follow from it through the live runtime's handlers, so a
        // headless catch-up would move the saved sync position past changes those
        // handlers never saw. The prefetch below reads without moving it.
        const pass = await runUnifiedBackgroundRefresh({
          trigger,
          isForeground: () => isForeground() || isLiveStorageOpening(),
          onDeferToForeground: () => activeRefreshProvider?.()?.onDeferToForeground?.(),
          mailSendOptions: {
            instanceUrl: creds.record.instanceUrl,
            durableStore,
            stagingStore,
            authSession: authStore,
            fetchImpl,
            notificationsAdapter,
            onTerminalAuthRejection: async (event) => {
              await markerStore.write(event);
              await cancelAllWaitingMailReminders(notificationsAdapter);
              await unregisterBackgroundMailSendTask({ adapter: taskAdapter }).catch(() => undefined);
            },
          },
          extraSteps: {
            read_prefetch: async (ctx) => {
              const cacheDbPath = layout.cacheDbPath;
              if (isForeground() || isLiveStorageOpening() || !(await filesystem.exists(cacheDbPath))) {
                return;
              }
              await prefetchSavedTextHeadless({
                instanceUrl: creds.record.instanceUrl,
                openCache: async () =>
                  (
                    await openCacheDatabase({
                      dbPath: cacheDbPath,
                      driver,
                      onBeforeRebuildReopen: () => filesystem.clearDirContents(layout.automaticCacheDir),
                    })
                  ).store,
                authSession: ctx.authSession,
                fetchImpl,
                budget: ctx.budget,
                signal: ctx.signal,
              });
            },
            pending_flush: async (ctx) => {
              await flushSafePendingChangesHeadless({
                instanceUrl: creds.record.instanceUrl,
                durableStore,
                mailStagingStore: stagingStore,
                authSession: ctx.authSession,
                fetchImpl,
                signal: ctx.signal,
                onTerminalAuthRejection: async (event) => {
                  await markerStore.write(event);
                  await cancelAllWaitingMailReminders(notificationsAdapter);
                  await unregisterBackgroundMailSendTask({ adapter: taskAdapter }).catch(() => undefined);
                },
              });
            },
          },
          readConditions: readDeviceBackgroundConditions,
          signal,
        });

        return pass.taskResult === 'success'
          ? BACKGROUND_TASK_RESULT.Success
          : BACKGROUND_TASK_RESULT.Failed;
      } finally {
        await durableStore.close().catch(() => undefined);
      }
    });
  } catch {
    return BACKGROUND_TASK_RESULT.Failed;
  }
}

export interface RunUnifiedBackgroundRefreshOptions {
  readonly mailSendOptions: RunBackgroundMailSendPassOptions;
  readonly extraSteps?: Omit<BackgroundRefreshStepHandlers, 'mail_send'>;
  readonly trigger?: BackgroundRefreshTrigger;
  readonly isForeground?: () => boolean;
  readonly onDeferToForeground?: () => void | Promise<void>;
  readonly readConditions?: () => Promise<BackgroundRefreshConditions>;
  readonly signal?: AbortSignal;
}

/**
 * One background wakeup: foreground deferral, battery/network guards and the
 * 3-second sign-in lock, then catch-up, prefetch and the safe flush (when
 * provided), then the existing 24-hour queued-mail send pass.
 */
export async function runUnifiedBackgroundRefresh(
  options: RunUnifiedBackgroundRefreshOptions,
): Promise<BackgroundRefreshResult> {
  const mail = options.mailSendOptions;
  const baseUrl = normalizeInstanceUrl(mail.instanceUrl);
  return runBackgroundRefresh({
    authSession: mail.authSession,
    trigger: options.trigger,
    isForeground: options.isForeground,
    onDeferToForeground: options.onDeferToForeground,
    readConditions: options.readConditions,
    signal: options.signal,
    onAppTooOld: mail.onAppTooOld,
    onTerminalAuthRejection: async (reason) => {
      await mail.onTerminalAuthRejection?.(buildWipeEvent(baseUrl, mail.authSession, reason));
    },
    steps: {
      ...options.extraSteps,
      mail_send: async ({ signal, authSession }) => {
        const pass = await runBackgroundMailSendPass({ ...mail, authSession, signal });
        return pass.taskResult;
      },
    },
  });
}

/**
 * Replays only safe, non-sending Pending Changes from a headless wakeup (no live
 * runtime in memory). Rules run as if backgrounded, so anything that may notify
 * someone is never sent; the replay filter also leaves those rows untouched.
 */
async function flushSafePendingChangesHeadless(options: {
  readonly instanceUrl: string;
  readonly durableStore: DurableStore;
  readonly mailStagingStore: DurableMailStagingStore;
  readonly authSession: BackgroundAuthSession & { readonly signOut?: () => Promise<void> };
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
  /** Same wipe handling as the send pass when the server revokes this device mid-flush. */
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
}): Promise<void> {
  const accessToken = await options.authSession.getAccessToken();
  if (!accessToken || options.signal.aborted) {
    return;
  }
  // Rules gate some actions on server capabilities; read them like the send pass does.
  const fetched = await fetchHeadlessCapabilities({
    baseUrl: normalizeInstanceUrl(options.instanceUrl),
    accessToken,
    protocolRevision: DEFAULT_MOBILE_PROTOCOL_REVISION,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  // Unknown capabilities (the reads failed) would make rules hold or fail rows
  // they could replay later, so leave everything for the next wakeup instead.
  if (fetched.kind !== 'ok' || fetched.capabilities.length === 0) {
    return;
  }
  const capabilities = fetched.capabilities;
  const getCapabilities = () => capabilities;
  const registry = createPendingChangesRegistry();
  const background = () => 'background' as const;
  const wave2StagingStore = createDurableWave2StagingStore({ durableStore: options.durableStore });
  const unregister = [
    registerMailReplayRules(registry, {
      durableStore: options.durableStore,
      stagingStore: options.mailStagingStore,
      getCapabilities,
      getAppState: background,
    }),
    registerCalendarReplayRules(registry, {
      stagingStore: wave2StagingStore,
      getCapabilities,
      getAppState: background,
    }),
    registerTaskReplayRules(registry, {
      stagingStore: wave2StagingStore,
      durableStore: options.durableStore,
      getCapabilities,
    }),
    registerNoteReplayRules(registry, {
      stagingStore: createDurableNotesStagingStore({ durableStore: options.durableStore }),
      durableStore: options.durableStore,
    }),
    registerDriveReplayRules(registry, {
      durableStore: options.durableStore,
    }),
    registerContactsReplayRules(registry),
  ];
  const engine = createPendingChangesEngine({
    instanceUrl: options.instanceUrl,
    durableStore: options.durableStore,
    registry,
    authSession: {
      get state() {
        return options.authSession.state;
      },
      getAccessToken: () => options.authSession.getAccessToken(),
      refreshSession: (refreshOptions) => options.authSession.refreshSession(refreshOptions),
      signOut: async () => undefined,
    },
    fetchImpl: options.fetchImpl,
    replayFilter: isSafeBackgroundReplay,
    onTerminalAuthRejection: options.onTerminalAuthRejection,
  });
  const onAbort = () => {
    void engine.stop();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await engine.start();
    if (!options.signal.aborted) {
      await engine.flush();
    }
  } finally {
    options.signal.removeEventListener('abort', onAbort);
    await engine.stop();
    for (const off of unregister) {
      off();
    }
  }
}

/**
 * Text-only read prefetch for a headless wakeup: restores the saved query
 * snapshots from `cache.db`, refetches the Inbox first page, Today ±7 days of
 * Calendar and the open Task lists the User has opened before, and saves them
 * back; re-reads the Scratchpad into its `cache.db` copy; and fetches Note text
 * that changed since it was saved (500 MiB cap). The sync position never moves.
 */
async function prefetchSavedTextHeadless(options: {
  readonly instanceUrl: string;
  readonly openCache: () => Promise<CacheStore>;
  readonly authSession: BackgroundAuthSession;
  readonly fetchImpl: typeof fetch;
  readonly budget: BackgroundRefreshBudget;
  readonly signal: AbortSignal;
}): Promise<void> {
  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const accessToken = await options.authSession.getAccessToken();
  if (!accessToken || options.signal.aborted) {
    return;
  }
  const fetched = await fetchHeadlessCapabilities({
    baseUrl,
    accessToken,
    protocolRevision: DEFAULT_MOBILE_PROTOCOL_REVISION,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  if (fetched.kind !== 'ok' || options.signal.aborted) {
    return;
  }
  const capabilities = fetched.capabilities;

  const [
    { createOutpostClient },
    { QueryClient },
    persistence,
    {
      createBackgroundPrefetchFetchers,
      createCalendarBackgroundPrefetchRunner,
      createContactsBackgroundPrefetchRunner,
      createDriveBackgroundPrefetchRunner,
      createMailBackgroundPrefetchRunner,
      createTasksBackgroundPrefetchRunner,
    },
    { runBackgroundReadPrefetch },
    { createCacheScratchpadOfflineCache },
    { createOfflineNotesHydrator },
  ] = await Promise.all([
    import('@outpost/api-client'),
    import('@tanstack/react-query'),
    import('../storage/query-persistence'),
    import('../sync/background-prefetch-fetchers'),
    import('../sync/background-prefetch'),
    import('../notes/scratchpad-session'),
    import('../storage/notes-offline-hydrator'),
  ]);

  const cacheStore = await options.openCache();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const diskFullGuard = createDiskFullGuard();
  const hasUnifiedContacts =
    capabilities.length === 0 || capabilities.includes('unified_contacts');
  try {
    const apiClient = createOutpostClient({
      baseUrl,
      auth: { mode: 'bearer', getAccessToken: () => options.authSession.getAccessToken() },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const headers = new Headers(request.headers);
        headers.set(MOBILE_PROTOCOL_HEADER, String(DEFAULT_MOBILE_PROTOCOL_REVISION));
        return options.fetchImpl(new Request(request, { headers }));
      },
    });
    await persistence.hydrateQueryClientFromCache(queryClient, cacheStore);
    const scratchpadCache = createCacheScratchpadOfflineCache(cacheStore);
    const hydrator = createOfflineNotesHydrator({
      cacheStore,
      apiClient,
      getCapabilities: () => capabilities,
    });

    const persistKey = async (queryKey: readonly unknown[]) => {
      await persistence.persistQueryToCache(queryClient, cacheStore, queryKey);
    };

    const result = await runBackgroundReadPrefetch({
      queryClient,
      signal: options.signal,
      budget: options.budget,
      diskFullGuard,
      prefetchCalendar: createCalendarBackgroundPrefetchRunner({
        apiClient,
        cacheStore,
        queryClient,
        onPersistQueryKey: persistKey,
      }),
      prefetchContacts: createContactsBackgroundPrefetchRunner({
        apiClient,
        cacheStore,
        queryClient,
        hasUnifiedContacts,
        onPersistQueryKey: persistKey,
      }),
      prefetchTasks: createTasksBackgroundPrefetchRunner({
        apiClient,
        cacheStore,
        queryClient,
        onPersistQueryKey: persistKey,
      }),
      prefetchDrive: createDriveBackgroundPrefetchRunner({
        apiClient,
        cacheStore,
        queryClient,
        capabilities,
        onPersistQueryKey: persistKey,
      }),
      prefetchMail: createMailBackgroundPrefetchRunner({
        apiClient,
        cacheStore,
        queryClient,
        instanceUrl: baseUrl,
        getAccessToken: () => options.authSession.getAccessToken(),
        fetchImpl: options.fetchImpl,
        protocolRevision: DEFAULT_MOBILE_PROTOCOL_REVISION,
        onPersistQueryKey: persistKey,
      }),
      fetcherFor: createBackgroundPrefetchFetchers({ apiClient, cacheStore, queryClient }),
      onRefreshed: persistKey,
      refreshScratchpad: async (signal) => {
        const res = await apiClient.GET('/api/v1/notes/scratchpad', { signal });
        if (!res.response.ok || !res.data) {
          throw new Error(`Could not read the Scratchpad (${res.response.status}).`);
        }
        await scratchpadCache.write(res.data);
      },
      waitForNotesText: async () => {
        await hydrator.hydrateAll({ signal: options.signal });
      },
    });
    if (result.stoppedOnDiskFull) {
      return;
    }
    if (result.failedKeys.length > 0) {
      throw new Error(`Background prefetch could not refresh ${result.failedKeys.length} item(s).`);
    }
  } finally {
    queryClient.clear();
    await cacheStore.close().catch(() => undefined);
  }
}

export interface RunPushNewMailBackgroundWakeOptions {
  readonly wake: PushNewMailWakePayload;
  readonly authSession: BackgroundAuthSession;
  readonly runWake: (
    context: PushNewMailWakeStepContext,
  ) => Promise<void | 'success' | 'failed'>;
  readonly isForeground?: () => boolean;
  readonly onDeferToForeground?: () => void | Promise<void>;
  readonly readConditions?: () => Promise<BackgroundRefreshConditions>;
  readonly signal?: AbortSignal;
  readonly lockTimeoutMs?: number;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection?: (reason: TerminalWipeReason) => void | Promise<void>;
}

export type PushNewMailWakeSkipReason =
  | 'foreground_active'
  | 'offline'
  | 'signed_out'
  | 'auth_lock_busy'
  | 'app_too_old'
  | 'terminal_rejected'
  | 'transient_auth_error'
  | 'aborted';

export interface RunPushNewMailBackgroundWakeResult {
  readonly taskResult: 'success' | 'failed';
  readonly skippedReason: PushNewMailWakeSkipReason | null;
}

/**
 * Guards and executes one visible new-mail push background wake (`ADR-0026`, `ADR-0036`):
 * - Defers immediately to foreground sync if the app is already open.
 * - Skips cleanly when offline or signed out.
 * - Honors the 3-second shared auth-refresh lock (`BACKGROUND_REFRESH_LOCK_TIMEOUT_MS`),
 *   skipping cleanly (`auth_lock_busy`) if the NSE or foreground app holds the lock.
 * - Runs the lightweight reference-resolution + Inbox/message prefetch without running
 *   unrelated periodic backfill or 20-minute `sweep` cooldown logic.
 */
export async function runPushNewMailBackgroundWake(
  options: RunPushNewMailBackgroundWakeOptions,
): Promise<RunPushNewMailBackgroundWakeResult> {
  const lockTimeoutMs = options.lockTimeoutMs ?? BACKGROUND_REFRESH_LOCK_TIMEOUT_MS;
  const controller = new AbortController();
  const outer = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) {
    controller.abort();
  } else {
    outer?.addEventListener('abort', onOuterAbort, { once: true });
  }

  const isForeground = () => Boolean(options.isForeground?.());

  try {
    if (controller.signal.aborted) {
      return { taskResult: 'failed', skippedReason: 'aborted' };
    }
    if (isForeground()) {
      try {
        await options.onDeferToForeground?.();
      } catch {
        // Best-effort foreground deferral never fails the background wake.
      }
      return { taskResult: 'success', skippedReason: 'foreground_active' };
    }

    if (options.readConditions) {
      const conditions = await options.readConditions().catch(() => null);
      if (conditions?.networkConnected === false) {
        return { taskResult: 'success', skippedReason: 'offline' };
      }
    }

    if (options.authSession.state.status !== 'signed_in') {
      return { taskResult: 'success', skippedReason: 'signed_out' };
    }

    const refresh = await options.authSession.refreshSession({ force: false, lockTimeoutMs });
    if (refresh.status === 'transient_error') {
      if (refresh.errorCode === AUTH_LOCK_TIMEOUT_ERROR_CODE) {
        return { taskResult: 'success', skippedReason: 'auth_lock_busy' };
      }
      return { taskResult: 'failed', skippedReason: 'transient_auth_error' };
    }
    if (refresh.status === 'app_too_old') {
      options.onAppTooOld?.(refresh);
      return { taskResult: 'success', skippedReason: 'app_too_old' };
    }
    if (refresh.status === 'terminal_rejected') {
      await options.onTerminalAuthRejection?.(refresh.reason);
      return { taskResult: 'success', skippedReason: 'terminal_rejected' };
    }

    if (controller.signal.aborted) {
      return { taskResult: 'failed', skippedReason: 'aborted' };
    }
    if (isForeground()) {
      try {
        await options.onDeferToForeground?.();
      } catch {
        // Best-effort foreground deferral never fails the background wake.
      }
      return { taskResult: 'success', skippedReason: 'foreground_active' };
    }

    const boundedAuthSession: BackgroundAuthSession = {
      get state() {
        return options.authSession.state;
      },
      getAccessToken: () => options.authSession.getAccessToken(),
      refreshSession: (refreshOptions?: RefreshSessionOptions) =>
        options.authSession.refreshSession({ ...refreshOptions, lockTimeoutMs }),
    };

    const outcome = await options.runWake({
      signal: controller.signal,
      authSession: boundedAuthSession,
      wake: options.wake,
      isForeground,
    });

    if (controller.signal.aborted) {
      return { taskResult: 'failed', skippedReason: 'aborted' };
    }
    if (isForeground()) {
      return { taskResult: 'success', skippedReason: 'foreground_active' };
    }
    return {
      taskResult: outcome === 'failed' ? 'failed' : 'success',
      skippedReason: null,
    };
  } catch {
    return {
      taskResult: 'failed',
      skippedReason: controller.signal.aborted ? 'aborted' : null,
    };
  } finally {
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

async function runHeadlessPushNewMailWake(
  wake: PushNewMailWakePayload,
  signal: AbortSignal,
  notificationsAdapter: WaitingReminderNotificationsAdapter,
  taskAdapter: BackgroundMailSendTaskAdapter,
  isForeground: () => boolean,
): Promise<BackgroundTaskResultCode> {
  try {
    if (isForeground()) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const [{ default: Constants }, { createNativeAuthStoreBridge, isNativeOutpostAuthStoreAvailable }] =
      await Promise.all([
        import('expo-constants'),
        import('../../modules/outpost-auth-store/src'),
      ]);

    if (isForeground() || !isNativeOutpostAuthStoreAvailable()) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const identity = Constants.expoConfig?.extra?.outpostIdentity as
      | OutpostRuntimeIdentity
      | undefined;
    const roots = await getDefaultExpoStorageRoots({ appGroup: identity?.ios?.appGroup });
    const filesystem = createExpoStorageFilesystem();
    const textFiles = createExpoTextFileStore();

    // Never open cache.db while a terminal device wipe is in progress.
    const markerStore = createFileWipeInProgressMarkerStore(roots, textFiles);
    if ((await markerStore.read()) !== null) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const bridge = createNativeAuthStoreBridge();
    const signInMarker = await bridge.getSignInMarker();
    if (!signInMarker.signedIn) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const creds = await bridge.readCredentials();
    if (creds.status !== 'ok') {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const sessionMeta = await createSessionMetadataStore(roots, textFiles).read();
    if (
      !sessionMeta ||
      sessionMeta.instanceUrl !== creds.record.instanceUrl ||
      sessionMeta.familyId !== creds.record.familyId
    ) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    const layout = buildStorageLayout(roots, {
      instanceUrl: creds.record.instanceUrl,
      userId: sessionMeta.userId,
    });
    if (isForeground() || isLiveStorageOpening() || !(await filesystem.exists(layout.cacheDbPath))) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    let fetchImpl: typeof fetch = globalThis.fetch;
    try {
      const expoFetchMod = (await import('expo/fetch')) as { fetch?: typeof fetch };
      if (typeof expoFetchMod.fetch === 'function') {
        fetchImpl = expoFetchMod.fetch;
      }
    } catch {
      // Fall back to globalThis.fetch.
    }

    const handleTerminalWipe = async (event: TerminalWipeEvent) => {
      await markerStore.write(event);
      await cancelAllWaitingMailReminders(notificationsAdapter);
      await unregisterBackgroundMailSendTask({ adapter: taskAdapter }).catch(() => undefined);
    };

    const authStore = createAuthStore({
      bridge,
      fetchImpl,
      enableFreshInstallCheck: false,
      onBeforeClearCredentials: async (event) => {
        await markerStore.write(event);
      },
      onTerminalWipe: handleTerminalWipe,
    });
    await authStore.initialize();
    authStore.setDefaultLockTimeout?.(() => BACKGROUND_REFRESH_LOCK_TIMEOUT_MS);

    const baseUrl = normalizeInstanceUrl(creds.record.instanceUrl);
    const driver = createExpoSqliteDriver({ filesystem });
    const shouldDefer = () => isForeground() || isLiveStorageOpening();

    const pass = await runPushNewMailBackgroundWake({
      wake,
      authSession: authStore,
      isForeground: shouldDefer,
      onDeferToForeground: () => activeRefreshProvider?.()?.onDeferToForeground?.(),
      readConditions: readDeviceBackgroundConditions,
      signal,
      onTerminalAuthRejection: async (reason) => {
        await handleTerminalWipe(buildWipeEvent(baseUrl, authStore, reason));
      },
      runWake: async (ctx) => {
        if (ctx.isForeground() || ctx.signal.aborted) {
          return 'success';
        }
        const [
          { createOutpostClient },
          { QueryClient },
          persistence,
          { runPushNewMailPrefetch },
        ] = await Promise.all([
          import('@outpost/api-client'),
          import('@tanstack/react-query'),
          import('../storage/query-persistence'),
          import('../sync/mail-background-prefetch'),
        ]);

        if (ctx.isForeground() || ctx.signal.aborted) {
          return 'success';
        }

        return await trackHeadlessStorageWork(async () => {
          if (ctx.isForeground() || ctx.signal.aborted) {
            return 'success';
          }
          const { store: cacheStore } = await openCacheDatabase({
            dbPath: layout.cacheDbPath,
            driver,
            onBeforeRebuildReopen: () => filesystem.clearDirContents(layout.automaticCacheDir),
          });
          const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false, gcTime: Infinity } },
          });

          try {
            const authAwareFetch = async (
              input: RequestInfo | URL,
              init?: RequestInit,
            ): Promise<Response> => {
              const sendWithToken = async (tokenOverride?: string): Promise<Response> => {
                const request = new Request(input, init);
                const headers = new Headers(request.headers);
                headers.set(MOBILE_PROTOCOL_HEADER, String(DEFAULT_MOBILE_PROTOCOL_REVISION));
                if (tokenOverride) {
                  headers.set('Authorization', `Bearer ${tokenOverride}`);
                }
                return fetchImpl(new Request(request, { headers }));
              };

              const firstRes = await sendWithToken();
              if (firstRes.status !== 401 || ctx.signal.aborted) {
                return firstRes;
              }
              const staleAccessToken = (await ctx.authSession.getAccessToken()) ?? undefined;
              const refreshed = await ctx.authSession.refreshSession({
                force: true,
                staleAccessToken,
                lockTimeoutMs: BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
              });
              if (refreshed.status === 'ok') {
                return sendWithToken(refreshed.accessToken);
              }
              if (refreshed.status === 'terminal_rejected') {
                await handleTerminalWipe(buildWipeEvent(baseUrl, authStore, refreshed.reason));
              }
              return firstRes;
            };

            const apiClient = createOutpostClient({
              baseUrl,
              auth: { mode: 'bearer', getAccessToken: () => ctx.authSession.getAccessToken() },
              fetch: authAwareFetch,
            });
            await persistence.hydrateQueryClientFromCache(queryClient, cacheStore);

            const persistKey = async (queryKey: readonly unknown[]) => {
              await persistence.persistQueryToCache(queryClient, cacheStore, queryKey);
            };

            const outcome = await runPushNewMailPrefetch({
              reference: ctx.wake.reference,
              apiClient,
              cacheStore,
              queryClient,
              instanceUrl: baseUrl,
              getAccessToken: () => ctx.authSession.getAccessToken(),
              fetchImpl: authAwareFetch,
              protocolRevision: DEFAULT_MOBILE_PROTOCOL_REVISION,
              signal: ctx.signal,
              isForeground: ctx.isForeground,
              onPersistQueryKey: persistKey,
            });

            if (
              outcome.status === 'completed' ||
              outcome.status === 'deferred_foreground' ||
              outcome.status === 'not_found' ||
              outcome.status === 'app_too_old' ||
              outcome.status === 'disk_full'
            ) {
              return 'success';
            }
            return 'failed';
          } finally {
            queryClient.clear();
            await cacheStore.close().catch(() => undefined);
          }
        });
      },
    });

    return pass.taskResult === 'success'
      ? BACKGROUND_TASK_RESULT.Success
      : BACKGROUND_TASK_RESULT.Failed;
  } catch {
    return BACKGROUND_TASK_RESULT.Failed;
  }
}

function matchesExpirationEvent(
  event: BackgroundTaskExpirationEvent | undefined,
  trigger: BackgroundRefreshTrigger,
  pushWake: PushNewMailWakePayload | null,
): boolean {
  const expiredRef =
    typeof event?.reference === 'string' && event.reference.trim().length > 0
      ? event.reference.trim()
      : null;
  if (expiredRef) {
    return Boolean(pushWake && pushWake.reference === expiredRef);
  }
  const expiredTrigger = parseBackgroundRefreshTrigger(event);
  return expiredTrigger === 'unknown' || trigger === 'unknown' || expiredTrigger === trigger;
}

async function executeBackgroundMailSendTask(
  taskAdapter: BackgroundMailSendTaskAdapter,
  notificationsAdapter: WaitingReminderNotificationsAdapter,
  taskBody?: BackgroundTaskExecutionBody,
): Promise<BackgroundTaskResultCode> {
  const trigger = parseBackgroundRefreshTrigger(taskBody?.data);
  const pushWake = parsePushNewMailWakePayload(taskBody?.data);
  const passKind: 'periodic' | 'push_new_mail' = pushWake ? 'push_new_mail' : 'periodic';

  // Only coalesce a periodic/app_refresh wake onto another already-running
  // periodic pass. A periodic wake arriving during a push_new_mail pass MUST
  // queue behind it so queued mail sends and pending changes are never skipped.
  if (inFlightBackgroundPass && passKind === 'periodic' && inFlightBackgroundPassKind === 'periodic') {
    return inFlightBackgroundPass;
  }

  // Attach the expiration abort listener immediately upon queuing so an OS
  // expiry that fires while this wake waits in line is never lost, and scope
  // push expirations by `reference` so one push never aborts another.
  const controller = new AbortController();
  const expirationSub = taskAdapter.addExpirationListener?.((event) => {
    if (matchesExpirationEvent(event, trigger, pushWake)) {
      controller.abort();
    }
  });

  const previousPass = inFlightBackgroundPass;
  const run = (async (): Promise<BackgroundTaskResultCode> => {
    try {
      if (previousPass) {
        await previousPass.catch(() => undefined);
      }
      if (controller.signal.aborted) {
        return BACKGROUND_TASK_RESULT.Failed;
      }
      return await runSingleBackgroundTaskPass(
        taskAdapter,
        notificationsAdapter,
        trigger,
        pushWake,
        controller.signal,
      );
    } finally {
      expirationSub?.remove();
    }
  })();

  inFlightBackgroundPass = run;
  inFlightBackgroundPassKind = passKind;
  return run.finally(() => {
    if (inFlightBackgroundPass === run) {
      inFlightBackgroundPass = null;
      inFlightBackgroundPassKind = null;
    }
  });
}

async function runSingleBackgroundTaskPass(
  taskAdapter: BackgroundMailSendTaskAdapter,
  notificationsAdapter: WaitingReminderNotificationsAdapter,
  trigger: BackgroundRefreshTrigger,
  pushWake: PushNewMailWakePayload | null,
  signal: AbortSignal,
): Promise<BackgroundTaskResultCode> {
  // Enforce ADR-0036 single-SQLite-writer BEFORE inspecting runtime providers:
  // if the app is already open in the foreground (including during cold boot,
  // storage-open failure, or before activeRefreshProvider mounts), defer
  // immediately and never open durable.db or cache.db headlessly.
  const initialExtra = activeRefreshProvider ? activeRefreshProvider() : null;
  if (isBackgroundWakeForeground(initialExtra)) {
    try {
      await initialExtra?.onDeferToForeground?.();
    } catch {
      // Best-effort foreground deferral never fails the OS background schedule.
    }
    return BACKGROUND_TASK_RESULT.Success;
  }

  const isForegroundNow = () =>
    isBackgroundWakeForeground(activeRefreshProvider ? activeRefreshProvider() : null);

  try {
    const activeOptions = activeRuntimeProvider ? await activeRuntimeProvider() : null;
    const extra = activeRefreshProvider ? activeRefreshProvider() : null;
    if (isBackgroundWakeForeground(extra)) {
      try {
        await extra?.onDeferToForeground?.();
      } catch {
        // Best-effort foreground deferral never fails the OS background schedule.
      }
      return BACKGROUND_TASK_RESULT.Success;
    }

    if (pushWake) {
      if (activeOptions && extra?.runPushNewMailWake) {
        const baseUrl = normalizeInstanceUrl(activeOptions.instanceUrl);
        extra.begin?.();
        try {
          const wakeOutcome = await runPushNewMailBackgroundWake({
            wake: pushWake,
            authSession: activeOptions.authSession,
            runWake: extra.runPushNewMailWake,
            isForeground: isForegroundNow,
            onDeferToForeground: () =>
              (activeRefreshProvider ? activeRefreshProvider() : extra)?.onDeferToForeground?.(),
            readConditions: extra.readConditions ?? readDeviceBackgroundConditions,
            signal: activeOptions.signal ?? signal,
            onAppTooOld: activeOptions.onAppTooOld,
            onTerminalAuthRejection: async (reason) => {
              await activeOptions.onTerminalAuthRejection?.(
                buildWipeEvent(baseUrl, activeOptions.authSession, reason),
              );
            },
          });
          return wakeOutcome.taskResult === 'success'
            ? BACKGROUND_TASK_RESULT.Success
            : BACKGROUND_TASK_RESULT.Failed;
        } finally {
          extra.end?.();
        }
      }

      // If live runtime is mounted without a push-wake handler, or is actively
      // opening storage, never open a second SQLite connection to cache.db (ADR-0036).
      if (activeOptions || isLiveStorageOpening()) {
        return BACKGROUND_TASK_RESULT.Success;
      }

      return await runHeadlessPushNewMailWake(
        pushWake,
        signal,
        notificationsAdapter,
        taskAdapter,
        isForegroundNow,
      );
    }

    if (activeOptions) {
      extra?.begin?.();
      try {
        const refresh = await runUnifiedBackgroundRefresh({
          mailSendOptions: activeOptions,
          extraSteps: extra?.steps,
          trigger,
          isForeground: isForegroundNow,
          onDeferToForeground: () =>
            (activeRefreshProvider ? activeRefreshProvider() : extra)?.onDeferToForeground?.(),
          readConditions: extra?.readConditions ?? readDeviceBackgroundConditions,
          signal: activeOptions.signal ?? signal,
        });
        return refresh.taskResult === 'success'
          ? BACKGROUND_TASK_RESULT.Success
          : BACKGROUND_TASK_RESULT.Failed;
      } finally {
        extra?.end?.();
      }
    }

    if (isLiveStorageOpening()) {
      return BACKGROUND_TASK_RESULT.Success;
    }

    return await runHeadlessBackgroundMailSend(
      signal,
      notificationsAdapter,
      taskAdapter,
      trigger,
      isForegroundNow,
    );
  } catch {
    return BACKGROUND_TASK_RESULT.Failed;
  }
}

export interface DefineBackgroundMailSendTaskOptions {
  readonly adapter?: BackgroundMailSendTaskAdapter;
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter;
  readonly taskName?: string;
}

/**
 * Defines the `expo-task-manager` background refresh & mail-send task executor.
 * Must be called synchronously in module global scope on iOS/Android startup so
 * headless background wakeups find the task already defined.
 */
export function defineBackgroundMailSendTask(
  options: DefineBackgroundMailSendTaskOptions = {},
): void {
  const adapter = options.adapter ?? createExpoBackgroundMailTaskAdapter();
  const notificationsAdapter =
    options.notificationsAdapter ?? createExpoNotificationsAdapter();
  const taskName = options.taskName ?? BACKGROUND_MAIL_SEND_TASK_NAME;

  if (adapter.isTaskDefined(taskName)) {
    return;
  }

  adapter.defineTask(taskName, (taskBody) =>
    executeBackgroundMailSendTask(adapter, notificationsAdapter, taskBody),
  );
}

export interface RegisterBackgroundMailSendTaskOptions {
  readonly adapter?: BackgroundMailSendTaskAdapter;
  readonly notificationsAdapter?: WaitingReminderNotificationsAdapter;
  readonly taskName?: string;
  readonly minimumIntervalMinutes?: number;
  readonly processingIntervalMinutes?: number;
  readonly processingRequiresExternalPower?: boolean;
}

/**
 * Idempotently registers Outpost's native background refresh scheduler:
 * - iOS: daytime battery `BGAppRefreshTask` (`minimumInterval`) alongside
 *   overnight/charging `BGProcessingTask` (`processingInterval`).
 * - Android: resilient WorkManager `PeriodicWorkRequest` (`minimumInterval`).
 * Gracefully no-ops when background tasks are unavailable or restricted
 * (e.g. simulator / Expo Go / web).
 */
export async function registerBackgroundMailSendTask(
  options: RegisterBackgroundMailSendTaskOptions = {},
): Promise<boolean> {
  const adapter = options.adapter ?? createExpoBackgroundMailTaskAdapter();
  const taskName = options.taskName ?? BACKGROUND_MAIL_SEND_TASK_NAME;
  const minimumInterval = Math.max(
    DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
    Math.floor(
      options.minimumIntervalMinutes ?? DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
    ),
  );
  const processingInterval = Math.max(
    DEFAULT_BACKGROUND_MAIL_SEND_MINIMUM_INTERVAL_MINUTES,
    Math.floor(
      options.processingIntervalMinutes ?? DEFAULT_BACKGROUND_PROCESSING_INTERVAL_MINUTES,
    ),
  );
  const processingRequiresExternalPower = options.processingRequiresExternalPower ?? true;

  defineBackgroundMailSendTask({
    adapter,
    notificationsAdapter: options.notificationsAdapter,
    taskName,
  });

  const status = await adapter.getStatusAsync();
  if (status !== BACKGROUND_TASK_STATUS.Available) {
    return false;
  }

  const nextOptions: BackgroundTaskRegisterOptions = {
    minimumInterval,
    processingInterval,
    processingRequiresExternalPower,
  };

  if (await adapter.isTaskRegisteredAsync(taskName)) {
    if (typeof adapter.getTaskOptionsAsync === 'function') {
      const existing = await adapter.getTaskOptionsAsync(taskName).catch(() => null);
      if (
        existing &&
        existing.minimumInterval === nextOptions.minimumInterval &&
        existing.processingInterval === nextOptions.processingInterval &&
        existing.processingRequiresExternalPower ===
          nextOptions.processingRequiresExternalPower
      ) {
        return true;
      }
      await adapter.registerTaskAsync(taskName, nextOptions);
    }
    return true;
  }

  await adapter.registerTaskAsync(taskName, nextOptions);
  return true;
}

export interface UnregisterBackgroundMailSendTaskOptions {
  readonly adapter?: BackgroundMailSendTaskAdapter;
  readonly taskName?: string;
}

/**
 * Unregisters the background mail-send task (invoked on sign-out / terminal device wipe).
 */
export async function unregisterBackgroundMailSendTask(
  options: UnregisterBackgroundMailSendTaskOptions = {},
): Promise<void> {
  const adapter = options.adapter ?? createExpoBackgroundMailTaskAdapter();
  const taskName = options.taskName ?? BACKGROUND_MAIL_SEND_TASK_NAME;

  if (!(await adapter.isTaskRegisteredAsync(taskName))) {
    return;
  }
  await adapter.unregisterTaskAsync(taskName);
}
