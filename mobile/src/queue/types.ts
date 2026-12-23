import type { ProblemDetails } from '@outpost/api-client';

import type { TerminalWipeReason } from '../core/contracts';
import type { CacheStore } from '../storage/cache-db';
import type { PendingChangeRecord } from '../storage/durable-db';
import type { AppTooOldDetails, SyncAuthSession, SyncClock } from '../sync/types';

/**
 * Result produced by a replay rule after executing a single queued mutation
 * against the Outpost Instance.
 */
export type PendingReplayOutcome =
  | {
      readonly kind: 'succeeded';
      readonly data?: unknown;
      readonly etag?: string | null;
      readonly statusCode?: number;
    }
  | {
      readonly kind: 'conflict';
      readonly statusCode: number;
      readonly code: string;
      readonly message: string;
      readonly currentEtag?: string | null;
      readonly problem?: ProblemDetails;
    }
  | {
      readonly kind: 'permanent_failed';
      readonly statusCode?: number;
      readonly code: string;
      readonly message: string;
      readonly problem?: ProblemDetails;
    }
  | {
      readonly kind: 'waiting_user';
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: 'retryable';
      readonly statusCode?: number;
      readonly code?: string;
      readonly message: string;
      readonly retryAfterMs?: number;
      readonly error?: unknown;
      /**
       * Set to `false` when the failure happened purely locally (e.g. device locked
       * before first unlock) and no request was attempted against the Instance, so
       * `InstanceReachabilityTracker` is not erroneously marked offline.
       */
      readonly affectsReachability?: boolean;
    }
  | {
      readonly kind: 'unauthorized';
      readonly statusCode: number;
      readonly message?: string;
    }
  | {
      readonly kind: 'app_too_old';
      readonly statusCode: number;
      readonly minMobileProtocolRevision?: number;
      readonly serverVersion?: string;
    }
  | {
      readonly kind: 'terminal_revoked';
      readonly reason: Extract<TerminalWipeReason, 'auth_revoked' | 'refresh_rejected'>;
      readonly message?: string;
    };

/**
 * Execution context passed by `PendingChangesEngine` into a registered replay rule.
 * Every HTTP request made through `request` automatically carries:
 * - `Authorization: Bearer <accessToken>`
 * - `Idempotency-Key: <record.idempotencyKey>` (stable across retries and crashes)
 * - `If-Match: <record.ifMatch>` (when present on the queued record)
 * - `X-Outpost-Mobile-Protocol: <protocolRevision>`
 */
export interface PendingReplayContext<TPayload = unknown> {
  readonly instanceUrl: string;
  readonly record: PendingChangeRecord & { readonly payload: TPayload };
  readonly accessToken: string;
  readonly protocolRevision: number;
  readonly signal: AbortSignal;
  readonly fetchImpl: typeof fetch;
  /** Returns the current timestamp in milliseconds from the engine's injectable clock. */
  readonly nowMs: () => number;
  /**
   * Builds standard headers for replaying this queued mutation, merging optional
   * caller headers while always enforcing `Authorization`, `X-Outpost-Mobile-Protocol`,
   * `Idempotency-Key`, and `If-Match` (when present on the record).
   */
  readonly buildHeaders: (extra?: HeadersInit) => Headers;
  /**
   * Convenience helper that sends an authenticated HTTP request to `path` (relative
   * to `instanceUrl` or absolute URL) with `Idempotency-Key`, `If-Match`, and
   * `X-Outpost-Mobile-Protocol` attached automatically.
   */
  readonly sendRequest: (
    path: string,
    init?: Omit<RequestInit, 'signal'> & {
      readonly jsonBody?: unknown;
      /**
       * Whether to attach `Idempotency-Key` (default `true`).
       * Set `false` only for endpoints that do not accept `Idempotency-Key` if needed.
       */
      readonly includeIdempotencyKey?: boolean;
      /**
       * Whether to attach `If-Match` when `record.ifMatch` is non-null (default `true`).
       */
      readonly includeIfMatch?: boolean;
    },
  ) => Promise<Response>;
}

/**
 * Written replay rule for a single queueable action (ADR-0036:
 * "Every action that can queue has a written replay rule: what it sends,
 * what a late replay does, and what the User sees when the server refuses it.
 * A new action is not allowed to queue until its rule is written.")
 */
export interface PendingActionReplayRule<TPayload = unknown> {
  readonly action: string;
  /** Plain-English description of what this queued mutation sends. */
  readonly description: string;
  /** Written specification of what happens when this action replays late. */
  readonly lateReplayPolicy: string;
  /** Written specification of what the User sees when the server refuses or conflicts. */
  readonly conflictPolicy: string;
  /** Marks rules registered strictly for tests or dev-build diagnostics. */
  readonly testOnly?: boolean;
  /** Optional cap on transient retry attempts before marking the item `failed`. */
  readonly maxRetryAttempts?: number;
  /**
   * Optional optimistic cache projection executed STRICTLY AFTER the durable
   * row commits in `durable.db` (`writeDurableThenCache`).
   */
  readonly applyOptimisticCache?: (
    cache: CacheStore,
    record: PendingChangeRecord & { readonly payload: TPayload },
  ) => Promise<void> | void;
  /**
   * Executes one replay attempt against the Instance and returns a classified
   * `PendingReplayOutcome` (typically via `classifyHttpReplayResponse`).
   */
  readonly execute: (
    ctx: PendingReplayContext<TPayload>,
  ) => Promise<PendingReplayOutcome>;
  /**
   * Optional cache update executed after the server accepts the mutation (2xx)
   * and the durable row has been removed.
   */
  readonly onSuccessCache?: (
    cache: CacheStore,
    record: PendingChangeRecord & { readonly payload: TPayload },
    data: unknown,
    etag: string | null,
  ) => Promise<void> | void;
  /**
   * Optional cache cleanup executed when the User explicitly discards a queued item.
   */
  readonly onDiscardCache?: (
    cache: CacheStore,
    record: PendingChangeRecord & { readonly payload: TPayload },
  ) => Promise<void> | void;
}

