import type { DragEvent } from 'react';
import type { MailAccount, MailFolder } from './api';
import { MAIL_ROWS_DRAG_TYPE } from './folder-manage-api';
import { folderLabel } from './folder-tree';
import type { MailMessageAction } from './triage-api';
import type { UnifiedNavID } from './unified-nav';
import {
  isFolderRoleEligibleForMailViews,
  isMailViewOverrideTarget,
  type MailViewResource,
} from './views-api';

/** Folders mail can't be moved into by hand. */
const NOT_DROP_FOLDER_ROLES = new Set(['snoozed', 'drafts', 'sent']);

export interface DraggedMailRow {
  id: string;
  messageID: string;
  accountID: string;
  folderRole?: string;
  isFlagged: boolean;
}

export interface MailDragContext {
  rows: readonly DraggedMailRow[];
  /** Folder open in the list, when not searching. */
  fromFolderID?: string;
  /** Role of the folder open in the list, when not searching. */
  fromFolderRole?: string;
  /** Unified view open in the list, when not searching. */
  fromUnifiedView?: UnifiedNavID;
  /** Mail View open in the list, when not searching. */
  fromMailViewID?: string;
  fromSearch: boolean;
  allowedActions: ReadonlySet<MailMessageAction>;
}

export type MailDropState = 'true' | 'invalid';

export type MailDropVerdict =
  | { status: 'valid'; action: 'flag' | 'spam' | 'trash' }
  | { status: 'valid'; action: 'move'; folder: MailFolder }
  | { status: 'valid'; action: 'view_add'; view: Pick<MailViewResource, 'id' | 'name'> }
  | { status: 'noop' }
  | {
      status: 'invalid';
      reason: 'mixed-accounts' | 'other-account' | 'missing-role' | 'ineligible-view';
      message: string;
      detail: string;
    };

/**
 * Dragging a row that is part of the current selection carries the whole
 * selection; dragging an unselected row carries only that row.
 */
export function resolveDraggedMailRows<T extends Pick<DraggedMailRow, 'id'>>(
  row: T,
  isRowSelected: boolean,
  selectedRows: readonly T[],
): T[] {
  if (isRowSelected && selectedRows.length > 0 && selectedRows.some((entry) => entry.id === row.id)) {
    return [...selectedRows];
  }
  return [row];
}

export function isMailRowsDrag(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(MAIL_ROWS_DRAG_TYPE);
}

/** Evaluates dropping dragged mail onto a Unified sidebar item (Starred). */
export function evaluateUnifiedDrop(ctx: MailDragContext, viewID: UnifiedNavID): MailDropVerdict {
  if (ctx.rows.length === 0 || viewID !== 'flagged') return { status: 'noop' };
  if (!ctx.fromSearch && ctx.fromUnifiedView === 'flagged') return { status: 'noop' };
  if (!ctx.allowedActions.has('flag')) return { status: 'noop' };
  return { status: 'valid', action: 'flag' };
}

/**
 * Evaluates copy drag-and-drop onto a Mail View in the Views sidebar section.
 * VIP (and any view with `supports_overrides === false`) is strictly non-droppable.
 */
export function evaluateMailViewDrop(
  ctx: MailDragContext,
  view: Pick<MailViewResource, 'id' | 'name' | 'supports_overrides'>,
): MailDropVerdict {
  if (ctx.rows.length === 0 || !isMailViewOverrideTarget(view)) return { status: 'noop' };
  if (!ctx.fromSearch && ctx.fromMailViewID === view.id) return { status: 'noop' };
  const scopeRole = ctx.fromSearch
    ? undefined
    : ctx.fromFolderRole ??
      (ctx.fromUnifiedView === 'drafts' || ctx.fromUnifiedView === 'sent' || ctx.fromUnifiedView === 'snoozed'
        ? ctx.fromUnifiedView
        : undefined);
  const ineligible = ctx.rows.some(
    (row) => row.id.startsWith('drf_') || !isFolderRoleEligibleForMailViews(row.folderRole ?? scopeRole),
  );
  if (ineligible) {
    return {
      status: 'invalid',
      reason: 'ineligible-view',
      message: `Can’t add to ${view.name}`,
      detail: 'Only Inbox mail can be added to Mail Views.',
    };
  }
  return { status: 'valid', action: 'view_add', view: { id: view.id, name: view.name } };
}

/**
 * Evaluates dropping dragged mail onto an account folder in the sidebar.
 *
 * - Spam and Trash route through the `spam` / `trash` triage actions so each
 *   message goes to its own account's Spam or Trash folder (even for a mixed
 *   selection across accounts).
 * - Other folders accept only mail from their own account; cross-account and
 *   mixed-account drops are refused as a whole with an explanation.
 */
export function evaluateFolderDrop(
  ctx: MailDragContext,
  folder: MailFolder,
  allFolders: readonly MailFolder[],
  accountsByID: ReadonlyMap<string, Pick<MailAccount, 'id' | 'name'>>,
): MailDropVerdict {
  if (ctx.rows.length === 0 || !folder.selectable) return { status: 'noop' };

  const accountIDs = [...new Set(ctx.rows.map((row) => row.accountID))];

  if (folder.role === 'spam' || folder.role === 'trash') {
    const role = folder.role;
    if (!ctx.fromSearch && ctx.fromFolderID === folder.id) return { status: 'noop' };
    if (!ctx.allowedActions.has(role)) return { status: 'noop' };
    const missingAccountID = accountIDs.find(
      (accountID) => !allFolders.some((f) => f.account_id === accountID && f.role === role && f.selectable),
    );
    if (missingAccountID) {
      const roleName = role === 'spam' ? 'Spam' : 'Trash';
      const accountName = accountsByID.get(missingAccountID)?.name;
      return {
        status: 'invalid',
        reason: 'missing-role',
        message: `Can’t move to ${roleName}`,
        detail: accountName
          ? `${accountName} has no ${roleName} folder.`
          : `One of these accounts has no ${roleName} folder.`,
      };
    }
    return { status: 'valid', action: role };
  }

  if (folder.role && NOT_DROP_FOLDER_ROLES.has(folder.role)) {
    return { status: 'noop' };
  }

  if (!ctx.fromSearch && ctx.fromFolderID === folder.id) {
    return { status: 'noop' };
  }

  const label = folderLabel(folder);
  const targetAccountName = accountsByID.get(folder.account_id)?.name;

  if (accountIDs.length > 1) {
    return {
      status: 'invalid',
      reason: 'mixed-accounts',
      message: `Can’t move to ${label}`,
      detail: targetAccountName
        ? `These messages are from different accounts. ${label} only takes mail from ${targetAccountName}.`
        : 'These messages are from different accounts. A folder only takes mail from its own account.',
    };
  }

  if (accountIDs[0] !== folder.account_id) {
    return {
      status: 'invalid',
      reason: 'other-account',
      message: `Can’t move to ${label}`,
      detail: targetAccountName
        ? `Mail can’t move between accounts. ${label} only takes mail from ${targetAccountName}.`
        : 'Mail can’t move between accounts.',
    };
  }

  if (!ctx.fromSearch && ctx.fromUnifiedView === 'all_inboxes' && folder.role === 'inbox') {
    return { status: 'noop' };
  }

  return { status: 'valid', action: 'move', folder };
}
