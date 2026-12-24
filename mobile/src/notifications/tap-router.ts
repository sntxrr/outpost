import {
  isAPIError,
  recordQuerySeq,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import type {
  OutpostPushBridge,
  PushEventSubscription,
  PushEventType,
  PushLaunchMode,
  PushNotificationPayload,
  PushTargetKind,
} from '../../modules/outpost-push/src/types';
import {
  executeTerminalWipe,
  type AuthSignOutController,
  type WipeInProgressMarkerStore,
} from '../auth/signout';
import type { TerminalWipeCoordinator, TerminalWipeEvent } from '../core/contracts';
import { isAbortError } from '../core/http';
import type { AppId } from '../navigation/apps';
import {
  closeAllOverlayDetails,
  emitOverlayOpenInApp,
  resolvePushTargetFields,
  type PushTargetKindInput,
  type WorkspaceLinkTarget,
} from '../navigation/link-router';
import { MAIL_QUERY_KEYS } from '../screens/email/mail-queries';
import {
  runWithDiskFullGuard,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
  type CacheStore,
} from '../storage';

export type NotificationTapSource = 'remote_push' | 'local_reminder' | 'foreground_banner';

export type NotificationAuthStatus = 'loading' | 'signed_in' | 'signed_out' | 'app_too_old';

export interface NotificationTapEvent extends Omit<PushNotificationPayload, 'targetKind'> {
  readonly targetKind?: PushTargetKind | PushTargetKindInput | string | null;
  readonly notificationId?: string | null;
  readonly launchMode?: PushLaunchMode;
  readonly tappedAt?: string;
  readonly source?: NotificationTapSource;
  /** Optional local notification kind (e.g. `'waiting_mail_send'` or `'local_reminder'`). */
  readonly localKind?: string | null;
  /** Optional civil date hint (`YYYY-MM-DD`) for Calendar reminders. */
  readonly date?: string | null;
}

export interface LocalNotificationResponseLike {
  readonly notification?: {
    readonly date?: number | null;
    readonly request?: {
      readonly identifier?: string | null;
      readonly content?: {
        readonly title?: string | null;
        readonly body?: string | null;
        readonly data?: Readonly<Record<string, unknown>> | null;
      } | null;
    } | null;
  } | null;
}

function optionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Converts an `expo-notifications` `NotificationResponse`-shaped object
 * (Wave 4 `outpost-local-reminder:*` or Wave 1 `outpost-waiting-mail-send:*`)
 * into a normalized `NotificationTapEvent` for `NotificationTapRouter`.
 */
export function normalizeLocalNotificationTap(
  response: LocalNotificationResponseLike | null | undefined,
  launchMode: PushLaunchMode = 'warm_tap',
): NotificationTapEvent | null {
  const req = response?.notification?.request;
  if (!req) {
    return null;
  }
  const data = req.content?.data;
  const record =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Readonly<Record<string, unknown>>)
      : {};

  const notificationId = optionalNonEmptyString(req.identifier);
  const title = optionalNonEmptyString(req.content?.title);
  const body = optionalNonEmptyString(req.content?.body);
  const localKind = optionalNonEmptyString(record.kind ?? record.localKind ?? record.local_kind);
  const eventType = normalizeEventType(
    optionalNonEmptyString(record.eventType ?? record.event_type ?? record.type),
  );
  const targetKind = optionalNonEmptyString(record.targetKind ?? record.target_kind);
  const targetId = optionalNonEmptyString(record.targetId ?? record.target_id);
  const occurrence = optionalNonEmptyString(record.occurrence);
  const date = optionalNonEmptyString(record.date);
  const url = optionalNonEmptyString(record.url);
  const reference = optionalNonEmptyString(record.reference);
  const collapseId = optionalNonEmptyString(record.collapseId ?? record.collapse_id);
  const outpostTag = optionalNonEmptyString(record.outpostTag ?? record.outpost_tag ?? record.tag);
  const isFallback = typeof record.isFallback === 'boolean' ? record.isFallback : undefined;

  // Ignore unrelated notifications carrying neither Outpost data nor an Outpost identifier prefix.
  const hasOutpostMarker =
    Boolean(url) ||
    Boolean(targetKind && targetId) ||
    Boolean(reference) ||
    Boolean(eventType) ||
    localKind === 'waiting_mail_send' ||
    Boolean(notificationId?.startsWith('outpost-'));
  if (!hasOutpostMarker) {
    return null;
  }

  return {
    notificationId,
    launchMode,
    source: 'local_reminder',
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(localKind ? { localKind } : {}),
    ...(eventType ? { eventType } : {}),
    ...(targetKind ? { targetKind } : {}),
    ...(targetId ? { targetId } : {}),
    ...(occurrence ? { occurrence } : {}),
    ...(date ? { date } : {}),
    ...(url ? { url } : {}),
    ...(reference ? { reference } : {}),
    ...(collapseId ? { collapseId } : {}),
    ...(outpostTag ? { outpostTag } : {}),
    ...(isFallback !== undefined ? { isFallback } : {}),
  };
}

export interface LocalNotificationTapSource {
  getLastNotificationTap(): Promise<NotificationTapEvent | null>;
  addNotificationTapListener(
    listener: (event: NotificationTapEvent) => void,
  ): PushEventSubscription;
}

export interface NotificationTapToast {
  readonly message: string;
  readonly appId: AppId;
  readonly reason: 'deleted_or_moved';
}

export interface NavigateToAppOptions {
  readonly view?: WorkspaceLinkTarget['view'];
}

