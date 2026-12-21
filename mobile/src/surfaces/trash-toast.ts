import type { CancelPendingChangeResult, PendingChangesEngine } from '../queue';
import {
  showToast,
  type ToastCloseResult,
  type ToastTitleParts,
} from './toast-store';

/** Suffix appended to mobile Trash toasts when a delete is queued offline (ADR-0038). */
export const OFFLINE_TOAST_SUFFIX = ' · Offline';

export interface FormattedTrashToast {
  readonly message: string;
  readonly titleParts?: ToastTitleParts;
}

export interface FormatSingleTrashToastOptions {
  /** Human-readable title of the deleted item (e.g. note title, task title, event title). */
  readonly title?: string | null;
  /** Calendar recurring series delete: produces `Moved "<title>" series to Trash`. */
  readonly series?: boolean;
  /** Appends ` · Offline` when the delete is queued offline on mobile. */
  readonly offline?: boolean;
  /** Fallback singular noun when `title` is empty or whitespace (default `'item'`). */
  readonly singularLabel?: string;
}

export interface FormatBulkTrashToastOptions {
  /** Number of items moved to Trash. */
  readonly count: number;
  /** Singular item noun (e.g. `'note'`, `'message'`, `'conversation'`, `'task'`, `'item'`, `'contact'`, `'event'`). */
  readonly singularLabel: string;
  /** Optional irregular plural noun (defaults to `${singularLabel}s`). */
  readonly pluralLabel?: string;
  /** Optional title for single-item copy when `count === 1`. */
  readonly singleTitle?: string | null;
  /** Calendar recurring series copy when `count === 1` and `singleTitle` is provided. */
  readonly series?: boolean;
  /** Appends ` · Offline` when the delete is queued offline on mobile. */
  readonly offline?: boolean;
}

function normalizeTrashTitle(title: string | null | undefined): string {
  return title ? title.replace(/[\r\n]+/g, ' ').trim() : '';
}

/**
 * Formats unified single-item Trash toast copy (ADR-0038):
 * - `Moved "<title>" to Trash`
 * - `Moved "<title>" series to Trash` (Calendar recurring series)
 * - Optional ` · Offline` suffix for offline mobile deletes
 */
export function formatSingleTrashToast(
  options: FormatSingleTrashToastOptions,
): FormattedTrashToast {
  const trimmed = normalizeTrashTitle(options.title);
  const offlineSuffix = options.offline ? OFFLINE_TOAST_SUFFIX : '';

  if (trimmed.length > 0) {
    const prefix = 'Moved "';
    const suffix = `${options.series ? '" series to Trash' : '" to Trash'}${offlineSuffix}`;
    return {
      message: `${prefix}${trimmed}${suffix}`,
      titleParts: {
        prefix,
        truncate: trimmed,
        suffix,
      },
    };
  }

  if (options.series) {
    return {
      message: `Moved series to Trash${offlineSuffix}`,
    };
  }

  const singular = options.singularLabel?.trim() || 'item';
  return {
    message: `Moved 1 ${singular} to Trash${offlineSuffix}`,
  };
}

/**
 * Formats unified bulk Trash toast copy (ADR-0038):
 * - `Moved X <items> to Trash`
 * - Delegates to `formatSingleTrashToast` when `count === 1` and `singleTitle` is non-empty
 * - Optional ` · Offline` suffix for offline mobile deletes
 */
export function formatBulkTrashToast(
  options: FormatBulkTrashToastOptions,
): FormattedTrashToast {
  const count = Math.max(1, Math.floor(options.count));
  if (count === 1 && normalizeTrashTitle(options.singleTitle)) {
    return formatSingleTrashToast({
      title: options.singleTitle,
      series: options.series,
      offline: options.offline,
      singularLabel: options.singularLabel,
    });
  }

  const singular = options.singularLabel.trim() || 'item';
  const plural = options.pluralLabel?.trim() || `${singular}s`;
  const noun = count === 1 ? singular : plural;
  const offlineSuffix = options.offline ? OFFLINE_TOAST_SUFFIX : '';

  return {
    message: `Moved ${count} ${noun} to Trash${offlineSuffix}`,
  };
}

interface TrashToastCommonOptions {
  readonly offline?: boolean;
  /** Inline `Undo` callback (automatically extends toast duration to 8s). */
  readonly onUndo?: () => void | Promise<void>;
  /** Optional handler invoked if `onUndo` throws or rejects. */
  readonly onUndoError?: (error: unknown) => void;
  /** Optional toast `id` for in-place replacement. */
  readonly id?: string;
  readonly detail?: string;
  readonly duration?: number;
  readonly onClose?: (result: ToastCloseResult) => void;
}

export type ShowTrashToastOptions =
  | (FormatSingleTrashToastOptions & TrashToastCommonOptions & { readonly count?: never })
  | (FormatBulkTrashToastOptions & TrashToastCommonOptions);

/**
 * Displays a unified Trash toast via `showToast()` with inline `Undo` (8s default
 * duration when `onUndo` is provided).
 */
export function showTrashToast(options: ShowTrashToastOptions): string {
  const formatted =
    'count' in options && typeof options.count === 'number'
      ? formatBulkTrashToast(options)
      : formatSingleTrashToast(options);

  return showToast({
    id: options.id,
    message: formatted.message,
    titleParts: formatted.titleParts,
    detail: options.detail,
    duration: options.duration,
    onClose: options.onClose,
    action: options.onUndo
      ? {
          label: 'Undo',
          run: options.onUndo,
          undo: true,
          onError: options.onUndoError,
        }
      : undefined,
  });
}

