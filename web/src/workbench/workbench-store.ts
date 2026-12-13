/*
 * Lightweight state store, width persistence helpers, and cross-pillar trigger
 * API for the collapsible right-edge Workbench drawer.
 *
 * Kept free of UI components, CSS, and heavy Pillar modules so the Workspace
 * shell and cross-pillar callers never pull workbench-drawer.tsx, MiniMonth,
 * Tasks UI, CodeMirror, or drag-and-drop into the initial bundle.
 */
import { create } from 'zustand';
import { readStoredSplitSize, writeStoredSplitSize } from '../components/ui/split-pane-math';
import type { CreateActionSeed } from '../shell/create-actions';
import type { TaskQuickAddPrefill } from '../tasks/quick-add';

export type WorkbenchTab = 'tasks' | 'scratchpad';

export const WORKBENCH_PHONE_MEDIA_QUERY = '(max-width: 767px)';
export const WORKBENCH_DOCK_MIN_VIEWPORT = 1440;
export const WORKBENCH_DEFAULT_WIDTH = 360;
export const WORKBENCH_MIN_WIDTH = 300;
export const WORKBENCH_MAX_WIDTH = 560;
export const WORKBENCH_MAX_VIEWPORT_RATIO = 0.5;
export const WORKBENCH_DRAWER_ID = 'workbench-drawer';

export interface WorkbenchDockState {
  open: boolean;
  isPhone: boolean;
  pinned: boolean;
  viewportWidth: number;
}

export function canDockWorkbench(viewportWidth: number): boolean {
  return Number.isFinite(viewportWidth) && viewportWidth >= WORKBENCH_DOCK_MIN_VIEWPORT;
}

export function isWorkbenchDocked({
  open,
  isPhone,
  pinned,
  viewportWidth,
}: WorkbenchDockState): boolean {
  return open && !isPhone && pinned && canDockWorkbench(viewportWidth);
}

export interface WorkbenchWidthBounds {
  min: number;
  max: number;
}

export interface WorkbenchQuickAddRequest {
  id: number;
  seed?: string;
  prefill?: TaskQuickAddPrefill;
}

export interface WorkbenchMountTriggers {
  isPhone: boolean;
  open: boolean;
  openTaskRef: string | null;
  quickAddRequest: WorkbenchQuickAddRequest | null;
  phoneQuickAddOpen: boolean;
  addToTaskPickerOpen: boolean;
}

export function isTasksPath(pathname: string): boolean {
  return pathname === '/tasks' || pathname.startsWith('/tasks/');
}

/**
 * On desktop `/tasks`, the Tasks tab is hidden and Scratchpad is shown directly
 * so two task lists never appear side-by-side, while remembering the user's
 * preferred tab for all other Pillars.
 */
export function effectiveWorkbenchTab(preferredTab: WorkbenchTab, pathname: string): WorkbenchTab {
  return isTasksPath(pathname) ? 'scratchpad' : preferredTab;
}

export function workbenchWidthStorageKey(userID: string): string {
  return `outpost:workbench-width:${userID}`;
}

export function workbenchPinnedStorageKey(userID: string): string {
  return `outpost:workbench-pinned:${userID}`;
}

export function workbenchPinnedOpenStorageKey(userID: string): string {
  return `outpost:workbench-pinned-open:${userID}`;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readStoredWorkbenchPinned(
  userID: string,
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): boolean {
  if (!userID || !storage) return false;
  try {
    return storage.getItem(workbenchPinnedStorageKey(userID)) === '1';
  } catch {
    return false;
  }
}

export function readStoredWorkbenchPinnedOpen(
  userID: string,
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): boolean {
  if (!userID || !storage) return false;
  try {
    return storage.getItem(workbenchPinnedOpenStorageKey(userID)) === '1';
  } catch {
    return false;
  }
}

export function writeStoredWorkbenchPinned(
  userID: string,
  pinned: boolean,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = defaultStorage(),
): void {
  if (!userID || !storage) return;
  try {
    if (pinned) {
      storage.setItem(workbenchPinnedStorageKey(userID), '1');
    } else {
      storage.removeItem(workbenchPinnedStorageKey(userID));
    }
  } catch {
    // Browser storage is a convenience; Workbench still works without it.
  }
}

export function writeStoredWorkbenchPinnedOpen(
  userID: string,
  open: boolean | null,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = defaultStorage(),
): void {
  if (!userID || !storage) return;
  try {
    if (open === null) {
      storage.removeItem(workbenchPinnedOpenStorageKey(userID));
    } else {
      storage.setItem(workbenchPinnedOpenStorageKey(userID), open ? '1' : '0');
    }
  } catch {
    // Browser storage is a convenience; Workbench still works without it.
  }
}

export function workbenchWidthBounds(viewportWidth: number): WorkbenchWidthBounds {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const min = WORKBENCH_MIN_WIDTH;
  const viewportCap = Math.floor(safeViewport * WORKBENCH_MAX_VIEWPORT_RATIO);
  const max = Math.max(min, Math.min(WORKBENCH_MAX_WIDTH, viewportCap));
  return { min, max };
}

export function clampWorkbenchWidth(width: number, viewportWidth: number): number {
  const { min, max } = workbenchWidthBounds(viewportWidth);
  if (!Number.isFinite(width)) return Math.min(Math.max(WORKBENCH_DEFAULT_WIDTH, min), max);
  return Math.min(Math.max(Math.round(width), min), max);
}

function currentViewportWidth(): number {
  if (typeof window === 'undefined' || !Number.isFinite(window.innerWidth) || window.innerWidth <= 0) {
    return 1440;
  }
  return window.innerWidth;
}

function isPhoneViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(WORKBENCH_PHONE_MEDIA_QUERY).matches;
}

