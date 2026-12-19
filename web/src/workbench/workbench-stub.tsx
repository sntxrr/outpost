/*
 * Lightweight Workspace shell stub for Workbench and its Header toggle.
 *
 * Imports ZERO Pillar UI, Pillar CSS, CodeMirror, or drag-and-drop libraries.
 * Publishes `--workbench-offset` on `:root` while open on desktop and lazily
 * loads `workbench-drawer.tsx` on first open or cross-pillar trigger.
 */
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { PanelRight } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { Tip } from '../components/ui/icon-button';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import { isPhoneViewport, useIsPhone } from '../lib/phone';
import type { HeaderSlotProps } from '../shell/header-slots';
import { shortcutBinding } from '../shortcuts/registry';
import { taskCountsQuery, useTasksTimezone } from '../tasks/api/counts';
import {
  canDockWorkbench,
  clampWorkbenchWidth,
  isWorkbenchDocked,
  requestToggleWorkbench,
  shouldMountWorkbenchDrawer,
  useWorkbenchStore,
  WORKBENCH_DRAWER_ID,
} from './workbench-store';
import './workbench-stub.css';

const loadWorkbenchDrawer = () => import('./workbench-drawer');
const LazyWorkbenchDrawer = lazyComponent(loadWorkbenchDrawer);

export type WorkbenchBadgeMode = components['schemas']['Preferences']['badge_mode'];

function readViewportWidth(): number {
  return typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth
    : 1440;
}

export function workbenchToggleAriaLabel(badgeMode: WorkbenchBadgeMode | undefined, count: number): string {
  if (count <= 0 || !badgeMode || badgeMode === 'off') return 'Workbench';
  if (badgeMode === 'dot') return 'Workbench, tasks due today';
  return `Workbench, ${count} ${count === 1 ? 'task' : 'tasks'} due today`;
}

export function WorkbenchToggleButton({
  open,
  badgeMode,
  todayCount,
  shortcut,
  onToggle,
}: {
  open: boolean;
  badgeMode: WorkbenchBadgeMode | undefined;
  todayCount: number;
  shortcut?: string;
  onToggle: () => void;
}) {
  const showDot = badgeMode === 'dot' && todayCount > 0;
  const showCount = badgeMode === 'count' && todayCount > 0;
  const countLabel = todayCount > 99 ? '99+' : String(todayCount);
  const ariaLabel = workbenchToggleAriaLabel(badgeMode, todayCount);

  return (
    <Tip side="bottom" label="Workbench" shortcut={shortcut}>
      <button
        type="button"
        className="workbench-toggle"
        data-testid="workbench-toggle"
        aria-expanded={open}
        aria-controls={open ? WORKBENCH_DRAWER_ID : undefined}
        aria-label={ariaLabel}
        onClick={onToggle}
      >
        <span className="workbench-toggle-circle" aria-hidden="true">
          <PanelRight size={18} strokeWidth={1.6} aria-hidden="true" />
          {showDot && (
            <span className="workbench-toggle-dot" data-testid="workbench-toggle-dot" />
          )}
          {showCount && (
            <span className="workbench-toggle-count" data-testid="workbench-toggle-count">
              {countLabel}
            </span>
          )}
        </span>
      </button>
    </Tip>
  );
}

/**
 * Workspace Header Workbench toggle button with Workspace-wide badge style
 * (`dot`, `count`, or `off`) and `Ctrl+]` shortcut tooltip. Visible on tablet
 * and desktop across all Pillars including `/tasks`; hidden on phones.
 */
export function WorkbenchToggle({ user, shortcuts }: HeaderSlotProps) {
  const isPhone = useIsPhone();
  const open = useWorkbenchStore((s) => s.open);
  const timezone = useTasksTimezone(user.id);
  const { data: prefs, isError: prefsError } = useQuery({
    ...preferencesQuery(user.id),
    enabled: !isPhone,
  });
  const badgeMode: WorkbenchBadgeMode | undefined = prefs
    ? (prefs.badge_mode ?? 'dot')
    : prefsError
      ? 'dot'
      : undefined;
  const { data: counts } = useQuery({
    ...taskCountsQuery(user.id, timezone),
    enabled: !isPhone && badgeMode !== undefined && badgeMode !== 'off',
  });

  const count = counts?.today_count ?? 0;
  const binding = shortcutBinding('shell.toggleWorkbench', shortcuts);

  return (
    <WorkbenchToggleButton
      open={open && !isPhone}
      badgeMode={badgeMode}
      todayCount={count}
      shortcut={binding}
      onToggle={() => requestToggleWorkbench()}
    />
  );
}

