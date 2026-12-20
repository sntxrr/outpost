import { QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { preferencesQuery } from '../api/queries';
import { PHONE_MEDIA_QUERY } from '../lib/phone';
import type { Task, TaskColumn } from '../tasks/api/types';
import { workbenchEscapeAction } from './workbench-drawer';
import { deriveScratchpadNoteTitle } from './workbench-scratchpad-panel';
import {
  resetWorkbenchAfterCrash,
  WorkbenchToggleButton,
  workbenchToggleAriaLabel,
} from './workbench-stub';
import {
  canDockWorkbench,
  clampWorkbenchWidth,
  effectiveWorkbenchTab,
  isTasksPath,
  isWorkbenchDocked,
  openTaskDialog,
  readStoredWorkbenchPinned,
  readStoredWorkbenchPinnedOpen,
  readStoredWorkbenchWidth,
  requestToggleWorkbench,
  requestWorkbenchQuickAdd,
  setAddToTaskPickerOpen,
  shouldMountWorkbenchDrawer,
  useWorkbenchStore,
  WORKBENCH_DEFAULT_WIDTH,
  WORKBENCH_DOCK_MIN_VIEWPORT,
  WORKBENCH_MAX_WIDTH,
  WORKBENCH_MIN_WIDTH,
  WORKBENCH_PHONE_MEDIA_QUERY,
  workbenchPinnedOpenStorageKey,
  workbenchPinnedStorageKey,
  workbenchWidthBounds,
  workbenchWidthStorageKey,
  writeStoredWorkbenchPinned,
  writeStoredWorkbenchPinnedOpen,
  writeStoredWorkbenchWidth,
  type WorkbenchMountTriggers,
} from './workbench-store';
import {
  activeTaskColumns,
  buildWorkbenchColumnGroups,
  buildWorkbenchTodayGroups,
  buildWorkbenchUpcomingGroups,
  columnSlug,
  createWorkbenchFilterMutationOptions,
  getWorkbenchFilterQueueSnapshot,
  hasActiveWorkbenchTaskFilter,
  MAX_WORKBENCH_TASK_TAGS,
  queueWorkbenchFilterPatch,
  resetWorkbenchFilterStoreForTests,
  resolveSelectedColumnIDs,
  resolveWorkbenchFilterState,
  subscribeWorkbenchFilterQueue,
  toggleColumnFilter,
  toggleTagFilter,
  type Preferences,
  type WorkbenchTaskFilterPatch,
} from './workbench-tasks-filter';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('workbench store & helpers', () => {
  beforeEach(() => {
    useWorkbenchStore.getState().reset();
  });

  it('clamps width to [300, min(560, 50vw)] and persists per user in localStorage', () => {
    expect(workbenchWidthBounds(1440)).toEqual({ min: WORKBENCH_MIN_WIDTH, max: WORKBENCH_MAX_WIDTH });
    expect(workbenchWidthBounds(1000)).toEqual({ min: 300, max: 500 });
    expect(workbenchWidthBounds(768)).toEqual({ min: 300, max: 384 });
    // Narrow fallback never lets max drop below min.
    expect(workbenchWidthBounds(500)).toEqual({ min: 300, max: 300 });

    expect(clampWorkbenchWidth(200, 1440)).toBe(300);
    expect(clampWorkbenchWidth(420, 1440)).toBe(420);
    expect(clampWorkbenchWidth(700, 1440)).toBe(560);
    expect(clampWorkbenchWidth(500, 900)).toBe(450);
    expect(clampWorkbenchWidth(Number.NaN, 1440)).toBe(WORKBENCH_DEFAULT_WIDTH);

    const storage = makeMemoryStorage();
    expect(workbenchWidthStorageKey('usr_alice')).toBe('outpost:workbench-width:usr_alice');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_DEFAULT_WIDTH);

    writeStoredWorkbenchWidth('usr_alice', 444, storage);
    expect(storage.getItem('outpost:workbench-width:usr_alice')).toBe('444');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(444);
    expect(readStoredWorkbenchWidth('usr_bob', storage)).toBe(WORKBENCH_DEFAULT_WIDTH);

    // Persisted values outside bounds are clamped on read.
    storage.setItem('outpost:workbench-width:usr_alice', '900');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_MAX_WIDTH);
    storage.setItem('outpost:workbench-width:usr_alice', '100');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_MIN_WIDTH);
    storage.setItem('outpost:workbench-width:usr_alice', 'not-a-number');
    expect(readStoredWorkbenchWidth('usr_alice', storage)).toBe(WORKBENCH_DEFAULT_WIDTH);

    // Store hydrate, live setWidth, persist, resetWidth, and user switch.
    storage.setItem('outpost:workbench-width:usr_alice', '460');
    storage.setItem('outpost:workbench-width:usr_bob', '330');
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage);
    expect(useWorkbenchStore.getState().width).toBe(460);

    useWorkbenchStore.getState().setWidth(510, { persist: true, viewportWidth: 1440, storage });
    expect(useWorkbenchStore.getState().width).toBe(510);
    expect(storage.getItem('outpost:workbench-width:usr_alice')).toBe('510');

    useWorkbenchStore.getState().resetWidth({ storage });
    expect(useWorkbenchStore.getState().width).toBe(WORKBENCH_DEFAULT_WIDTH);
    expect(storage.getItem('outpost:workbench-width:usr_alice')).toBeNull();

    // Switching users resets transient state and loads the next user's stored width.
    // A stale cleanup for user A running after user B hydrates must not wipe user B's width.
    useWorkbenchStore.getState().openWorkbench('scratchpad');
    useWorkbenchStore.getState().hydrateUser('usr_bob', storage);
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().activeTab).toBe('tasks');
    expect(useWorkbenchStore.getState().width).toBe(330);

    useWorkbenchStore.getState().reset('usr_alice');
    expect(useWorkbenchStore.getState().userID).toBe('usr_bob');
    expect(useWorkbenchStore.getState().width).toBe(330);

    useWorkbenchStore.getState().reset('usr_bob');
    expect(useWorkbenchStore.getState().userID).toBeNull();
    expect(useWorkbenchStore.getState().width).toBe(WORKBENCH_DEFAULT_WIDTH);
  });

  it('evaluates docking thresholds and persists per-user pin/open lifecycle in localStorage', () => {
    expect(WORKBENCH_DOCK_MIN_VIEWPORT).toBe(1440);
    expect(canDockWorkbench(1439)).toBe(false);
    expect(canDockWorkbench(1440)).toBe(true);
    expect(canDockWorkbench(1920)).toBe(true);
    expect(canDockWorkbench(Number.NaN)).toBe(false);
    expect(canDockWorkbench(Number.POSITIVE_INFINITY)).toBe(false);

    expect(isWorkbenchDocked({ open: true, isPhone: false, pinned: true, viewportWidth: 1440 })).toBe(true);
    expect(isWorkbenchDocked({ open: true, isPhone: false, pinned: true, viewportWidth: 1439 })).toBe(false);
    expect(isWorkbenchDocked({ open: true, isPhone: false, pinned: false, viewportWidth: 1440 })).toBe(false);
    expect(isWorkbenchDocked({ open: false, isPhone: false, pinned: true, viewportWidth: 1440 })).toBe(false);
    expect(isWorkbenchDocked({ open: true, isPhone: true, pinned: true, viewportWidth: 1440 })).toBe(false);

    const storage = makeMemoryStorage();
    expect(workbenchPinnedStorageKey('usr_alice')).toBe('outpost:workbench-pinned:usr_alice');
    expect(workbenchPinnedOpenStorageKey('usr_alice')).toBe('outpost:workbench-pinned-open:usr_alice');
    expect(readStoredWorkbenchPinned('usr_alice', storage)).toBe(false);
    expect(readStoredWorkbenchPinnedOpen('usr_alice', storage)).toBe(false);

    // Pin while open writes both keys; closing via closeWorkbench/toggle/setOpen writes pinnedOpen='0' while keeping pinned='1'.
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage, { viewportWidth: 1440, isPhone: false });
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().pinned).toBe(false);

    useWorkbenchStore.getState().openWorkbench('tasks', { storage });
    expect(storage.getItem('outpost:workbench-pinned:usr_alice')).toBeNull();
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBeNull();

    useWorkbenchStore.getState().togglePinned({ storage });
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(storage.getItem('outpost:workbench-pinned:usr_alice')).toBe('1');
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');

    useWorkbenchStore.getState().closeWorkbench({ storage });
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(storage.getItem('outpost:workbench-pinned:usr_alice')).toBe('1');
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('0');

    // Reopening via toggle, setOpen, openWorkbench, and desktop requestQuickAdd restores pinnedOpen='1'.
    useWorkbenchStore.getState().toggle(false, { storage });
    expect(useWorkbenchStore.getState().open).toBe(true);
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');

    useWorkbenchStore.getState().toggle(false, { storage });
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('0');

    useWorkbenchStore.getState().setOpen(true, { storage });
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');

    useWorkbenchStore.getState().setOpen(false, { storage });
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('0');

    useWorkbenchStore.getState().requestQuickAdd({ title: 'Quick pinned task' }, false, { storage });
    expect(useWorkbenchStore.getState().open).toBe(true);
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');

    // Phone quick-add does not alter desktop open or stored pinnedOpen.
    useWorkbenchStore.getState().closeWorkbench({ storage });
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('0');
    useWorkbenchStore.getState().requestQuickAdd({ title: 'Phone capture' }, true, { storage });
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('0');
    useWorkbenchStore.getState().closePhoneQuickAdd();

    // LazyBoundary crash fallback resets in-memory open only, never mutating stored pin preferences.
    useWorkbenchStore.getState().openWorkbench('tasks', { storage });
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');
    resetWorkbenchAfterCrash();
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(storage.getItem('outpost:workbench-pinned:usr_alice')).toBe('1');
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');

    // Hydrating a fresh session at >=1440px auto-opens docked; <1440px or phone stays closed without mutating storage.
    useWorkbenchStore.getState().reset();
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage, { viewportWidth: 1440, isPhone: false });
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(useWorkbenchStore.getState().open).toBe(true);

    // Load narrow: stays closed (never auto-opens floating overlay), keeps pinned=true & pinnedOpen='1' untouched.
    useWorkbenchStore.getState().reset();
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage, { viewportWidth: 1439, isPhone: false });
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBe('1');
    // Widening later in the same session does not auto-open because open remains false.
    expect(
      isWorkbenchDocked({
        open: useWorkbenchStore.getState().open,
        isPhone: false,
        pinned: useWorkbenchStore.getState().pinned,
        viewportWidth: 1600,
      }),
    ).toBe(false);

    // Phone load stays closed even if viewportWidth is reported wide.
    useWorkbenchStore.getState().reset();
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage, { viewportWidth: 1440, isPhone: true });
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(useWorkbenchStore.getState().open).toBe(false);

    // Closed-while-pinned stays closed on wide reload.
    writeStoredWorkbenchPinned('usr_alice', true, storage);
    writeStoredWorkbenchPinnedOpen('usr_alice', false, storage);
    useWorkbenchStore.getState().reset();
    useWorkbenchStore.getState().hydrateUser('usr_alice', storage, { viewportWidth: 1440, isPhone: false });
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(useWorkbenchStore.getState().open).toBe(false);

    // Unpinning while open removes both storage keys and keeps Workbench open.
    useWorkbenchStore.getState().openWorkbench('scratchpad', { storage });
    useWorkbenchStore.getState().setPinned(false, { storage });
    expect(useWorkbenchStore.getState().pinned).toBe(false);
    expect(useWorkbenchStore.getState().open).toBe(true);
    expect(storage.getItem('outpost:workbench-pinned:usr_alice')).toBeNull();
    expect(storage.getItem('outpost:workbench-pinned-open:usr_alice')).toBeNull();

    // Switching users isolates pin state and respects the stale-cleanup guard.
    writeStoredWorkbenchPinned('usr_bob', true, storage);
    writeStoredWorkbenchPinnedOpen('usr_bob', true, storage);
    useWorkbenchStore.getState().hydrateUser('usr_bob', storage, { viewportWidth: 1440, isPhone: false });
    expect(useWorkbenchStore.getState().userID).toBe('usr_bob');
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(useWorkbenchStore.getState().open).toBe(true);
    expect(useWorkbenchStore.getState().activeTab).toBe('tasks');

    useWorkbenchStore.getState().reset('usr_alice');
    expect(useWorkbenchStore.getState().userID).toBe('usr_bob');
    expect(useWorkbenchStore.getState().pinned).toBe(true);
    expect(useWorkbenchStore.getState().open).toBe(true);

    useWorkbenchStore.getState().reset('usr_bob');
    expect(useWorkbenchStore.getState().userID).toBeNull();
    expect(useWorkbenchStore.getState().pinned).toBe(false);
    expect(useWorkbenchStore.getState().open).toBe(false);
  });

  it('hides the Tasks tab on /tasks while preserving preferred tab for other Pillars', () => {
    expect(isTasksPath('/tasks')).toBe(true);
    expect(isTasksPath('/tasks/T-04')).toBe(true);
    expect(isTasksPath('/mail')).toBe(false);
    expect(isTasksPath('/settings/tasks')).toBe(false);

    expect(effectiveWorkbenchTab('tasks', '/mail')).toBe('tasks');
    expect(effectiveWorkbenchTab('scratchpad', '/mail')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('tasks', '/tasks')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('tasks', '/tasks/T-12')).toBe('scratchpad');
    expect(effectiveWorkbenchTab('scratchpad', '/tasks')).toBe('scratchpad');
  });

  it('exposes cross-pillar trigger API and activates lazy drawer mount only when needed', () => {
    const idle: WorkbenchMountTriggers = {
      isPhone: false,
      open: false,
      openTaskRef: null,
      quickAddRequest: null,
      phoneQuickAddOpen: false,
      addToTaskPickerOpen: false,
    };

    expect(shouldMountWorkbenchDrawer(idle)).toBe(false);
    expect(shouldMountWorkbenchDrawer({ ...idle, isPhone: true, open: true })).toBe(false);

    // Trigger 1: desktop drawer open.
    expect(shouldMountWorkbenchDrawer({ ...idle, open: true })).toBe(true);
    // Trigger 2: openTaskDialog from another Pillar (desktop or phone).
    expect(shouldMountWorkbenchDrawer({ ...idle, openTaskRef: 'T-09' })).toBe(true);
    expect(shouldMountWorkbenchDrawer({ ...idle, isPhone: true, openTaskRef: 'T-09' })).toBe(true);
    // Trigger 3: desktop quick-add trigger.
    expect(shouldMountWorkbenchDrawer({ ...idle, quickAddRequest: { id: 1, seed: 'Call Alice' } })).toBe(true);
    // Trigger 4: phone quick-add dialog.
    expect(shouldMountWorkbenchDrawer({ ...idle, isPhone: true, phoneQuickAddOpen: true })).toBe(true);
    // Trigger 5: cross-pillar Add to Task picker.
    expect(shouldMountWorkbenchDrawer({ ...idle, addToTaskPickerOpen: true })).toBe(true);

    // Imperative trigger helpers update store cleanly.
    requestToggleWorkbench();
    expect(useWorkbenchStore.getState().open).toBe(true);
    requestToggleWorkbench();
    expect(useWorkbenchStore.getState().open).toBe(false);

    // Phone toggle is a no-op.
    useWorkbenchStore.getState().toggle(true);
    expect(useWorkbenchStore.getState().open).toBe(false);

    openTaskDialog('T-42');
    expect(useWorkbenchStore.getState().openTaskRef).toBe('T-42');

    setAddToTaskPickerOpen(true);
    expect(useWorkbenchStore.getState().addToTaskPickerOpen).toBe(true);

    useWorkbenchStore.getState().setActiveTab('scratchpad');
    requestWorkbenchQuickAdd({ title: 'Follow up with vendor' });
    const afterQuickAdd = useWorkbenchStore.getState();
    expect(afterQuickAdd.open).toBe(true);
    expect(afterQuickAdd.activeTab).toBe('tasks');
    expect(afterQuickAdd.quickAddRequest?.seed).toBe('Follow up with vendor');
    expect(afterQuickAdd.quickAddRequest?.prefill?.title).toBe('Follow up with vendor');

    useWorkbenchStore.getState().clearQuickAddRequest(afterQuickAdd.quickAddRequest!.id);
    expect(useWorkbenchStore.getState().quickAddRequest).toBeNull();

    // Phone quick-add routes to phoneQuickAddOpen instead of opening desktop drawer.
    useWorkbenchStore.getState().closeWorkbench();
    useWorkbenchStore.getState().requestQuickAdd({ title: 'Mobile capture' }, true);
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().phoneQuickAddOpen).toBe(true);
    expect(useWorkbenchStore.getState().phoneQuickAddSeed).toBe('Mobile capture');
    useWorkbenchStore.getState().closePhoneQuickAdd();
    expect(useWorkbenchStore.getState().phoneQuickAddOpen).toBe(false);
  });

  it('uses the shared PHONE_MEDIA_QUERY so landscape touch phones block Workbench and route quick-add to phone capture', () => {
    expect(WORKBENCH_PHONE_MEDIA_QUERY).toBe(PHONE_MEDIA_QUERY);

    const originalWindow = globalThis.window;
    const queries: string[] = [];
    const mockWindow = {
      innerWidth: 844,
      matchMedia: (query: string) => {
        queries.push(query);
        return { matches: query === PHONE_MEDIA_QUERY } as MediaQueryList;
      },
    };
    Object.defineProperty(globalThis, 'window', { value: mockWindow, configurable: true, writable: true });

    try {
      const storage = makeMemoryStorage();
      writeStoredWorkbenchPinned('usr_landscape', true, storage);
      writeStoredWorkbenchPinnedOpen('usr_landscape', true, storage);

      useWorkbenchStore.getState().hydrateUser('usr_landscape', storage, { viewportWidth: 1440 });
      expect(useWorkbenchStore.getState().open).toBe(false);

      requestToggleWorkbench();
      expect(useWorkbenchStore.getState().open).toBe(false);

      requestWorkbenchQuickAdd({ title: 'Sideways phone task' });
      expect(useWorkbenchStore.getState().open).toBe(false);
      expect(useWorkbenchStore.getState().phoneQuickAddOpen).toBe(true);
      expect(useWorkbenchStore.getState().phoneQuickAddSeed).toBe('Sideways phone task');
      expect(queries.length).toBeGreaterThanOrEqual(3);
      expect(queries.every((q) => q === PHONE_MEDIA_QUERY)).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
    }
  });

  it('resolves Escape inside Workbench into close, swallow, or passthrough across floating and docked modes', () => {
    const emptyDoc = { querySelector: () => null };
    const overlayDoc = { querySelector: () => ({} as Element) };
    const baseEvent = {
      key: 'Escape',
      defaultPrevented: false,
      isComposing: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target: null,
    };

    expect(workbenchEscapeAction(baseEvent, { docked: false, doc: emptyDoc })).toBe('close');
    expect(workbenchEscapeAction(baseEvent, { docked: true, doc: emptyDoc })).toBe('swallow');
    expect(workbenchEscapeAction({ ...baseEvent, key: 'Enter' }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, key: 'Enter' }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, defaultPrevented: true }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, defaultPrevented: true }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, isComposing: true }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, isComposing: true }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, shiftKey: true }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, ctrlKey: true }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction(baseEvent, { docked: false, doc: overlayDoc })).toBe('passthrough');
    expect(workbenchEscapeAction(baseEvent, { docked: true, doc: overlayDoc })).toBe('passthrough');

    const populatedSearch = { tagName: 'INPUT', type: 'search', value: 'milk' } as unknown as EventTarget;
    const emptySearch = { tagName: 'INPUT', type: 'search', value: '' } as unknown as EventTarget;
    const expandedCombo = { closest: (sel: string) => (sel.includes('combobox') ? {} : null) } as unknown as EventTarget;
    const menuTarget = { closest: (sel: string) => (sel.includes('[role="menu"]') ? {} : null) } as unknown as EventTarget;
    const listboxTarget = { closest: (sel: string) => (sel.includes('[role="listbox"]') ? {} : null) } as unknown as EventTarget;
    expect(workbenchEscapeAction({ ...baseEvent, target: populatedSearch }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: populatedSearch }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: emptySearch }, { docked: false, doc: emptyDoc })).toBe('close');
    expect(workbenchEscapeAction({ ...baseEvent, target: emptySearch }, { docked: true, doc: emptyDoc })).toBe('swallow');
    expect(workbenchEscapeAction({ ...baseEvent, target: expandedCombo }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: expandedCombo }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: menuTarget }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: listboxTarget }, { docked: true, doc: emptyDoc })).toBe('passthrough');

    // Open tooltips pass through Escape when docked so keyboard users can dismiss button tooltips
    // (while floating mode closes the whole drawer, which unmounts the tooltip).
    const tooltipDoc = {
      querySelector: (selector: string) => (selector === '.ui-tooltip[data-open]' ? ({} as Element) : null),
    };
    expect(workbenchEscapeAction(baseEvent, { docked: true, doc: tooltipDoc })).toBe('passthrough');
    expect(workbenchEscapeAction(baseEvent, { docked: false, doc: tooltipDoc })).toBe('close');

    // Every overlay selector must be scoped to [data-workbench] so page-level overlays
    // (reminder trays, Compose sheets, or Calendar's non-modal draft dialog) never match.
    let queriedSelector = '';
    const capturingDoc = {
      querySelector: (selector: string) => {
        queriedSelector = selector;
        return null;
      },
    };
    expect(workbenchEscapeAction(baseEvent, { docked: false, doc: capturingDoc })).toBe('close');
    expect(queriedSelector).toContain('[data-workbench] [popover]:popover-open');
    expect(queriedSelector).toContain('[data-workbench] dialog[open]');
    for (const part of queriedSelector.split(',').map((s) => s.trim())) {
      expect(part.startsWith('[data-workbench]'), `unscoped inner overlay selector: ${part}`).toBe(true);
    }

    // Window-level floating Escape closes immediately when focus sits on workbench-toggle,
    // stays passthrough when focus is outside Workbench (e.g. #workspace-main) or docked,
    // and respects active modal dialogs / pillar switcher / shortcut guide.
    const toggleTarget = {
      closest: (sel: string) => (sel.includes('[data-testid="workbench-toggle"]') ? {} : null),
    } as unknown as EventTarget;
    const scratchpadContentTarget = {
      closest: (sel: string) => (sel.includes('[data-workbench]') ? {} : null),
    } as unknown as EventTarget;
    const mainPageTarget = { closest: () => null } as unknown as EventTarget;

    expect(workbenchEscapeAction({ ...baseEvent, target: toggleTarget }, { docked: false, fromWindow: true, doc: emptyDoc })).toBe('close');
    expect(workbenchEscapeAction({ ...baseEvent, target: toggleTarget }, { docked: true, fromWindow: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: mainPageTarget }, { docked: false, fromWindow: true, doc: emptyDoc })).toBe('passthrough');

    const modalDialogDoc = {
      querySelector: (selector: string) => (selector.includes('dialog[open]') && !selector.startsWith('[data-workbench]') ? ({} as Element) : null),
    };
    const shortcutGuideDoc = {
      querySelector: (selector: string) => (selector.includes('[data-testid="shortcut-guide"]') ? ({} as Element) : null),
    };
    expect(workbenchEscapeAction({ ...baseEvent, target: toggleTarget }, { docked: false, fromWindow: true, doc: modalDialogDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: toggleTarget }, { docked: false, fromWindow: true, doc: shortcutGuideDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: toggleTarget }, { docked: false, fromWindow: true, doc: overlayDoc })).toBe('passthrough');

    // Floating and docked Workbench Scratchpad CodeMirror Escape:
    // unhandled Escape closes when floating and swallows when docked; consumed Escape
    // (open autocomplete/emoji/selection toolbar -> defaultPrevented) passes through in both.
    expect(workbenchEscapeAction({ ...baseEvent, target: scratchpadContentTarget }, { docked: false, doc: emptyDoc })).toBe('close');
    expect(workbenchEscapeAction({ ...baseEvent, target: scratchpadContentTarget }, { docked: true, doc: emptyDoc })).toBe('swallow');
    expect(workbenchEscapeAction({ ...baseEvent, target: scratchpadContentTarget, defaultPrevented: true }, { docked: false, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: scratchpadContentTarget, defaultPrevented: true }, { docked: true, doc: emptyDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: scratchpadContentTarget }, { docked: false, doc: overlayDoc })).toBe('passthrough');
    expect(workbenchEscapeAction({ ...baseEvent, target: scratchpadContentTarget }, { docked: true, doc: overlayDoc })).toBe('passthrough');
  });
});

