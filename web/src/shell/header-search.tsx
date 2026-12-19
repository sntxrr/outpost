/*
 * The Workspace Header's persistent Unified Search combobox (Option A).
 *
 * Thin React + Base UI view over the plain-TypeScript `SearchController` and
 * the five uniform Pillar search adapters (`pillarSearchAdapters`):
 * - Tablet & desktop: persistent search bar in the Workspace Header.
 * - Phone: collapses to a Search icon button opening a full-width
 *   48px search bar over the header.
 * - Typing opens a floating dropdown with one-click Pillar scope chips and an
 *   explicit "See all in [Pillar]" default Enter row (index 0).
 * - Pressing Enter (or clicking "See all in [Pillar]") opens full paginated
 *   Pillar results while keeping the query and `In: <Pillar>` scope chip in
 *   the header bar; subsequent edits refine results live in place.
 */
import { Combobox } from '@base-ui/react/combobox';
import { keepPreviousData, skipToken, useQueries, useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate, useParams } from '@tanstack/react-router';
import {
  AlarmClock,
  ArrowLeft,
  ArrowUpRight,
  Clock,
  Hash,
  Keyboard,
  ListFilter,
  PanelLeft,
  Pin,
  Search,
  Settings,
  Shield,
  X,
} from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { sharedTagsQuery } from '../api/tags';
import { HighlightedTextView } from '../components/ui/highlighted-text';
import { TagPillList } from '../components/ui/tag-pill-list';
import { getBrowserTimeZone, resolveTimeZone } from '../lib/date-time';
import { useOverlayHistory } from '../lib/overlay-history';
import { isPhoneViewport, subscribePhoneViewport } from '../lib/phone';
import { useMailAccounts } from '../mail/accounts-query';
import { mailViewIcon, useMailViews } from '../mail/views-query';
import { settingsControls, settingsSearchText, settingsSection, settingsSections } from '../settings/sections';
import { shellNavigationProps } from './chrome';
import { CREATE_PILLAR_LABELS, matchCreateActions } from './create-actions';
import type { HeaderSlotProps } from './header-slots';
import { pillars } from './pillars';
import { clearRecentSearches, recordRecentSearch, useRecentSearches } from './recent-searches';
import type { AnyPillarSearchAdapter, SearchNavigationDescriptor } from './search-adapter';
import {
  enabledSearchPillars,
  getPillarSearchAdapter,
  pillarResultGroupOrder,
  pillarSearchAdapters,
} from './search-adapters';
import {
  createSearchController,
  type SearchControllerEnvironment,
  type SearchControllerHost,
  type SearchFocusInputOptions,
} from './search-controller';
import {
  SEARCH_PILLAR_LABELS,
  SEARCH_PILLAR_SCOPE_TOKENS,
  activePillarForPath,
  isSearchPillar,
  matchPromotedAppEntries,
  orderPillarGroups,
  shouldPromoteTasksGroup,
  shouldQueryPillar,
  type SearchEntry,
  type SearchGroup,
  type SearchPillar,
} from './search-entries';
import { hasCanonicalOperator, type SearchMailAccount, type SearchTagSuggestion } from './search-operators';
import { ShellShortcutActions } from './shortcut-actions';
import { useShellState } from './state';
import { createActionIcons, useCreateActions } from './use-create-actions';
import './header-search.css';

const SEARCH_RESULT_LIMIT = 5;

const TASK_FILTER_CHIPS = [
  { operator: 'due:today', label: 'Due today' },
  { operator: 'due:overdue', label: 'Overdue' },
  { operator: 'priority:high', label: 'High priority' },
  { operator: 'is:open', label: 'Open' },
  { operator: 'is:done', label: 'Done' },
  { operator: 'is:blocked', label: 'Blocked' },
  { operator: 'is:recurring', label: 'Recurring' },
  { operator: 'in:archive', label: 'Archive' },
  { operator: 'in:trash', label: 'Trash' },
] as const;

const PILLAR_APP_PREFIXES: Record<string, readonly string[]> = {
  '/mail': ['mail', 'email'],
  '/calendar': ['calendar'],
  '/contacts': ['contacts'],
  '/tasks': ['tasks'],
  '/drive': ['drive'],
  '/notes': ['notes'],
};

