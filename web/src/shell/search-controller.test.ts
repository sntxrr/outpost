import { describe, expect, it, vi } from 'vitest';
import { ListFilter, Search } from 'lucide-react';
import type { SearchNavigationDescriptor } from './search-adapter';
import { getPillarSearchAdapter } from './search-adapters';
import {
  createSearchController,
  SEARCH_DEBOUNCE_MS,
  type SearchControllerEnvironment,
  type SearchControllerHost,
} from './search-controller';
import type { SearchEntry, SearchPillar } from './search-entries';

const ALL_PILLARS: readonly SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];

function createHarness(overrides: {
  env?: Partial<SearchControllerEnvironment>;
  phone?: boolean;
  focusFirstResult?: (pillar: SearchPillar) => boolean;
} = {}) {
  let isPhone = overrides.phone ?? false;
  let pendingTimer: { fn: () => void; delayMs: number; cancelled: boolean } | null = null;
  const navigations: SearchNavigationDescriptor[] = [];
  const recents: { query: string; scope?: SearchPillar }[] = [];
  const focusCalls: unknown[] = [];
  const blurCalls: number[] = [];

  const env: SearchControllerEnvironment = {
    activePillar: 'drive',
    locationSearch: {},
    capabilitiesLoaded: true,
    searchablePillars: ALL_PILLARS,
    isPhoneViewport: () => isPhone,
    ...overrides.env,
  };

  const host: SearchControllerHost = {
    navigate: (descriptor) => navigations.push(descriptor),
    recordRecent: (query, scope) => recents.push({ query, scope }),
    focusInput: (options) => focusCalls.push(options ?? {}),
    blurInput: () => blurCalls.push(blurCalls.length + 1),
    focusFirstResult: overrides.focusFirstResult ?? (() => false),
    getAdapter: getPillarSearchAdapter,
    scheduleDebounce: (fn, delayMs) => {
      const entry = { fn, delayMs, cancelled: false };
      pendingTimer = entry;
      return () => {
        entry.cancelled = true;
        if (pendingTimer === entry) pendingTimer = null;
      };
    },
  };

  const controller = createSearchController(env, host);

  return {
    controller,
    navigations,
    recents,
    focusCalls,
    blurCalls,
    setPhone: (value: boolean) => { isPhone = value; },
    hasPendingDebounce: () => Boolean(pendingTimer && !pendingTimer.cancelled),
    pendingDebounceDelay: () => pendingTimer?.delayMs,
    flushDebounce: () => {
      const current = pendingTimer;
      if (current && !current.cancelled) {
        pendingTimer = null;
        current.fn();
      }
    },
    syncEnv: (patch: Partial<SearchControllerEnvironment>) => {
      Object.assign(env, patch);
      controller.syncEnvironment({ ...env });
    },
  };
}