/**
 * Moves focus out of Workbench before it closes (whether via Ctrl+], Esc, or
 * the close button) so unmounting the drawer never drops focus onto `<body>`.
 * When `force` is true (explicit close via Escape or the close button), always
 * returns focus to `workbench-toggle` (falling back to `#workspace-main`).
 */
export function restoreFocusFromWorkbench(force = false): void {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (!force && (!active || typeof active.closest !== 'function' || !active.closest('[data-workbench]'))) {
    return;
  }
  const toggle = document.querySelector<HTMLElement>('[data-testid="workbench-toggle"]');
  if (toggle && toggle.checkVisibility?.() !== false) {
    toggle.focus({ preventScroll: true });
  } else {
    document.getElementById('workspace-main')?.focus({ preventScroll: true });
  }
}

export function readStoredWorkbenchWidth(
  userID: string,
  storage?: Pick<Storage, 'getItem'> | null,
): number {
  if (!userID) return WORKBENCH_DEFAULT_WIDTH;
  const stored = readStoredSplitSize(workbenchWidthStorageKey(userID), storage);
  if (stored === null) return WORKBENCH_DEFAULT_WIDTH;
  return Math.min(Math.max(Math.round(stored), WORKBENCH_MIN_WIDTH), WORKBENCH_MAX_WIDTH);
}

export function writeStoredWorkbenchWidth(
  userID: string,
  width: number | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): void {
  if (!userID) return;
  writeStoredSplitSize(workbenchWidthStorageKey(userID), width, storage);
}

/**
 * Returns true when any trigger requires loading the lazy Workbench drawer
 * chunk (which renders the drawer, Mini Calendar, tab panels, and cross-pillar
 * Task dialog/picker hosts).
 */
export function shouldMountWorkbenchDrawer(triggers: WorkbenchMountTriggers): boolean {
  return (
    (!triggers.isPhone && triggers.open) ||
    triggers.openTaskRef !== null ||
    triggers.quickAddRequest !== null ||
    triggers.phoneQuickAddOpen ||
    triggers.addToTaskPickerOpen
  );
}

let nextRequestSeq = 0;

function normalizeQuickAddPrefill(
  seed?: CreateActionSeed | TaskQuickAddPrefill,
): TaskQuickAddPrefill | undefined {
  if (!seed) return undefined;
  const candidate = seed as TaskQuickAddPrefill;
  if (
    candidate.links?.length ||
    candidate.waitingOn?.length ||
    candidate.dueDate ||
    candidate.dueTime ||
    candidate.extraChips?.length ||
    candidate.createExtras
  ) {
    return candidate;
  }
  if (candidate.title !== undefined) {
    return { title: candidate.title };
  }
  return undefined;
}

export interface SetWorkbenchWidthOptions {
  persist?: boolean;
  viewportWidth?: number;
  userID?: string | null;
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null;
}

export interface WorkbenchHydrateOptions {
  viewportWidth?: number;
  isPhone?: boolean;
}

export interface WorkbenchPinStorageOptions {
  userID?: string | null;
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null;
}

export interface WorkbenchCloseOptions extends WorkbenchPinStorageOptions {
  /** Explicitly return focus to `workbench-toggle` even if activeElement left the drawer. */
  restoreFocus?: boolean;
}