export interface PendingChangesRegistry {
  register<TPayload = unknown>(rule: PendingActionReplayRule<TPayload>): () => void;
  unregister(action: string): boolean;
  has(action: string): boolean;
  get(action: string): PendingActionReplayRule<unknown> | undefined;
  require(action: string): PendingActionReplayRule<unknown>;
  listActions(): string[];
  listRules(): PendingActionReplayRule<unknown>[];
}

export type PendingChangesEngineState =
  | 'idle'
  | 'draining'
  | 'paused_app_too_old'
  | 'revoked'
  | 'stopped';

export interface PendingChangesCounts {
  readonly total: number;
  readonly pending: number;
  readonly inFlight: number;
  readonly waitingRetry: number;
  readonly failed: number;
  readonly conflict: number;
  readonly waitingUser: number;
  /** Total items requiring user intervention (`failed + conflict + waitingUser`). */
  readonly stuck: number;
}

export interface PendingChangesSnapshot {
  readonly engineState: PendingChangesEngineState;
  readonly items: readonly PendingChangeRecord[];
  readonly counts: PendingChangesCounts;
  readonly inFlightCount: number;
  readonly nextRetryAt: string | null;
  readonly lastDrainAt: string | null;
  readonly appTooOldDetails: AppTooOldDetails | null;
}

export type PendingChangesListener = (snapshot: PendingChangesSnapshot) => void;

/**
 * Outcome of cancelling a queued mutation by its durable mutation ID (ADR-0038).
 * Every variant carries `id` so bulk cancellation callers can map results back to items.
 * - `cancelled`: Removed before any network dispatch was attempted (guaranteed never sent).
 * - `cancelled_in_flight`: Aborted an active worker and removed the mutation so it will never
 *   retry; a network request had already been initiated before abort (server state unknown).
 * - `already_completed`: The mutation already succeeded on the server (either before cancel ran
 *   or racing with cancellation); callers implementing Undo should fall back to server restore.
 * - `not_found`: No pending or recently completed mutation matched the ID.
 * - `error`: Cancelling this ID threw unexpectedly (other IDs in a batch still proceed).
 */
export type CancelPendingChangeResult =
  | {
      readonly id: string;
      readonly status: 'cancelled';
      readonly record: PendingChangeRecord;
    }
  | {
      readonly id: string;
      readonly status: 'cancelled_in_flight';
      readonly record: PendingChangeRecord;
    }
  | {
      readonly id: string;
      readonly status: 'already_completed';
      readonly record?: PendingChangeRecord;
    }
  | {
      readonly id: string;
      readonly status: 'not_found';
    }
  | {
      readonly id: string;
      readonly status: 'error';
      readonly error: unknown;
    };

export interface EnqueuePendingActionInput<TPayload = unknown> {
  /** Optional explicit durable row ID (defaults to generated `chg_<uuid>`). */
  readonly id?: string;
  /**
   * Per-item ordering key (e.g. `task:tsk_123`, `note:itm_456`, `preferences:me`).
   * Changes sharing an `itemKey` execute strictly FIFO; different `itemKey`s never block each other.
   */
  readonly itemKey: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly payload: TPayload;
  /** Optional explicit idempotency key (defaults to a newly generated RFC 4122 UUIDv4). */
  readonly idempotencyKey?: string;
  /** Optional HTTP `If-Match` precondition ETag captured at enqueue time. */
  readonly ifMatch?: string | null;
  /**
   * Optional causal dependency IDs (`pending_changes.id`) that must succeed and leave
   * the queue before this mutation can replay (e.g. Drive parent folder create before
   * child upload/subfolder/move). Independent subtrees never block on unrelated items.
   */
  readonly dependsOnIds?: readonly string[];
  /** Optional human-readable label displayed in diagnostics and "Waiting to send" views. */
  readonly displayLabel?: string | null;
  /**
   * Test-only crash seam invoked STRICTLY AFTER the durable SQLite commit succeeds
   * and BEFORE optional optimistic cache projection runs.
   */
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => void | Promise<void>;
}

export interface RetryPendingItemOverrides {
  readonly ifMatch?: string | null;
  /**
   * Optional replacement `Idempotency-Key` (RFC 4122 UUIDv4). Leave omitted for normal
   * network retries so a previously-committed server request is replayed rather than
   * duplicated; pass a fresh key when changing request preconditions/body (e.g. Drive
   * Keep mine overwrite or retrying after a terminal S3 job failure).
   */
  readonly idempotencyKey?: string;
  /**
   * Optional updated payload. Note: `retryItem` preserves the persisted `idempotencyKey`
   * unless `idempotencyKey` is explicitly passed.
   */
  readonly payload?: unknown;
}

export interface PendingChangesBackoffConfig {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

export type QueueAuthSession = SyncAuthSession;
export type QueueClock = SyncClock;