/**
 * Resets transient in-memory Workbench overlays after a LazyBoundary crash
 * without invoking store open/close actions (so persisted `pinned` and
 * `pinnedOpen` preferences in localStorage are never overwritten).
 */
export function resetWorkbenchAfterCrash(): void {
  useWorkbenchStore.setState({
    open: false,
    openTaskRef: null,
    quickAddRequest: null,
    phoneQuickAddOpen: false,
    addToTaskPickerOpen: false,
  });
}

/**
 * Mounted once in WorkspaceChrome. Keeps the initial shell bundle lightweight
 * while hydrating persisted width, publishing `--workbench-offset` on `:root`
 * when open on desktop, and lazy-loading `WorkbenchDrawer` on demand.
 */
export function WorkbenchStub({ userID }: { userID: string }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const isPhone = useIsPhone();
  const [viewportWidth, setViewportWidth] = useState(readViewportWidth);

  const open = useWorkbenchStore((s) => s.open);
  const pinned = useWorkbenchStore((s) => s.pinned);
  const width = useWorkbenchStore((s) => s.width);
  const openTaskRef = useWorkbenchStore((s) => s.openTaskRef);
  const quickAddRequest = useWorkbenchStore((s) => s.quickAddRequest);
  const phoneQuickAddOpen = useWorkbenchStore((s) => s.phoneQuickAddOpen);
  const addToTaskPickerOpen = useWorkbenchStore((s) => s.addToTaskPickerOpen);
  const setOpenTaskRef = useWorkbenchStore((s) => s.setOpenTaskRef);
  const closePhoneQuickAdd = useWorkbenchStore((s) => s.closePhoneQuickAdd);
  const setAddToTaskPickerOpen = useWorkbenchStore((s) => s.setAddToTaskPickerOpen);

  useLayoutEffect(() => {
    const currentWidth = readViewportWidth();
    const currentIsPhone = isPhoneViewport();
    useWorkbenchStore.getState().hydrateUser(userID, undefined, {
      viewportWidth: currentWidth,
      isPhone: currentIsPhone,
    });
    const hydrated = useWorkbenchStore.getState();
    if (hydrated.open && hydrated.pinned && canDockWorkbench(currentWidth) && !currentIsPhone) {
      void loadWorkbenchDrawer();
    }
  }, [userID]);

  useEffect(() => {
    const onResize = () => setViewportWidth(readViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const effectiveWidth = clampWorkbenchWidth(width, viewportWidth);
  const isDocked = isWorkbenchDocked({ open, isPhone, pinned, viewportWidth });

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (open && !isPhone) {
      root.style.setProperty('--workbench-offset', `${effectiveWidth}px`);
    } else {
      root.style.removeProperty('--workbench-offset');
    }
    if (isDocked) {
      root.style.setProperty('--workbench-docked-offset', `${effectiveWidth}px`);
    } else {
      root.style.removeProperty('--workbench-docked-offset');
    }
    return () => {
      root.style.removeProperty('--workbench-offset');
      root.style.removeProperty('--workbench-docked-offset');
    };
  }, [effectiveWidth, isDocked, isPhone, open]);

  // Clear transient cross-pillar dialog overlays on route change while keeping
  // Workbench open state intact across Pillar navigation.
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    const state = useWorkbenchStore.getState();
    if (state.openTaskRef !== null) setOpenTaskRef(null);
    if (state.phoneQuickAddOpen) closePhoneQuickAdd();
    if (state.addToTaskPickerOpen) setAddToTaskPickerOpen(false);
  }, [closePhoneQuickAdd, pathname, setAddToTaskPickerOpen, setOpenTaskRef]);

  const shouldMountNow = shouldMountWorkbenchDrawer({
    isPhone,
    open,
    openTaskRef,
    quickAddRequest,
    phoneQuickAddOpen,
    addToTaskPickerOpen,
  });

  const [drawerMounted, setDrawerMounted] = useState(false);
  useEffect(() => {
    if (shouldMountNow && !drawerMounted) {
      setDrawerMounted(true);
    }
  }, [drawerMounted, shouldMountNow]);

  if (!drawerMounted && !shouldMountNow) {
    return null;
  }

  const resetKey = `${open}:${openTaskRef ?? ''}:${quickAddRequest?.id ?? ''}:${phoneQuickAddOpen}:${addToTaskPickerOpen}`;

  return (
    <LazyBoundary
      label="Workbench"
      resetKey={resetKey}
      onError={resetWorkbenchAfterCrash}
    >
      <LazyWorkbenchDrawer userID={userID} viewportWidth={viewportWidth} isPhone={isPhone} />
    </LazyBoundary>
  );
}