describe('deriveScratchpadNoteTitle', () => {
  it('returns empty string for empty or whitespace-only Scratchpad content', () => {
    expect(deriveScratchpadNoteTitle('')).toBe('');
    expect(deriveScratchpadNoteTitle('   \n\t\n  ')).toBe('');
  });

  it('derives title from the first heading or non-empty line, stripping Markdown syntax', () => {
    expect(deriveScratchpadNoteTitle('# Weekly Sync\n\n- Action item')).toBe('Weekly Sync');
    expect(deriveScratchpadNoteTitle('\n\n## Q4 Planning ##\nDetails')).toBe('Q4 Planning');
    expect(deriveScratchpadNoteTitle('Plain first line\nSecond line')).toBe('Plain first line');
    expect(deriveScratchpadNoteTitle('- [ ] Buy groceries\n- [ ] Walk dog')).toBe('Buy groceries');
    expect(deriveScratchpadNoteTitle('1. First step\n2. Second step')).toBe('First step');
    expect(deriveScratchpadNoteTitle('> Quoted idea\nBody')).toBe('Quoted idea');
    expect(deriveScratchpadNoteTitle('# **Bold** & [Docs](https://example.com) and [[Target|Alias]]')).toBe(
      'Bold & Docs and Alias',
    );
  });

  it('skips leading YAML frontmatter and thematic breaks, sanitizes illegal chars, and falls back safely', () => {
    expect(deriveScratchpadNoteTitle('---\ntags: [work]\n---\n\n# After Frontmatter\nBody')).toBe('After Frontmatter');
    expect(deriveScratchpadNoteTitle('---\n\nReal line below')).toBe('Real line below');
    expect(deriveScratchpadNoteTitle('  ...Project: A/B <Draft>?...  ')).toBe('Project A B Draft');
    expect(deriveScratchpadNoteTitle('///???***')).toBe('Scratchpad note');
  });

  it('caps overly long titles within character and UTF-8 byte limits', () => {
    const longAscii = 'a'.repeat(120);
    const derivedAscii = deriveScratchpadNoteTitle(longAscii);
    expect(derivedAscii.length).toBeLessThanOrEqual(80);

    const longEmoji = '📝'.repeat(60);
    const derivedEmoji = deriveScratchpadNoteTitle(longEmoji);
    expect(new TextEncoder().encode(derivedEmoji).length).toBeLessThanOrEqual(180);
  });
});

