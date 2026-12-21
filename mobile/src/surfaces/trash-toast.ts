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

/**
 * Formats unified single-item Trash toast copy (ADR-0038):
 * - `Moved "<title>" to Trash`
 * - `Moved "<title>" series to Trash` (Calendar recurring series)
 * - Optional ` · Offline` suffix for offline mobile deletes
 */
export function formatSingleTrashToast(
  options: FormatSingleTrashToastOptions,
): FormattedTrashToast {
  const trimmed = options.title?.trim() ?? '';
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
  if (count === 1 && options.singleTitle?.trim()) {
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
        }
      : undefined,
  });
}

interface OfflineDeleteToastWiring {
  readonly queueEngine: Pick<PendingChangesEngine, 'cancelItem' | 'cancelItems'>;
  /** Durable pending-change mutation ID(s) returned by `enqueue*Delete`. */
  readonly mutationIds: string | readonly string[];
  /**
   * Called when one or more queued deletes were cancelled cleanly (`cancelled` or
   * `cancelled_in_flight`) so the caller can restore local optimistic UI/cache state.
   */
  readonly onCancelled?: (
    results: readonly CancelPendingChangeResult[],
  ) => void | Promise<void>;
  /**
   * Called when one or more queued deletes had already completed on the server
   * before `Undo` was tapped (`already_completed`), so the caller can fall back to
   * server Trash restore.
   */
  readonly onAlreadyCompleted?: (
    results: readonly CancelPendingChangeResult[],
  ) => void | Promise<void>;
  /** Called if cancelling the queued mutation throws unexpectedly. */
  readonly onUndoError?: (error: unknown) => void;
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
 */
export function showOfflineDeleteToast(
  options: ShowOfflineDeleteToastOptions,
): string {
  const ids =
    typeof options.mutationIds === 'string'
      ? [options.mutationIds]
      : [...options.mutationIds];

  const handleUndo = async () => {
    try {
      const results =
        ids.length === 1
          ? [await options.queueEngine.cancelItem(ids[0]!)]
          : await options.queueEngine.cancelItems(ids);

      const cancelled = results.filter(
        (res) => res.status === 'cancelled' || res.status === 'cancelled_in_flight',
      );
      const alreadyCompleted = results.filter(
        (res) => res.status === 'already_completed',
      );

      if (cancelled.length > 0) {
        await options.onCancelled?.(cancelled);
      }
      if (alreadyCompleted.length > 0) {
        await options.onAlreadyCompleted?.(alreadyCompleted);
      }
    } catch (error) {
      options.onUndoError?.(error);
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
  });
}
