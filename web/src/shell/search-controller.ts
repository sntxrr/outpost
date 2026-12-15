/*
 * Plain-TypeScript headless controller for Unified Workspace Header search.
 *
 * Owns combobox open/phone/input/scope/filter-pill/debounce state, synchronous
 * Cmd/Ctrl+K and `/` focus signaling, inline multi-pill conversion on Space or
 * dropdown pick, one-press Backspace pill removal, live refinement, item-press
 * keep-open transitions, two-step Escape, and URL↔input loop-breaking.
 *
 * Base UI remains the sole owner of active highlight state; callers pass the
 * currently highlighted entry into `handleKeyDown` rather than mirroring it
 * here.
 */
import type { AnyPillarSearchAdapter, SearchNavigationDescriptor } from './search-adapter';
import {
  SEARCH_PILLAR_LABELS,
  parseSearchQuery,
  resolveSeeAllPillar,
  type ParsedSearchQuery,
  type SearchEntry,
  type SearchPillar,
} from './search-entries';
import {
  applyOperatorSuggestion,
  buildFilterPills,
  extractOperatorTokens,
  filterOutPillarExclusiveTokens,
  filterPillDedupeKey,
  getActiveTagQuery,
  getOperatorSuggestions,
  matchLeadingAppScope,
  matchTrailingOperatorToken,
  mergeFilterTokens,
  removeOperatorToken,
  stripPillarExclusiveOperators,
  toggleOperatorToken,
  type ActiveTagQuery,
  type OperatorSuggestion,
  type ParsedOperator,
  type SearchFilterPill,
  type SearchMailAccount,
  type SearchTagSuggestion,
} from './search-operators';

export const SEARCH_DEBOUNCE_MS = 180;

export interface SearchControllerEnvironment {
  activePillar: SearchPillar | undefined;
  locationSearch: Record<string, unknown>;
  routeParams?: { noteId?: string };
  capabilitiesLoaded: boolean;
  searchablePillars: readonly SearchPillar[];
  mailAccounts?: readonly SearchMailAccount[];
  tagSuggestions?: readonly SearchTagSuggestion[];
  isPhoneViewport: () => boolean;
}

export interface SearchFocusInputOptions {
  /** Select existing text after focusing (used by Cmd/Ctrl+K and `/`). */
  select?: boolean;
  /** Place the caret at `cursorPos` (or end of input) after focusing. */
  cursorAtEnd?: boolean;
  cursorPos?: number;
  /** Defer focusing onto the next animation frame (e.g. after revealing phone overlay or applying an operator). */
  defer?: boolean;
}

export interface SearchControllerHost {
  navigate: (descriptor: SearchNavigationDescriptor) => void;
  recordRecent: (query: string, scope?: SearchPillar) => void;
  focusInput: (options?: SearchFocusInputOptions) => void;
  blurInput: () => void;
  focusFirstResult: (pillar: SearchPillar) => boolean;
  getAdapter: (pillar: SearchPillar) => AnyPillarSearchAdapter;
  scheduleDebounce?: (callback: () => void, delayMs: number) => () => void;
}

export interface SearchFocusRequest {
  scope: SearchPillar | null;
  open: boolean;
}

export interface SearchKeyDownInput {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  highlightedEntry: SearchEntry | null;
  operatorEntries: readonly SearchEntry[];
  visibleEntries: readonly SearchEntry[];
}

export interface SearchKeyDownOutcome {
  preventDefault: boolean;
  stopPropagation: boolean;
  preventBaseUIHandler: boolean;
}

export interface SearchOpenChangeOutcome {
  cancel: boolean;
}

export interface SearchControllerState {
  open: boolean;
  phoneOpen: boolean;
  search: string;
  filters: readonly string[];
  filterPills: readonly SearchFilterPill[];
  scope: SearchPillar | undefined;
  settledQuery: string;
  pillarUrlQuery: string;
  pillarResultsOpen: boolean;
  parsed: ParsedSearchQuery;
  activeTagQuery: ActiveTagQuery | null;
  operatorSuggestions: { mode: 'none' | 'starter' | 'key' | 'value'; suggestions: OperatorSuggestion[] };
  bareOperatorOnly: boolean;
  incompleteValueOnly: boolean;
  seeAllPillar: SearchPillar | undefined;
  inLiveRefinement: boolean;
  searching: boolean;
  ready: boolean;
  placeholder: string;
}

const NOOP_KEY_OUTCOME: SearchKeyDownOutcome = {
  preventDefault: false,
  stopPropagation: false,
  preventBaseUIHandler: false,
};