function makeColumn(overrides: Partial<TaskColumn> & Pick<TaskColumn, 'id' | 'name'>): TaskColumn {
  return {
    position: 'a0',
    task_count: 0,
    etag: '"col-1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'ref' | 'title' | 'column_id'>): Task {
  return {
    task_number: 1,
    position: 'a0',
    priority: 'none',
    description: '',
    has_recurrence: false,
    version: 1,
    etag: '"tsk-1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makePrefs(overrides?: Partial<Preferences>): Preferences {
  return {
    theme: 'graphite',
    mode: 'system',
    surface: 'inset',
    badge_mode: 'dot',
    drive_layout: 'list',
    drive_root_layout: 'default',
    notes_layout: 'compact',
    notes_sort: 'modified',
    notes_editor_width: 'standard',
    notes_attachment_destination: { location: 'note_folder' },
    notes_auto_update_links: true,
    notes_attachment_syntax: 'wiki',
    calendar_week_start: 'sunday',
    calendar_time_format: '12h',
    calendar_timezone: 'UTC',
    date_format: 'auto',
    calendar_birthdays_enabled: true,
    calendar_birthdays_visible: true,
    calendar_birthdays_dav_exposed: true,
    calendar_tasks_enabled: true,
    calendar_tasks_visible: true,
    calendar_tasks_dav_exposed: true,
    calendar_desktop_notifications: false,
    calendar_auto_apply_trusted_mail_updates: false,
    mail_layout: 'right_split',
    mail_density: 'compact',
    mail_conversation_grouping: true,
    mail_mark_read_delay: 'short_pause',
    mail_mark_read_on_trash: true,
    mail_mark_read_on_archive: true,
    mail_mark_read_on_move: false,
    mail_undo_send_seconds: 5,
    mail_inline_image_size: 'large',
    mail_send_checks_enabled: true,
    mail_suggest_follow_up: true,
    mail_badge_mode: 'dot',
    mail_tab_title_count: false,
    mail_desktop_notifications: false,
    mail_followup_desktop_notifications: false,
    mail_hidden_views: [],
    mail_purchases_include_shipping: true,
    tasks_auto_archive: '2w',
    tasks_default_timed_reminder: 'at_time',
    tasks_default_date_reminder: 'none',
    tasks_date_reminder_time: '09:00',
    tasks_float_shown: false,
    tasks_float_source: 'today',
    tasks_desktop_notifications: false,
    tasks_badge_mode: 'dot',
    workbench_task_scope: 'columns',
    workbench_task_columns: [],
    workbench_task_tags: [],
    show_hidden_files: false,
    external_lookups_enabled: true,
    shortcuts: {},
    etag: '"prefs-v1"',
    ...overrides,
  };
}

describe('workbench tasks filter & grouping', () => {
  const inbox = makeColumn({ id: 'col_inbox', name: 'Inbox', role: 'inbox' });
  const todo = makeColumn({ id: 'col_todo', name: 'To Do' });
  const doing = makeColumn({ id: 'col_doing', name: 'In Progress' });
  const custom = makeColumn({ id: 'col_waiting', name: 'Waiting Review' });
  const done = makeColumn({ id: 'col_done', name: 'Done', role: 'done' });
  const allCols = [inbox, todo, doing, custom, done];
  const activeCols = activeTaskColumns(allCols);

  beforeEach(() => {
    resetWorkbenchFilterStoreForTests();
  });

  it('excludes Done from active Columns and resolves Column multi-select filters cleanly', () => {
    expect(activeCols.map((c) => c.id)).toEqual(['col_inbox', 'col_todo', 'col_doing', 'col_waiting']);
    expect(columnSlug(inbox)).toBe('inbox');
    expect(columnSlug(todo)).toBe('to-do');
    expect(columnSlug(custom)).toBe('waiting-review');

    // Empty stored list defaults to all active non-Done columns.
    expect(resolveSelectedColumnIDs([], activeCols)).toEqual(['col_inbox', 'col_todo', 'col_doing', 'col_waiting']);
    // Explicit subset preserves display order and ignores deleted or Done IDs.
    expect(resolveSelectedColumnIDs(['col_doing', 'col_done', 'col_inbox', 'col_deleted'], activeCols)).toEqual([
      'col_inbox',
      'col_doing',
    ]);
    // All-deleted or Done-only stored list falls back to all active columns.
    expect(resolveSelectedColumnIDs(['col_done', 'col_deleted'], activeCols)).toEqual([
      'col_inbox',
      'col_todo',
      'col_doing',
      'col_waiting',
    ]);

    // Unchecking one column persists the remaining subset.
    expect(toggleColumnFilter([], 'col_doing', activeCols)).toEqual(['col_inbox', 'col_todo', 'col_waiting']);
    // Re-checking the last unchecked column normalizes back to [] ("all").
    expect(toggleColumnFilter(['col_inbox', 'col_todo', 'col_waiting'], 'col_doing', activeCols)).toEqual([]);
    // Cannot uncheck the sole remaining selected column.
    expect(toggleColumnFilter(['col_inbox'], 'col_inbox', activeCols)).toBeNull();
  });

  it('toggles #tag filters with normalization and cap, and computes active-filter indicator', () => {
    expect(toggleTagFilter([], '#Work')).toEqual(['work']);
    expect(toggleTagFilter(['work'], 'WORK')).toEqual([]);
    expect(toggleTagFilter(['work'], 'Project/Alpha')).toEqual(['work', 'project/alpha']);
    // Matches Go notemeta.NormalizeTag (full Unicode case folding + NFC).
    expect(toggleTagFilter([], '#Straße')).toEqual(['strasse']);
    expect(toggleTagFilter(['strasse'], 'Straße')).toEqual([]);
    expect(toggleTagFilter(['caf\u00e9'], 'Cafe\u0301')).toEqual([]);
    expect(toggleTagFilter([], '   #  ')).toBeNull();

    const fullTags = Array.from({ length: MAX_WORKBENCH_TASK_TAGS }, (_, i) => `tag${i}`);
    expect(toggleTagFilter(fullTags, 'overflow')).toBeNull();
    expect(toggleTagFilter(fullTags, 'tag0')?.length).toBe(MAX_WORKBENCH_TASK_TAGS - 1);

    expect(hasActiveWorkbenchTaskFilter({ scope: 'columns', columns: [], tags: [] }, activeCols)).toBe(false);
    expect(
      hasActiveWorkbenchTaskFilter(
        { scope: 'columns', columns: activeCols.map((c) => c.id), tags: [] },
        activeCols,
      ),
    ).toBe(false);
    expect(hasActiveWorkbenchTaskFilter({ scope: 'today', columns: [], tags: [] }, activeCols)).toBe(true);
    expect(hasActiveWorkbenchTaskFilter({ scope: 'upcoming', columns: [], tags: [] }, activeCols)).toBe(true);
    expect(hasActiveWorkbenchTaskFilter({ scope: 'columns', columns: ['col_inbox'], tags: [] }, activeCols)).toBe(true);
    expect(hasActiveWorkbenchTaskFilter({ scope: 'columns', columns: [], tags: ['work'] }, activeCols)).toBe(true);
  });

  it('builds Column, Today, and Upcoming groups while preserving empty selected Columns', () => {
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', title: 'Inbox item', column_id: 'col_inbox' });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02', title: 'Subtask', column_id: 'col_inbox', parent_id: 'tsk_1' });
    const t3 = makeTask({ id: 'tsk_3', ref: 'T-03', title: 'Done item', column_id: 'col_done' });
    const t4 = makeTask({ id: 'tsk_4', ref: 'T-04', title: 'In progress item', column_id: 'col_doing' });

    const groups = buildWorkbenchColumnGroups([t1, t2, t3, t4], [inbox, todo, doing]);
    expect(groups.map((g) => [g.slug, g.tasks.map((t) => t.ref)])).toEqual([
      ['inbox', ['T-01']],
      ['to-do', []],
      ['in-progress', ['T-04']],
    ]);

    const overdue = makeTask({ id: 'tsk_o', ref: 'T-05', title: 'Late', column_id: 'col_todo', due_date: '2026-12-06' });
    const dueToday = makeTask({ id: 'tsk_t', ref: 'T-06', title: 'Today', column_id: 'col_todo', due_date: '2026-12-07' });
    const doneLate = makeTask({
      id: 'tsk_d',
      ref: 'T-07',
      title: 'Finished late',
      column_id: 'col_done',
      due_date: '2026-12-05',
      completed_at: '2026-12-07T08:00:00Z',
    });
    const todayRes = buildWorkbenchTodayGroups([overdue, dueToday, doneLate], '2026-12-07');
    expect(todayRes.overdue.map((t) => t.ref)).toEqual(['T-05']);
    expect(todayRes.dueToday.map((t) => t.ref)).toEqual(['T-06', 'T-07']);

    const up2 = makeTask({ id: 'tsk_u2', ref: 'T-09', title: 'Later', column_id: 'col_todo', start_date: '2026-12-12' });
    const up1 = makeTask({ id: 'tsk_u1', ref: 'T-08', title: 'Sooner', column_id: 'col_todo', start_date: '2026-12-09' });
    const upRecurring = makeTask({
      id: 'tsk_u3',
      ref: 'T-10',
      title: 'Returning',
      column_id: 'col_done',
      completed_at: '2026-12-07T00:00:00Z',
      return_date: '2026-12-09',
    });
    const upcomingRes = buildWorkbenchUpcomingGroups([up2, up1, upRecurring]);
    expect(upcomingRes.map((g) => [g.date, g.tasks.map((t) => t.ref)])).toEqual([
      ['2026-12-09', ['T-08', 'T-10']],
      ['2026-12-12', ['T-09']],
    ]);
  });

  it('persists Workbench task filter preferences with If-Match and recovers from stale 412 ETags', async () => {
    const userID = 'usr_alice';
    const queryClient = new QueryClient();
    const { queryKey } = preferencesQuery(userID);
    queryClient.setQueryData(queryKey, makePrefs({ etag: '"prefs-v1"' }));

    const patchCalls: Array<{ ifMatch?: string; body: WorkbenchTaskFilterPatch }> = [];
    const patchPreferences = vi.fn(async ({ ifMatch, body }: { ifMatch?: string; body: WorkbenchTaskFilterPatch }) => {
      patchCalls.push({ ifMatch, body });
      if (ifMatch === '"prefs-v1"') {
        return { response: new Response(null, { status: 412 }) };
      }
      return {
        response: new Response(null, { status: 200 }),
        data: makePrefs({
          etag: '"prefs-v3"',
          workbench_task_scope: body.workbench_task_scope ?? 'columns',
          workbench_task_columns: body.workbench_task_columns ?? [],
          workbench_task_tags: body.workbench_task_tags ?? [],
        }),
      };
    });
    const getPreferences = vi.fn(async () => ({
      response: new Response(null, { status: 200 }),
      data: makePrefs({ etag: '"prefs-v2"' }),
    }));
    const onError = vi.fn();

    const options = createWorkbenchFilterMutationOptions(queryClient, userID, {
      patchPreferences,
      getPreferences,
      onError,
    });

    let triggered = 0;
    queueWorkbenchFilterPatch(
      queryClient,
      userID,
      { workbench_task_scope: 'today', workbench_task_tags: ['work'] },
      () => {
        triggered += 1;
      },
    );
    expect(triggered).toBe(1);
    expect(resolveWorkbenchFilterState(queryClient.getQueryData(queryKey), getWorkbenchFilterQueueSnapshot(userID).pending)).toEqual({
      scope: 'today',
      columns: [],
      tags: ['work'],
    });

    const result = await options.mutationFn!(undefined as never, {} as never);
    expect(patchCalls).toEqual([
      { ifMatch: '"prefs-v1"', body: { workbench_task_scope: 'today', workbench_task_tags: ['work'] } },
      { ifMatch: '"prefs-v2"', body: { workbench_task_scope: 'today', workbench_task_tags: ['work'] } },
    ]);
    expect(getPreferences).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(result?.etag).toBe('"prefs-v3"');
    expect(queryClient.getQueryData<Preferences>(queryKey)?.workbench_task_scope).toBe('today');
    expect(queryClient.getQueryData<Preferences>(queryKey)?.workbench_task_tags).toEqual(['work']);
    expect(getWorkbenchFilterQueueSnapshot(userID).pending).toEqual({});
  });

  it('rolls back pending filter overrides and reports error when persistence fails after retry', async () => {
    const userID = 'usr_bob';
    const queryClient = new QueryClient();
    const { queryKey } = preferencesQuery(userID);
    queryClient.setQueryData(queryKey, makePrefs({ etag: '"prefs-v1"' }));

    const onError = vi.fn();
    const options = createWorkbenchFilterMutationOptions(queryClient, userID, {
      patchPreferences: async () => ({ response: new Response(null, { status: 412 }) }),
      getPreferences: async () => ({
        response: new Response(null, { status: 200 }),
        data: makePrefs({ etag: '"prefs-v2"' }),
      }),
      onError,
    });

    queueWorkbenchFilterPatch(queryClient, userID, { workbench_task_scope: 'upcoming' }, () => {});
    let caught: Error | null = null;
    try {
      await options.mutationFn!(undefined as never, {} as never);
    } catch (err) {
      caught = err as Error;
      options.onError?.(caught, undefined as never, undefined, {} as never);
    }
    expect(caught?.message).toContain('another session');
    expect(onError).toHaveBeenCalledWith('Task filters changed in another session. Try again.');
    expect(getWorkbenchFilterQueueSnapshot(userID).pending).toEqual({});
    expect(queryClient.getQueryData<Preferences>(queryKey)?.workbench_task_scope).toBe('columns');
  });

  it('updates cached preferences before clearing pending overrides so subscribers never see stale filter state', async () => {
    const userID = 'usr_flicker';
    const queryClient = new QueryClient();
    const { queryKey } = preferencesQuery(userID);
    queryClient.setQueryData(queryKey, makePrefs({ etag: '"prefs-v1"', workbench_task_columns: [] }));

    let patched = false;
    let blockedPostPatchCancel = false;
    let markPostPatchCancelStarted!: () => void;
    const postPatchCancelStarted = new Promise<void>((resolve) => {
      markPostPatchCancelStarted = resolve;
    });
    let releasePostPatchCancel!: () => void;

    const origCancel = queryClient.cancelQueries.bind(queryClient);
    vi.spyOn(queryClient, 'cancelQueries').mockImplementation((...args) => {
      if (patched && !blockedPostPatchCancel) {
        blockedPostPatchCancel = true;
        markPostPatchCancelStarted();
        return new Promise<void>((resolve) => {
          releasePostPatchCancel = () => {
            void origCancel(...args).then(resolve);
          };
        });
      }
      return origCancel(...args);
    });

    const options = createWorkbenchFilterMutationOptions(queryClient, userID, {
      patchPreferences: async ({ body }) => {
        patched = true;
        return {
          response: new Response(null, { status: 200 }),
          data: makePrefs({
            etag: '"prefs-v2"',
            workbench_task_columns: body.workbench_task_columns ?? [],
          }),
        };
      },
    });

    const observedColumns: string[][] = [];
    const unsubscribe = subscribeWorkbenchFilterQueue(userID, () => {
      const resolved = resolveWorkbenchFilterState(
        queryClient.getQueryData<Preferences>(queryKey),
        getWorkbenchFilterQueueSnapshot(userID).pending,
      );
      observedColumns.push(resolved.columns);
    });

    try {
      queueWorkbenchFilterPatch(
        queryClient,
        userID,
        { workbench_task_columns: ['col_inbox', 'col_todo'] },
        () => {},
      );
      const mutationPromise = options.mutationFn!(undefined as never, {} as never);

      await postPatchCancelStarted;

      // While post-PATCH cancelQueries is still pending, effective filter state must not flicker back to [].
      expect(
        resolveWorkbenchFilterState(
          queryClient.getQueryData<Preferences>(queryKey),
          getWorkbenchFilterQueueSnapshot(userID).pending,
        ).columns,
      ).toEqual(['col_inbox', 'col_todo']);

      // A newer tag selection made while cancelQueries is pending must also survive cache reconciliation.
      queueWorkbenchFilterPatch(
        queryClient,
        userID,
        { workbench_task_tags: ['work'] },
        () => {},
      );

      releasePostPatchCancel();
      await mutationPromise;

      expect(observedColumns).not.toContainEqual([]);
      expect(getWorkbenchFilterQueueSnapshot(userID).pending).toEqual({ workbench_task_tags: ['work'] });
      expect(queryClient.getQueryData<Preferences>(queryKey)).toMatchObject({
        etag: '"prefs-v2"',
        workbench_task_columns: ['col_inbox', 'col_todo'],
        workbench_task_tags: ['work'],
      });
    } finally {
      unsubscribe();
    }
  });
});

