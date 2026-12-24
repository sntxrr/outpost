import type {
  AppTooOldDetails,
  AuthSessionProvider,
  InstanceReachabilityState,
  RefreshTokenResult,
} from '../core/contracts';
import { MOBILE_PROTOCOL_HEADER } from '../core/http';
import type { RefreshSessionOptions } from '../auth/store';

export type SyncTimerHandle = ReturnType<typeof setTimeout>;

/**
 * Injectable clock and timer interface so reachability debounce and SSE
 * reconnect backoff run deterministically under fake clocks with zero sleeps.
 */
export interface SyncClock {
  now(): number;
  nowIso(): string;
  setTimeout(callback: () => void, delayMs: number): SyncTimerHandle;
  clearTimeout(handle: SyncTimerHandle): void;
}

export function createSystemSyncClock(): SyncClock {
  return {
    now: () => Date.now(),
    nowIso: () => new Date().toISOString(),
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle),
  };
}

/**
 * Auth adapter accepted by delta catch-up, SSE, and the sync engine.
 * Compatible with both `AuthSessionProvider` (`contracts.ts`) and
 * `OutpostAuthStore` (`auth/store.ts`).
 */
export interface SyncAuthSession extends Omit<AuthSessionProvider, 'refreshSession'> {
  readonly refreshSession: (options?: RefreshSessionOptions) => Promise<RefreshTokenResult>;
}

/**
 * Wire shape for one ordered change item returned by `GET /api/v1/sync/changes`
 * or pushed via SSE `event: item.changed`.
 */
export interface SyncChangeItem {
  readonly seq: number;
  readonly pillar: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly parent_id?: string | null;
  readonly op: 'upsert' | 'delete' | string;
  readonly etag?: string | null;
  readonly changed_at?: string;
}

export type SyncSseState =
  | 'idle'
  | 'catching_up'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'background_paused'
  | 'blocked_app_too_old'
  | 'revoked'
  | 'stopped';

export type { AppTooOldDetails };

/**
 * Read-only snapshot exposed by `MobileSyncEngine` for UI observers and
 * `#1046`'s dev-build sync diagnostics screen.
 */
export interface SyncEngineSnapshot {
  readonly cursor: string | null;
  readonly sseState: SyncSseState;
  readonly lastSyncAt: string | null;
  readonly reachability: InstanceReachabilityState;
  readonly retryAttempt: number;
  readonly lastError: string | null;
}

export type SyncEngineListener = (snapshot: SyncEngineSnapshot) => void;

/**
 * Parsed SSE event forwarded by `MobileSyncEngine.subscribeEvents` so callers
 * (e.g. pull-to-refresh waiting on `job.updated`) can observe operational SSE
 * frames without interfering with query invalidation.
 */
export interface SyncEngineEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
  /** Parsed JSON object when `data` is a JSON object, otherwise `null`. */
  readonly payload: Readonly<Record<string, unknown>> | null;
}

export type SyncEngineEventListener = (event: SyncEngineEvent) => void;

export { MOBILE_PROTOCOL_HEADER };