interface WorkbenchStoreState {
  userID: string | null;
  open: boolean;
  pinned: boolean;
  activeTab: WorkbenchTab;
  width: number;
  openTaskRef: string | null;
  addToTaskPickerOpen: boolean;
  quickAddRequest: WorkbenchQuickAddRequest | null;
  phoneQuickAddOpen: boolean;
  phoneQuickAddSeed: string;
  phoneQuickAddPrefill: TaskQuickAddPrefill | null;
  hydrateUser: (
    userID: string,
    storage?: Pick<Storage, 'getItem'> | null,
    options?: WorkbenchHydrateOptions,
  ) => void;
  setOpen: (open: boolean, options?: WorkbenchPinStorageOptions) => void;
  setPinned: (pinned: boolean, options?: WorkbenchPinStorageOptions) => void;
  togglePinned: (options?: WorkbenchPinStorageOptions) => void;
  openWorkbench: (tab?: WorkbenchTab, options?: WorkbenchPinStorageOptions) => void;
  closeWorkbench: (options?: WorkbenchCloseOptions) => void;
  toggle: (phone?: boolean, options?: WorkbenchPinStorageOptions) => void;
  setActiveTab: (tab: WorkbenchTab) => void;
  setWidth: (width: number, options?: SetWorkbenchWidthOptions) => void;
  resetWidth: (options?: Pick<SetWorkbenchWidthOptions, 'userID' | 'storage'>) => void;
  setOpenTaskRef: (ref: string | null) => void;
  setAddToTaskPickerOpen: (open: boolean) => void;
  requestQuickAdd: (
    seed?: CreateActionSeed | TaskQuickAddPrefill,
    phone?: boolean,
    options?: WorkbenchPinStorageOptions,
  ) => void;
  clearQuickAddRequest: (id?: number) => void;
  closePhoneQuickAdd: () => void;
  reset: (forUserID?: string) => void;
}