describe('WorkbenchToggleButton badge modes', () => {
  it('renders dot, count, and off badge styles with accessible labels', () => {
    const renderToggle = (badgeMode: 'dot' | 'count' | 'off' | undefined, todayCount: number) =>
      renderToStaticMarkup(
        createElement(WorkbenchToggleButton, {
          open: false,
          badgeMode,
          todayCount,
          shortcut: 'Ctrl+]',
          onToggle: () => {},
        }),
      );

    // Dot mode with due tasks renders workbench-toggle-dot and hides count.
    const dotHtml = renderToggle('dot', 2);
    expect(dotHtml).toContain('data-testid="workbench-toggle-dot"');
    expect(dotHtml).toContain('class="workbench-toggle-dot"');
    expect(dotHtml).not.toContain('workbench-toggle-count');
    expect(dotHtml).toContain('aria-label="Workbench, tasks due today"');

    // Count mode renders workbench-toggle-count with singular/plural labels and 99+ cap.
    const singleHtml = renderToggle('count', 1);
    expect(singleHtml).toContain('data-testid="workbench-toggle-count"');
    expect(singleHtml).toContain('>1</span>');
    expect(singleHtml).not.toContain('workbench-toggle-dot');
    expect(singleHtml).toContain('aria-label="Workbench, 1 task due today"');

    const multiHtml = renderToggle('count', 3);
    expect(multiHtml).toContain('>3</span>');
    expect(multiHtml).toContain('aria-label="Workbench, 3 tasks due today"');

    const cappedHtml = renderToggle('count', 120);
    expect(cappedHtml).toContain('>99+</span>');
    expect(cappedHtml).toContain('aria-label="Workbench, 120 tasks due today"');

    // Off mode renders neither dot nor count even when tasks are due today.
    const offHtml = renderToggle('off', 5);
    expect(offHtml).not.toContain('workbench-toggle-dot');
    expect(offHtml).not.toContain('workbench-toggle-count');
    expect(offHtml).toContain('aria-label="Workbench"');

    // Zero tasks due today or loading (undefined badgeMode) hides the badge.
    for (const html of [renderToggle('dot', 0), renderToggle('count', 0), renderToggle(undefined, 2)]) {
      expect(html).not.toContain('workbench-toggle-dot');
      expect(html).not.toContain('workbench-toggle-count');
      expect(html).toContain('aria-label="Workbench"');
    }

    expect(workbenchToggleAriaLabel('dot', 4)).toBe('Workbench, tasks due today');
    expect(workbenchToggleAriaLabel('count', 1)).toBe('Workbench, 1 task due today');
    expect(workbenchToggleAriaLabel('count', 4)).toBe('Workbench, 4 tasks due today');
    expect(workbenchToggleAriaLabel('off', 4)).toBe('Workbench');
  });
});
