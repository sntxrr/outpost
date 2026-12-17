import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import type { ToastTitleParts } from '../components/ui/toast';
import { mailFoldersKey } from './api';
import { rowNoun, type ListRow, type UndoPoint } from './mail-list-rows';
import { clearCachedMoveSuggestions } from './move-suggestions-api';
import type { MailMessageAction } from './triage-api';

/** A message an action moved, and where it was before. */
export type MovedMessage = components['schemas']['MovedMessage'];

/**
 * The newest action to move each message. An older notice's Undo leaves out
 * mail a later action moved again, so it never pulls mail back out of where
 * the User put it since.
 */
const latestMove = new Map<string, number>();
let moveSequence = 0;

/** Records an action's moves; returns its token for {@link stillUndoable}. */
export function claimMoves(moved: MovedMessage[]): number {
  const token = ++moveSequence;
  for (const m of moved) latestMove.set(m.message_id, token);
  return token;
}

/** The moves no later action has superseded. */
export function stillUndoable(token: number, moved: MovedMessage[]): MovedMessage[] {
  return moved.filter((m) => latestMove.get(m.message_id) === token);
}

/** The most IDs one request takes (the API's maxItems). */
const MAX_IDS = 500;

function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += MAX_IDS) out.push(items.slice(start, start + MAX_IDS));
  return out;
}

/**
 * Runs a request again while the server says a message is still on its way
 * to the folder it was just moved to. Undo often comes before that move
 * reaches the mail server; it goes through once the move has.
 */
async function whenMoveSettles<T>(run: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  let wait = 200;
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof APIError && error.code === 'mail_message_moving') || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 2000);
    }
  }
}

/**
 * Puts each moved message back in the folder it came from, marks the ones
 * that were unread unread again, and re-flags the ones that were flagged. A
 * snooze is woken first, in place, so the mail keeps its place in the list
 * and gets no wake time.
 */
export async function undoMoves(queryClient: QueryClient, userID: string, moved: MovedMessage[], snoozed: boolean) {
  // Undo is a move too, so an older notice can't move this mail again.
  claimMoves(moved);
  try {
    const ids = moved.map((m) => m.message_id);
    if (snoozed) {
      for (const batch of batches(ids)) {
        await whenMoveSettles(async () => requireData(
          await apiClient.POST('/api/v1/mail/snoozes/wake', { body: { message_ids: batch, keep_position: true } }),
        ));
      }
    }
    const byFolder = new Map<string, MovedMessage[]>();
    for (const m of moved) byFolder.set(m.from_folder_id, [...(byFolder.get(m.from_folder_id) ?? []), m]);
    for (const [folderID, folderMoved] of byFolder) {
      for (const batch of batches(folderMoved)) {
        const revertIDs = batch
          .map((m) => m.move_history_id)
          .filter((historyID): historyID is number => typeof historyID === 'number' && historyID > 0);
        await whenMoveSettles(async () => requireData(
          await apiClient.POST('/api/v1/mail/messages/actions', {
            body: {
              action: 'move',
              message_ids: batch.map((m) => m.message_id),
              destination_folder_id: folderID,
              is_undo: true,
              ...(revertIDs.length > 0 ? { revert_move_history_ids: revertIDs } : {}),
            },
          }),
        ));
      }
    }
    const unread = moved.filter((m) => m.was_unread).map((m) => m.message_id);
    for (const batch of batches(unread)) {
      requireData(await apiClient.POST('/api/v1/mail/messages/actions', { body: { action: 'mark_unread', message_ids: batch } }));
    }
    const flagged = moved.filter((m) => m.was_flagged).map((m) => m.message_id);
    for (const batch of batches(flagged)) {
      requireData(await apiClient.POST('/api/v1/mail/messages/actions', { body: { action: 'flag', message_ids: batch } }));
    }
  } finally {
    for (const kind of ['conversations', 'conversation', 'messages', 'message', 'search', 'snooze-counts', 'views']) {
      void queryClient.invalidateQueries({ queryKey: ['mail', userID, kind] });
    }
    void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
    clearCachedMoveSuggestions(queryClient, userID);
  }
}

export interface UndoRestoreTargets {
  clearSelection: () => void;
  enterTouchMode: (id: string) => void;
  toggleSelection: (id: string) => void;
  setSingleSelection: (id: string) => void;
  openPassively: (id: string) => void;
}

/**
 * Restores the list selection and open message after Undo when the User is
 * still in the same list scope. Returns true if the scope matched and restore
 * ran, false when the User navigated away before Undo finished.
 */