export type CancelledPendingChangeResult = Extract<
  CancelPendingChangeResult,
  { readonly status: 'cancelled' }
>;

export type NeedsServerRestorePendingChangeResult = Extract<
  CancelPendingChangeResult,
  { readonly status: 'cancelled_in_flight' | 'already_completed' | 'not_found' }
>;

export type FailedCancelPendingChangeResult = Extract<
  CancelPendingChangeResult,
  { readonly status: 'error' }
>;

interface OfflineDeleteToastWiring {
  readonly queueEngine: Pick<PendingChangesEngine, 'cancelItem' | 'cancelItems'>;
  /** Durable pending-change mutation ID(s) returned by `enqueue*Delete`. */
  readonly mutationIds: string | readonly string[];
  /**
   * Called strictly for queued deletes cancelled BEFORE any network dispatch
   * (`status: 'cancelled'`), so the caller can safely roll back local optimistic
   * state without issuing a server Trash restore.
   */
  readonly onCancelled?: (
    results: readonly CancelledPendingChangeResult[],
  ) => void | Promise<void>;
  /**
   * Called for items whose server state is already trashed or unknown
   * (`cancelled_in_flight`, `already_completed`, or `not_found`). Each result
   * carries its `id` so the caller can run an idempotent server Trash restore
   * (or refresh) without leaving the phone and server out of sync.
   */
  readonly onNeedsServerRestore?: (
    results: readonly NeedsServerRestorePendingChangeResult[],
  ) => void | Promise<void>;
  /**
   * Called if cancelling any queued mutation fails (`status: 'error'`) or if a
   * callback throws unexpectedly. Non-failing items in a batch still invoke
   * `onCancelled` / `onNeedsServerRestore`.
   */
  readonly onUndoError?: (
    error: unknown,
    failedResults?: readonly FailedCancelPendingChangeResult[],
  ) => void;
  readonly id?: string;
  readonly detail?: string;
  readonly duration?: number;
  readonly onClose?: (result: ToastCloseResult) => void;
}

export type ShowOfflineDeleteToastOptions =
  | (Omit<FormatSingleTrashToastOptions, 'offline'> &
      OfflineDeleteToastWiring & { readonly count?: never })
  | (Omit<FormatBulkTrashToastOptions, 'offline'> & OfflineDeleteToastWiring);

/**
 * Displays a unified offline Trash toast (`... · Offline` + inline `Undo`) whose
 * `Undo` action cancels the queued delete mutation(s) by ID in `PendingChangesEngine`.
 *
 * Strictly separates guaranteed pre-dispatch cancellations (`onCancelled`) from
 * in-flight / already-completed / missing mutations (`onNeedsServerRestore`) so
 * an item trashed on the server is never silently restored only on the phone.
 */
export function showOfflineDeleteToast(
  options: ShowOfflineDeleteToastOptions,
): string {
  const ids =
    typeof options.mutationIds === 'string'
      ? [options.mutationIds]
      : [...options.mutationIds];

  const handleUndo = async () => {
    let results: readonly CancelPendingChangeResult[];
    try {
      results =
        ids.length === 1
          ? [await options.queueEngine.cancelItem(ids[0]!)]
          : await options.queueEngine.cancelItems(ids);
    } catch (error) {
      options.onUndoError?.(error);
      return;
    }

    const cancelled: CancelledPendingChangeResult[] = [];
    const needsServerRestore: NeedsServerRestorePendingChangeResult[] = [];
    const failed: FailedCancelPendingChangeResult[] = [];

    for (const res of results) {
      if (res.status === 'cancelled') {
        cancelled.push(res);
      } else if (res.status === 'error') {
        failed.push(res);
      } else {
        needsServerRestore.push(res);
      }
    }

    if (cancelled.length > 0) {
      try {
        await options.onCancelled?.(cancelled);
      } catch (error) {
        options.onUndoError?.(error);
      }
    }

    if (needsServerRestore.length > 0) {
      try {
        await options.onNeedsServerRestore?.(needsServerRestore);
      } catch (error) {
        options.onUndoError?.(error);
      }
    }

    if (failed.length > 0) {
      const error =
        failed.length === 1
          ? failed[0]!.error
          : new Error(
              `Failed to cancel ${failed.length} queued delete mutations (${failed
                .map((f) => f.id)
                .join(', ')})`,
            );
      options.onUndoError?.(error, failed);
    }
  };

  if ('count' in options && typeof options.count === 'number') {
    return showTrashToast({
      count: options.count,
      singularLabel: options.singularLabel,
      pluralLabel: options.pluralLabel,
      singleTitle: options.singleTitle,
      series: options.series,
      offline: true,
      id: options.id,
      detail: options.detail,
      duration: options.duration,
      onClose: options.onClose,
      onUndo: handleUndo,
      onUndoError: options.onUndoError,
    });
  }

  return showTrashToast({
    title: options.title,
    series: options.series,
    singularLabel: options.singularLabel,
    offline: true,
    id: options.id,
    detail: options.detail,
    duration: options.duration,
    onClose: options.onClose,
    onUndo: handleUndo,
    onUndoError: options.onUndoError,
  });
}
