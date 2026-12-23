import { AUTH_LOCK_TIMEOUT_ERROR_CODE, type RefreshSessionOptions } from '../auth/store';
import type { AppTooOldDetails, TerminalWipeReason } from '../core/contracts';
import type { PendingChangeRecord } from '../storage';
import { isPersonalSingleCalendarChange } from './calendar-replay-rules';
import { CONTACTS_PENDING_ACTIONS } from './contacts-replay-rules';
import { DRIVE_PENDING_ACTIONS } from './drive-replay-rules';
import { MAIL_PENDING_ACTIONS } from './mail-replay-rules';
import { NOTE_PENDING_ACTIONS } from './notes-replay-rules';
import { TASK_PENDING_ACTIONS } from './tasks-replay-rules';
import type { BackgroundAuthSession } from './background-mail-send';

/**
 * Unified periodic background refresh (Spec #1132, #1158, #1276, #1318).
 *
 * Driven by Outpost's native iOS (`BGAppRefreshTask` daytime + `BGProcessingTask`
 * overnight/charging) and Android (`PeriodicWorkRequest`) schedulers, routing all
 * SQLite writes through the single headless JS runtime (`ADR-0036`).
 *
 * One OS background wakeup runs, in order:
 * 1. `delta_catch_up`: `GET /api/v1/sync/changes` from the saved cursor.
 * 2. `pending_flush`: safe, non-sending Pending Changes (Notes, Scratchpad, Tasks,
 *    Mail triage, personal single Calendar events).
 * 3. `mail_send`: the existing 24-hour queued-mail send pass. Running writes before
 *    `read_prefetch` guarantees a long 1-year Mail backfill can never starve queued
 *    email or offline edits when the OS ends the background wakeup (`ADR-0036`).
 * 4. `read_prefetch`: passes `trigger` and `budget` (`short` for daytime ~30s
 *    `BGAppRefreshTask` bursts vs `full` for overnight `BGProcessingTask` /
 *    Android `PeriodicWorkRequest` backfill) to the configured prefetch handler
 *    so prefetch implementations (e.g. #1322) can scope reads to the budget.
 *
 * Guards: when the app is already open in the foreground (or becomes active
 * between steps), defers immediately to the active foreground sync engine
 * (`foreground_active`). Nothing runs while offline. On low battery (under 20%, not charging) or in Low Power Mode, reads (1, 2) wait
 * for the next foreground open while the User's own writes (3, 4) still go out.
 * The sign-in refresh waits at most 3 seconds for the shared App Group lock; if
 * the foreground app is refreshing, this wakeup skips cleanly.
 */

export const BACKGROUND_REFRESH_LOCK_TIMEOUT_MS = 3_000;
/** Below this battery level (when not charging) background reads wait for the foreground. */
export const BACKGROUND_REFRESH_LOW_BATTERY_LEVEL = 0.2;

export type BackgroundRefreshTrigger =
  | 'app_refresh'
  | 'processing'
  | 'periodic'
  | 'push_new_mail'
  | 'unknown';
export type BackgroundRefreshBudget = 'short' | 'full';

export interface PushNewMailWakePayload {
  readonly reference: string;
  readonly collapseId: string | null;
  readonly eventType: 'mail';
}

export function parseBackgroundRefreshTrigger(data: unknown): BackgroundRefreshTrigger {
  if (data !== null && typeof data === 'object' && 'trigger' in data) {
    const raw = (data as { readonly trigger?: unknown }).trigger;
    if (
      raw === 'app_refresh' ||
      raw === 'processing' ||
      raw === 'periodic' ||
      raw === 'push_new_mail'
    ) {
      return raw;
    }
  }
  return 'unknown';
}

