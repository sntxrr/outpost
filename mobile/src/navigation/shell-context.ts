import { createContext, useContext } from 'react';

import type { ShellRouteId } from './apps';
import type { WorkbenchTab } from './workbench-helpers';

/**
 * Stable shell chrome/actions context. Intentionally excludes `activeRoute` and
 * tab-reselect signals so mounted inactive tab screens do not re-render when
 * switching Apps or re-tapping another tab.
 *
 * Lives apart from `AppShell` so small chrome pieces (e.g. `ShellHeaderNewButton`, which
 * every App's screen imports) can reach the shell without importing it and its Workbench,
 * Tasks and search dependencies, which would close an import cycle through the Apps.
 */
export interface ShellContextValue {
  readonly workbenchOpen: boolean;
  /** `Workbench` is pinned and docked beside the App (wide tablets, `>=1024pt`). */
  readonly workbenchDocked: boolean;
  readonly canShowWorkbench: boolean;
  readonly setWorkbenchOpen: (open: boolean) => void;
  readonly toggleWorkbench: () => void;
  /** Opens `Workbench` (optionally on a tab) over the current App. */
  readonly openWorkbench: (tab?: WorkbenchTab) => void;
  readonly navigateTo: (route: ShellRouteId) => void;
  /** Opens Universal Create, the shell's one sheet of every create action. */
  readonly openUniversalCreate: () => void;
}

export const ShellContext = createContext<ShellContextValue | null>(null);

export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error('useShell must be used within an AppShell');
  }
  return ctx;
}

/** Optional variant for screens that may also be rendered standalone in tests. */
export function useOptionalShell(): ShellContextValue | null {
  return useContext(ShellContext);
}
