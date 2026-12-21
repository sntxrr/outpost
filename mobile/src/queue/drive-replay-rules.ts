import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import { evictDriveSearchItems } from '../storage/search-index';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

/**
 * Written replay rules for offline Drive Trash mutations (ADR-0036, ADR-0038).
 *
 * Re-checks `POST /api/v1/drive/trash/impact` on reconnect so an active Share
 * Link created on another device while offline is never revoked silently, then
 * posts `POST /api/v1/drive/trash` and follows any S3 `202` job durably.
 */

export const DRIVE_TRASH_JOB_POLL_MS = 1_000;

export const DRIVE_PENDING_ACTIONS = {
  ITEM_TRASH: 'drive.item.trash',
} as const;

export type DrivePendingAction =
  (typeof DRIVE_PENDING_ACTIONS)[keyof typeof DRIVE_PENDING_ACTIONS];

export const DRIVE_QUEUE_ERROR_CODES = {
  DELETE_ACTIVE_SHARE_HOLD: 'drive_delete_active_share_hold',
  DELETE_JOB_PENDING: 'drive_delete_job_pending',
  DELETE_JOB_FAILED: 'drive_delete_job_failed',
  INVALID_DRIVE_RESPONSE: 'invalid_drive_response',
} as const;

export interface DriveItemTrashPayload {
  readonly itemId: string;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  /** Active Share Links the User already confirmed revoking when deleting offline. */
  readonly confirmedActiveShareCount: number;
  /** Active Share Links the server reported when the delete was held on reconnect. */
  readonly observedActiveShareCount?: number;
  /** Durable S3 job ID from a `202 Accepted` Trash response, polled until it finishes. */
  readonly trashJobId?: string;
}

export class DriveTrashShareWarningRequiredError extends Error {
  readonly activeShareCount: number;

  constructor(activeShareCount: number) {
    super(
      `Moving this item to Trash revokes ${activeShareCount} active Share Link${
        activeShareCount === 1 ? '' : 's'
      }. Confirm with the User before queueing.`,
    );
    this.name = 'DriveTrashShareWarningRequiredError';
    this.activeShareCount = activeShareCount;
  }
}

export interface DriveReplayRulesDeps {
  readonly durableStore: DurableStore;
}

