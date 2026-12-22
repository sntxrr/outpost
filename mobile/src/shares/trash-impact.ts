import type { components, OutpostApiClient } from '@outpost/api-client';
import { Alert } from 'react-native';

/**
 * Shared "Moving this to Trash revokes its Share Links" check for Notes and Drive.
 *
 * Moving an item to Trash permanently revokes every active Share Link on it (and on
 * anything inside a folder), so a public link must never stop working without the
 * User agreeing first. Online, `POST /api/v1/drive/trash/impact` gives the exact
 * count. Offline, the device falls back to the Share Links it last saw for the item;
 * the queued Note delete re-checks the server on reconnect (ADR-0036).
 */

export type TrashImpact = components['schemas']['TrashImpact'];

export type TrashImpactCheck =
  /** Nothing shared: move to Trash without asking. */
  | { readonly kind: 'clear' }
  /** Ask first. `impact` is the server's count, or `null` when it could not be checked. */
  | {
      readonly kind: 'warn';
      readonly source: 'server' | 'cached' | 'unverified';
      readonly activeShareCount: number | null;
      readonly affectedItemCount: number | null;
    }
  /** The items are already gone (`404`/`422`): refresh instead of trashing. */
  | { readonly kind: 'gone'; readonly message: string };

export class TrashImpactRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'TrashImpactRequestError';
    this.status = status;
  }
}

export async function fetchTrashImpact(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
  signal?: AbortSignal,
): Promise<TrashImpact> {
  const result = await apiClient.POST('/api/v1/drive/trash/impact', {
    signal,
    body: { item_ids: [...itemIds] },
  });
  if (!result.response.ok || !result.data) {
    const problem = result.error as { detail?: unknown } | undefined;
    const detail = typeof problem?.detail === 'string' && problem.detail.trim() ? problem.detail.trim() : null;
    throw new TrashImpactRequestError(
      result.response.status,
      detail ?? 'Could not check Share Links for these items.',
    );
  }
  return result.data;
}

export interface CheckTrashImpactOptions {
  /** `null` when offline or signed out: only the cached count is used. */
  readonly apiClient: OutpostApiClient | null;
  readonly itemIds: readonly string[];
  /**
   * Active Share Links this device last saw for the items (see
   * `getCachedActiveShareCount`), or `null` when unknown.
   */
  readonly cachedActiveShareCount?: number | null;
  readonly signal?: AbortSignal;
}

function fromCache(cached: number | null | undefined): TrashImpactCheck {
  if (cached && cached > 0) {
    return { kind: 'warn', source: 'cached', activeShareCount: cached, affectedItemCount: null };
  }
  return { kind: 'clear' };
}

/**
 * Decides whether to warn before moving items to Trash.
 *
 * - Server answers: warn only when it reports active Share Links.
 * - `404`/`422`: the items are gone.
 * - No connection (request threw) or no client: use the cached count.
 * - Any other server error: warn without a count (like web), since a live link may exist.
 */
export async function checkTrashImpact(options: CheckTrashImpactOptions): Promise<TrashImpactCheck> {
  if (options.itemIds.length === 0) {
    return { kind: 'clear' };
  }
  if (!options.apiClient) {
    return fromCache(options.cachedActiveShareCount);
  }
  let impact: TrashImpact;
  try {
    impact = await fetchTrashImpact(options.apiClient, options.itemIds, options.signal);
  } catch (error) {
    // The caller cancelled (sheet closed): not an offline answer, so don't warn from cache.
    if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    if (error instanceof TrashImpactRequestError) {
      if (error.status === 404 || error.status === 422) {
        return { kind: 'gone', message: error.message };
      }
      return { kind: 'warn', source: 'unverified', activeShareCount: null, affectedItemCount: null };
    }
    // Network failure: the device is offline right now.
    return fromCache(options.cachedActiveShareCount);
  }
  if (impact.active_share_count > 0) {
    return {
      kind: 'warn',
      source: 'server',
      activeShareCount: impact.active_share_count,
      affectedItemCount: impact.affected_item_count,
    };
  }
  return { kind: 'clear' };
}

export interface TrashImpactWarning {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Plain-language warning for a `warn` check (`null` otherwise). `selectionLabel` is the
 * item's name or e.g. "3 selected items".
 */
export function formatTrashImpactWarning(
  check: TrashImpactCheck,
  selectionLabel: string,
): TrashImpactWarning | null {
  if (check.kind !== 'warn') {
    return null;
  }
  const name = selectionLabel.trim() || 'this item';
  const base = {
    title: 'Move to Trash and revoke Share Links?',
    confirmLabel: 'Move to Trash',
    cancelLabel: 'Cancel',
  };
  const restoreNote = 'Restoring from Trash keeps it private.';
  if (check.source === 'server' && check.activeShareCount !== null) {
    const across =
      check.affectedItemCount !== null && check.affectedItemCount > 0
        ? ` across ${plural(check.affectedItemCount, 'item', 'items')}`
        : '';
    return {
      ...base,
      message: `Moving “${name}” to Trash permanently revokes ${plural(check.activeShareCount, 'active Share Link', 'active Share Links')}${across}. Anyone with the link loses access. ${restoreNote}`,
    };
  }
  if (check.source === 'cached' && check.activeShareCount !== null) {
    return {
      ...base,
      message: `“${name}” had ${plural(check.activeShareCount, 'active Share Link', 'active Share Links')} when this device last checked. Moving it to Trash permanently revokes them, and anyone with the link loses access. ${restoreNote}`,
    };
  }
  return {
    ...base,
    message: `Couldn’t check Share Links for “${name}”. Moving it to Trash permanently revokes any active Share Links on it and anything inside it. ${restoreNote}`,
  };
}

/**
 * Native confirm fallback for a warning: resolves `true` on "Move to Trash".
 * Explicitly allowlisted per ADR-0038 for legacy/headless callers; screens
 * (`DriveScreen`, `DriveOverlayPreview`, `NotesScreen`, `NoteOverlayPane`)
 * override this with the shared `ConfirmSheet`.
 */
export function confirmTrashImpactWarning(warning: TrashImpactWarning): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      warning.title,
      warning.message,
      [
        { text: warning.cancelLabel, style: 'cancel', onPress: () => resolve(false) },
        { text: warning.confirmLabel, style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