describe('SearchController', () => {
  it('hydrates initial input, scope, and phone state from active Pillar URL', () => {
    const desktop = createHarness({
      env: { activePillar: 'drive', locationSearch: { q: 'beacon' } },
      phone: false,
    });
    expect(desktop.controller.getSnapshot().search).toBe('beacon');
    expect(desktop.controller.getSnapshot().scope).toBe('drive');
    expect(desktop.controller.getSnapshot().inLiveRefinement).toBe(true);
    expect(desktop.controller.getSnapshot().phoneOpen).toBe(false);

    const phone = createHarness({
      env: { activePillar: 'drive', locationSearch: { q: 'beacon' } },
      phone: true,
    });
    expect(phone.controller.getSnapshot().phoneOpen).toBe(true);

    // Cold load before capabilities arrive still hydrates active-Pillar filter pills immediately.
    const coldMail = createHarness({
      env: {
        activePillar: 'mail',
        locationSearch: { q: 'has:attachment' },
        capabilitiesLoaded: false,
        searchablePillars: ['tasks'],
      },
    });
    expect(coldMail.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['has:attachments']);
    expect(coldMail.controller.getSnapshot().search).toBe('');
  });

  it('handles synchronous Cmd/Ctrl+K and / focus signaling cleanly without stale refinement', () => {
    const h = createHarness({
      env: { activePillar: 'drive', locationSearch: { q: 'beacon' } },
    });

    // `/` on the same Pillar with results open focuses & selects without popping dropdown.
    h.controller.handleFocusRequest({ scope: 'drive', open: true });
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.controller.getSnapshot().scope).toBe('drive');
    expect(h.controller.getSnapshot().inLiveRefinement).toBe(true);
    expect(h.focusCalls.at(-1)).toEqual({ select: true, defer: false });

    // `Cmd/Ctrl+K` (unscoped) synchronously exits live refinement and opens the dropdown.
    h.controller.handleFocusRequest({ scope: null, open: true });
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.controller.getSnapshot().scope).toBeUndefined();
    expect(h.controller.getSnapshot().inLiveRefinement).toBe(false);

    // An immediate keystroke right after Cmd/Ctrl+K stays in dropdown mode instead of live-refining.
    h.controller.handleInputValueChange('tag:alpha', 'input-change');
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.controller.getSnapshot().search).toBe('tag:alpha');
    expect(h.navigations).toHaveLength(0);
  });

  it('debounces dropdown queries via injected scheduler and cleans up safely on dispose', () => {
    const h = createHarness();
    const notifications = vi.fn();
    const unsub = h.controller.subscribe(notifications);

    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('beacon', 'input-change');
    expect(h.controller.getSnapshot().searching).toBe(true);
    expect(h.controller.getSnapshot().ready).toBe(false);
    expect(h.hasPendingDebounce()).toBe(true);
    expect(h.pendingDebounceDelay()).toBe(SEARCH_DEBOUNCE_MS);

    h.flushDebounce();
    expect(h.controller.getSnapshot().ready).toBe(true);
    expect(h.controller.getSnapshot().settledQuery).toBe('beacon');

    // Typing again schedules a fresh debounce; dispose cancels it and controller remains usable.
    h.controller.handleInputValueChange('beacon 2', 'input-change');
    expect(h.hasPendingDebounce()).toBe(true);
    h.controller.dispose();
    expect(h.hasPendingDebounce()).toBe(false);

    h.controller.handleInputValueChange('beacon 3', 'input-change');
    expect(h.hasPendingDebounce()).toBe(true);
    h.flushDebounce();
    expect(h.controller.getSnapshot().settledQuery).toBe('beacon 3');
    unsub();
  });

  it('supports scope chip toggling, auto-scope removal stripping exclusive operators, and Backspace', () => {
    const h = createHarness();
    h.controller.handleFocusRequest({ scope: 'drive', open: true });
    expect(h.controller.getSnapshot().scope).toBe('drive');

    // Backspace on empty query removes manual scope chip.
    h.controller.handleKeyDown({
      key: 'Backspace',
      shiftKey: false,
      isComposing: false,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().scope).toBeUndefined();

    // Toggling a scope chip while a typed pillar prefix exists strips the prefix.
    h.controller.handleInputValueChange('mail:invoice', 'input-change');
    expect(h.controller.getSnapshot().parsed.typedPillar).toBe('mail');
    h.controller.toggleScopeChip('notes');
    expect(h.controller.getSnapshot().search).toBe('invoice');
    expect(h.controller.getSnapshot().scope).toBe('notes');

    // Auto-scoped exclusive operator is stripped when dismissing the chip.
    h.controller.toggleScopeChip('notes'); // unscope
    h.controller.handleInputValueChange('from:samira permit', 'input-change');
    expect(h.controller.getSnapshot().parsed.scopeSource).toBe('auto');
    expect(h.controller.getSnapshot().parsed.effectiveScope).toBe('mail');
    h.controller.removeScopeChip();
    expect(h.controller.getSnapshot().search).toBe('permit');
    expect(h.controller.getSnapshot().parsed.effectiveScope).toBeUndefined();
    expect(h.controller.getSnapshot().open).toBe(true);
  });

  it('completes operators with item-press keep-open, Tab, and live-refinement value autocomplete', () => {
    const h = createHarness();
    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('is:un', 'input-change');

    const { operatorSuggestions } = h.controller.getSnapshot();
    expect(operatorSuggestions.mode).toBe('value');
    const unread = operatorSuggestions.suggestions.find((s) => s.label === 'is:unread')!;
    expect(unread).toBeDefined();

    const operatorEntry: SearchEntry = {
      id: unread.id,
      label: unread.label,
      kind: 'operator',
      pillar: unread.pillar,
      icon: ListFilter,
      operatorSuggestion: unread,
      run: () => {},
    };

    // Selecting a complete operator via Tab turns it into an inline pill, settles immediately, and keeps dropdown open.
    const tabOutcome = h.controller.handleKeyDown({
      key: 'Tab',
      shiftKey: false,
      isComposing: false,
      highlightedEntry: null,
      operatorEntries: [operatorEntry],
      visibleEntries: [operatorEntry],
    });
    expect(tabOutcome).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['is:unread']);
    expect(h.controller.getSnapshot().settledQuery).toBe('is:unread');
    expect(h.controller.getSnapshot().open).toBe(true);

    // Base UI's follow-up item-press close is cancelled once by keepOpenOnItemPress.
    expect(h.controller.handleOpenChange(false, 'item-press')).toEqual({ cancel: true });
    expect(h.controller.handleOpenChange(false, 'item-press')).toEqual({ cancel: false });
  });

  it('supports live refinement, temporary live operator autocomplete, and Escape dismissal', () => {
    const h = createHarness({
      env: { activePillar: 'drive', locationSearch: { q: 'beacon' } },
    });
    expect(h.controller.getSnapshot().inLiveRefinement).toBe(true);

    // Clicking input during live refinement does not reopen the dropdown.
    expect(h.controller.handleOpenChange(true, 'input-press')).toEqual({ cancel: true });

    // Typing plain text live-refines via replace navigation without opening dropdown.
    h.controller.handleInputValueChange('beacon alpha', 'input-change');
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.navigations).toHaveLength(1);
    expect(h.navigations[0]!.to).toBe('/drive');
    expect(h.navigations[0]!.replace).toBe(true);

    // Echoed URL update is ignored by loop-breaker without changing state.
    h.syncEnv({ locationSearch: { q: 'beacon alpha' } });
    expect(h.controller.getSnapshot().search).toBe('beacon alpha');
    expect(h.controller.getSnapshot().open).toBe(false);

    // Typing an incomplete value operator pops open live autocomplete.
    h.controller.handleInputValueChange('beacon type:p', 'input-change');
    expect(h.controller.getSnapshot().open).toBe(true);
    const pdf = h.controller.getSnapshot().operatorSuggestions.suggestions.find((s) => s.label === 'type:pdf')!;
    expect(pdf).toBeDefined();

    // Escape closes only live autocomplete without clearing the search.
    h.controller.handleKeyDown({
      key: 'Escape',
      shiftKey: false,
      isComposing: false,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.controller.getSnapshot().search).toBe('beacon type:p');

    // Re-opening live autocomplete and completing `type:pdf` turns it into a pill, navigates, and closes dropdown.
    h.controller.handleInputValueChange('beacon type:p', 'input-change');
    expect(h.controller.getSnapshot().open).toBe(true);
    h.controller.handleSelect({
      id: pdf.id,
      label: pdf.label,
      kind: 'operator',
      pillar: pdf.pillar,
      icon: ListFilter,
      operatorSuggestion: pdf,
      run: () => {},
    });
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['type:pdf']);
    expect(h.controller.getSnapshot().search).toBe('beacon');
    expect(h.controller.getSnapshot().parsed.q).toBe('type:pdf beacon');
    expect(h.navigations).toHaveLength(2);
  });

  it('enforces two-step Escape including clearing filter-only Mail searches', () => {
    // 1. Outside full results: 1st Escape clears & keeps open, 2nd closes & blurs.
    const h = createHarness({ env: { activePillar: undefined, locationSearch: {} } });
    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('beacon', 'input-change');

    const esc1 = h.controller.handleKeyDown({
      key: 'Escape', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(esc1).toEqual({ preventDefault: true, stopPropagation: true, preventBaseUIHandler: true });
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.blurCalls).toHaveLength(0);

    h.controller.handleKeyDown({
      key: 'Escape', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.blurCalls).toHaveLength(1);

    // 2. On full Drive results: 1st Escape clears query + URL, 2nd clears scope + blurs.
    const drive = createHarness({ env: { activePillar: 'drive', locationSearch: { q: 'beacon' } } });
    drive.controller.handleKeyDown({
      key: 'Escape', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(drive.controller.getSnapshot().search).toBe('');
    expect(drive.controller.getSnapshot().scope).toBe('drive');
    expect(drive.navigations).toHaveLength(1);
    expect(drive.blurCalls).toHaveLength(0);

    drive.controller.handleKeyDown({
      key: 'Escape', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(drive.controller.getSnapshot().scope).toBeUndefined();
    expect(drive.blurCalls).toHaveLength(1);

    // 3. Filter-only Mail search (`q=has:attachment`): hydrates as inline pill; 1st Escape clears filter & URL, 2nd blurs.
    const mailFilterOnly = createHarness({
      env: { activePillar: 'mail', locationSearch: { q: 'has:attachment' } },
    });
    expect(mailFilterOnly.controller.getSnapshot().search).toBe('');
    expect(mailFilterOnly.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['has:attachments']);
    expect(mailFilterOnly.controller.getSnapshot().pillarResultsOpen).toBe(true);
    mailFilterOnly.controller.handleKeyDown({
      key: 'Escape', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(mailFilterOnly.controller.getSnapshot().filterPills).toEqual([]);
    expect(mailFilterOnly.navigations).toHaveLength(1);
    expect(mailFilterOnly.blurCalls).toHaveLength(0);

    mailFilterOnly.controller.handleKeyDown({
      key: 'Escape', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(mailFilterOnly.controller.getSnapshot().scope).toBeUndefined();
    expect(mailFilterOnly.blurCalls).toHaveLength(1);
  });

  it('breaks URL↔input loops for self-driven navigation while honoring external URL changes', () => {
    const h = createHarness({ env: { activePillar: 'drive', locationSearch: {} } });
    h.controller.navigateToPillarResults('drive', 'beacon', { recordRecent: true });
    expect(h.recents).toEqual([{ query: 'beacon', scope: 'drive' }]);

    // Self-driven echo does not overwrite state if user already opened dropdown.
    h.controller.handleOpenChange(true, 'trigger-press');
    h.syncEnv({ locationSearch: { q: 'beacon' } });
    expect(h.controller.getSnapshot().open).toBe(true);

    // External URL update (e.g. clicking a Drive filter chip) syncs filter pills + text and closes dropdown.
    h.syncEnv({ locationSearch: { q: 'beacon type:pdf' } });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['type:pdf']);
    expect(h.controller.getSnapshot().search).toBe('beacon');
    expect(h.controller.getSnapshot().parsed.q).toBe('type:pdf beacon');
    expect(h.controller.getSnapshot().scope).toBe('drive');
    expect(h.controller.getSnapshot().open).toBe(false);

    // External clear removes search & scope.
    h.syncEnv({ locationSearch: {} });
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().scope).toBeUndefined();

    // Navigating to a different Pillar syncs to the new Pillar's URL query or resets cleanly.
    h.syncEnv({ activePillar: 'notes', locationSearch: { q: 'roadmap' } });
    expect(h.controller.getSnapshot().search).toBe('roadmap');
    expect(h.controller.getSnapshot().scope).toBe('notes');
    h.syncEnv({ activePillar: 'contacts', locationSearch: {} });
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().scope).toBeUndefined();
  });

  it('handles recent selection, Enter fallback, IME composition, ArrowDown focusFirstResult, and phone overlay', () => {
    const focusFirst = vi.fn(() => true);
    const h = createHarness({
      env: { activePillar: 'calendar', locationSearch: { q: 'sync' } },
      focusFirstResult: focusFirst,
    });

    // ArrowDown in live refinement delegates to registered Pillar focusFirstResult callback.
    const arrow = h.controller.handleKeyDown({
      key: 'ArrowDown', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(arrow).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(focusFirst).toHaveBeenCalledWith('calendar');

    // Selecting a recent search restores scope + query immediately and keeps dropdown open.
    h.controller.handleSelect({
      id: 'recent-0',
      label: 'budget',
      kind: 'recent',
      icon: Search,
      recentQuery: 'budget',
      recentScope: 'notes',
      run: () => {},
    });
    expect(h.controller.getSnapshot().search).toBe('budget');
    expect(h.controller.getSnapshot().scope).toBe('notes');
    expect(h.controller.getSnapshot().settledQuery).toBe('budget');
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.controller.handleOpenChange(false, 'item-press')).toEqual({ cancel: true });

    // Enter with no highlighted entry selects first enabled visible entry; IME suppresses it.
    const runFirst = vi.fn();
    const disabledEntry: SearchEntry = { id: 'd', label: 'Disabled', kind: 'create', icon: Search, disabled: true, run: vi.fn() };
    const enabledEntry: SearchEntry = { id: 'e', label: 'Result', kind: 'result', icon: Search, run: runFirst };

    const composing = h.controller.handleKeyDown({
      key: 'Enter', shiftKey: false, isComposing: true,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [disabledEntry, enabledEntry],
    });
    expect(composing).toEqual({ preventDefault: false, stopPropagation: false, preventBaseUIHandler: true });
    expect(runFirst).not.toHaveBeenCalled();

    const enter = h.controller.handleKeyDown({
      key: 'Enter', shiftKey: false, isComposing: false,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [disabledEntry, enabledEntry],
    });
    expect(enter).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(runFirst).toHaveBeenCalledTimes(1);
    expect(h.recents.at(-1)).toEqual({ query: 'budget', scope: 'notes' });
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.controller.getSnapshot().search).toBe('');

    // Enter with a stale highlightedEntry from a previous list falls back to the first enabled
    // visible entry, while a live highlightedEntry in visibleEntries selects that exact item.
    const staleEntry: SearchEntry = { id: 'stale-nav', label: 'Drive', kind: 'navigation', icon: Search, run: vi.fn() };
    const runCreate1 = vi.fn();
    const runCreate2 = vi.fn();
    const create1: SearchEntry = { id: 'create-note', label: 'New note', kind: 'create', icon: Search, run: runCreate1 };
    const create2: SearchEntry = { id: 'create-event', label: 'New event', kind: 'create', icon: Search, run: runCreate2 };

    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('create:note Q3', 'input-change');
    const staleEnter = h.controller.handleKeyDown({
      key: 'Enter', shiftKey: false, isComposing: false,
      highlightedEntry: staleEntry, operatorEntries: [], visibleEntries: [create1, create2],
    });
    expect(staleEnter).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(runCreate1).toHaveBeenCalledTimes(1);
    expect(staleEntry.run).not.toHaveBeenCalled();

    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('create:', 'input-change');
    const liveEnter = h.controller.handleKeyDown({
      key: 'Enter', shiftKey: false, isComposing: false,
      highlightedEntry: create2, operatorEntries: [], visibleEntries: [create1, create2],
    });
    expect(liveEnter).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(runCreate2).toHaveBeenCalledTimes(1);

    // Enter on a highlighted disabled item does not fall back to a different enabled item.
    const runOther = vi.fn();
    const disabledCreate: SearchEntry = { id: 'create-disabled', label: 'New note', kind: 'create', icon: Search, disabled: true, run: vi.fn() };
    const enabledOther: SearchEntry = { id: 'create-enabled', label: 'New event', kind: 'create', icon: Search, run: runOther };
    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('create:new', 'input-change');
    const disabledEnter = h.controller.handleKeyDown({
      key: 'Enter', shiftKey: false, isComposing: false,
      highlightedEntry: disabledCreate, operatorEntries: [], visibleEntries: [disabledCreate, enabledOther],
    });
    expect(disabledEnter).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(disabledCreate.run).not.toHaveBeenCalled();
    expect(runOther).not.toHaveBeenCalled();

    // Enter on an operator suggestion keeps the dropdown open without leaving keepOpenOnItemPress armed.
    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('is:un', 'input-change');
    const unreadOp = h.controller.getSnapshot().operatorSuggestions.suggestions.find((s) => s.label === 'is:unread')!;
    const unreadEntry: SearchEntry = {
      id: unreadOp.id,
      label: unreadOp.label,
      kind: 'operator',
      pillar: unreadOp.pillar,
      icon: ListFilter,
      operatorSuggestion: unreadOp,
      run: () => {},
    };
    const opEnter = h.controller.handleKeyDown({
      key: 'Enter', shiftKey: false, isComposing: false,
      highlightedEntry: unreadEntry, operatorEntries: [unreadEntry], visibleEntries: [unreadEntry],
    });
    expect(opEnter).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.controller.handleOpenChange(false, 'item-press')).toEqual({ cancel: false });

    // Phone overlay open, desktop resize dismissal, and close button clearing active search.
    h.setPhone(true);
    h.controller.openPhoneSearch();
    expect(h.controller.getSnapshot().phoneOpen).toBe(true);
    h.controller.handleDesktopViewport();
    expect(h.controller.getSnapshot().phoneOpen).toBe(false);
    h.controller.openPhoneSearch();
    h.controller.closePhoneSearch();
    expect(h.controller.getSnapshot().phoneOpen).toBe(false);
    expect(h.navigations.at(-1)?.to).toBe('/calendar');
  });

  it('omits See all for Tasks, supports Tasks / pre-scoping, and toggles/removes operator filter chips immediately', () => {
    const h = createHarness({
      env: { activePillar: 'tasks', locationSearch: {} },
    });

    // `/` on /tasks scopes to Tasks with starter filters and no See all row.
    h.controller.handleFocusRequest({ scope: 'tasks', open: true });
    expect(h.controller.getSnapshot().scope).toBe('tasks');
    expect(h.controller.getSnapshot().placeholder).toBe('Search Tasks…');
    expect(h.controller.getSnapshot().operatorSuggestions.mode).toBe('starter');

    // Clicking a Task operator filter chip toggles an inline pill on and settles immediately.
    h.controller.toggleOperatorChip('due:today', 'tasks');
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['due:today']);
    expect(h.controller.getSnapshot().settledQuery).toBe('due:today');
    expect(h.controller.getSnapshot().ready).toBe(true);
    expect(h.controller.getSnapshot().seeAllPillar).toBeUndefined();

    // Toggling another chip appends an inline pill; toggling due:today off removes it cleanly.
    h.controller.toggleOperatorChip('priority:high', 'tasks');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['due:today', 'priority:high']);
    expect(h.controller.getSnapshot().parsed.q).toBe('due:today priority:high');
    h.controller.toggleOperatorChip('due:today', 'tasks');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['priority:high']);
    expect(h.controller.getSnapshot().parsed.q).toBe('priority:high');

    // Typed tasks: prefix is preserved when toggling/removing chips after Cmd/Ctrl+K clears filters.
    h.controller.handleFocusRequest({ scope: null, open: true });
    expect(h.controller.getSnapshot().filterPills).toEqual([]);
    h.controller.handleInputValueChange('tasks:boiler column:"In Progress"', 'input-change');
    expect(h.controller.getSnapshot().parsed.typedPillar).toBe('tasks');
    h.controller.toggleOperatorChip('is:open', 'tasks');
    expect(h.controller.getSnapshot().search).toBe('tasks: boiler column:"In Progress" is:open');
    expect(h.controller.getSnapshot().settledQuery).toBe('boiler column:"In Progress" is:open');

    const colOp = h.controller.getSnapshot().parsed.operators.find((op) => op.key === 'column')!;
    expect(colOp).toBeDefined();
    h.controller.removeOperatorChip(colOp);
    expect(h.controller.getSnapshot().search).toBe('tasks: boiler is:open');
    expect(h.controller.getSnapshot().settledQuery).toBe('boiler is:open');
  });

  it('launches a promoted Spotlight App entry on Enter immediately with zero debounce wait', () => {
    const h = createHarness({
      env: { activePillar: 'drive', locationSearch: {} },
    });

    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('cal', 'input-change');
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.controller.getSnapshot().ready).toBe(false);
    expect(h.hasPendingDebounce()).toBe(true);

    const openCalendar = vi.fn();
    const openSeeAll = vi.fn();
    const appEntry: SearchEntry = {
      id: '/calendar',
      label: 'Calendar',
      kind: 'navigation',
      appPrefixes: ['calendar'],
      icon: Search,
      run: openCalendar,
    };
    const seeAllEntry: SearchEntry = {
      id: 'all-drive',
      label: 'See all in Drive',
      kind: 'see-all',
      pillar: 'drive',
      icon: Search,
      run: openSeeAll,
    };

    const outcome = h.controller.handleKeyDown({
      key: 'Enter',
      shiftKey: false,
      isComposing: false,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [appEntry, seeAllEntry],
    });
    expect(outcome).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(openCalendar).toHaveBeenCalledTimes(1);
    expect(openSeeAll).not.toHaveBeenCalled();
    expect(h.recents).toHaveLength(0);
    expect(h.controller.getSnapshot().open).toBe(false);
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.hasPendingDebounce()).toBe(false);
  });

  it('converts in:<app> and recognized filters into inline lowercase pills on Space or dropdown pick, and removes them with Backspace', () => {
    const mailAccounts = [
      { id: 'mac_personal', name: 'Personal', email: 'alice@example.test' },
      { id: 'mac_work', name: 'Work Mail', email: 'alice@work.example' },
    ];
    const h = createHarness({
      env: { activePillar: 'drive', locationSearch: {}, mailAccounts },
    });

    // 1. Unscoped `in:` lists the 6 top-level apps first (`in:mail` is canonical).
    h.controller.handleFocusRequest({ scope: null, open: true });
    h.controller.handleInputValueChange('in:', 'input-change');
    expect(h.controller.getSnapshot().operatorSuggestions.mode).toBe('value');
    expect(h.controller.getSnapshot().operatorSuggestions.suggestions.slice(0, 6).map((s) => s.label)).toEqual([
      'in:mail',
      'in:calendar',
      'in:contacts',
      'in:tasks',
      'in:drive',
      'in:notes',
    ]);

    // 2. Pressing Space with caret in the middle of `in:contacts` does not convert; at end of input it does.
    h.controller.handleInputValueChange('in:contacts', 'input-change');
    expect(h.controller.getSnapshot().scope).toBeUndefined();
    const midSpaceOutcome = h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: 5,
      selectionEnd: 5,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(midSpaceOutcome).toEqual({ preventDefault: false, stopPropagation: false, preventBaseUIHandler: false });
    expect(h.controller.getSnapshot().scope).toBeUndefined();

    const spaceOutcome = h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: 'in:contacts'.length,
      selectionEnd: 'in:contacts'.length,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(spaceOutcome).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(h.controller.getSnapshot().scope).toBe('contacts');
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().open).toBe(true);

    // 3. Typing `in:email ` (alias + space via input-change) converts to `mail` scope pill with Search Mail… placeholder.
    h.controller.removeScopeChip();
    h.controller.handleInputValueChange('in:email ', 'input-change');
    expect(h.controller.getSnapshot().scope).toBe('mail');
    expect(h.controller.getSnapshot().placeholder).toBe('Search Mail…');
    expect(h.controller.getSnapshot().search).toBe('');

    // 4. Inside `mail` scope, typing `in:` shows Mail sub-filters and connected accounts (not top-level apps).
    h.controller.handleInputValueChange('in:', 'input-change');
    const mailInLabels = h.controller.getSnapshot().operatorSuggestions.suggestions.map((s) => s.label);
    expect(mailInLabels).toContain('in:inbox');
    expect(mailInLabels).toContain('in:personal');
    expect(mailInLabels).toContain('in:"work mail"');
    expect(mailInLabels).not.toContain('in:calendar');

    // 5. Pressing Space on recognized filter tokens turns them into lowercase inline pills,
    //    never splitting inside unclosed quotes, and one-press Backspace pops pills one by one.
    h.controller.handleInputValueChange('in:"Work', 'input-change');
    const insideQuoteSpace = h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: 'in:"Work'.length,
      selectionEnd: 'in:"Work'.length,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(insideQuoteSpace).toEqual({ preventDefault: false, stopPropagation: false, preventBaseUIHandler: false });
    expect(h.controller.getSnapshot().filterPills).toEqual([]);

    h.controller.handleInputValueChange('in:"Work Mail"', 'input-change');
    const workPillSpace = h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: 'in:"Work Mail"'.length,
      selectionEnd: 'in:"Work Mail"'.length,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(workPillSpace).toEqual({ preventDefault: true, stopPropagation: false, preventBaseUIHandler: true });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['in:"work mail"']);
    expect(h.controller.getSnapshot().search).toBe('');

    h.controller.handleInputValueChange('has:attachment', 'input-change');
    h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: 'has:attachment'.length,
      selectionEnd: 'has:attachment'.length,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['in:"work mail"', 'has:attachments']);
    expect(h.controller.getSnapshot().parsed.q).toBe('in:"Work Mail" has:attachments');

    // One-press Backspace removes `has:attachments`, then `in:"work mail"`, then `in:mail`.
    h.controller.handleKeyDown({
      key: 'Backspace', shiftKey: false, isComposing: false,
      selectionStart: 0, selectionEnd: 0,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['in:"work mail"']);
    h.controller.handleKeyDown({
      key: 'Backspace', shiftKey: false, isComposing: false,
      selectionStart: 0, selectionEnd: 0,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills).toEqual([]);
    expect(h.controller.getSnapshot().scope).toBe('mail');
    h.controller.handleKeyDown({
      key: 'Backspace', shiftKey: false, isComposing: false,
      selectionStart: 0, selectionEnd: 0,
      highlightedEntry: null, operatorEntries: [], visibleEntries: [],
    });
    expect(h.controller.getSnapshot().scope).toBeUndefined();

    // 6. Picking a top-level app scope from dropdown removes the partial token and sets the scope pill.
    h.controller.handleInputValueChange('in:cal', 'input-change');
    const calSuggestion = h.controller.getSnapshot().operatorSuggestions.suggestions[0]!;
    expect(calSuggestion).toMatchObject({ label: 'in:calendar', scopePillar: 'calendar' });
    h.controller.handleSelect({
      id: calSuggestion.id,
      label: calSuggestion.label,
      kind: 'operator',
      pillar: calSuggestion.pillar,
      icon: ListFilter,
      operatorSuggestion: calSuggestion,
      run: () => {},
    });
    expect(h.controller.getSnapshot().scope).toBe('calendar');
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().open).toBe(true);
    expect(h.controller.handleOpenChange(false, 'item-press')).toEqual({ cancel: true });

    // 7. Pasting `IN:Tasks priority:high roadmap` converts scope + filter into pills and keeps `roadmap`.
    h.controller.removeScopeChip();
    h.controller.handleInputValueChange('IN:Tasks priority:high roadmap', 'input-change');
    expect(h.controller.getSnapshot().scope).toBe('tasks');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['priority:high']);
    expect(h.controller.getSnapshot().search).toBe('roadmap');

    // 8. Auto-scoped `in:personal` pill strips cleanly when dismissing the scope chip.
    h.controller.clearInput();
    h.controller.removeScopeChip();
    h.controller.handleInputValueChange('in:personal permit', 'input-change');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['in:personal']);
    expect(h.controller.getSnapshot().parsed.scopeSource).toBe('auto');
    expect(h.controller.getSnapshot().parsed.effectiveScope).toBe('mail');
    h.controller.removeScopeChip();
    expect(h.controller.getSnapshot().filterPills).toEqual([]);
    expect(h.controller.getSnapshot().search).toBe('permit');
    expect(h.controller.getSnapshot().parsed.effectiveScope).toBeUndefined();
  });

  it('commits #tag, -#tag, tag:, and -tag: as #tag pills, pops them on Backspace, ignores #828/#foo!/"#tag", and drives live # autocomplete', () => {
    const sampleTags = [
      { path: 'project', count: 3, note_count: 1, task_count: 1, drive_count: 1 },
      { path: 'project/alpha', count: 2, note_count: 1, task_count: 0, drive_count: 1 },
      { path: 'archive', count: 1, note_count: 0, task_count: 1, drive_count: 0 },
    ];
    const h = createHarness({
      env: { activePillar: 'drive', locationSearch: {} },
    });

    h.controller.handleFocusRequest({ scope: null, open: true });

    // 1. Typing bare `#` activates tag autocomplete, marks bareOperatorOnly, and surfaces async suggestions on syncEnvironment.
    h.controller.handleInputValueChange('#', 'input-change');
    expect(h.controller.getSnapshot().activeTagQuery).toEqual({
      prefix: '',
      negated: false,
      trigger: 'hash',
      replaceStart: 0,
      replaceEnd: 1,
    });
    expect(h.controller.getSnapshot().bareOperatorOnly).toBe(true);
    expect(h.controller.getSnapshot().searching).toBe(false);
    expect(h.controller.getSnapshot().seeAllPillar).toBeUndefined();

    h.syncEnv({ tagSuggestions: sampleTags });
    expect(h.controller.getSnapshot().operatorSuggestions.mode).toBe('value');
    expect(h.controller.getSnapshot().operatorSuggestions.suggestions.map((s) => s.label)).toEqual([
      '#project',
      '#project/alpha',
      '#archive',
    ]);

    // Selecting `#project` commits a `#project` pill, settles immediately, and keeps the dropdown open.
    const projectSuggestion = h.controller.getSnapshot().operatorSuggestions.suggestions[0]!;
    h.controller.handleSelect({
      id: projectSuggestion.id,
      label: projectSuggestion.label,
      kind: 'operator',
      pillar: projectSuggestion.pillar,
      icon: ListFilter,
      operatorSuggestion: projectSuggestion,
      run: () => {},
    });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['#project']);
    expect(h.controller.getSnapshot().search).toBe('');
    expect(h.controller.getSnapshot().settledQuery).toBe('#project');
    expect(h.controller.getSnapshot().open).toBe(true);

    // 2. Typing `-tag:archive` + Space commits a `-#archive` pill, and `tag:project` + Space deduplicates against `#project`.
    h.controller.handleInputValueChange('-tag:archive', 'input-change');
    h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: '-tag:archive'.length,
      selectionEnd: '-tag:archive'.length,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['#project', '-#archive']);
    expect(h.controller.getSnapshot().parsed.q).toBe('#project -#archive');

    h.controller.handleInputValueChange('tag:project', 'input-change');
    h.controller.handleKeyDown({
      key: ' ',
      shiftKey: false,
      isComposing: false,
      selectionStart: 'tag:project'.length,
      selectionEnd: 'tag:project'.length,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['#project', '-#archive']);

    // 3. Numeric `#828`, invalid `#foo!`, and quoted `"#tag"` stay plain text even on Space.
    for (const plain of ['#828', '#foo!', '"#tag"']) {
      h.controller.handleInputValueChange(plain, 'input-change');
      const outcome = h.controller.handleKeyDown({
        key: ' ',
        shiftKey: false,
        isComposing: false,
        selectionStart: plain.length,
        selectionEnd: plain.length,
        highlightedEntry: null,
        operatorEntries: [],
        visibleEntries: [],
      });
      expect(outcome.preventDefault).toBe(false);
    }
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['#project', '-#archive']);

    // 4. Backspace pops committed tag pills right-to-left.
    h.controller.handleInputValueChange('', 'input-change');
    h.controller.handleKeyDown({
      key: 'Backspace',
      shiftKey: false,
      isComposing: false,
      selectionStart: 0,
      selectionEnd: 0,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['#project']);
    h.controller.handleKeyDown({
      key: 'Backspace',
      shiftKey: false,
      isComposing: false,
      selectionStart: 0,
      selectionEnd: 0,
      highlightedEntry: null,
      operatorEntries: [],
      visibleEntries: [],
    });
    expect(h.controller.getSnapshot().filterPills).toEqual([]);

    // 5. Typing `in:drive #project ` scopes to Drive and commits `#project` pill.
    h.controller.handleInputValueChange('in:drive #project ', 'input-change');
    expect(h.controller.getSnapshot().scope).toBe('drive');
    expect(h.controller.getSnapshot().filterPills.map((p) => p.label)).toEqual(['#project']);
    expect(h.controller.getSnapshot().search).toBe('');
  });
});