export function restoreUndoPoint(
  before: UndoPoint,
  currentScopeKey: string,
  stackedViewport: boolean,
  targets: UndoRestoreTargets,
): boolean {
  if (before.scopeKey !== currentScopeKey) return false;
  if (before.selected.length >= 2 || (before.touchMode && before.selected.length > 0)) {
    targets.clearSelection();
    if (before.touchMode) {
      for (const id of before.selected) targets.enterTouchMode(id);
    } else {
      for (const id of before.selected) targets.toggleSelection(id);
    }
  } else if (before.open && !stackedViewport) {
    targets.setSingleSelection(before.open);
  }
  // The message comes back open, but unread until the User reads it.
  if (before.open && !stackedViewport) {
    targets.openPassively(before.open);
  }
  return true;
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * What the notice says after an action moved mail: "Archived 1 conversation",
 * "Moved 6 messages to Trash".
 */
export function movedNotice(action: MailMessageAction | 'snooze', count: number, noun: string, destination?: string): string {
  const what = plural(count, noun);
  switch (action) {
    case 'archive': return `Archived ${what}`;
    case 'trash': return `Moved ${what} to Trash`;
    case 'spam': return `Moved ${what} to Spam`;
    case 'not_spam':
    case 'move_to_inbox': return `Moved ${what} to Inbox`;
    case 'move': return `Moved ${what} to ${destination || 'another folder'}`;
    case 'snooze': return `Snoozed ${what}${destination ? ` until ${destination}` : ''}`;
    default: return `Moved ${what}`;
  }
}

export interface MailMoveToast {
  message: string;
  titleParts?: ToastTitleParts;
}

/**
 * Formats the notice after a mail move. Single Trash moves name the first
 * actually-moved row (`moved[0]` matched back to its row) inside a structured
 * single-line truncating title; subjectless and bulk moves use count wording.
 */
export function formatMailMoveToast(
  action: MailMessageAction | 'snooze',
  rows: readonly Pick<ListRow, 'id' | 'messageID' | 'subject'>[],
  moved: readonly Pick<MovedMessage, 'message_id'>[],
  destination?: string,
): MailMoveToast {
  const noun = rowNoun(rows);
  const count = noun === 'conversation' ? rows.length : moved.length;
  const fallbackNoun = noun === 'conversation' ? noun : 'message';
  if (action === 'trash' && count === 1 && moved.length > 0) {
    const firstMovedID = moved[0]!.message_id;
    const matchedRow =
      rows.find((row) => row.id === firstMovedID || row.messageID === firstMovedID)
      ?? (noun === 'conversation' && rows.length === 1 ? rows[0] : undefined);
    const subject = matchedRow?.subject.replace(/[\r\n]+/g, ' ').trim() ?? '';
    if (subject) {
      const prefix = "Moved '";
      const suffix = "' to Trash";
      return {
        message: `${prefix}${subject}${suffix}`,
        titleParts: { prefix, truncate: subject, suffix },
      };
    }
  }
  return { message: movedNotice(action, count, fallbackNoun, destination) };
}

/**
 * Formats the optimistic notice shown immediately when a mail move is queued,
 * before the server answers with `moved`.
 */
export function formatOptimisticMailMoveToast(
  action: MailMessageAction | 'snooze',
  rows: readonly Pick<ListRow, 'id' | 'messageID' | 'subject'>[],
  destination?: string,
): MailMoveToast {
  const noun = rowNoun(rows);
  const count = rows.length;
  const fallbackNoun = noun === 'conversation' ? noun : 'message';
  if (action === 'trash' && count === 1) {
    const subject = rows[0]?.subject.replace(/[\r\n]+/g, ' ').trim() ?? '';
    if (subject) {
      const prefix = "Moved '";
      const suffix = "' to Trash";
      return {
        message: `${prefix}${subject}${suffix}`,
        titleParts: { prefix, truncate: subject, suffix },
      };
    }
  }
  return { message: movedNotice(action, count, fallbackNoun, destination) };
}

/**
 * Formats the error notice shown when a queued mail move fails and is restored
 * in place. Single Trash failures name the row with the same single-line
 * truncating title structure so Retry stays visible alongside long subjects.
 */
export function formatMailMoveFailureToast(
  action: MailMessageAction | 'snooze',
  rows: readonly Pick<ListRow, 'id' | 'messageID' | 'subject'>[],
  destination?: string,
): MailMoveToast {
  const noun = rowNoun(rows);
  const count = rows.length;
  const fallbackNoun = noun === 'conversation' ? noun : 'message';
  if (action === 'trash' && count === 1) {
    const subject = rows[0]?.subject.replace(/[\r\n]+/g, ' ').trim() ?? '';
    if (subject) {
      const prefix = "Couldn’t move '";
      const suffix = "' to Trash";
      return {
        message: `${prefix}${subject}${suffix}`,
        titleParts: { prefix, truncate: subject, suffix },
      };
    }
  }
  const what = plural(count, fallbackNoun);
  switch (action) {
    case 'archive':
      return { message: `Couldn’t archive ${what}` };
    case 'trash':
      return { message: `Couldn’t move ${what} to Trash` };
    case 'spam':
      return { message: `Couldn’t move ${what} to Spam` };
    case 'not_spam':
    case 'move_to_inbox':
      return { message: `Couldn’t move ${what} to Inbox` };
    case 'move':
      return { message: `Couldn’t move ${what} to ${destination || 'another folder'}` };
    case 'snooze':
      return { message: `Couldn’t snooze ${what}` };
    default:
      return { message: `Couldn’t move ${what}` };
  }
}