export type NotificationTapResult =
  | {
      readonly status: 'opened_item';
      readonly target: WorkspaceLinkTarget;
      readonly hydratedInForeground: boolean;
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'opened_app_root';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
      readonly reason: 'followup_view' | 'local_waiting_mail';
      readonly hydratedInForeground: boolean;
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'fallback_app_root';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
      readonly reason: 'offline' | 'transient_error' | 'no_reference';
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'target_unavailable';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
      readonly toastMessage: string;
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'revoked';
      readonly wiped: boolean;
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'signed_out';
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'deferred_app_too_old';
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'queued';
      readonly launchMode: PushLaunchMode;
    }
  | {
      readonly status: 'superseded';
      readonly launchMode: PushLaunchMode;
    };

export interface CreateNotificationTapRouterOptions {
  readonly pushBridge?: Pick<
    OutpostPushBridge,
    'getInitialNotificationTap' | 'addNotificationTapListener'
  > | null;
  readonly localTapSource?: LocalNotificationTapSource | null;
  readonly getApiClient: () => OutpostApiClient | null | undefined;
  /** Optional TanStack `QueryClient` seeded directly with conversation/message payloads fetched on tap. */
  readonly queryClient?: QueryClient | null;
  /** Optional `cache.db` store (or getter) persisted in the background alongside QueryClient seeding so tapped items remain readable offline. */
  readonly cacheStore?: CacheStore | null;
  readonly getCacheStore?: () => CacheStore | null | undefined;
  readonly isOffline?: () => boolean;
  readonly isReady?: () => boolean;
  /** Lock-deferral predicate for App Lock (#1239). Defaults to unlocked (`false`). */
  readonly isLocked?: () => boolean;
  readonly getAuthStatus?: () => NotificationAuthStatus;
  readonly getSessionContext?: () => {
    readonly instanceUrl?: string | null;
    readonly familyId?: string | null;
  };
  readonly terminalWipe?: TerminalWipeCoordinator | null;
  readonly wipeMarkerStore?: WipeInProgressMarkerStore | null;
  /**
   * Optional auth sign-out controller (`mobile/src/auth/signout.ts`) so HTTP 401
   * responses follow ADR-0036 strictly: routine 15-minute access-token expiry
   * refreshes and retries, transient refresh failures never wipe local data,
   * and only definitive revocations (`auth.revoked` or rejected refresh) wipe.
   */
  readonly authSignOutController?: Pick<AuthSignOutController, 'handleApiAuthFailure'> | null;
  readonly onAuthRevoked?: () => void | Promise<void>;
  readonly onReturnToSignIn?: () => void | Promise<void>;
  readonly navigateToApp: (
    appId: AppId,
    options?: NavigateToAppOptions,
  ) => void | Promise<void>;
  readonly openTarget?: (target: WorkspaceLinkTarget) => void | Promise<void>;
  readonly showToast?: (toast: NotificationTapToast) => void;
  readonly verifyTargetBeforeOpen?: boolean;
  readonly onResult?: (result: NotificationTapResult, event: NotificationTapEvent) => void;
  readonly onError?: (error: unknown, event: NotificationTapEvent) => void;
}

export interface NotificationTapRouter {
  start(): Promise<NotificationTapResult | null>;
  handleTap(event: NotificationTapEvent): Promise<NotificationTapResult>;
  flushPendingTap(): Promise<NotificationTapResult | null>;
  getPendingTap(): NotificationTapEvent | null;
  clearPendingTap(): void;
  /** Registers/replaces the App Lock deferral predicate (#1239). Returns a detach function. */
  setLockGuard(guard: (() => boolean) | null): () => void;
  dispose(): void;
}

type PushNotificationDetail = components['schemas']['PushNotificationDetail'];
type MailConversationResource = components['schemas']['MailConversation'];
type MailMessageDetailResource = components['schemas']['MailMessageDetail'];

function extractHttpStatus(error: unknown): number | null {
  if (isAPIError(error)) {
    return error.status;
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    'status' in error &&
    typeof (error as { status?: unknown }).status === 'number'
  ) {
    return (error as { status: number }).status;
  }
  return null;
}

function extractHttpErrorCode(error: unknown): string | undefined {
  if (isAPIError(error)) {
    const code = error.code?.trim();
    return code || undefined;
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    const code = (error as { code: string }).code.trim();
    return code || undefined;
  }
  return undefined;
}

function isDefinitiveRevocationCode(code: string | undefined): boolean {
  return code?.trim().toLowerCase() === 'auth.revoked';
}

function extractCivilDate(raw: string | null | undefined): string | undefined {
  if (!raw || raw.length < 10) {
    return undefined;
  }
  const prefix = raw.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : undefined;
}

function normalizeReference(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\s\r\n#?/]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function normalizeEventType(raw: string | null | undefined): PushEventType | undefined {
  if (
    raw === 'mail' ||
    raw === 'mail_followup' ||
    raw === 'calendar_reminder' ||
    raw === 'task_reminder'
  ) {
    return raw;
  }
  return undefined;
}

function inferParentApp(
  event: NotificationTapEvent,
  target?: WorkspaceLinkTarget | null,
): AppId {
  if (target) {
    return target.appId;
  }
  if (event.localKind === 'waiting_mail_send') {
    return 'email';
  }
  const kind = event.targetKind?.trim().toLowerCase();
  if (
    kind === 'mail' ||
    kind === 'mail_message' ||
    kind === 'mail_thread' ||
    kind === 'mail_followup'
  ) {
    return 'email';
  }
  if (kind === 'calendar' || kind === 'calendar_event') {
    return 'calendar';
  }
  if (kind === 'task') {
    return 'tasks';
  }
  switch (event.eventType) {
    case 'mail':
    case 'mail_followup':
      return 'email';
    case 'calendar_reminder':
      return 'calendar';
    case 'task_reminder':
      return 'tasks';
    default:
      break;
  }
  const rawUrl = event.url?.trim().toLowerCase() ?? '';
  if (rawUrl.startsWith('/calendar')) {
    return 'calendar';
  }
  if (rawUrl.startsWith('/tasks')) {
    return 'tasks';
  }
  if (rawUrl.startsWith('/contacts')) {
    return 'contacts';
  }
  if (rawUrl.startsWith('/notes')) {
    return 'notes';
  }
  if (rawUrl.startsWith('/drive')) {
    return 'drive';
  }
  return 'email';
}