const NOT_FOUND_STATUSES = new Set([404, 410]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

export function driveItemQueueKey(itemId: string): string {
  return `drive:${itemId}`;
}

export function driveTrashNeedsShareWarning(
  knownActiveShareCount: number | null | undefined,
): boolean {
  return (knownActiveShareCount ?? 0) > 0;
}

export interface EnqueueDriveItemTrashInput {
  readonly itemId: string;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  readonly knownActiveShareCount?: number;
  readonly confirmRevokeShares?: boolean;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemTrash(
  engine: PendingChangesEngine,
  input: EnqueueDriveItemTrashInput,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveItemTrash requires a non-empty itemId.');
  }
  const known = Math.max(0, Math.floor(input.knownActiveShareCount ?? 0));
  if (driveTrashNeedsShareWarning(known) && input.confirmRevokeShares !== true) {
    throw new DriveTrashShareWarningRequiredError(known);
  }
  const name = input.name.trim() || (input.kind === 'folder' ? 'Folder' : 'File');
  return engine.enqueue<DriveItemTrashPayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
    payload: {
      itemId,
      name,
      kind: input.kind,
      confirmedActiveShareCount: known,
    },
    displayLabel: `Move “${name}” to Trash`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export function registerDriveReplayRules(
  registry: PendingChangesRegistry,
  deps: DriveReplayRulesDeps,
): () => void {
  const { durableStore } = deps;

  const trashRule: PendingActionReplayRule<DriveItemTrashPayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
    description:
      'Moves a Drive file or folder to Trash via POST /api/v1/drive/trash after re-checking POST /api/v1/drive/trash/impact on reconnect.',
    lateReplayPolicy:
      'Re-checks /api/v1/drive/trash/impact before trashing so Share Links created while offline are never silently revoked. Follows S3 202 jobs durably without double-POSTing.',
    conflictPolicy:
      'New active Share Links hold the mutation in waiting_user with Delete anyway or Keep item. 404/410 completes quietly as already deleted.',
    execute: async (ctx: PendingReplayContext<DriveItemTrashPayload>): Promise<PendingReplayOutcome> => {
      const fallbackPayload = ctx.record.payload;
      if (!fallbackPayload?.itemId?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.trash requires a valid itemId.',
        };
      }

      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = persisted
        ? ((persisted.payload as DriveItemTrashPayload | null) ?? fallbackPayload)
        : fallbackPayload;
      const itemId = current.itemId.trim();

      const persistPayload = async (next: DriveItemTrashPayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      const pollJob = async (jobId: string): Promise<PendingReplayOutcome> => {
        const response = await ctx.sendRequest(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          includeIdempotencyKey: false,
          includeIfMatch: false,
        });
        if (NOT_FOUND_STATUSES.has(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          const { trashJobId: _gone, ...rest } = current;
          await persistPayload(rest);
          return {
            kind: 'retryable',
            code: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
            message: 'Checking whether this item reached Trash…',
            retryAfterMs: 0,
            affectsReachability: false,
          };
        }
        const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
        if (outcome.kind !== 'succeeded') {
          return outcome;
        }
        const job = asRecord(outcome.data) ?? {};
        const status = typeof job.status === 'string' ? job.status : '';
        if (status === 'succeeded') {
          return { kind: 'succeeded', statusCode: 200, data: job };
        }
        if (status === 'failed' || status === 'cancelled') {
          const { trashJobId: _done, ...rest } = current;
          await persistPayload(rest);
          return {
            kind: 'permanent_failed',
            code: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
            message:
              (typeof job.last_error === 'string' && job.last_error.trim()) ||
              'Moving this item to Trash failed on the server.',
          };
        }
        return {
          kind: 'retryable',
          code: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
          message: 'Moving this item to Trash…',
          retryAfterMs: DRIVE_TRASH_JOB_POLL_MS,
          affectsReachability: false,
        };
      };

      if (current.trashJobId) {
        return pollJob(current.trashJobId);
      }

      const impactResponse = await ctx.sendRequest('/api/v1/drive/trash/impact', {
        method: 'POST',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        jsonBody: { item_ids: [itemId] },
      });
      if (NOT_FOUND_STATUSES.has(impactResponse.status)) {
        await impactResponse.body?.cancel().catch(() => undefined);
        return {
          kind: 'succeeded',
          statusCode: impactResponse.status,
          data: { alreadyDeleted: true },
        };
      }
      const impact = await classifyHttpReplayResponse(impactResponse, { nowMs: ctx.nowMs() });
      if (impact.kind !== 'succeeded') {
        return impact;
      }
      const activeShares = Number(asRecord(impact.data)?.active_share_count ?? 0);
      if (activeShares > (current.confirmedActiveShareCount ?? 0)) {
        await persistPayload({
          ...current,
          observedActiveShareCount: activeShares,
        });
        return {
          kind: 'waiting_user',
          code: DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD,
          message: `This item now has ${activeShares} active Share Link${
            activeShares === 1 ? '' : 's'
          }. Moving it to Trash stops ${activeShares === 1 ? 'that link' : 'those links'} from working.`,
        };
      }

      const trashResponse = await ctx.sendRequest('/api/v1/drive/trash', {
        method: 'POST',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        jsonBody: { item_ids: [itemId] },
      });
      if (NOT_FOUND_STATUSES.has(trashResponse.status)) {
        await trashResponse.body?.cancel().catch(() => undefined);
        return {
          kind: 'succeeded',
          statusCode: trashResponse.status,
          data: { alreadyDeleted: true },
        };
      }
      const trashed = await classifyHttpReplayResponse(trashResponse, { nowMs: ctx.nowMs() });
      if (trashed.kind !== 'succeeded') {
        return trashed;
      }
      if (trashResponse.status === 202) {
        const jobId = asRecord(trashed.data)?.job_id;
        if (typeof jobId !== 'string' || !jobId.trim()) {
          return {
            kind: 'permanent_failed',
            code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
            message: 'The server accepted the delete but returned no job to follow.',
          };
        }
        await persistPayload({ ...current, trashJobId: jobId });
        return pollJob(jobId);
      }
      return trashed;
    },
    onSuccessCache: async (cache, record) => {
      const itemId = record.payload?.itemId?.trim() || record.entityId;
      if (itemId) {
        await evictDriveSearchItems(cache, [itemId]).catch(() => undefined);
      }
    },
  };

  return registry.register(trashRule as PendingActionReplayRule<unknown>);
}

export async function confirmDriveTrashRevokesShares(
  engine: PendingChangesEngine,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const snapshot = await engine.refreshSnapshot();
  const item = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!item || item.action !== DRIVE_PENDING_ACTIONS.ITEM_TRASH) {
    return null;
  }
  const payload = (item.payload ?? {}) as DriveItemTrashPayload;
  const confirmed = Math.max(
    payload.confirmedActiveShareCount ?? 0,
    payload.observedActiveShareCount ?? 1,
  );
  return engine.retryItem(item.id, {
    payload: {
      ...payload,
      confirmedActiveShareCount: confirmed,
    },
  });
}

export function isHeldDriveTrashShareItem(record: PendingChangeRecord): boolean {
  return (
    record.status === 'waiting_user' &&
    record.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH &&
    record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD
  );
}
