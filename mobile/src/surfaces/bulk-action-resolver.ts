import type React from 'react';

/** Active selection cardinality mode for `BulkActionBar` (ADR-0038 §3). */
export type BulkSelectionMode = 'single' | 'batch';

/**
 * Declares when a selection-bar action applies (ADR-0038 §3):
 * - `'single'`: exposed only when 1 item is selected (mirrors item detail `⋯` menu).
 * - `'batch'`: exposed only when 2+ items are selected (multi-item-only operation).
 * - `'both'`: exposed for both single and batch selection.
 */
export type BulkActionScope = 'single' | 'batch' | 'both';

export type BulkActionPlacement = 'primary' | 'overflow';

export type BulkActionTone = 'default' | 'danger';

export type BulkActionIconComponent = React.ComponentType<{
  readonly size?: number;
  readonly color?: string;
  readonly strokeWidth?: number;
}>;

export interface BulkActionIconRenderParams {
  readonly color: string;
  readonly size: number;
}

/**
 * Minimal declarative shape accepted by `resolveBulkActions`, allowing App logic
 * modules to define and unit-test their action tables without React dependencies.
 */
export interface BulkActionSpec {
  readonly scope: BulkActionScope;
  /** Preferred slot: `'primary'` renders directly on the bar; omitted or `'overflow'` goes in `⋯`. */
  readonly placement?: BulkActionPlacement;
  /** When `false`, excludes the action regardless of scope. Defaults to `true`. */
  readonly visible?: boolean;
}

export interface BulkActionItem extends BulkActionSpec {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void | Promise<unknown>;
  /** Lucide-compatible icon component or pre-built React element. */
  readonly icon?: BulkActionIconComponent | React.ReactElement;
  /** Custom icon render function receiving resolved tint color and icon size. */
  readonly renderIcon?: (params: BulkActionIconRenderParams) => React.ReactNode;
  /** Secondary caption shown in the overflow sheet and appended to accessibility label. */
  readonly detail?: string;
  readonly tone?: BulkActionTone;
  /** Convenience alias for `tone: 'danger'`. */
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly testID?: string;
}

export interface ResolveBulkActionsOptions {
  /** Maximum icon slots rendered directly on the bar before spilling to `⋯` (default `3`). */
  readonly maxPrimaryActions?: number;
}

export interface ResolvedBulkActions<T extends BulkActionSpec> {
  readonly mode: BulkSelectionMode | null;
  readonly actions: readonly T[];
  readonly primary: readonly T[];
  readonly overflow: readonly T[];
}

export const DEFAULT_MAX_PRIMARY_BULK_ACTIONS = 3;

export function resolveBulkSelectionMode(
  selectedCount: number,
): BulkSelectionMode | null {
  if (!Number.isFinite(selectedCount) || selectedCount <= 0) {
    return null;
  }
  return selectedCount === 1 ? 'single' : 'batch';
}

export function isBulkActionApplicable(
  scope: BulkActionScope,
  mode: BulkSelectionMode,
): boolean {
  return scope === 'both' || scope === mode;
}

function normalizeMaxPrimary(
  raw: number | undefined,
  fallbackLength: number,
): number {
  if (raw === undefined) {
    return DEFAULT_MAX_PRIMARY_BULK_ACTIONS;
  }
  if (raw === Number.POSITIVE_INFINITY) {
    return fallbackLength;
  }
  if (!Number.isFinite(raw)) {
    return DEFAULT_MAX_PRIMARY_BULK_ACTIONS;
  }
  return Math.max(0, Math.floor(raw));
}

/**
 * Resolves a declarative list of `single` / `batch` / `both` actions for the
 * current `selectedCount`, partitioning applicable items into primary bar slots
 * (up to `maxPrimaryActions`) and `⋯` overflow sheet items in declaration order.
 */
export function resolveBulkActions<T extends BulkActionSpec>(
  actions: readonly T[],
  selectedCount: number,
  options?: ResolveBulkActionsOptions,
): ResolvedBulkActions<T> {
  const mode = resolveBulkSelectionMode(selectedCount);
  if (mode === null) {
    return {
      mode: null,
      actions: [],
      primary: [],
      overflow: [],
    };
  }

  const applicable = actions.filter(
    (action) => action.visible !== false && isBulkActionApplicable(action.scope, mode),
  );
  const maxPrimary = normalizeMaxPrimary(options?.maxPrimaryActions, applicable.length);

  const primary: T[] = [];
  const spilledPrimary: T[] = [];
  const explicitOverflow: T[] = [];

  for (const action of applicable) {
    if (action.placement === 'primary') {
      if (primary.length < maxPrimary) {
        primary.push(action);
      } else {
        spilledPrimary.push(action);
      }
    } else {
      explicitOverflow.push(action);
    }
  }

  return {
    mode,
    actions: applicable,
    primary,
    overflow: [...spilledPrimary, ...explicitOverflow],
  };
}