function inferParentView(
  event: NotificationTapEvent,
  target?: WorkspaceLinkTarget | null,
): WorkspaceLinkTarget['view'] {
  if (target?.view) {
    return target.view;
  }
  const kind = event.targetKind?.trim().toLowerCase();
  if (event.eventType === 'mail_followup' || kind === 'mail_followup') {
    return 'follow_ups';
  }
  const rawUrl = event.url?.trim().toLowerCase() ?? '';
  if (rawUrl.includes('view=follow_ups')) {
    return 'follow_ups';
  }
  return undefined;
}

export function unavailableTargetToastMessage(
  event: NotificationTapEvent,
  target?: WorkspaceLinkTarget | null,
): string {
  const kind = event.targetKind?.trim().toLowerCase();
  if (
    event.eventType === 'mail_followup' ||
    kind === 'mail_followup' ||
    target?.view === 'follow_ups'
  ) {
    return 'This follow-up reminder is no longer available';
  }
  if (
    target?.kind === 'email-thread' ||
    target?.kind === 'email-message' ||
    event.eventType === 'mail' ||
    kind === 'mail' ||
    kind === 'mail_message' ||
    kind === 'mail_thread'
  ) {
    return 'This message is no longer available';
  }
  if (
    target?.kind === 'calendar-event' ||
    event.eventType === 'calendar_reminder' ||
    kind === 'calendar' ||
    kind === 'calendar_event'
  ) {
    return 'This event is no longer available';
  }
  if (target?.kind === 'task' || event.eventType === 'task_reminder' || kind === 'task') {
    return 'This task is no longer available';
  }
  if (target?.kind === 'contact') {
    return 'This contact is no longer available';
  }
  if (target?.kind === 'note') {
    return 'This note is no longer available';
  }
  if (target?.kind === 'drive-file') {
    return 'This file is no longer available';
  }
  return 'This item is no longer available';
}

interface ColdLaunchDedupeMatcher {
  readonly notificationId: string | null;
  readonly reference: string | null;
  readonly tappedAt: string | null;
}

function buildColdLaunchDedupeMatcher(event: NotificationTapEvent): ColdLaunchDedupeMatcher | null {
  const notificationId = event.notificationId?.trim() || null;
  const reference = normalizeReference(event.reference);
  const tappedAt = event.tappedAt?.trim() || null;
  if (!notificationId && !(reference && tappedAt)) {
    return null;
  }
  return { notificationId, reference, tappedAt };
}

type VerificationOutcome =
  | {
      readonly kind: 'live';
      readonly target: WorkspaceLinkTarget;
      readonly seededConversation?: {
        readonly data: MailConversationResource;
        readonly response?: Response;
      };
      readonly seededMessage?: {
        readonly data: MailMessageDetailResource;
        readonly response?: Response;
      };
    }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unauthorized'; readonly errorCode?: string }
  | { readonly kind: 'app_too_old' }
  | { readonly kind: 'transient' };

async function verifyTargetAvailability(
  apiClient: OutpostApiClient,
  target: WorkspaceLinkTarget,
  signal: AbortSignal,
): Promise<VerificationOutcome> {
  try {
    switch (target.kind) {
      case 'email-thread': {
        const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
          signal,
          params: { path: { id: target.id } },
        });
        const conversation = requireData(res);
        return {
          kind: 'live',
          target,
          seededConversation: { data: conversation, response: res.response },
        };
      }
      case 'email-message': {
        const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
          signal,
          params: { path: { id: target.id } },
        });
        const message = requireData(res);
        return {
          kind: 'live',
          target,
          seededMessage: { data: message, response: res.response },
        };
      }
      case 'calendar-event': {
        const res = await apiClient.GET('/api/v1/calendar/events/{id}', {
          signal,
          params: {
            path: { id: target.id },
            ...(target.occurrence ? { query: { recurrence_id: target.occurrence } } : {}),
          },
        });
        const doc = requireData(res);
        const date = target.date ?? extractCivilDate(doc.wall_start ?? doc.start);
        const enriched: WorkspaceLinkTarget =
          date && !target.date ? { ...target, date } : target;
        return { kind: 'live', target: enriched };
      }
      case 'task': {
        const res = await apiClient.GET('/api/v1/tasks/{id}', {
          signal,
          params: { path: { id: target.id } },
        });
        const task = requireData(res);
        if (task.deleted_at) {
          return { kind: 'unavailable' };
        }
        return { kind: 'live', target };
      }
      default:
        return { kind: 'live', target };
    }
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    const status = extractHttpStatus(error);
    if (status === 401) {
      return { kind: 'unauthorized', errorCode: extractHttpErrorCode(error) };
    }
    if (status === 426) {
      return { kind: 'app_too_old' };
    }
    if (status === 404 || status === 410) {
      return { kind: 'unavailable' };
    }
    return { kind: 'transient' };
  }
}

type HydrationOutcome =
  | { readonly kind: 'ok'; readonly detail: PushNotificationDetail }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unauthorized'; readonly errorCode?: string }
  | { readonly kind: 'app_too_old' }
  | { readonly kind: 'network_error' }
  | { readonly kind: 'transient_error' };