function useAdapterExternalTick(adapters: readonly AnyPillarSearchAdapter[]): number {
  const versionRef = useRef(0);
  const subscribe = useCallback((onStoreChange: () => void) => {
    const unsubs = adapters
      .map((adapter) => adapter.subscribe?.(() => {
        versionRef.current += 1;
        onStoreChange();
      }))
      .filter((fn): fn is () => void => Boolean(fn));
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [adapters]);
  return useSyncExternalStore(subscribe, () => versionRef.current);
}

export function HeaderSearch({ user, path, pillar: currentPillar }: HeaderSlotProps) {
  const navigate = useNavigate();
  const locationSearch = useLocation({ select: (location) => location.search as Record<string, unknown> });
  const { noteId: routeNoteID } = useParams({ strict: false });
  const runAction = useContext(ShellShortcutActions);

  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const toggleRail = useShellState((s) => s.toggleRail);
  const setShortcutCardOpen = useShellState((s) => s.setShortcutCardOpen);

  const { data: capabilities } = useCapabilities(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const recentSearches = useRecentSearches(user.id);
  const {
    activePillar: activeCreatePillar,
    availability: createAvailability,
    triggerAction: triggerCreateAction,
  } = useCreateActions(path);

  const activePillar = activePillarForPath(path);
  const searchablePillars = useMemo(
    () => enabledSearchPillars(capabilities),
    [capabilities],
  );
  const canSearch = searchablePillars.length > 0;
  const { data: mailAccountsData } = useMailAccounts(user.id, searchablePillars.includes('mail'));
  const { data: mailViewsData } = useMailViews(user.id, { enabled: searchablePillars.includes('mail') });
  const mailAccounts = useMemo<readonly SearchMailAccount[]>(
    () => (mailAccountsData ?? []).map((acct) => ({ id: acct.id, name: acct.name, email: acct.email })),
    [mailAccountsData],
  );

  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  // Base UI owns the active highlight state; we only read its latest callback value for Tab/Enter.
  const highlightedEntryRef = useRef<SearchEntry | null>(null);

  const executeNavigation = useCallback((descriptor: SearchNavigationDescriptor) => {
    void navigate({
      to: descriptor.to,
      params: descriptor.params,
      search: descriptor.search as never,
      replace: descriptor.replace,
      resetScroll: descriptor.resetScroll,
    } as Parameters<typeof navigate>[0]);
  }, [navigate]);

  const focusInput = useCallback((options: SearchFocusInputOptions = {}) => {
    const run = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      if (options.select && el.value) {
        el.select();
      } else if (options.cursorAtEnd) {
        const pos = options.cursorPos ?? el.value.length;
        el.setSelectionRange(pos, pos);
      }
    };
    if (options.defer) requestAnimationFrame(run);
    else run();
  }, []);

  const controllerHost = useMemo<SearchControllerHost>(() => ({
    navigate: executeNavigation,
    recordRecent: (query, scope) => recordRecentSearch(user.id, query, scope),
    focusInput,
    blurInput: () => inputRef.current?.blur(),
    focusFirstResult: (pillar) => getPillarSearchAdapter(pillar).focusFirstResult?.() ?? false,
    getAdapter: getPillarSearchAdapter,
  }), [executeNavigation, focusInput, user.id]);

  const baseControllerEnv = useMemo<SearchControllerEnvironment>(() => ({
    activePillar,
    locationSearch,
    routeParams: routeNoteID ? { noteId: routeNoteID } : undefined,
    capabilitiesLoaded: capabilities !== undefined,
    searchablePillars,
    mailAccounts,
    isPhoneViewport,
  }), [activePillar, capabilities, locationSearch, mailAccounts, routeNoteID, searchablePillars]);

  const [controller] = useState(() => createSearchController(baseControllerEnv, controllerHost));

  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const tagAutocompleteEnabled = Boolean(
    (state.open || state.inLiveRefinement)
    && state.activeTagQuery !== null
    && !state.parsed.commandsOnly
    && !state.parsed.createMode,
  );
  const tagFetchLimit = state.parsed.effectiveScope === 'notes'
    || state.parsed.effectiveScope === 'tasks'
    || state.parsed.effectiveScope === 'drive'
    ? 25
    : 8;
  const sharedTagsResult = useQuery({
    ...sharedTagsQuery(user.id, state.activeTagQuery?.prefix ?? '', tagFetchLimit),
    enabled: tagAutocompleteEnabled,
    placeholderData: keepPreviousData,
  });
  const tagSuggestions = useMemo<readonly SearchTagSuggestion[]>(
    () => (tagAutocompleteEnabled ? (sharedTagsResult.data ?? []) : []),
    [sharedTagsResult.data, tagAutocompleteEnabled],
  );
  const controllerEnv = useMemo<SearchControllerEnvironment>(() => ({
    ...baseControllerEnv,
    tagSuggestions,
  }), [baseControllerEnv, tagSuggestions]);

  useLayoutEffect(() => {
    controller.setHost(controllerHost);
    controller.syncEnvironment(controllerEnv);
  }, [controller, controllerEnv, controllerHost]);

  useEffect(() => () => controller.dispose(), [controller]);

  // Respond synchronously to Cmd/Ctrl+K, `/`, and Pillar focus-return requests.
  useEffect(() => useShellState.subscribe((shellState, prev) => {
    if (shellState.searchFocusRequest === prev.searchFocusRequest) return;
    controller.handleFocusRequest({
      scope: shellState.searchRequestedScope,
      open: shellState.searchFocusOpen,
    });
  }), [controller]);

  // Close phone overlay if viewport leaves the phone condition (resize or rotation).
  useEffect(() => {
    if (!state.phoneOpen) return;
    return subscribePhoneViewport(() => {
      if (!isPhoneViewport()) controller.handleDesktopViewport();
    });
  }, [controller, state.phoneOpen]);

  // Wire transient phone search overlay into router-safe Back history; URL-backed
  // live refinement (`inLiveRefinement`) uses the route's own Back navigation.
  useOverlayHistory({
    open: state.phoneOpen && !state.inLiveRefinement,
    onClose: () => controller.closePhoneSearch(),
  });

  const { open, phoneOpen, search, filterPills, parsed, activeTagQuery, operatorSuggestions, bareOperatorOnly, seeAllPillar, inLiveRefinement, searching, ready, placeholder } = state;
  const { term, commandsOnly, createMode, typedPillar, effectiveScope, scopeSource, q } = parsed;
  const lowerQ = q.toLowerCase();

  // Re-evaluate adapter hit mapping whenever an adapter's external store updates (e.g. Contacts held deletes).
  const adapterExternalTick = useAdapterExternalTick(pillarSearchAdapters);
  void adapterExternalTick;

  const queriedPillars = useMemo(
    () => (ready
      ? pillarSearchAdapters
        .filter((adapter) => shouldQueryPillar(parsed, adapter.pillar, searchablePillars))
        .map((adapter) => adapter.pillar)
      : []),
    [parsed, ready, searchablePillars],
  );
  const browserTimezone = useMemo(() => getBrowserTimeZone(), []);
  const effectiveTimezone = resolveTimeZone(prefs?.calendar_timezone, browserTimezone);

  const pillarQueryResults = useQueries({
    queries: pillarSearchAdapters.map((adapter) => {
      const queryText = queriedPillars.includes(adapter.pillar) ? q : '';
      const scoped = effectiveScope === adapter.pillar;
      const limit = adapter.queryLimit
        ? adapter.queryLimit(SEARCH_RESULT_LIMIT, queriedPillars)
        : SEARCH_RESULT_LIMIT;
      return {
        queryKey: [adapter.pillar, user.id, 'search', 'palette', queryText, limit, scoped, effectiveTimezone],
        queryFn: queryText
          ? ({ signal }: { signal: AbortSignal }) => adapter.search(
            { query: queryText, limit, timezone: effectiveTimezone, scoped },
            signal,
          )
          : skipToken,
        retry: false as const,
        refetchInterval: adapter.refetchInterval
          ? (query: { state: { error: unknown } }) => adapter.refetchInterval!(query.state.error)
          : (false as const),
      };
    }),
  });

  const supplementalSpecs = pillarSearchAdapters.map((adapter, index) => {
    const hits = pillarQueryResults[index]?.data?.items ?? [];
    return adapter.supplementalQuery?.({ userID: user.id, hits }) ?? null;
  });

  const supplementalResults = useQueries({
    queries: supplementalSpecs.map((spec, index) => (spec
      ? {
        queryKey: spec.queryKey,
        queryFn: ({ signal }: { signal: AbortSignal }) => spec.queryFn(signal),
        retry: spec.retry ?? false,
        refetchInterval: spec.refetchInterval
          ? (query: { state: { error: unknown } }) => spec.refetchInterval!(query.state.error)
          : (false as const),
      }
      : {
        queryKey: ['search-supplemental-idle', pillarSearchAdapters[index]!.pillar],
        queryFn: skipToken,
        retry: false as const,
      })),
  });

  const indexByPillar = useMemo(() => {
    const map = new Map<SearchPillar, number>();
    pillarSearchAdapters.forEach((adapter, index) => map.set(adapter.pillar, index));
    return map;
  }, []);

  const ownPendingByPillar = new Map<SearchPillar, boolean>();
  pillarSearchAdapters.forEach((adapter, index) => {
    const mainPending = queriedPillars.includes(adapter.pillar) && Boolean(pillarQueryResults[index]?.isPending);
    const extraPending = supplementalSpecs[index] !== null && Boolean(supplementalResults[index]?.isPending);
    ownPendingByPillar.set(adapter.pillar, mainPending || extraPending);
  });

  const isCoordinatedPending = (adapter: AnyPillarSearchAdapter): boolean => {
    if (ownPendingByPillar.get(adapter.pillar)) return true;
    return (adapter.coordinatePendingWith ?? []).some((other) => Boolean(ownPendingByPillar.get(other)));
  };

  const pending = searching && (
    !ready
    || pillarSearchAdapters.some((adapter) => Boolean(ownPendingByPillar.get(adapter.pillar)))
  );

  // Navigation and command entries — zero keyboard shortcut hints.
  const navigationEntries = useMemo<SearchEntry[]>(() => {
    const items: SearchEntry[] = pillars.map(({ path: targetPath, title, icon, action }) => ({
      id: targetPath,
      label: title,
      icon,
      kind: 'navigation',
      appPrefixes: PILLAR_APP_PREFIXES[targetPath] ?? [title.toLowerCase()],
      run: () => runAction(action),
    }));
    if (searchablePillars.includes('mail')) {
      items.push({
        id: 'mail-follow-ups',
        label: 'Follow-ups',
        path: 'Email',
        icon: AlarmClock,
        kind: 'navigation',
        pillar: 'mail',
        keywords: 'follow-ups followups follow up reminders mail email waiting due',
        searchOnly: true,
        run: () => { void navigate({ to: '/mail', search: { view: 'follow_ups' } }); },
      });
      for (const mailView of mailViewsData ?? []) {
        items.push({
          id: `mail-view-${mailView.id}`,
          label: mailView.name,
          path: 'Email · Views',
          icon: mailViewIcon(mailView),
          kind: 'navigation',
          pillar: 'mail',
          keywords: `mail view views email ${mailView.name.toLowerCase()} ${mailView.id.toLowerCase()}`,
          searchOnly: true,
          run: () => { void navigate({ to: '/mail', search: { mail_view: mailView.id } }); },
        });
      }
    }
    items.push({
      id: 'settings',
      label: 'User Settings',
      icon: Settings,
      kind: 'navigation',
      appPrefixes: ['user settings', 'settings'],
      run: () => runAction('nav.settings'),
    });
    for (const section of settingsSections) {
      items.push({
        id: 'settings-' + section.id,
        label: 'Settings: ' + section.label,
        icon: section.icon,
        kind: 'navigation',
        keywords: settingsSearchText(section),
        searchOnly: true,
        run: () => { void navigate({ to: section.to }); },
      });
    }
    for (const control of settingsControls) {
      const section = settingsSection(control.section)!;
      items.push({
        id: 'settings-control-' + control.id,
        label: control.label,
        path: 'Settings · ' + section.label,
        icon: section.icon,
        kind: 'navigation',
        keywords: settingsSearchText(control),
        searchOnly: true,
        run: () => { void navigate({ to: section.to, hash: control.hash }); },
      });
    }
    if (user.is_admin) {
      items.push({
        id: 'admin',
        label: 'Admin',
        icon: Shield,
        kind: 'navigation',
        appPrefixes: ['admin'],
        run: () => { void navigate({ to: '/admin' }); },
      });
    }
    return items;
  }, [mailViewsData, navigate, runAction, searchablePillars, user.is_admin]);

  const commandEntries = useMemo<SearchEntry[]>(() => {
    const items: SearchEntry[] = [];
    if (currentPillar) {
      items.push({
        id: 'sidebar',
        label: sidebarOpen ? 'Hide App Drawer' : 'Show App Drawer',
        icon: PanelLeft,
        kind: 'command',
        keywords: 'sidebar',
        run: () => runAction('shell.toggleSidebar'),
      });
    }
    items.push(
      {
        id: 'rail',
        label: 'Toggle navigation rail',
        icon: Pin,
        kind: 'command',
        run: () => toggleRail(),
      },
      {
        id: 'shortcuts',
        label: 'Keyboard shortcuts',
        icon: Keyboard,
        kind: 'command',
        run: () => setShortcutCardOpen(true),
      },
    );
    return items;
  }, [currentPillar, runAction, setShortcutCardOpen, sidebarOpen, toggleRail]);

  const makeSeeAllEntry = useCallback((targetPillar: SearchPillar): SearchEntry => ({
    id: 'all-' + targetPillar,
    label: `See all in ${SEARCH_PILLAR_LABELS[targetPillar]}`,
    kind: 'see-all',
    pillar: targetPillar,
    icon: Search,
    run: () => controller.navigateToPillarResults(targetPillar, q, { recordRecent: true }),
  }), [controller, q]);

  // Build per-Pillar hit groups uniformly through the six Pillar search adapters.
  const rawPillarGroups: (SearchGroup & { pillar: SearchPillar })[] = pillarResultGroupOrder.map((pillar) => {
    const adapter = getPillarSearchAdapter(pillar);
    const index = indexByPillar.get(pillar)!;
    const coordinatedPending = isCoordinatedPending(adapter);
    const rawHits = coordinatedPending ? [] : (pillarQueryResults[index]?.data?.items ?? []);

    let excludedIds: Set<string> | undefined;
    if (!coordinatedPending && adapter.dedupeWithPillars?.length) {
      excludedIds = new Set<string>();
      for (const otherPillar of adapter.dedupeWithPillars) {
        const otherAdapter = getPillarSearchAdapter(otherPillar);
        const otherIndex = indexByPillar.get(otherPillar)!;
        const otherHits = isCoordinatedPending(otherAdapter)
          ? []
          : (pillarQueryResults[otherIndex]?.data?.items ?? []);
        for (const hit of otherHits) {
          const id = otherAdapter.getHitId?.(hit);
          if (id) excludedIds.add(id);
        }
      }
    }

    const entries = adapter.mapHits(rawHits, {
      query: q,
      limit: SEARCH_RESULT_LIMIT,
      excludedIds,
      supplemental: supplementalResults[index]?.data,
      externalState: adapter.getExternalState?.(),
      calendarTimezone: prefs?.calendar_timezone,
      browserTimezone,
      navigate: executeNavigation,
    });

    const supportsFullResults = adapter.supportsFullResults !== false;
    const hasMatches = adapter.hasMatchesForSeeAll
      ? adapter.hasMatchesForSeeAll(rawHits, entries)
      : entries.length > 0;
    if (supportsFullResults) {
      if (seeAllPillar === pillar) {
        entries.unshift(makeSeeAllEntry(pillar));
      } else if (!coordinatedPending && hasMatches) {
        entries.push(makeSeeAllEntry(pillar));
      }
    }

    return {
      id: 'pillar-' + pillar,
      title: adapter.label,
      pillar,
      entries,
    };
  });

  const hasPinnedTaskHit = rawPillarGroups.some(
    (group) => group.pillar === 'tasks' && group.entries.some((entry) => entry.pinned),
  );

  const matchesQuery = (entry: SearchEntry) =>
    (!entry.searchOnly || lowerQ !== '')
    && (entry.label.toLowerCase().includes(lowerQ) || !!entry.keywords?.includes(lowerQ));

  const operatorEntries: SearchEntry[] = operatorSuggestions.suggestions.map((suggestion) => ({
    id: suggestion.id,
    label: suggestion.label,
    path: suggestion.description,
    kind: 'operator',
    pillar: suggestion.pillar,
    icon: suggestion.isTag ? Hash : ListFilter,
    operatorSuggestion: suggestion,
    run: () => {},
  }));

  const createMatch = useMemo(
    () => (createMode ? matchCreateActions(search, activeCreatePillar, createAvailability) : null),
    [activeCreatePillar, createAvailability, createMode, search],
  );

  const createEntries: SearchEntry[] = useMemo(() => {
    if (!createMatch) return [];
    const seedTitle = createMatch.parsed.title;
    return createMatch.actions.map((action) => {
      const itemState = createAvailability[action.id];
      const pillarLabel = CREATE_PILLAR_LABELS[action.pillar];
      const detail = seedTitle && action.seedLabel
        ? `${pillarLabel} · ${action.seedLabel}: ${seedTitle}`
        : itemState?.hint
          ? `${pillarLabel} · ${itemState.hint}`
          : pillarLabel;
      return {
        id: `create-${action.id}`,
        label: action.label,
        path: detail,
        kind: 'create',
        pillar: isSearchPillar(action.pillar) ? action.pillar : undefined,
        icon: createActionIcons[action.id],
        createAction: action,
        disabled: Boolean(itemState?.disabled),
        run: () => triggerCreateAction(action, seedTitle ? { title: seedTitle } : undefined),
      };
    });
  }, [createAvailability, createMatch, triggerCreateAction]);

  // Ordered dropdown groups:
  // - Empty focus (unscoped): Recent searches, Quick links, Commands
  // - `>` mode: Commands only
  // - `create:` mode (position 0): active-Pillar-first Universal Create list
  // - Active colon value completion (`is:`, `has:`, `type:p`): Filters first
  // - Scoped empty (`In: Email` / `In: Drive` / `In: Notes`): discoverable Filters starters
  // - Typed query: Spotlight top-level Apps (strict prefix match when unscoped),
  //   Scoped / Active Pillar (or Tasks for `T-<digits>`), other matching Pillars,
  //   partial-key Filters, Go to / Settings, Commands
  const groups: SearchGroup[] = [];
  if (commandsOnly) {
    const matchedCommands = commandEntries.filter(matchesQuery);
    if (matchedCommands.length) {
      groups.push({ id: 'commands', title: 'Commands', entries: matchedCommands });
    }
  } else if (createMode) {
    if (createEntries.length) {
      groups.push({ id: 'create', title: 'Create', entries: createEntries });
    }
  } else if (term === '' && !effectiveScope) {
    if (recentSearches.length) {
      groups.push({
        id: 'recent',
        title: 'Recent',
        entries: recentSearches.map((entry, index) => ({
          id: `recent-${index}-${entry.scope ?? 'all'}-${entry.query}`,
          label: entry.query,
          path: entry.scope ? `In ${SEARCH_PILLAR_LABELS[entry.scope]}` : undefined,
          kind: 'recent',
          icon: Clock,
          recentQuery: entry.query,
          recentScope: entry.scope,
          run: () => {},
        })),
      });
    }
    const quickNav = navigationEntries.filter((entry) => !entry.searchOnly);
    if (quickNav.length) {
      groups.push({ id: 'quick-links', title: 'Quick links', entries: quickNav });
    }
    if (commandEntries.length) {
      groups.push({ id: 'commands', title: 'Commands', entries: commandEntries });
    }
  } else {
    const promotedApps = matchPromotedAppEntries(parsed, navigationEntries);
    if (promotedApps.length) {
      groups.push({ id: 'apps', title: 'Apps', entries: promotedApps });
    }
    if (operatorEntries.length && (operatorSuggestions.mode === 'value' || operatorSuggestions.mode === 'starter')) {
      groups.push({ id: 'operators', title: 'Filters', entries: operatorEntries });
    }
    const primaryPillar = shouldPromoteTasksGroup(parsed, hasPinnedTaskHit)
      ? 'tasks'
      : (seeAllPillar ?? effectiveScope ?? activePillar);
    for (const group of orderPillarGroups(rawPillarGroups, primaryPillar)) {
      if (group.entries.length) groups.push(group);
    }
    if (operatorEntries.length && operatorSuggestions.mode === 'key') {
      groups.push({ id: 'operators', title: 'Filters', entries: operatorEntries });
    }
    if (!typedPillar && !effectiveScope) {
      const promotedIds = promotedApps.length
        ? new Set(promotedApps.map((entry) => entry.id))
        : undefined;
      const matchedNav = navigationEntries.filter(
        (entry) => !promotedIds?.has(entry.id) && matchesQuery(entry),
      );
      if (matchedNav.length) {
        groups.push({ id: 'navigation', title: 'Go to', entries: matchedNav });
      }
      const matchedCommands = commandEntries.filter(matchesQuery);
      if (matchedCommands.length) {
        groups.push({ id: 'commands', title: 'Commands', entries: matchedCommands });
      }
    }
  }

  const visible = groups.flatMap((group) => group.entries);
  const hasResultEntries = visible.some((entry) => entry.kind === 'result');

  const errorText = pillarSearchAdapters
    .map((adapter, index) => {
      if (!queriedPillars.includes(adapter.pillar)) return '';
      const query = pillarQueryResults[index];
      return query?.isError ? adapter.formatError(query.error) : '';
    })
    .filter(Boolean)
    .join(' ');

  const tagAutocompletePending = Boolean(
    tagAutocompleteEnabled && bareOperatorOnly && sharedTagsResult.isPending && !sharedTagsResult.data,
  );
  const emptyText = bareOperatorOnly
    ? (activeTagQuery ? 'No matching tags' : `Type a value after ${q}`)
    : (typedPillar || effectiveScope) && !q
      ? 'Enter a search term'
      : 'No matches';

  return (
    <search
      aria-label="Workspace search"
      className="header-search"
      data-testid="header-search"
      data-open={open ? 'true' : undefined}
      data-phone-open={phoneOpen ? 'true' : undefined}
    >
      <button
        type="button"
        className="header-search-phone-trigger"
        data-testid="header-search-trigger"
        aria-label="Search"
        aria-expanded={phoneOpen}
        onClick={() => controller.openPhoneSearch()}
      >
        <Search size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="header-search-close"
        data-testid="header-search-close"
        aria-label="Close search"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => controller.closePhoneSearch()}
      >
        <ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>

      <Combobox.Root<SearchEntry>
        items={visible}
        filter={null}
        open={open}
        value={null}
        autoHighlight
        openOnInputClick={!inLiveRefinement}
        inputValue={search}
        isItemEqualToValue={(a, b) => Boolean(a && b && a.id === b.id)}
        itemToStringLabel={(entry) => entry.label}
        onItemHighlighted={(entry) => {
          highlightedEntryRef.current = entry ?? null;
        }}
        onInputValueChange={(next, details) => {
          if (details.reason === 'input-change') {
            highlightedEntryRef.current = null;
          }
          controller.handleInputValueChange(next, details.reason);
        }}
        onOpenChange={(nextOpen, details) => {
          if (controller.handleOpenChange(nextOpen, details.reason).cancel) {
            details.cancel();
          }
        }}
        onValueChange={(entry) => controller.handleSelect(entry)}
      >
        <Combobox.InputGroup ref={fieldRef} className="header-search-field">
          <Search size={15} strokeWidth={1.75} className="header-search-icon" aria-hidden="true" />
          <div className="header-search-tokens">
            {effectiveScope && !typedPillar && !commandsOnly && !createMode && (
              <button
                type="button"
                className="header-search-scope"
                data-testid="header-search-scope"
                data-scope-source={scopeSource}
                aria-label={`Searching ${SEARCH_PILLAR_LABELS[effectiveScope]} only. Search everything instead`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => controller.removeScopeChip()}
              >
                <bdi>{SEARCH_PILLAR_SCOPE_TOKENS[effectiveScope]}</bdi>
                <X size={12} aria-hidden="true" />
              </button>
            )}
            {!commandsOnly && !createMode && filterPills.map((pill) => {
              const isTag = pill.operator.key === 'tag';
              return (
                <button
                  key={pill.id}
                  type="button"
                  className={isTag ? 'tag-pill header-search-tag-pill' : 'header-search-filter-pill'}
                  data-testid="header-search-filter"
                  data-filter={pill.label}
                  data-tag-filter={isTag ? pill.operator.canonicalValue : undefined}
                  data-negated={isTag && pill.operator.negated ? 'true' : undefined}
                  data-interactive={isTag ? '' : undefined}
                  data-active={isTag && !pill.operator.negated ? 'true' : undefined}
                  aria-label={`Remove filter: ${pill.label}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => controller.removeFilterPill(pill.id)}
                >
                  <bdi>{pill.label}</bdi>
                  <X size={12} aria-hidden="true" />
                </button>
              );
            })}
            <Combobox.Input
              ref={inputRef}
              type="text"
              className="header-search-input"
              data-testid="header-search-input"
              aria-label="Search"
              placeholder={placeholder}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={1024}
              aria-description={canSearch
                ? `Use ${searchablePillars.map((name) => name + ':').join(', ')} or in:<app> to search one app, typed filters like from:, has:attachments, type:pdf, and #tag, create: to create items, or > for commands.`
                : 'Type create: to create items or > for commands.'}
              onKeyDown={(event) => {
                const outcome = controller.handleKeyDown({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  isComposing: event.nativeEvent.isComposing || event.keyCode === 229,
                  selectionStart: event.currentTarget.selectionStart,
                  selectionEnd: event.currentTarget.selectionEnd,
                  highlightedEntry: highlightedEntryRef.current,
                  operatorEntries,
                  visibleEntries: visible,
                });
                if (outcome.preventDefault) event.preventDefault();
                if (outcome.stopPropagation) event.stopPropagation();
                if (outcome.preventBaseUIHandler) event.preventBaseUIHandler();
              }}
            />
          </div>
          {(search !== '' || filterPills.length > 0) && (
            <button
              type="button"
              className="header-search-clear"
              data-testid="header-search-clear"
              aria-label="Clear search"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => controller.clearInput()}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </Combobox.InputGroup>

        <Combobox.Portal>
          <Combobox.Positioner
            anchor={fieldRef}
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="header-search-positioner"
          >
            <Combobox.Popup
              className="header-search-popup"
              data-testid="header-search-dropdown"
              {...shellNavigationProps}
              initialFocus={false}
              finalFocus={false}
            >
              {!commandsOnly && !createMode && searchablePillars.length > 0 && (
                <div
                  className="header-search-scopes"
                  role="group"
                  aria-label="Filter by app"
                  data-testid="header-search-scopes"
                >
                  {searchablePillars.map((pillar) => {
                    const active = effectiveScope === pillar;
                    return (
                      <button
                        key={pillar}
                        type="button"
                        className="header-search-scope-chip"
                        data-testid={`header-search-scope-${pillar}`}
                        aria-pressed={active}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => controller.toggleScopeChip(pillar)}
                      >
                        {SEARCH_PILLAR_LABELS[pillar]}
                      </button>
                    );
                  })}
                </div>
              )}
              {!commandsOnly && !createMode && effectiveScope === 'tasks' && (
                <div
                  className="header-search-filters"
                  role="group"
                  aria-label="Filter Tasks"
                  data-testid="header-search-task-chips"
                >
                  {TASK_FILTER_CHIPS.map((chip) => {
                    const active = hasCanonicalOperator(q, chip.operator, 'tasks');
                    return (
                      <button
                        key={chip.operator}
                        type="button"
                        className="header-search-scope-chip"
                        data-testid={`header-search-task-chip-${chip.operator.replace(':', '-')}`}
                        aria-pressed={active}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => controller.toggleOperatorChip(chip.operator, 'tasks')}
                      >
                        {chip.label}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="header-search-status" role="status">{errorText}</div>
              {pending && !hasResultEntries && !errorText && (
                <div className="header-search-status">Searching…</div>
              )}
              {tagAutocompletePending && visible.length === 0 && !errorText && (
                <div className="header-search-status">Loading tags…</div>
              )}
              {!pending && !errorText && !hasResultEntries && visible.length > 0 && visible.every((entry) => entry.kind === 'see-all') && (
                <div className="header-search-status">No matches</div>
              )}
              <Combobox.Empty className="header-search-status">
                {!pending && !tagAutocompletePending && !errorText ? emptyText : null}
              </Combobox.Empty>
              <Combobox.List className="header-search-results">
                {groups.map((group) => (
                  <Combobox.Group key={group.id} className="header-search-group">
                    <div className="header-search-group-head">
                      <Combobox.GroupLabel className="header-search-group-label">{group.title}</Combobox.GroupLabel>
                      {group.id === 'recent' && (
                        <button
                          type="button"
                          className="header-search-group-action"
                          data-testid="header-search-clear-recent"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => clearRecentSearches(user.id)}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    {group.entries.map((entry) => (
                      <HeaderSearchOption key={entry.id} entry={entry} />
                    ))}
                  </Combobox.Group>
                ))}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </search>
  );
}

function HeaderSearchOption({ entry }: { entry: SearchEntry }) {
  const Icon = entry.icon;
  const KindIcon = (entry.kind === 'command' || entry.kind === 'recent' || entry.kind === 'operator' || entry.kind === 'create')
    ? null
    : ArrowUpRight;
  const testID = entry.kind === 'see-all' && entry.pillar
    ? `header-search-see-all-${entry.pillar}`
    : entry.kind === 'create' && entry.createAction
      ? `header-search-create-${entry.createAction.id}`
      : undefined;
  return (
    <Combobox.Item
      value={entry}
      disabled={entry.disabled}
      className="header-search-item"
      data-kind={entry.kind}
      data-operator={entry.operatorSuggestion ? entry.operatorSuggestion.insertText.trim() : undefined}
      data-tag-suggestion={entry.operatorSuggestion?.isTag ? 'true' : undefined}
      data-testid={testID}
    >
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
      <span className="header-search-item-text">
        <bdi>{entry.highlight ? <HighlightedTextView value={entry.highlight} /> : entry.label}</bdi>
        {entry.path && <bdi>{entry.path}</bdi>}
        {entry.snippet && <bdi><HighlightedTextView value={entry.snippet} /></bdi>}
        {entry.tags && entry.tags.length > 0 && (
          <TagPillList
            tags={entry.tags}
            maxVisible={3}
            className="header-search-item-tags"
            testID={`header-search-item-tags-${entry.id}`}
          />
        )}
      </span>
      {KindIcon && <KindIcon size={14} strokeWidth={1.75} aria-hidden="true" />}
    </Combobox.Item>
  );
}