export function parsePushNewMailWakePayload(data: unknown): PushNewMailWakePayload | null {
  if (data === null || typeof data !== 'object') {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (record.trigger !== 'push_new_mail') {
    return null;
  }
  const rawReference = typeof record.reference === 'string' ? record.reference.trim() : '';
  if (!rawReference || /[\s\r\n#?/]/.test(rawReference)) {
    return null;
  }
  const rawEventType =
    typeof record.eventType === 'string'
      ? record.eventType.trim().toLowerCase()
      : typeof record.event_type === 'string'
        ? record.event_type.trim().toLowerCase()
        : 'mail';
  if (rawEventType && rawEventType !== 'mail') {
    return null;
  }
  const rawCollapseId =
    typeof record.collapseId === 'string'
      ? record.collapseId.trim()
      : typeof record.collapse_id === 'string'
        ? record.collapse_id.trim()
        : '';
  return {
    reference: rawReference,
    collapseId: rawCollapseId || null,
    eventType: 'mail',
  };
}

export function resolveBackgroundRefreshBudget(
  trigger: BackgroundRefreshTrigger,
): BackgroundRefreshBudget {
  return trigger === 'app_refresh' || trigger === 'push_new_mail' ? 'short' : 'full';
}

export type BackgroundRefreshStepName =
  | 'delta_catch_up'
  | 'read_prefetch'
  | 'pending_flush'
  | 'mail_send';

export const BACKGROUND_REFRESH_STEP_ORDER: readonly BackgroundRefreshStepName[] = [
  'delta_catch_up',
  'pending_flush',
  'mail_send',
  'read_prefetch',
];

export interface BackgroundRefreshConditions {
  /** `false` when the OS reports no usable network; `null` when unknown. */
  readonly networkConnected: boolean | null;
  /** 0..1, or `null` when unknown. */
  readonly batteryLevel: number | null;
  readonly charging: boolean;
  readonly lowPowerMode: boolean;
}

export const UNKNOWN_BACKGROUND_REFRESH_CONDITIONS: BackgroundRefreshConditions = {
  networkConnected: null,
  batteryLevel: null,
  charging: false,
  lowPowerMode: false,
};

export interface BackgroundRefreshStepContext {
  readonly signal: AbortSignal;
  /** Same session, but every refresh waits at most `lockTimeoutMs` for the lock. */
  readonly authSession: BackgroundAuthSession;
  readonly trigger: BackgroundRefreshTrigger;
  readonly budget: BackgroundRefreshBudget;
}

export type BackgroundRefreshStepHandler = (
  context: BackgroundRefreshStepContext,
) => Promise<void | 'success' | 'failed'>;

export type BackgroundRefreshStepHandlers = Partial<
  Record<BackgroundRefreshStepName, BackgroundRefreshStepHandler>
>;

export interface RunBackgroundRefreshOptions {
  readonly authSession: BackgroundAuthSession;
  readonly steps: BackgroundRefreshStepHandlers;
  readonly trigger?: BackgroundRefreshTrigger;
  readonly isForeground?: () => boolean;
  readonly onDeferToForeground?: () => void | Promise<void>;
  readonly readConditions?: () => Promise<BackgroundRefreshConditions>;
  readonly signal?: AbortSignal;
  readonly lockTimeoutMs?: number;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection?: (reason: TerminalWipeReason) => void | Promise<void>;
}

export type BackgroundRefreshSkipReason =
  | 'foreground_active'
  | 'offline'
  | 'signed_out'
  | 'auth_lock_busy'
  | 'app_too_old'
  | 'terminal_rejected'
  | 'transient_auth_error'
  | 'aborted';

export interface BackgroundRefreshStepOutcome {
  readonly name: BackgroundRefreshStepName;
  readonly status: 'completed' | 'failed' | 'skipped';
  readonly reason?: 'low_power' | 'aborted' | 'not_configured' | string;
}

export interface BackgroundRefreshResult {
  /** What the OS is told. A clean skip is `success`, so the OS keeps scheduling us. */
  readonly taskResult: 'success' | 'failed';
  readonly skippedReason: BackgroundRefreshSkipReason | null;
  readonly lowPower: boolean;
  readonly trigger: BackgroundRefreshTrigger;
  readonly budget: BackgroundRefreshBudget;
  readonly steps: readonly BackgroundRefreshStepOutcome[];
}

function isLowPower(conditions: BackgroundRefreshConditions): boolean {
  if (conditions.lowPowerMode) {
    return true;
  }
  return (
    conditions.batteryLevel !== null &&
    conditions.batteryLevel >= 0 &&
    conditions.batteryLevel < BACKGROUND_REFRESH_LOW_BATTERY_LEVEL &&
    !conditions.charging
  );
}

/** Reads every step as skipped with one reason (used when the whole pass skips). */
function allSkipped(reason: string): BackgroundRefreshStepOutcome[] {
  return BACKGROUND_REFRESH_STEP_ORDER.map((name) => ({ name, status: 'skipped', reason }));
}

function formatError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

const READ_STEPS: ReadonlySet<BackgroundRefreshStepName> = new Set([
  'delta_catch_up',
  'read_prefetch',
]);

export async function runBackgroundRefresh(
  options: RunBackgroundRefreshOptions,
): Promise<BackgroundRefreshResult> {
  const lockTimeoutMs = options.lockTimeoutMs ?? BACKGROUND_REFRESH_LOCK_TIMEOUT_MS;
  const trigger = options.trigger ?? 'unknown';
  const budget = resolveBackgroundRefreshBudget(trigger);
  const controller = new AbortController();
  const outer = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) {
    controller.abort();
  } else {
    outer?.addEventListener('abort', onOuterAbort, { once: true });
  }

  const skip = (
    reason: BackgroundRefreshSkipReason,
    taskResult: 'success' | 'failed' = 'success',
    lowPower = false,
  ): BackgroundRefreshResult => ({
    taskResult,
    skippedReason: reason,
    lowPower,
    trigger,
    budget,
    steps: allSkipped(reason),
  });

  try {
    if (controller.signal.aborted) {
      return skip('aborted', 'failed');
    }

    if (options.isForeground?.()) {
      try {
        await options.onDeferToForeground?.();
      } catch {
        // Foreground sync deferral is best-effort and never fails the OS background schedule.
      }
      return skip('foreground_active', 'success', false);
    }

    let conditions = UNKNOWN_BACKGROUND_REFRESH_CONDITIONS;
    if (options.readConditions) {
      try {
        conditions = await options.readConditions();
      } catch {
        conditions = UNKNOWN_BACKGROUND_REFRESH_CONDITIONS;
      }
    }
    const lowPower = isLowPower(conditions);
    if (conditions.networkConnected === false) {
      return skip('offline', 'success', lowPower);
    }

    if (options.authSession.state.status !== 'signed_in') {
      return skip('signed_out', 'success', lowPower);
    }

    const refresh = await options.authSession.refreshSession({ force: false, lockTimeoutMs });
    if (refresh.status === 'transient_error') {
      if (refresh.errorCode === AUTH_LOCK_TIMEOUT_ERROR_CODE) {
        // The foreground app is refreshing right now; it will do this work itself.
        return skip('auth_lock_busy', 'success', lowPower);
      }
      return skip('transient_auth_error', 'failed', lowPower);
    }
    if (refresh.status === 'app_too_old') {
      options.onAppTooOld?.(refresh);
      return skip('app_too_old', 'success', lowPower);
    }
    if (refresh.status === 'terminal_rejected') {
      await options.onTerminalAuthRejection?.(refresh.reason);
      return skip('terminal_rejected', 'success', lowPower);
    }

    const boundedAuthSession: BackgroundAuthSession = {
      get state() {
        return options.authSession.state;
      },
      getAccessToken: () => options.authSession.getAccessToken(),
      refreshSession: (refreshOptions?: RefreshSessionOptions) =>
        options.authSession.refreshSession({ ...refreshOptions, lockTimeoutMs }),
    };

    const steps: BackgroundRefreshStepOutcome[] = [];
    let anyFailed = false;
    let deferredForeground = false;
    for (const name of BACKGROUND_REFRESH_STEP_ORDER) {
      if (controller.signal.aborted) {
        steps.push({ name, status: 'skipped', reason: 'aborted' });
        continue;
      }
      if (deferredForeground || options.isForeground?.()) {
        if (!deferredForeground) {
          deferredForeground = true;
          try {
            await options.onDeferToForeground?.();
          } catch {
            // Foreground sync deferral is best-effort and never fails the OS background schedule.
          }
        }
        steps.push({ name, status: 'skipped', reason: 'foreground_active' });
        continue;
      }
      const handler = options.steps[name];
      if (!handler) {
        steps.push({ name, status: 'skipped', reason: 'not_configured' });
        continue;
      }
      if (lowPower && READ_STEPS.has(name)) {
        steps.push({ name, status: 'skipped', reason: 'low_power' });
        continue;
      }
      try {
        const outcome = await handler({
          signal: controller.signal,
          authSession: boundedAuthSession,
          trigger,
          budget,
        });
        if (outcome === 'failed') {
          anyFailed = true;
          steps.push({ name, status: 'failed' });
        } else {
          steps.push({ name, status: 'completed' });
        }
      } catch (error) {
        // A failed read never blocks the User's own writes in later steps.
        anyFailed = true;
        steps.push({ name, status: 'failed', reason: formatError(error) });
      }
    }

    const aborted = controller.signal.aborted;
    const skippedReason: BackgroundRefreshSkipReason | null = aborted
      ? 'aborted'
      : deferredForeground
        ? 'foreground_active'
        : null;
    return {
      taskResult: anyFailed || aborted ? 'failed' : 'success',
      skippedReason,
      lowPower,
      trigger,
      budget,
      steps,
    };
  } finally {
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

const SAFE_NOTE_ACTIONS: ReadonlySet<string> = new Set(Object.values(NOTE_PENDING_ACTIONS));
const SAFE_TASK_ACTIONS: ReadonlySet<string> = new Set(Object.values(TASK_PENDING_ACTIONS));
const SAFE_DRIVE_ACTIONS: ReadonlySet<string> = new Set(Object.values(DRIVE_PENDING_ACTIONS));
const SAFE_CONTACTS_ACTIONS: ReadonlySet<string> = new Set(Object.values(CONTACTS_PENDING_ACTIONS));
const MAIL_TRIAGE_PREFIX = 'mail.triage.';
const SENDING_MAIL_ACTIONS: ReadonlySet<string> = new Set([
  MAIL_PENDING_ACTIONS.DRAFT_CREATE,
  MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
  MAIL_PENDING_ACTIONS.DRAFT_SEND,
  MAIL_PENDING_ACTIONS.INVITATION_RESPOND,
]);

/**
 * `true` for Pending Changes a background wakeup may replay on its own: they change
 * only the User's own data and never send anything to anyone. Mail drafts and sends
 * go through the 24-hour send pass instead; invitation replies, Calendar changes
 * with attendees or recurrence, and anything unknown wait for the foreground.
 */
export function isSafeBackgroundReplay(record: Pick<PendingChangeRecord, 'action' | 'payload'>): boolean {
  const { action } = record;
  if (
    SAFE_NOTE_ACTIONS.has(action) ||
    SAFE_TASK_ACTIONS.has(action) ||
    SAFE_DRIVE_ACTIONS.has(action) ||
    SAFE_CONTACTS_ACTIONS.has(action)
  ) {
    return true;
  }
  if (action.startsWith(MAIL_TRIAGE_PREFIX) && !SENDING_MAIL_ACTIONS.has(action)) {
    return true;
  }
  return isPersonalSingleCalendarChange(action, record.payload);
}

interface ExpoNetworkLike {
  getNetworkStateAsync(): Promise<{ isConnected?: boolean | null; isInternetReachable?: boolean | null }>;
}

interface ExpoBatteryLike {
  getBatteryLevelAsync(): Promise<number>;
  getBatteryStateAsync(): Promise<number>;
  isLowPowerModeEnabledAsync(): Promise<boolean>;
  BatteryState: { readonly CHARGING: number; readonly FULL: number };
}

/**
 * Reads network and battery state from `expo-network` and `expo-battery`. Anything
 * that cannot be read counts as unknown, which never blocks the pass on its own.
 */
export async function readDeviceBackgroundConditions(): Promise<BackgroundRefreshConditions> {
  const [network, battery] = await Promise.all([
    import('expo-network')
      .then(async (mod) => {
        const state = await (mod as unknown as ExpoNetworkLike).getNetworkStateAsync();
        if (typeof state.isConnected !== 'boolean') {
          return null;
        }
        return state.isConnected && state.isInternetReachable !== false;
      })
      .catch(() => null),
    import('expo-battery')
      .then(async (mod) => {
        const Battery = mod as unknown as ExpoBatteryLike;
        const [level, state, lowPowerMode] = await Promise.all([
          Battery.getBatteryLevelAsync(),
          Battery.getBatteryStateAsync(),
          Battery.isLowPowerModeEnabledAsync(),
        ]);
        return {
          // expo-battery reports -1 when the level is unknown (e.g. simulators).
          batteryLevel: Number.isFinite(level) && level >= 0 ? level : null,
          charging: state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL,
          lowPowerMode: Boolean(lowPowerMode),
        };
      })
      .catch(() => null),
  ]);
  return {
    networkConnected: network,
    batteryLevel: battery?.batteryLevel ?? null,
    charging: battery?.charging ?? false,
    lowPowerMode: battery?.lowPowerMode ?? false,
  };
}

export interface BackgroundReplayGate {
  /** The live queue's `replayFilter`. */
  readonly filter: (record: Pick<PendingChangeRecord, 'action' | 'payload'>) => boolean;
  /** `true` while a wakeup runs (or its flush settles) and the app is not in front. */
  readonly isActive: () => boolean;
  readonly begin: () => void;
  readonly end: () => void;
  /** Keeps the gate closed until `work` settles, even past `end()`. */
  readonly track: <T>(work: Promise<T>) => Promise<T>;
  /** Call when the app comes to the front. */
  readonly onForeground: () => void;
}

/**
 * Gate for the live queue during a background wakeup. While the wakeup runs, and
 * until any flush it started has settled, only safe, non-sending changes replay,
 * even when catch-up brings the connection back and wakes the queue mid-run.
 * Rows it holds back replay (`resume`) as soon as the app is in front again with
 * no wakeup running.
 */
export function createBackgroundReplayGate(options: {
  readonly isForeground: () => boolean;
  readonly resume: () => void;
}): BackgroundReplayGate {
  let windowOpen = false;
  let tracked = 0;
  let heldBack = false;

  const isActive = () => (windowOpen || tracked > 0) && !options.isForeground();
  const maybeResume = () => {
    if (!heldBack || windowOpen || tracked > 0 || !options.isForeground()) {
      return;
    }
    heldBack = false;
    options.resume();
  };

  return {
    filter: (record) => {
      if (!isActive() || isSafeBackgroundReplay(record)) {
        return true;
      }
      heldBack = true;
      return false;
    },
    isActive,
    begin: () => {
      windowOpen = true;
    },
    end: () => {
      windowOpen = false;
      maybeResume();
    },
    track: (work) => {
      tracked += 1;
      return work.finally(() => {
        tracked -= 1;
        maybeResume();
      });
    },
    onForeground: maybeResume,
  };
}