async function hydrateReferenceInForeground(
  apiClient: OutpostApiClient,
  reference: string,
  eventType: PushEventType | undefined,
  occurrence: string | null | undefined,
  signal: AbortSignal,
): Promise<HydrationOutcome> {
  const query: { type?: PushEventType; occurrence?: string } = {};
  if (eventType) {
    query.type = eventType;
  }
  if (occurrence?.trim()) {
    query.occurrence = occurrence.trim();
  }
  try {
    const res = await apiClient.GET('/api/v1/push/notifications/{id}', {
      signal,
      params: {
        path: { id: reference },
        ...(Object.keys(query).length > 0 ? { query } : {}),
      },
    });
    const detail = requireData(res);
    return { kind: 'ok', detail };
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    const status = extractHttpStatus(error);
    if (status === 401) {
      return { kind: 'unauthorized', errorCode: extractHttpErrorCode(error) };
    }
    if (status === 426) {
      return { kind: 'app_too_old' };
    }
    if (status === 404 || status === 410) {
      return { kind: 'unavailable' };
    }
    if (status === null) {
      return { kind: 'network_error' };
    }
    return { kind: 'transient_error' };
  }
}

type UnauthorizedDisposition =
  | { readonly kind: 'retry' }
  | { readonly kind: 'transient' }
  | { readonly kind: 'app_too_old' }
  | { readonly kind: 'revoked'; readonly alreadyWiped: boolean };

/**
 * Creates the mobile notification tap router handling:
 * - Cold-launch initial notification taps (queued cleanly until auth & shell are ready)
 * - Warm foreground/background taps from remote pushes, foreground banners, and local alerts
 * - Foreground hydration (`GET /api/v1/push/notifications/{reference}`) for un-hydrated
 *   fallback taps when online, falling back to the parent App root when offline
 * - Deleted/moved target recovery (landing in parent App with an item-appropriate toast)
 * - Revoked session handling following ADR-0036 (refreshing routine 401 expiry,
 *   preserving local data on transient refresh errors / 426, and wiping only on
 *   definitive revocation)
 */
