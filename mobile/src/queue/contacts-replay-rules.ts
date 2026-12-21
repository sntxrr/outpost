import type { PendingChangeRecord } from '../storage/durable-db';
import { evictContactSearchItems } from '../storage/search-index';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

/**
 * Written replay rules for offline Contacts Trash/Delete mutations (ADR-0036, ADR-0038).
 *
 * Replays `DELETE /api/v1/contacts/{id}` with the stored `If-Match` precondition
 * (and optional `following_tasks_action`) so concurrent remote edits on another
 * device surface as a `conflict` instead of silently deleting modified contacts.
 */

export const CONTACTS_PENDING_ACTIONS = {
  CONTACT_DELETE: 'contacts.contact.delete',
} as const;

export type ContactsPendingAction =
  (typeof CONTACTS_PENDING_ACTIONS)[keyof typeof CONTACTS_PENDING_ACTIONS];

export interface ContactDeletePayload {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly displayName: string;
  readonly ifMatch: string;
  readonly followingTasksAction?: 'keep' | 'delete';
}

export interface EnqueueContactDeleteInput {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly displayName: string;
  readonly ifMatch: string;
  readonly followingTasksAction?: 'keep' | 'delete';
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

const NOT_FOUND_STATUSES = new Set([404, 410]);

export function contactQueueKey(contactId: string): string {
  return `contact:${contactId}`;
}

export async function enqueueContactDelete(
  engine: PendingChangesEngine,
  input: EnqueueContactDeleteInput,
): Promise<PendingChangeRecord> {
  const contactId = input.contactId.trim();
  if (!contactId) {
    throw new Error('enqueueContactDelete requires a non-empty contactId.');
  }
  const ifMatch = input.ifMatch.trim();
  if (!ifMatch) {
    throw new Error('Could not queue delete offline. Sync contacts and try again.');
  }
  const displayName = input.displayName.trim() || 'Contact';
  return engine.enqueue<ContactDeletePayload>({
    itemKey: contactQueueKey(contactId),
    entityType: 'contact',
    entityId: contactId,
    action: CONTACTS_PENDING_ACTIONS.CONTACT_DELETE,
    ifMatch,
    payload: {
      contactId,
      addressBookId: input.addressBookId.trim(),
      displayName,
      ifMatch,
      ...(input.followingTasksAction
        ? { followingTasksAction: input.followingTasksAction }
        : {}),
    },
    displayLabel: `Move “${displayName}” to Trash`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export function registerContactsReplayRules(
  registry: PendingChangesRegistry,
): () => void {
  const deleteRule: PendingActionReplayRule<ContactDeletePayload> = {
    action: CONTACTS_PENDING_ACTIONS.CONTACT_DELETE,
    description:
      'Moves a Contact to Trash via DELETE /api/v1/contacts/{id} with If-Match and optional following_tasks_action.',
    lateReplayPolicy:
      'Sends DELETE /api/v1/contacts/{id} carrying the captured If-Match ETag and optional following_tasks_action. 404/410 completes quietly as already deleted.',
    conflictPolicy:
      '412/428 precondition mismatches hold the item in conflict so a contact edited elsewhere while offline is never silently deleted.',
    execute: async (
      ctx: PendingReplayContext<ContactDeletePayload>,
    ): Promise<PendingReplayOutcome> => {
      const payload = ctx.record.payload;
      const contactId = payload?.contactId?.trim() || ctx.record.entityId?.trim();
      if (!contactId) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'contacts.contact.delete requires a valid contactId.',
        };
      }

      const query = payload?.followingTasksAction
        ? `?following_tasks_action=${encodeURIComponent(payload.followingTasksAction)}`
        : '';
      const response = await ctx.sendRequest(
        `/api/v1/contacts/${encodeURIComponent(contactId)}${query}`,
        {
          method: 'DELETE',
          includeIdempotencyKey: false,
          includeIfMatch: true,
        },
      );

      if (NOT_FOUND_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return {
          kind: 'succeeded',
          statusCode: response.status,
          data: { alreadyDeleted: true },
        };
      }

      const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      if (outcome.kind === 'permanent_failed' && outcome.statusCode === 428) {
        return {
          kind: 'conflict',
          statusCode: 428,
          code: outcome.code || 'precondition_required',
          message: outcome.message || 'Server version changed',
          problem: outcome.problem,
        };
      }
      return outcome;
    },
    onSuccessCache: async (cache, record) => {
      const contactId = record.payload?.contactId?.trim() || record.entityId;
      if (contactId) {
        await evictContactSearchItems(cache, [contactId]).catch(() => undefined);
      }
    },
  };

  return registry.register(deleteRule as PendingActionReplayRule<unknown>);
}