function defaultScheduleDebounce(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

function composeSearchQuery(filters: readonly string[], search: string): string {
  if (filters.length === 0) return search;
  const trimmed = search.trim();
  return trimmed ? `${filters.join(' ')} ${trimmed}` : filters.join(' ');
}

function computeActiveTagQuery(
  search: string,
  filters: readonly string[],
  parsed: ParsedSearchQuery,
  env: SearchControllerEnvironment,
): ActiveTagQuery | null {
  if (parsed.commandsOnly || parsed.createMode || env.searchablePillars.length === 0) {
    return null;
  }
  const leadingSpaces = filters.length === 0 ? search.length - parsed.term.length : 0;
  const prefixOffset = filters.length === 0 && parsed.typedPillar ? leadingSpaces + parsed.typedPillar.length + 1 : 0;
  const slice = prefixOffset > 0 ? search.slice(prefixOffset) : search;
  const raw = getActiveTagQuery(slice, {
    searchablePillars: env.searchablePillars,
    scope: parsed.effectiveScope,
  });
  if (!raw) return null;
  return prefixOffset > 0
    ? { ...raw, replaceStart: raw.replaceStart + prefixOffset, replaceEnd: raw.replaceEnd + prefixOffset }
    : raw;
}

function collectCommittedTagKeys(
  filterPills: readonly SearchFilterPill[],
): ReadonlySet<string> | undefined {
  const keys = new Set<string>();
  for (const pill of filterPills) {
    if (pill.operator.key === 'tag') {
      keys.add(filterPillDedupeKey(pill.operator));
    }
  }
  return keys.size > 0 ? keys : undefined;
}

function computeOperatorSuggestions(
  search: string,
  filters: readonly string[],
  filterPills: readonly SearchFilterPill[],
  parsed: ParsedSearchQuery,
  env: SearchControllerEnvironment,
): { mode: 'none' | 'starter' | 'key' | 'value'; suggestions: OperatorSuggestion[] } {
  const canSearch = env.searchablePillars.length > 0;
  if (parsed.commandsOnly || parsed.createMode || !canSearch) {
    return { mode: 'none', suggestions: [] };
  }
  if (search.trim() === '' && filters.length > 0) {
    return { mode: 'none', suggestions: [] };
  }
  const leadingSpaces = filters.length === 0 ? search.length - parsed.term.length : 0;
  const prefixOffset = filters.length === 0 && parsed.typedPillar ? leadingSpaces + parsed.typedPillar.length + 1 : 0;
  const slice = prefixOffset > 0 ? search.slice(prefixOffset) : search;
  const raw = getOperatorSuggestions(slice, {
    searchablePillars: env.searchablePillars,
    scope: parsed.effectiveScope,
    activePillar: env.activePillar,
    mailAccounts: env.mailAccounts,
    tagSuggestions: env.tagSuggestions,
    excludeTagKeys: collectCommittedTagKeys(filterPills),
  });
  if (prefixOffset === 0 || raw.suggestions.length === 0) return raw;
  return {
    mode: raw.mode,
    suggestions: raw.suggestions.map((item) => ({
      ...item,
      replaceStart: item.replaceStart + prefixOffset,
      replaceEnd: item.replaceEnd + prefixOffset,
    })),
  };
}

interface CoreState {
  open: boolean;
  phoneOpen: boolean;
  search: string;
  filters: string[];
  scope: SearchPillar | undefined;
  settledQuery: string;
}

export class SearchController {
  private env: SearchControllerEnvironment;
  private host: SearchControllerHost;
  private core: CoreState;
  private pillarUrlQuery: string;
  private pillarResultsOpen: boolean;
  private lastSynced: { pillar: SearchPillar | undefined; query: string };
  private selfDrivenUrl: string | null = null;
  private keepOpenOnItemPress = false;
  private liveAutocomplete = false;
  private cancelDebounce: (() => void) | null = null;
  private debounceKey: string | null = null;
  private snapshot: SearchControllerState;
  private listeners = new Set<() => void>();

  constructor(initialEnv: SearchControllerEnvironment, host: SearchControllerHost) {
    this.env = { ...initialEnv };
    this.host = host;
    const { pillarUrlQuery, pillarResultsOpen } = this.readPillarUrl(initialEnv);
    this.pillarUrlQuery = pillarUrlQuery;
    this.pillarResultsOpen = pillarResultsOpen;
    this.lastSynced = { pillar: initialEnv.activePillar, query: pillarUrlQuery };
    const hydrated = this.splitUrlQuery(pillarUrlQuery, initialEnv.activePillar, initialEnv);
    this.core = {
      open: false,
      phoneOpen: Boolean(initialEnv.activePillar && pillarUrlQuery && initialEnv.isPhoneViewport()),
      search: hydrated.text,
      filters: hydrated.filters,
      scope: initialEnv.activePillar && pillarUrlQuery ? initialEnv.activePillar : undefined,
      settledQuery: '',
    };
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SearchControllerState => this.snapshot;

  setHost(host: SearchControllerHost): void {
    this.host = host;
  }

  /**
   * Cancels any in-flight debounce timer. Safe to call on React StrictMode
   * cleanup because the controller remains usable if effects re-run.
   */
  dispose(): void {
    this.clearDebounce();
  }

  /**
   * Synchronizes route, URL search parameters, and capabilities into the
   * controller, applying URL↔input loop-breaking when the URL changes
   * externally (navigation, Back/Forward, reload, or in-Pillar filter chips).
   */
  syncEnvironment(nextEnv: SearchControllerEnvironment): void {
    const prevEnv = this.env;
    const { pillarUrlQuery, pillarResultsOpen } = this.readPillarUrl(nextEnv);
    const prev = this.lastSynced;

    this.env = { ...nextEnv };
    this.pillarUrlQuery = pillarUrlQuery;
    this.pillarResultsOpen = pillarResultsOpen;

    const newlyHydratedCapabilities = !prevEnv.capabilitiesLoaded
      && nextEnv.capabilitiesLoaded
      && Boolean(nextEnv.activePillar && pillarUrlQuery !== '')
      && !this.core.open
      && this.selfDrivenUrl === null;

    let coreChanged = false;
    if (prev.pillar !== nextEnv.activePillar || prev.query !== pillarUrlQuery || newlyHydratedCapabilities) {
      this.lastSynced = { pillar: nextEnv.activePillar, query: pillarUrlQuery };
      if (prev.pillar !== nextEnv.activePillar) {
        this.selfDrivenUrl = null;
        this.liveAutocomplete = false;
        if (nextEnv.activePillar && pillarUrlQuery !== '') {
          const hydrated = this.splitUrlQuery(pillarUrlQuery, nextEnv.activePillar, nextEnv);
          coreChanged = this.patchCore({
            search: hydrated.text,
            filters: hydrated.filters,
            scope: nextEnv.activePillar,
            open: false,
            phoneOpen: nextEnv.isPhoneViewport() ? true : this.core.phoneOpen,
          });
        } else {
          coreChanged = this.patchCore({
            search: '',
            filters: [],
            scope: undefined,
            open: false,
            phoneOpen: false,
          });
        }
      } else if (this.selfDrivenUrl !== null && this.selfDrivenUrl === pillarUrlQuery) {
        this.selfDrivenUrl = null;
      } else {
        this.selfDrivenUrl = null;
        if (pillarUrlQuery !== '') {
          const hydrated = this.splitUrlQuery(pillarUrlQuery, nextEnv.activePillar, nextEnv);
          coreChanged = this.patchCore({
            search: hydrated.text,
            filters: hydrated.filters,
            scope: nextEnv.activePillar,
            open: false,
            phoneOpen: nextEnv.isPhoneViewport() ? true : this.core.phoneOpen,
          });
        } else if (!this.core.open && !pillarResultsOpen) {
          coreChanged = this.patchCore({
            search: '',
            filters: [],
            scope: undefined,
            phoneOpen: false,
          });
        }
      }
    }

    const envChanged =
      prevEnv.activePillar !== nextEnv.activePillar
      || prevEnv.capabilitiesLoaded !== nextEnv.capabilitiesLoaded
      || !sameStringList(prevEnv.searchablePillars, nextEnv.searchablePillars)
      || !sameMailAccounts(prevEnv.mailAccounts, nextEnv.mailAccounts)
      || !sameTagSuggestions(prevEnv.tagSuggestions, nextEnv.tagSuggestions)
      || prevEnv.routeParams?.noteId !== nextEnv.routeParams?.noteId
      || this.snapshot.pillarUrlQuery !== pillarUrlQuery
      || this.snapshot.pillarResultsOpen !== pillarResultsOpen;

    if (coreChanged || envChanged) {
      this.commit();
    }
  }

  /**
   * Synchronous handler for `Cmd/Ctrl+K`, `/`, and Pillar focus-return
   * signals so an immediate keystroke sees the updated scope and open state
   * before React completes a render cycle.
   */
  handleFocusRequest(request: SearchFocusRequest): void {
    const requested = request.scope
      && (!this.env.capabilitiesLoaded || this.env.searchablePillars.includes(request.scope))
      ? request.scope
      : undefined;
    const isPhone = this.env.isPhoneViewport();
    const alreadyRefiningSamePillar = Boolean(
      requested && requested === this.env.activePillar && this.pillarResultsOpen,
    );
    const nextOpen = request.open && !alreadyRefiningSamePillar;
    this.liveAutocomplete = false;
    this.patchCore({
      scope: requested,
      ...(requested === undefined ? { filters: [] } : {}),
      open: nextOpen,
      phoneOpen: isPhone ? true : this.core.phoneOpen,
    });
    this.commit();
    this.host.focusInput({ select: true, defer: isPhone });
  }

  handleInputValueChange(next: string, reason: string): void {
    if (reason !== 'input-change') return;

    let nextScope = this.core.scope;
    let nextFilters = this.core.filters;
    let nextText = next;

    // 1. Leading `in:<app> ` (when unscoped and no pills yet) converts to scope pill.
    if (!nextScope && nextFilters.length === 0) {
      const appScope = matchLeadingAppScope(nextText, this.env.searchablePillars, true);
      if (appScope) {
        nextScope = appScope.pillar;
        nextText = appScope.rest;
      }
    }

    // 2. Recognized operator tokens followed by whitespace convert to inline pills
    //    (skipped in `>` command mode and `create:` mode).
    const trimmedStart = nextText.trimStart();
    const inSpecialMode = nextFilters.length === 0
      && (trimmedStart.startsWith('>') || /^create:/i.test(trimmedStart));
    if (!inSpecialMode && /\s/.test(nextText)) {
      const extracted = extractOperatorTokens(nextText, this.env.searchablePillars, {
        mailAccounts: this.env.mailAccounts,
        scope: nextScope ?? this.snapshot.parsed.effectiveScope,
        onlyFollowedByWhitespace: true,
      });
      if (extracted.tokens.length > 0) {
        nextFilters = mergeFilterTokens(nextFilters, extracted.tokens, this.env.searchablePillars, {
          mailAccounts: this.env.mailAccounts,
          scope: nextScope ?? this.snapshot.parsed.effectiveScope,
        });
        nextText = extracted.rest;
      }
    }

    const pillsChanged = nextScope !== this.core.scope || !sameStringList(nextFilters, this.core.filters);
    const fullQuery = composeSearchQuery(nextFilters, nextText);
    const nextParsed = parseSearchQuery(fullQuery, this.env.searchablePillars, nextScope, this.env.mailAccounts);
    const nextFilterPills = buildFilterPills(nextFilters, this.env.searchablePillars, {
      mailAccounts: this.env.mailAccounts,
      scope: nextParsed.effectiveScope,
      acceptAnyMailInAccount: nextParsed.effectiveScope === 'mail',
    });
    const nextActiveTagQuery = computeActiveTagQuery(nextText, nextFilters, nextParsed, this.env);
    const nextSuggestions = computeOperatorSuggestions(nextText, nextFilters, nextFilterPills, nextParsed, this.env);

    const canLiveRefine = Boolean(
      this.env.activePillar
      && this.pillarResultsOpen
      && !nextParsed.commandsOnly
      && !nextParsed.createMode
      && nextParsed.effectiveScope === this.env.activePillar,
    );
    const shouldOpenLiveTagAutocomplete = nextActiveTagQuery !== null
      && (nextActiveTagQuery.prefix === '' || !/^\d+$/.test(nextActiveTagQuery.prefix));
    if (canLiveRefine && (!this.core.open || this.liveAutocomplete) && this.env.activePillar) {
      if (nextSuggestions.mode === 'value' || shouldOpenLiveTagAutocomplete) {
        this.liveAutocomplete = true;
        this.patchCore({ scope: nextScope, filters: nextFilters, search: nextText, open: true });
        this.commit();
        return;
      }
      this.liveAutocomplete = false;
      this.navigateToPillarResults(this.env.activePillar, nextParsed.q, {
        replace: true,
        preserveInput: { filters: nextFilters, search: nextText, scope: nextScope ?? this.env.activePillar },
      });
      if (pillsChanged) {
        this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length });
      }
      return;
    }

    this.liveAutocomplete = false;
    this.patchCore({
      scope: nextScope,
      filters: nextFilters,
      search: nextText,
      settledQuery: pillsChanged && nextParsed.q ? nextParsed.q : this.core.settledQuery,
      open: true,
    });
    this.commit();
    if (pillsChanged) {
      this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length });
    }
  }

  handleOpenChange(nextOpen: boolean, reason: string): SearchOpenChangeOutcome {
    if (!nextOpen && reason === 'item-press' && this.keepOpenOnItemPress) {
      this.keepOpenOnItemPress = false;
      return { cancel: true };
    }
    if (nextOpen && this.snapshot.inLiveRefinement && (reason === 'input-press' || reason === 'input-change')) {
      return { cancel: true };
    }
    if (!nextOpen && reason === 'escape-key') {
      if (this.liveAutocomplete) {
        this.liveAutocomplete = false;
        this.patchCore({ open: false });
        this.commit();
        return { cancel: false };
      }
      if (this.core.search !== '' || this.core.filters.length > 0 || (this.env.activePillar && this.pillarResultsOpen)) {
        this.patchCore({ search: '', filters: [] });
        this.commit();
        if (this.env.activePillar && this.pillarResultsOpen) {
          this.clearActivePillarSearch();
        }
        return { cancel: true };
      }
      this.closeAndBlur();
      return { cancel: false };
    }
    if (!nextOpen) this.liveAutocomplete = false;
    this.patchCore({
      open: nextOpen,
      phoneOpen: !nextOpen && reason !== 'item-press' && !this.pillarResultsOpen
        ? false
        : this.core.phoneOpen,
    });
    this.commit();
    return { cancel: false };
  }

  handleSelect(entry: SearchEntry | null): void {
    if (!entry || entry.disabled) return;
    if (entry.kind === 'operator' && entry.operatorSuggestion) {
      if (entry.operatorSuggestion.scopePillar) {
        const nextText = removeOperatorToken(this.core.search, {
          start: entry.operatorSuggestion.replaceStart,
          end: entry.operatorSuggestion.replaceEnd,
        });
        this.liveAutocomplete = false;
        this.keepOpenOnItemPress = true;
        const fullQuery = composeSearchQuery(this.core.filters, nextText);
        this.patchCore({
          scope: entry.operatorSuggestion.scopePillar,
          search: nextText,
          settledQuery: fullQuery.trim(),
          open: true,
        });
        this.commit();
        this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length, defer: true });
        return;
      }
      if (entry.operatorSuggestion.complete) {
        const rawToken = entry.operatorSuggestion.insertText.trim();
        const nextText = removeOperatorToken(this.core.search, {
          start: entry.operatorSuggestion.replaceStart,
          end: entry.operatorSuggestion.replaceEnd,
        });
        const nextFilters = mergeFilterTokens(this.core.filters, [rawToken], this.env.searchablePillars, {
          mailAccounts: this.env.mailAccounts,
          scope: this.core.scope ?? this.snapshot.parsed.effectiveScope,
          acceptAnyMailInAccount: (this.core.scope ?? this.snapshot.parsed.effectiveScope) === 'mail',
        });
        const fullQuery = composeSearchQuery(nextFilters, nextText);
        const nextParsed = parseSearchQuery(fullQuery, this.env.searchablePillars, this.core.scope, this.env.mailAccounts);
        if (
          this.liveAutocomplete
          && this.env.activePillar
          && this.pillarResultsOpen
          && nextParsed.effectiveScope === this.env.activePillar
        ) {
          this.liveAutocomplete = false;
          this.navigateToPillarResults(this.env.activePillar, nextParsed.q, {
            replace: true,
            preserveInput: { filters: nextFilters, search: nextText, scope: this.core.scope ?? this.env.activePillar },
          });
          this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length, defer: true });
          return;
        }
        this.keepOpenOnItemPress = true;
        this.patchCore({
          filters: nextFilters,
          search: nextText,
          settledQuery: nextParsed.q || this.core.settledQuery,
          open: true,
        });
        this.commit();
        this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length, defer: true });
        return;
      }
      const nextText = applyOperatorSuggestion(this.core.search, entry.operatorSuggestion);
      this.keepOpenOnItemPress = true;
      this.patchCore({
        search: nextText,
        open: true,
      });
      this.commit();
      this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length, defer: true });
      return;
    }

    this.liveAutocomplete = false;
    if (entry.kind === 'recent' && entry.recentQuery) {
      const hydrated = this.splitUrlQuery(entry.recentQuery, entry.recentScope, this.env);
      this.keepOpenOnItemPress = true;
      this.patchCore({
        scope: entry.recentScope,
        filters: hydrated.filters,
        search: hydrated.text,
        settledQuery: composeSearchQuery(hydrated.filters, hydrated.text).trim(),
        open: true,
      });
      this.commit();
      this.host.focusInput();
      return;
    }
    if (entry.kind === 'see-all') {
      entry.run();
      this.host.focusInput();
      return;
    }
    if (entry.kind === 'result' && this.snapshot.parsed.q) {
      this.host.recordRecent(this.snapshot.parsed.term.trim(), this.core.scope);
    }
    this.patchCore({
      search: '',
      filters: [],
      scope: undefined,
      open: false,
      phoneOpen: false,
    });
    this.commit();
    this.host.blurInput();
    entry.run();
  }

  handleKeyDown(input: SearchKeyDownInput): SearchKeyDownOutcome {
    const { key, shiftKey, isComposing, selectionStart, selectionEnd, highlightedEntry, operatorEntries, visibleEntries } = input;
    if (isComposing) {
      if (key === 'Enter' || key === 'Escape') {
        return { preventDefault: false, stopPropagation: false, preventBaseUIHandler: true };
      }
      return NOOP_KEY_OUTCOME;
    }

    const caretAtEnd = (selectionStart === undefined || selectionStart === null)
      || (selectionStart === selectionEnd && selectionEnd === this.core.search.length);
    if (key === ' ' && caretAtEnd) {
      if (!this.core.scope && this.core.filters.length === 0) {
        const appScope = matchLeadingAppScope(this.core.search, this.env.searchablePillars, false);
        if (appScope) {
          this.liveAutocomplete = false;
          this.patchCore({
            scope: appScope.pillar,
            search: '',
            open: true,
          });
          this.commit();
          this.host.focusInput({ cursorAtEnd: true, cursorPos: 0 });
          return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
        }
      }
      if (!this.snapshot.parsed.commandsOnly && !this.snapshot.parsed.createMode) {
        const trailing = matchTrailingOperatorToken(this.core.search, this.env.searchablePillars, {
          mailAccounts: this.env.mailAccounts,
          scope: this.snapshot.parsed.effectiveScope,
        });
        if (trailing) {
          const nextFilters = mergeFilterTokens(this.core.filters, [trailing.token], this.env.searchablePillars, {
            mailAccounts: this.env.mailAccounts,
            scope: this.snapshot.parsed.effectiveScope,
          });
          const fullQuery = composeSearchQuery(nextFilters, trailing.rest);
          const nextParsed = parseSearchQuery(fullQuery, this.env.searchablePillars, this.core.scope, this.env.mailAccounts);
          if (this.snapshot.inLiveRefinement && this.env.activePillar && nextParsed.effectiveScope === this.env.activePillar) {
            this.liveAutocomplete = false;
            this.navigateToPillarResults(this.env.activePillar, nextParsed.q, {
              replace: true,
              preserveInput: { filters: nextFilters, search: trailing.rest, scope: this.core.scope ?? this.env.activePillar },
            });
          } else {
            this.liveAutocomplete = false;
            this.patchCore({
              filters: nextFilters,
              search: trailing.rest,
              settledQuery: nextParsed.q || this.core.settledQuery,
              open: true,
            });
            this.commit();
          }
          this.host.focusInput({ cursorAtEnd: true, cursorPos: trailing.rest.length });
          return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
        }
      }
    }

    if (key === 'Tab' && !shiftKey && this.core.open && operatorEntries.length > 0) {
      const candidate = highlightedEntry?.kind === 'operator'
        ? highlightedEntry
        : (this.snapshot.operatorSuggestions.mode !== 'starter' ? operatorEntries[0] : undefined);
      if (candidate) {
        this.handleSelect(candidate);
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    if (key === 'Enter' && this.core.open && (this.core.search.trim() !== '' || this.core.filters.length > 0) && visibleEntries.length > 0) {
      // Match highlightedEntry against the current visibleEntries so a stale highlight from a
      // previous list (before Base UI's autoHighlight re-runs) never drops Enter, and select
      // directly so Enter never depends on Base UI's internal activeIndex catching up.
      const highlighted = highlightedEntry
        ? visibleEntries.find((item) => item.id === highlightedEntry.id)
        : undefined;
      if (highlighted?.disabled) {
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
      const target = highlighted ?? visibleEntries.find((item) => !item.disabled);
      if (target) {
        this.handleSelect(target);
        this.keepOpenOnItemPress = false;
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    if (key === 'Enter' && !this.core.open && this.env.activePillar && this.pillarResultsOpen && this.core.search.trim() !== '') {
      const extracted = extractOperatorTokens(this.core.search, this.env.searchablePillars, {
        mailAccounts: this.env.mailAccounts,
        scope: this.env.activePillar,
        acceptAnyMailInAccount: this.env.activePillar === 'mail',
      });
      if (extracted.tokens.length > 0) {
        const nextFilters = mergeFilterTokens(this.core.filters, extracted.tokens, this.env.searchablePillars, {
          mailAccounts: this.env.mailAccounts,
          scope: this.env.activePillar,
          acceptAnyMailInAccount: this.env.activePillar === 'mail',
        });
        const fullQuery = composeSearchQuery(nextFilters, extracted.rest);
        this.navigateToPillarResults(this.env.activePillar, fullQuery, {
          replace: true,
          preserveInput: { filters: nextFilters, search: extracted.rest, scope: this.core.scope ?? this.env.activePillar },
        });
        this.host.focusInput({ cursorAtEnd: true, cursorPos: extracted.rest.length });
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    if (key === 'Escape') {
      if (this.liveAutocomplete) {
        this.liveAutocomplete = false;
        this.patchCore({ open: false });
        this.commit();
      } else if (this.core.search !== '' || this.core.filters.length > 0) {
        if (this.env.activePillar && this.pillarResultsOpen) {
          this.patchCore({ search: '', filters: [] });
          this.commit();
          this.clearActivePillarSearch();
        } else {
          this.patchCore({ search: '', filters: [], open: true });
          this.commit();
        }
      } else {
        this.closeAndBlur();
      }
      return { preventDefault: true, stopPropagation: true, preventBaseUIHandler: true };
    }

    const caretAtStart = this.core.search === ''
      || (selectionStart === 0 && selectionEnd === 0);
    if (key === 'Backspace' && caretAtStart) {
      if (this.core.filters.length > 0) {
        this.removeFilterAtIndex(this.core.filters.length - 1);
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
      if (this.core.scope && this.core.search === '') {
        this.patchCore({ scope: undefined });
        this.commit();
        return NOOP_KEY_OUTCOME;
      }
    }

    if (key === 'ArrowDown' && !this.core.open && this.env.activePillar && this.pillarResultsOpen) {
      if (this.host.focusFirstResult(this.env.activePillar)) {
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    return NOOP_KEY_OUTCOME;
  }

  openPhoneSearch(): void {
    this.patchCore({
      phoneOpen: true,
      open: !this.snapshot.inLiveRefinement ? true : this.core.open,
    });
    this.commit();
    this.host.focusInput({ defer: true });
  }

  closePhoneSearch(): void {
    this.patchCore({ search: '', filters: [] });
    if (this.env.activePillar && this.pillarResultsOpen) {
      this.clearActivePillarSearch();
    }
    this.closeAndBlur();
  }

  handleDesktopViewport(): void {
    if (!this.core.phoneOpen) return;
    this.patchCore({ phoneOpen: false });
    this.commit();
  }

  clearInput(): void {
    if (this.env.activePillar && this.pillarResultsOpen) {
      this.patchCore({ search: '', filters: [] });
      this.commit();
      this.clearActivePillarSearch();
    } else {
      this.patchCore({ search: '', filters: [], open: true });
      this.commit();
    }
    this.host.focusInput();
  }

  removeScopeChip(): void {
    const { effectiveScope, scopeSource } = this.snapshot.parsed;
    const opts = { mailAccounts: this.env.mailAccounts, acceptAnyMailInAccount: effectiveScope === 'mail' };
    const nextSearch = scopeSource === 'auto' && effectiveScope
      ? stripPillarExclusiveOperators(this.core.search, effectiveScope, opts)
      : this.core.search;
    const nextFilters = scopeSource === 'auto' && effectiveScope
      ? filterOutPillarExclusiveTokens(this.core.filters, effectiveScope, opts)
      : this.core.filters;
    this.patchCore({ search: nextSearch, filters: nextFilters, scope: undefined, open: true });
    this.commit();
    this.host.focusInput();
  }

  toggleScopeChip(pillar: SearchPillar): void {
    const { effectiveScope, scopeSource, typedPillar, q } = this.snapshot.parsed;
    const active = effectiveScope === pillar;
    if (active && scopeSource === 'auto') {
      const opts = { mailAccounts: this.env.mailAccounts, acceptAnyMailInAccount: pillar === 'mail' };
      this.patchCore({
        search: stripPillarExclusiveOperators(this.core.search, pillar, opts),
        filters: filterOutPillarExclusiveTokens(this.core.filters, pillar, opts),
        scope: undefined,
        open: true,
      });
    } else {
      this.patchCore({
        search: typedPillar ? q : this.core.search,
        scope: active ? undefined : pillar,
        open: true,
      });
    }
    this.commit();
    this.host.focusInput();
  }

  removeFilterPill(pillId: string): void {
    const index = this.snapshot.filterPills.findIndex((pill) => pill.id === pillId);
    if (index < 0) return;
    this.removeFilterAtIndex(index);
  }

  private removeFilterAtIndex(index: number): void {
    if (index < 0 || index >= this.core.filters.length) return;
    const nextFilters = this.core.filters.filter((_, i) => i !== index);
    const trimmedSearch = this.core.search.trim();
    const fullQuery = composeSearchQuery(nextFilters, trimmedSearch);
    if (this.env.activePillar && this.pillarResultsOpen && !this.core.open) {
      if (fullQuery.trim() === '') {
        this.patchCore({ filters: [], search: '' });
        this.commit();
        this.clearActivePillarSearch();
      } else {
        this.navigateToPillarResults(this.env.activePillar, fullQuery, {
          replace: true,
          preserveInput: { filters: nextFilters, search: trimmedSearch, scope: this.core.scope ?? this.env.activePillar },
        });
      }
      this.host.focusInput({ cursorAtEnd: true, cursorPos: trimmedSearch.length });
      return;
    }
    this.patchCore({
      filters: nextFilters,
      search: trimmedSearch,
      settledQuery: fullQuery.trim(),
      open: true,
    });
    this.commit();
    this.host.focusInput({ cursorAtEnd: true, cursorPos: trimmedSearch.length });
  }

  toggleOperatorChip(canonicalToken: string, pillar: SearchPillar): void {
    const nextQ = toggleOperatorToken(this.snapshot.parsed.q, canonicalToken, pillar);
    this.applyQueryUpdate(nextQ, pillar);
  }

  removeOperatorChip(target: Pick<ParsedOperator, 'start' | 'end'>): void {
    const nextQ = removeOperatorToken(this.snapshot.parsed.q, target);
    this.applyQueryUpdate(nextQ, this.snapshot.parsed.effectiveScope);
  }

  private applyQueryUpdate(nextQ: string, scope: SearchPillar | undefined): void {
    const { typedPillar, term } = this.snapshot.parsed;
    if (typedPillar && this.core.filters.length === 0) {
      const leadingSpaces = this.core.search.length - term.length;
      const prefix = this.core.search.slice(0, leadingSpaces + typedPillar.length + 1);
      const nextSearch = nextQ ? `${prefix} ${nextQ}` : prefix;
      this.patchCore({
        search: nextSearch,
        settledQuery: nextQ,
        open: true,
      });
      this.commit();
      this.host.focusInput({ cursorAtEnd: true, cursorPos: nextSearch.length });
      return;
    }
    const hydrated = this.splitUrlQuery(nextQ, scope, this.env);
    this.patchCore({
      filters: hydrated.filters,
      search: hydrated.text,
      settledQuery: composeSearchQuery(hydrated.filters, hydrated.text).trim(),
      open: true,
    });
    this.commit();
    this.host.focusInput({ cursorAtEnd: true, cursorPos: hydrated.text.length });
  }

  navigateToPillarResults(
    targetPillar: SearchPillar,
    rawQuery: string,
    {
      replace = false,
      recordRecent = false,
      preserveInput,
    }: {
      replace?: boolean;
      recordRecent?: boolean;
      preserveInput?: { filters: string[]; search: string; scope?: SearchPillar };
    } = {},
  ): void {
    const trimmed = rawQuery.trim();
    if (recordRecent && trimmed) {
      this.host.recordRecent(trimmed, targetPillar);
    }
    const adapter = this.host.getAdapter(targetPillar);
    const plan = adapter.buildResultsNavigation({
      rawQuery,
      samePillar: this.env.activePillar === targetPillar,
      replace,
      currentSearch: this.env.locationSearch,
      routeParams: this.env.routeParams,
    });
    this.selfDrivenUrl = plan.expectedUrlQuery;
    const nextInput = preserveInput
      ? { filters: preserveInput.filters, text: preserveInput.search }
      : this.splitUrlQuery(plan.inputValue, targetPillar, this.env);
    this.patchCore({
      search: nextInput.text,
      filters: nextInput.filters,
      scope: preserveInput?.scope ?? targetPillar,
      open: false,
      phoneOpen: this.env.isPhoneViewport() && plan.keepPhoneOpen ? true : this.core.phoneOpen,
    });
    this.commit();
    this.host.navigate(plan.navigation);
  }

  clearActivePillarSearch(): void {
    if (!this.env.activePillar) return;
    const adapter = this.host.getAdapter(this.env.activePillar);
    this.selfDrivenUrl = '';
    this.host.navigate(adapter.buildClearNavigation({
      currentSearch: this.env.locationSearch,
      routeParams: this.env.routeParams,
    }));
  }

  closeAndBlur(): void {
    this.liveAutocomplete = false;
    this.patchCore({
      open: false,
      phoneOpen: false,
      scope: undefined,
    });
    this.commit();
    this.host.blurInput();
  }

  private effectiveSearchablePillars(
    env: SearchControllerEnvironment,
    pillar?: SearchPillar,
  ): readonly SearchPillar[] {
    if (!env.capabilitiesLoaded && pillar && !env.searchablePillars.includes(pillar)) {
      return [...env.searchablePillars, pillar];
    }
    return env.searchablePillars;
  }

  private splitUrlQuery(
    raw: string,
    pillar: SearchPillar | undefined,
    env: SearchControllerEnvironment,
  ): { filters: string[]; text: string } {
    if (!raw.trim()) return { filters: [], text: '' };
    const extracted = extractOperatorTokens(raw, this.effectiveSearchablePillars(env, pillar), {
      mailAccounts: env.mailAccounts,
      scope: pillar,
      acceptAnyMailInAccount: pillar === 'mail',
    });
    return { filters: extracted.tokens, text: extracted.rest };
  }

  private readPillarUrl(env: SearchControllerEnvironment): { pillarUrlQuery: string; pillarResultsOpen: boolean } {
    if (!env.activePillar) {
      return { pillarUrlQuery: '', pillarResultsOpen: false };
    }
    const adapter = this.host.getAdapter(env.activePillar);
    return {
      pillarUrlQuery: adapter.extractQuery(env.locationSearch),
      pillarResultsOpen: adapter.isResultsOpen(env.locationSearch),
    };
  }

  private patchCore(patch: Partial<CoreState>): boolean {
    let changed = false;
    if (patch.open !== undefined && patch.open !== this.core.open) {
      this.core.open = patch.open;
      changed = true;
    }
    if (patch.phoneOpen !== undefined && patch.phoneOpen !== this.core.phoneOpen) {
      this.core.phoneOpen = patch.phoneOpen;
      changed = true;
    }
    if (patch.search !== undefined && patch.search !== this.core.search) {
      this.core.search = patch.search;
      changed = true;
    }
    if (patch.filters !== undefined && !sameStringList(patch.filters, this.core.filters)) {
      this.core.filters = [...patch.filters];
      changed = true;
    }
    if ('scope' in patch && patch.scope !== this.core.scope) {
      this.core.scope = patch.scope;
      changed = true;
    }
    if (patch.settledQuery !== undefined && patch.settledQuery !== this.core.settledQuery) {
      this.core.settledQuery = patch.settledQuery;
      changed = true;
    }
    return changed;
  }

  private buildSnapshot(): SearchControllerState {
    const fullQuery = composeSearchQuery(this.core.filters, this.core.search);
    const effectivePillars = this.effectiveSearchablePillars(this.env, this.core.scope ?? this.env.activePillar);
    const parsed = parseSearchQuery(fullQuery, effectivePillars, this.core.scope, this.env.mailAccounts);
    const filterPills = buildFilterPills(this.core.filters, effectivePillars, {
      mailAccounts: this.env.mailAccounts,
      scope: parsed.effectiveScope,
      acceptAnyMailInAccount: parsed.effectiveScope === 'mail',
    });
    const activeTagQuery = computeActiveTagQuery(this.core.search, this.core.filters, parsed, this.env);
    const operatorSuggestions = computeOperatorSuggestions(this.core.search, this.core.filters, filterPills, parsed, this.env);
    const bareOperatorOnly = !parsed.createMode
      && this.core.filters.length === 0
      && parsed.q !== ''
      && /^-?(?:[a-z]+:|#)$/i.test(parsed.q);
    const incompleteValueOnly = !parsed.createMode
      && this.core.filters.length === 0
      && parsed.q !== ''
      && operatorSuggestions.mode === 'value'
      && parsed.operators.length === 0
      && !parsed.q.includes(' ');
    const candidateSeeAll = bareOperatorOnly || incompleteValueOnly
      ? undefined
      : resolveSeeAllPillar(
        parsed,
        this.env.activePillar,
        !this.env.capabilitiesLoaded && this.env.activePillar
          ? [this.env.activePillar]
          : this.env.searchablePillars,
      );
    const seeAllPillar = candidateSeeAll && this.host.getAdapter(candidateSeeAll).supportsFullResults !== false
      ? candidateSeeAll
      : undefined;
    const inLiveRefinement = Boolean(
      this.env.activePillar
      && this.pillarResultsOpen
      && !this.core.open
      && !parsed.commandsOnly
      && !parsed.createMode
      && parsed.effectiveScope === this.env.activePillar,
    );
    const canSearch = this.env.searchablePillars.length > 0;
    const searching = this.core.open
      && canSearch
      && !parsed.commandsOnly
      && !parsed.createMode
      && parsed.q !== ''
      && !bareOperatorOnly
      && !incompleteValueOnly;
    const ready = searching && parsed.q === this.core.settledQuery;
    const placeholder = parsed.effectiveScope
      ? `Search ${SEARCH_PILLAR_LABELS[parsed.effectiveScope]}…`
      : 'Search or type > for commands';

    return {
      open: this.core.open,
      phoneOpen: this.core.phoneOpen,
      search: this.core.search,
      filters: this.core.filters,
      filterPills,
      scope: this.core.scope,
      settledQuery: this.core.settledQuery,
      pillarUrlQuery: this.pillarUrlQuery,
      pillarResultsOpen: this.pillarResultsOpen,
      parsed,
      activeTagQuery,
      operatorSuggestions,
      bareOperatorOnly,
      incompleteValueOnly,
      seeAllPillar,
      inLiveRefinement,
      searching,
      ready,
      placeholder,
    };
  }

  private syncDebounce(): void {
    const { searching, parsed } = this.snapshot;
    if (!searching) {
      this.clearDebounce();
      return;
    }
    const targetQ = parsed.q;
    if (this.core.settledQuery === targetQ) {
      this.clearDebounce();
      return;
    }
    if (this.debounceKey === targetQ && this.cancelDebounce !== null) {
      return;
    }
    this.clearDebounce();
    this.debounceKey = targetQ;
    const schedule = this.host.scheduleDebounce ?? defaultScheduleDebounce;
    this.cancelDebounce = schedule(() => {
      this.cancelDebounce = null;
      this.debounceKey = null;
      if (this.core.settledQuery === targetQ) return;
      this.core.settledQuery = targetQ;
      this.commit();
    }, SEARCH_DEBOUNCE_MS);
  }

  private clearDebounce(): void {
    if (this.cancelDebounce) {
      this.cancelDebounce();
      this.cancelDebounce = null;
    }
    this.debounceKey = null;
  }

  private commit(): void {
    this.snapshot = this.buildSnapshot();
    this.syncDebounce();
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export function createSearchController(
  initialEnv: SearchControllerEnvironment,
  host: SearchControllerHost,
): SearchController {
  return new SearchController(initialEnv, host);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameMailAccounts(
  a: readonly SearchMailAccount[] | undefined,
  b: readonly SearchMailAccount[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.name !== b[i]!.name || a[i]!.email !== b[i]!.email) {
      return false;
    }
  }
  return true;
}

function sameTagSuggestions(
  a: readonly SearchTagSuggestion[] | undefined,
  b: readonly SearchTagSuggestion[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.path !== b[i]!.path || a[i]!.count !== b[i]!.count) {
      return false;
    }
  }
  return true;
}