export const useWorkbenchStore = create<WorkbenchStoreState>((set, get) => {
  const persistPinnedOpenIfPinned = (open: boolean, options?: WorkbenchPinStorageOptions) => {
    const state = get();
    if (!state.pinned) return;
    const effectiveUser = options?.userID ?? state.userID;
    if (!effectiveUser) return;
    writeStoredWorkbenchPinnedOpen(effectiveUser, open, options?.storage);
  };

  return {
    userID: null,
    open: false,
    pinned: false,
    activeTab: 'tasks',
    width: WORKBENCH_DEFAULT_WIDTH,
    openTaskRef: null,
    addToTaskPickerOpen: false,
    quickAddRequest: null,
    phoneQuickAddOpen: false,
    phoneQuickAddSeed: '',
    phoneQuickAddPrefill: null,
    hydrateUser: (userID, storage, options) => {
      const storedWidth = readStoredWorkbenchWidth(userID, storage);
      const storedPinned = readStoredWorkbenchPinned(userID, storage);
      const storedPinnedOpen = readStoredWorkbenchPinnedOpen(userID, storage);
      const viewportWidth = options?.viewportWidth ?? currentViewportWidth();
      const isPhone = options?.isPhone ?? isPhoneViewport();
      const shouldAutoOpen =
        storedPinned && storedPinnedOpen && canDockWorkbench(viewportWidth) && !isPhone;
      const prevUserID = get().userID;
      const switchingUser = prevUserID !== null && prevUserID !== userID;
      if (switchingUser) {
        set({
          userID,
          open: shouldAutoOpen,
          pinned: storedPinned,
          activeTab: 'tasks',
          width: storedWidth,
          openTaskRef: null,
          addToTaskPickerOpen: false,
          quickAddRequest: null,
          phoneQuickAddOpen: false,
          phoneQuickAddSeed: '',
          phoneQuickAddPrefill: null,
        });
        return;
      }
      if (prevUserID === null) {
        set({
          userID,
          open: shouldAutoOpen,
          pinned: storedPinned,
          width: storedWidth,
        });
        return;
      }
      set({
        userID,
        pinned: storedPinned,
        width: storedWidth,
      });
    },
    setOpen: (open, options) => {
      if (!open && get().open) restoreFocusFromWorkbench();
      persistPinnedOpenIfPinned(open, options);
      set({ open });
    },
    setPinned: (pinned, options) => {
      const effectiveUser = options?.userID ?? get().userID;
      if (effectiveUser) {
        if (pinned) {
          writeStoredWorkbenchPinned(effectiveUser, true, options?.storage);
          writeStoredWorkbenchPinnedOpen(effectiveUser, get().open, options?.storage);
        } else {
          writeStoredWorkbenchPinned(effectiveUser, false, options?.storage);
          writeStoredWorkbenchPinnedOpen(effectiveUser, null, options?.storage);
        }
      }
      set({ pinned });
    },
    togglePinned: (options) => {
      get().setPinned(!get().pinned, options);
    },
    openWorkbench: (tab, options) => {
      persistPinnedOpenIfPinned(true, options);
      set((state) => ({
        open: true,
        activeTab: tab ?? state.activeTab,
      }));
    },
    closeWorkbench: (options) => {
      if (get().open) restoreFocusFromWorkbench(Boolean(options?.restoreFocus));
      persistPinnedOpenIfPinned(false, options);
      set({ open: false });
    },
    toggle: (phone, options) => {
      const isPhone = phone ?? isPhoneViewport();
      if (isPhone) return;
      const nextOpen = !get().open;
      if (!nextOpen) restoreFocusFromWorkbench();
      persistPinnedOpenIfPinned(nextOpen, options);
      set({ open: nextOpen });
    },
    setActiveTab: (activeTab) => set({ activeTab }),
    setWidth: (width, options) => {
      const viewport = options?.viewportWidth ?? currentViewportWidth();
      const clamped = clampWorkbenchWidth(width, viewport);
      if (options?.persist) {
        const effectiveUser = options.userID ?? get().userID;
        if (effectiveUser) {
          writeStoredWorkbenchWidth(effectiveUser, clamped, options.storage);
        }
      }
      set({ width: clamped });
    },
    resetWidth: (options) => {
      const effectiveUser = options?.userID ?? get().userID;
      if (effectiveUser) {
        writeStoredWorkbenchWidth(effectiveUser, null, options?.storage);
      }
      set({ width: WORKBENCH_DEFAULT_WIDTH });
    },
    setOpenTaskRef: (openTaskRef) => set({ openTaskRef }),
    setAddToTaskPickerOpen: (addToTaskPickerOpen) => set({ addToTaskPickerOpen }),
    requestQuickAdd: (seed, phone, options) => {
      const isPhone = phone ?? isPhoneViewport();
      const id = ++nextRequestSeq;
      const prefill = normalizeQuickAddPrefill(seed);
      if (isPhone) {
        set({
          phoneQuickAddOpen: true,
          phoneQuickAddSeed: prefill?.title ?? '',
          phoneQuickAddPrefill: prefill ?? null,
        });
        return;
      }
      persistPinnedOpenIfPinned(true, options);
      set({
        open: true,
        activeTab: 'tasks',
        quickAddRequest: { id, seed: prefill?.title, prefill },
      });
    },
    clearQuickAddRequest: (id) =>
      set((state) => {
        if (!state.quickAddRequest) return state;
        if (id !== undefined && state.quickAddRequest.id !== id) return state;
        return { quickAddRequest: null };
      }),
    closePhoneQuickAdd: () =>
      set({
        phoneQuickAddOpen: false,
        phoneQuickAddSeed: '',
        phoneQuickAddPrefill: null,
      }),
    reset: (forUserID) => {
      // When switching directly from user A to user B in one render, React runs
      // user B's layout effect (hydrateUser) before user A's passive cleanup.
      // Ignoring a stale cleanup for user A preserves user B's hydrated width and pin state.
      if (forUserID !== undefined && get().userID !== forUserID) return;
      set({
        userID: null,
        open: false,
        pinned: false,
        activeTab: 'tasks',
        width: WORKBENCH_DEFAULT_WIDTH,
        openTaskRef: null,
        addToTaskPickerOpen: false,
        quickAddRequest: null,
        phoneQuickAddOpen: false,
        phoneQuickAddSeed: '',
        phoneQuickAddPrefill: null,
      });
    },
  };
});

/** Toggles Workbench open/closed on desktop (no-op on phone `<768px`). */
export function requestToggleWorkbench(): void {
  useWorkbenchStore.getState().toggle();
}

/** Opens the Task dialog over the current Pillar without navigating away. */
export function openTaskDialog(taskRef: string): void {
  useWorkbenchStore.getState().setOpenTaskRef(taskRef);
}

/**
 * Triggered by `+ New -> New task`, `create:task ...`, or cross-pillar
 * "Add to Tasks -> New task". Opens Workbench on the Tasks tab on desktop,
 * or opens the phone quick-add dialog on `<768px`.
 */
export function requestWorkbenchQuickAdd(seed?: CreateActionSeed | TaskQuickAddPrefill): void {
  useWorkbenchStore.getState().requestQuickAdd(seed);
}

/** Opens or closes the cross-pillar "Add to a task…" picker host. */
export function setAddToTaskPickerOpen(open: boolean): void {
  useWorkbenchStore.getState().setAddToTaskPickerOpen(open);
}