export function createNotificationTapRouter(
  options: CreateNotificationTapRouterOptions,
): NotificationTapRouter {
  const {
    pushBridge = null,
    localTapSource = null,
    getApiClient,
    queryClient = null,
    cacheStore = null,
    getCacheStore,
    isOffline = () => false,
    isReady = () => true,
    isLocked: initialIsLocked = () => false,
    getAuthStatus = () => 'signed_in',
    getSessionContext,
    terminalWipe = null,
    wipeMarkerStore = null,
    authSignOutController = null,
    onAuthRevoked,
    onReturnToSignIn,
    navigateToApp,
    openTarget,
    showToast,
    verifyTargetBeforeOpen = true,
    onResult,
    onError,
  } = options;

  let disposed = false;
  let routeSeq = 0;
  let activeAbortController: AbortController | null = null;
  let pendingTap: NotificationTapEvent | null = null;
  let customLockGuard: (() => boolean) | null = null;
  let coldLaunchDedupe: ColdLaunchDedupeMatcher | null = null;
  let initializing = false;
  let bufferedListenerEvents: NotificationTapEvent[] = [];
  const subscriptions: PushEventSubscription[] = [];

  function isCurrentlyLocked(): boolean {
    if (customLockGuard) {
      return Boolean(customLockGuard());
    }
    return Boolean(initialIsLocked());
  }

  function reportResult(
    result: NotificationTapResult,
    event: NotificationTapEvent,
  ): NotificationTapResult {
    onResult?.(result, event);
    return result;
  }

  async function openResolvedTarget(target: WorkspaceLinkTarget): Promise<void> {
    if (openTarget) {
      await openTarget(target);
      return;
    }
    closeAllOverlayDetails();
    await navigateToApp(target.appId, target.view ? { view: target.view } : undefined);
    emitOverlayOpenInApp(target);
  }

  async function resolveUnauthorized(
    errorCode: string | undefined,
  ): Promise<UnauthorizedDisposition> {
    if (authSignOutController) {
      const outcome = await authSignOutController.handleApiAuthFailure({
        origin: 'api',
        status: 401,
        ...(errorCode ? { errorCode } : {}),
      });
      switch (outcome.action) {
        case 'retry_with_token':
          return { kind: 'retry' };
        case 'app_too_old':
          return { kind: 'app_too_old' };
        case 'wiped':
          return { kind: 'revoked', alreadyWiped: true };
        case 'retry_later':
        case 'none':
          return { kind: 'transient' };
      }
    }

    // If the shared fetch wrapper already handled a definitive revocation and
    // transitioned auth to signed_out (having run wipe itself), route to sign-in
    // without running a duplicate wipe.
    if (getAuthStatus() === 'signed_out') {
      return { kind: 'revoked', alreadyWiped: true };
    }

    if (isDefinitiveRevocationCode(errorCode)) {
      return { kind: 'revoked', alreadyWiped: false };
    }

    // Bare HTTP 401 while still signed_in without `auth.revoked` (for example,
    // a transient refresh failure on a shaky connection): never wipe (ADR-0036).
    return { kind: 'transient' };
  }

  async function handleRevokedSession(
    launchMode: PushLaunchMode,
    event: NotificationTapEvent,
    revocation: { readonly alreadyWiped: boolean },
  ): Promise<NotificationTapResult> {
    pendingTap = null;
    closeAllOverlayDetails();
    let wiped = revocation.alreadyWiped;
    if (!revocation.alreadyWiped && terminalWipe) {
      const ctx = getSessionContext?.();
      const wipeEvent: TerminalWipeEvent = {
        reason: 'auth_revoked',
        ...(ctx?.instanceUrl ? { instanceUrl: ctx.instanceUrl } : {}),
        ...(ctx?.familyId ? { familyId: ctx.familyId } : {}),
      };
      await executeTerminalWipe({
        wipeCoordinator: terminalWipe,
        event: wipeEvent,
        ...(wipeMarkerStore ? { markerStore: wipeMarkerStore } : {}),
      });
      wiped = true;
    }
    if (onAuthRevoked) {
      await onAuthRevoked();
    }
    if (onReturnToSignIn) {
      await onReturnToSignIn();
    }
    return reportResult({ status: 'revoked', wiped, launchMode }, event);
  }

  async function hydrateWithAuthRetry(
    apiClient: OutpostApiClient,
    reference: string,
    eventType: PushEventType | undefined,
    occurrence: string | null | undefined,
    signal: AbortSignal,
    isStale: () => boolean,
  ): Promise<
    | Exclude<HydrationOutcome, { readonly kind: 'unauthorized' }>
    | { readonly kind: 'revoked'; readonly alreadyWiped: boolean }
    | { readonly kind: 'superseded' }
  > {
    let outcome = await hydrateReferenceInForeground(
      apiClient,
      reference,
      eventType,
      occurrence,
      signal,
    );
    if (isStale()) {
      return { kind: 'superseded' };
    }
    if (outcome.kind === 'unauthorized') {
      const disposition = await resolveUnauthorized(outcome.errorCode);
      if (isStale()) {
        return { kind: 'superseded' };
      }
      if (disposition.kind === 'retry') {
        outcome = await hydrateReferenceInForeground(
          apiClient,
          reference,
          eventType,
          occurrence,
          signal,
        );
        if (isStale()) {
          return { kind: 'superseded' };
        }
        if (outcome.kind === 'unauthorized') {
          const second = await resolveUnauthorized(outcome.errorCode);
          if (isStale()) {
            return { kind: 'superseded' };
          }
          if (second.kind === 'revoked') {
            return { kind: 'revoked', alreadyWiped: second.alreadyWiped };
          }
          if (second.kind === 'app_too_old') {
            return { kind: 'app_too_old' };
          }
          return { kind: 'transient_error' };
        }
        return outcome;
      }
      if (disposition.kind === 'revoked') {
        return { kind: 'revoked', alreadyWiped: disposition.alreadyWiped };
      }
      if (disposition.kind === 'app_too_old') {
        return { kind: 'app_too_old' };
      }
      return { kind: 'transient_error' };
    }
    return outcome;
  }

  async function verifyWithAuthRetry(
    apiClient: OutpostApiClient,
    target: WorkspaceLinkTarget,
    signal: AbortSignal,
    isStale: () => boolean,
  ): Promise<
    | Exclude<VerificationOutcome, { readonly kind: 'unauthorized' }>
    | { readonly kind: 'revoked'; readonly alreadyWiped: boolean }
    | { readonly kind: 'superseded' }
  > {
    let outcome = await verifyTargetAvailability(apiClient, target, signal);
    if (isStale()) {
      return { kind: 'superseded' };
    }
    if (outcome.kind === 'unauthorized') {
      const disposition = await resolveUnauthorized(outcome.errorCode);
      if (isStale()) {
        return { kind: 'superseded' };
      }
      if (disposition.kind === 'retry') {
        outcome = await verifyTargetAvailability(apiClient, target, signal);
        if (isStale()) {
          return { kind: 'superseded' };
        }
        if (outcome.kind === 'unauthorized') {
          const second = await resolveUnauthorized(outcome.errorCode);
          if (isStale()) {
            return { kind: 'superseded' };
          }
          if (second.kind === 'revoked') {
            return { kind: 'revoked', alreadyWiped: second.alreadyWiped };
          }
          if (second.kind === 'app_too_old') {
            return { kind: 'app_too_old' };
          }
          return { kind: 'transient' };
        }
        return outcome;
      }
      if (disposition.kind === 'revoked') {
        return { kind: 'revoked', alreadyWiped: disposition.alreadyWiped };
      }
      if (disposition.kind === 'app_too_old') {
        return { kind: 'app_too_old' };
      }
      return { kind: 'transient' };
    }
    return outcome;
  }

  async function landInParentAppWithUnavailableToast(
    appId: AppId,
    view: WorkspaceLinkTarget['view'],
    event: NotificationTapEvent,
    target: WorkspaceLinkTarget | null,
    launchMode: PushLaunchMode,
  ): Promise<NotificationTapResult> {
    closeAllOverlayDetails();
    await navigateToApp(appId, view ? { view } : undefined);
    const toastMessage = unavailableTargetToastMessage(event, target);
    showToast?.({
      message: toastMessage,
      appId,
      reason: 'deleted_or_moved',
    });
    return reportResult(
      {
        status: 'target_unavailable',
        appId,
        ...(view ? { view } : {}),
        toastMessage,
        launchMode,
      },
      event,
    );
  }

  async function handleTap(event: NotificationTapEvent): Promise<NotificationTapResult> {
    const launchMode: PushLaunchMode = event.launchMode ?? 'warm_tap';

    if (disposed) {
      return { status: 'superseded', launchMode };
    }

    const authStatus = getAuthStatus();
    if (authStatus === 'signed_out') {
      pendingTap = null;
      await onReturnToSignIn?.();
      return reportResult({ status: 'signed_out', launchMode }, event);
    }
    if (authStatus === 'app_too_old') {
      return reportResult({ status: 'deferred_app_too_old', launchMode }, event);
    }
    if (authStatus === 'loading' || !isReady() || isCurrentlyLocked()) {
      pendingTap = event;
      return reportResult({ status: 'queued', launchMode }, event);
    }

    routeSeq += 1;
    const mySeq = routeSeq;
    activeAbortController?.abort();
    const controller = new AbortController();
    activeAbortController = controller;

    const isStale = () => disposed || mySeq !== routeSeq;

    // Wave 1 local waiting-mail reminder lands directly in Email.
    if (event.localKind === 'waiting_mail_send') {
      closeAllOverlayDetails();
      await navigateToApp('email');
      return reportResult(
        {
          status: 'opened_app_root',
          appId: 'email',
          reason: 'local_waiting_mail',
          hydratedInForeground: false,
          launchMode,
        },
        event,
      );
    }

    const directTarget = resolvePushTargetFields({
      url: event.url,
      targetKind: event.targetKind,
      targetId: event.targetId,
      occurrence: event.occurrence,
      date: event.date,
      eventType: event.eventType,
      label: event.title,
    });
    const reference = normalizeReference(event.reference);
    const parentApp = inferParentApp(event, directTarget);
    const parentView = inferParentView(event, directTarget);
    const offline = isOffline();
    const apiClient = getApiClient() ?? null;

    // Un-hydrated fallback tap carrying a reference: hydrate in foreground first when online,
    // falling back to the parent App root only when offline or on transient failure.
    const needsForegroundHydration = Boolean(reference) && (event.isFallback === true || !directTarget);

    if (needsForegroundHydration && reference) {
      if (offline || !apiClient) {
        closeAllOverlayDetails();
        await navigateToApp(parentApp, parentView ? { view: parentView } : undefined);
        return reportResult(
          {
            status: 'fallback_app_root',
            appId: parentApp,
            ...(parentView ? { view: parentView } : {}),
            reason: 'offline',
            launchMode,
          },
          event,
        );
      }

      let hydrated:
        | Exclude<HydrationOutcome, { readonly kind: 'unauthorized' }>
        | { readonly kind: 'revoked'; readonly alreadyWiped: boolean }
        | { readonly kind: 'superseded' };
      try {
        hydrated = await hydrateWithAuthRetry(
          apiClient,
          reference,
          normalizeEventType(event.eventType),
          event.occurrence,
          controller.signal,
          isStale,
        );
      } catch (error) {
        if (isAbortError(error) || isStale()) {
          return { status: 'superseded', launchMode };
        }
        hydrated = { kind: 'network_error' };
      }

      if (hydrated.kind === 'superseded' || isStale()) {
        return { status: 'superseded', launchMode };
      }

      if (hydrated.kind === 'revoked') {
        return handleRevokedSession(launchMode, event, { alreadyWiped: hydrated.alreadyWiped });
      }
      if (hydrated.kind === 'app_too_old') {
        return reportResult({ status: 'deferred_app_too_old', launchMode }, event);
      }
      if (hydrated.kind === 'unavailable') {
        return landInParentAppWithUnavailableToast(
          parentApp,
          parentView,
          event,
          directTarget,
          launchMode,
        );
      }
      if (hydrated.kind === 'network_error' || hydrated.kind === 'transient_error') {
        closeAllOverlayDetails();
        await navigateToApp(parentApp, parentView ? { view: parentView } : undefined);
        return reportResult(
          {
            status: 'fallback_app_root',
            appId: parentApp,
            ...(parentView ? { view: parentView } : {}),
            reason: hydrated.kind === 'network_error' ? 'offline' : 'transient_error',
            launchMode,
          },
          event,
        );
      }

      const detail = hydrated.detail;
      const hydratedEvent: NotificationTapEvent = {
        ...event,
        url: detail.url ?? event.url,
        targetKind: detail.target_kind ?? event.targetKind,
        targetId: detail.target_id ?? event.targetId,
        occurrence: detail.occurrence ?? event.occurrence,
        eventType: normalizeEventType(detail.event_type ?? detail.type) ?? event.eventType,
        title: detail.title ?? event.title,
      };
      const hydratedTarget = resolvePushTargetFields({
        url: detail.url,
        target_kind: detail.target_kind,
        target_id: detail.target_id,
        occurrence: detail.occurrence ?? event.occurrence,
        event_type: detail.event_type ?? detail.type ?? event.eventType,
        label: detail.title ?? event.title,
      });
      if (hydratedTarget) {
        await openResolvedTarget(hydratedTarget);
        return reportResult(
          {
            status: 'opened_item',
            target: hydratedTarget,
            hydratedInForeground: true,
            launchMode,
          },
          event,
        );
      }

      const resolvedApp = inferParentApp(hydratedEvent, null);
      const resolvedView = inferParentView(hydratedEvent, null);
      closeAllOverlayDetails();
      await navigateToApp(resolvedApp, resolvedView ? { view: resolvedView } : undefined);
      return reportResult(
        {
          status: 'opened_app_root',
          appId: resolvedApp,
          ...(resolvedView ? { view: resolvedView } : {}),
          reason: 'followup_view',
          hydratedInForeground: true,
          launchMode,
        },
        event,
      );
    }

    // No concrete item target and no reference to hydrate -> land cleanly in parent App root.
    if (!directTarget) {
      closeAllOverlayDetails();
      await navigateToApp(parentApp, parentView ? { view: parentView } : undefined);
      return reportResult(
        {
          status: 'fallback_app_root',
          appId: parentApp,
          ...(parentView ? { view: parentView } : {}),
          reason: 'no_reference',
          launchMode,
        },
        event,
      );
    }

    // Hydrated remote push tap or local reminder alert tap with a concrete target.
    if (!offline && apiClient && verifyTargetBeforeOpen) {
      let verified:
        | Exclude<VerificationOutcome, { readonly kind: 'unauthorized' }>
        | { readonly kind: 'revoked'; readonly alreadyWiped: boolean }
        | { readonly kind: 'superseded' };
      try {
        verified = await verifyWithAuthRetry(apiClient, directTarget, controller.signal, isStale);
      } catch (error) {
        if (isAbortError(error) || isStale()) {
          return { status: 'superseded', launchMode };
        }
        verified = { kind: 'transient' };
      }

      if (verified.kind === 'superseded' || isStale()) {
        return { status: 'superseded', launchMode };
      }

      if (verified.kind === 'revoked') {
        return handleRevokedSession(launchMode, event, { alreadyWiped: verified.alreadyWiped });
      }
      if (verified.kind === 'app_too_old') {
        return reportResult({ status: 'deferred_app_too_old', launchMode }, event);
      }
      if (verified.kind === 'unavailable') {
        // If this hydrated push carries a reference, check once whether the target moved
        // to an updated ID on the server before reporting unavailable.
        if (reference) {
          let healed:
            | Exclude<HydrationOutcome, { readonly kind: 'unauthorized' }>
            | { readonly kind: 'revoked'; readonly alreadyWiped: boolean }
            | { readonly kind: 'superseded' };
          try {
            healed = await hydrateWithAuthRetry(
              apiClient,
              reference,
              normalizeEventType(event.eventType),
              event.occurrence,
              controller.signal,
              isStale,
            );
          } catch (error) {
            if (isAbortError(error) || isStale()) {
              return { status: 'superseded', launchMode };
            }
            healed = { kind: 'unavailable' };
          }
          if (healed.kind === 'superseded' || isStale()) {
            return { status: 'superseded', launchMode };
          }
          if (healed.kind === 'revoked') {
            return handleRevokedSession(launchMode, event, { alreadyWiped: healed.alreadyWiped });
          }
          if (healed.kind === 'app_too_old') {
            return reportResult({ status: 'deferred_app_too_old', launchMode }, event);
          }
          if (healed.kind === 'ok') {
            const healedTarget = resolvePushTargetFields({
              url: healed.detail.url,
              target_kind: healed.detail.target_kind,
              target_id: healed.detail.target_id,
              occurrence: healed.detail.occurrence ?? event.occurrence,
              event_type: healed.detail.event_type ?? healed.detail.type ?? event.eventType,
              label: healed.detail.title ?? event.title,
            });
            if (
              healedTarget &&
              (healedTarget.id !== directTarget.id || healedTarget.kind !== directTarget.kind)
            ) {
              await openResolvedTarget(healedTarget);
              return reportResult(
                {
                  status: 'opened_item',
                  target: healedTarget,
                  hydratedInForeground: true,
                  launchMode,
                },
                event,
              );
            }
          }
        }
        return landInParentAppWithUnavailableToast(
          directTarget.appId,
          parentView,
          event,
          directTarget,
          launchMode,
        );
      }

      const resolvedTarget = verified.kind === 'live' ? verified.target : directTarget;
      const activeCacheStore = getCacheStore?.() ?? cacheStore;
      const canWriteBulkCache = Boolean(
        activeCacheStore &&
          typeof activeCacheStore.withDatabase === 'function' &&
          typeof activeCacheStore.withTransaction === 'function',
      );

      if (verified.kind === 'live') {
        if (verified.seededConversation) {
          const conv = verified.seededConversation.data;
          if (queryClient) {
            const keys = [MAIL_QUERY_KEYS.conversation(resolvedTarget.id)];
            if (conv.id && conv.id !== resolvedTarget.id) {
              keys.push(MAIL_QUERY_KEYS.conversation(conv.id));
            }
            for (const queryKey of keys) {
              queryClient.setQueryData(queryKey, conv);
              if (
                verified.seededConversation.response &&
                typeof verified.seededConversation.response.headers?.get === 'function'
              ) {
                recordQuerySeq(verified.seededConversation.response, {
                  client: queryClient,
                  queryKey,
                });
              }
            }
          }
          if (canWriteBulkCache && activeCacheStore) {
            const convMsgs = conv.messages ?? [];
            const folderIds = Array.from(
              new Set(
                convMsgs
                  .map((m) => m.folder_id)
                  .filter((fid): fid is string => Boolean(fid && fid.trim())),
              ),
            );
            const newestMsg = convMsgs[0];
            void runWithDiskFullGuard(() =>
              upsertCachedMailConversations(activeCacheStore, [
                {
                  threadId: conv.id || resolvedTarget.id,
                  accountId: conv.account_id ?? '',
                  primaryFolderId: folderIds[0] ?? '',
                  folderIds,
                  mergeFolderIds: false,
                  subject: conv.subject ?? '',
                  latestAt: newestMsg?.received_at,
                  isRead: convMsgs.length > 0 ? convMsgs.every((m) => m.is_read) : undefined,
                  isFlagged: convMsgs.length > 0 ? convMsgs.some((m) => m.is_flagged) : undefined,
                  detail: conv,
                },
              ]),
            ).catch(() => undefined);
          }
        }
        if (verified.seededMessage) {
          const msg = verified.seededMessage.data;
          if (queryClient) {
            const keys = [MAIL_QUERY_KEYS.message(resolvedTarget.id)];
            if (msg.id && msg.id !== resolvedTarget.id) {
              keys.push(MAIL_QUERY_KEYS.message(msg.id));
            }
            for (const queryKey of keys) {
              queryClient.setQueryData(queryKey, msg);
              if (
                verified.seededMessage.response &&
                typeof verified.seededMessage.response.headers?.get === 'function'
              ) {
                recordQuerySeq(verified.seededMessage.response, {
                  client: queryClient,
                  queryKey,
                });
              }
            }
          }
          if (canWriteBulkCache && activeCacheStore) {
            void runWithDiskFullGuard(() =>
              upsertCachedMailMessages(activeCacheStore, [
                {
                  messageId: msg.id || resolvedTarget.id,
                  threadId: msg.thread_id ?? '',
                  accountId: msg.account_id ?? '',
                  folderId: msg.folder_id ?? '',
                  dateIso: msg.received_at ?? '',
                  isRead: msg.is_read,
                  isFlagged: msg.is_flagged,
                  detail: msg,
                },
              ]),
            ).catch(() => undefined);
          }
        }
      }
      await openResolvedTarget(resolvedTarget);
      return reportResult(
        {
          status: 'opened_item',
          target: resolvedTarget,
          hydratedInForeground: false,
          launchMode,
        },
        event,
      );
    }

    await openResolvedTarget(directTarget);
    return reportResult(
      {
        status: 'opened_item',
        target: directTarget,
        hydratedInForeground: false,
        launchMode,
      },
      event,
    );
  }

  function matchesColdLaunchDedupe(event: NotificationTapEvent): boolean {
    if (!coldLaunchDedupe) {
      return false;
    }
    const id = event.notificationId?.trim() || null;
    if (id && coldLaunchDedupe.notificationId && id === coldLaunchDedupe.notificationId) {
      return true;
    }
    const ref = normalizeReference(event.reference);
    const tappedAt = event.tappedAt?.trim() || null;
    if (
      ref &&
      tappedAt &&
      coldLaunchDedupe.reference &&
      coldLaunchDedupe.tappedAt &&
      ref === coldLaunchDedupe.reference &&
      tappedAt === coldLaunchDedupe.tappedAt
    ) {
      return true;
    }
    return false;
  }

  function dispatchListenerTap(rawEvent: NotificationTapEvent): void {
    const normalized: NotificationTapEvent = {
      ...rawEvent,
      launchMode: rawEvent.launchMode ?? 'warm_tap',
    };
    void handleTap(normalized).catch((error) => {
      onError?.(error, normalized);
    });
  }

  function handleListenerEvent(rawEvent: NotificationTapEvent): void {
    if (disposed) {
      return;
    }
    if (initializing) {
      bufferedListenerEvents.push(rawEvent);
      return;
    }
    if (matchesColdLaunchDedupe(rawEvent)) {
      coldLaunchDedupe = null;
      return;
    }
    dispatchListenerTap(rawEvent);
  }

  async function start(): Promise<NotificationTapResult | null> {
    if (disposed) {
      return null;
    }

    initializing = true;
    bufferedListenerEvents = [];

    if (pushBridge) {
      subscriptions.push(
        pushBridge.addNotificationTapListener((event) => {
          handleListenerEvent({ ...event, source: 'remote_push' });
        }),
      );
    }

    if (localTapSource) {
      subscriptions.push(
        localTapSource.addNotificationTapListener((event) => {
          handleListenerEvent({ ...event, source: event.source ?? 'local_reminder' });
        }),
      );
    }

    let initialTap: NotificationTapEvent | null = null;
    try {
      if (pushBridge) {
        const remoteInitial = await pushBridge.getInitialNotificationTap();
        if (remoteInitial) {
          initialTap = {
            ...remoteInitial,
            source: 'remote_push',
            launchMode: 'cold_launch',
          };
        }
      }
      if (!initialTap && localTapSource) {
        const localInitial = await localTapSource.getLastNotificationTap();
        if (localInitial) {
          initialTap = {
            ...localInitial,
            source: localInitial.source ?? 'local_reminder',
            launchMode: 'cold_launch',
          };
        }
      }
    } finally {
      initializing = false;
    }

    if (disposed) {
      bufferedListenerEvents = [];
      return null;
    }

    if (initialTap) {
      coldLaunchDedupe = buildColdLaunchDedupeMatcher(initialTap);
    }

    const buffered = bufferedListenerEvents;
    bufferedListenerEvents = [];

    const distinctWarmEvents: NotificationTapEvent[] = [];
    for (const ev of buffered) {
      if (matchesColdLaunchDedupe(ev)) {
        coldLaunchDedupe = null;
        continue;
      }
      distinctWarmEvents.push(ev);
    }

    // If a distinct warm tap arrived while reading the initial launch tap,
    // honor the latest tap so it isn't clobbered by the older cold-launch event.
    if (distinctWarmEvents.length > 0) {
      const latest = distinctWarmEvents[distinctWarmEvents.length - 1]!;
      return handleTap({ ...latest, launchMode: latest.launchMode ?? 'warm_tap' });
    }

    if (!initialTap) {
      return null;
    }

    return handleTap(initialTap);
  }

  async function flushPendingTap(): Promise<NotificationTapResult | null> {
    if (disposed || !pendingTap) {
      return null;
    }
    const next = pendingTap;
    pendingTap = null;
    return handleTap(next);
  }

  function getPendingTap(): NotificationTapEvent | null {
    return pendingTap;
  }

  function clearPendingTap(): void {
    pendingTap = null;
    coldLaunchDedupe = null;
  }

  function setLockGuard(guard: (() => boolean) | null): () => void {
    customLockGuard = guard;
    return () => {
      if (customLockGuard === guard) {
        customLockGuard = null;
      }
    };
  }

  function dispose(): void {
    disposed = true;
    initializing = false;
    bufferedListenerEvents = [];
    routeSeq += 1;
    activeAbortController?.abort();
    activeAbortController = null;
    pendingTap = null;
    coldLaunchDedupe = null;
    while (subscriptions.length > 0) {
      subscriptions.pop()?.remove();
    }
  }

  return {
    start,
    handleTap,
    flushPendingTap,
    getPendingTap,
    clearPendingTap,
    setLockGuard,
    dispose,
  };
}
