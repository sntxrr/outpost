import type { LucideIcon } from 'lucide-react';
import type { HighlightedText } from '../components/ui/highlighted-text';
import { isCreateQuery, type CreateActionDefinition } from './create-actions';
import {
  parseQueryOperators,
  type OperatorSuggestion,
  type ParsedOperator,
  type SearchMailAccount,
} from './search-operators';

export type SearchPillar = 'mail' | 'calendar' | 'contacts' | 'tasks' | 'drive' | 'notes';

export const SEARCH_PILLARS: readonly SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];

export const SEARCH_PILLAR_LABELS: Record<SearchPillar, string> = {
  mail: 'Mail',
  calendar: 'Calendar',
  contacts: 'Contacts',
  tasks: 'Tasks',
  drive: 'Drive',
  notes: 'Notes',
};

export const SEARCH_PILLAR_SCOPE_TOKENS: Record<SearchPillar, string> = {
  mail: 'in:mail',
  calendar: 'in:calendar',
  contacts: 'in:contacts',
  tasks: 'in:tasks',
  drive: 'in:drive',
  notes: 'in:notes',
};

export interface SearchEntry {
  id: string;
  label: string;
  kind: 'command' | 'navigation' | 'result' | 'recent' | 'see-all' | 'operator' | 'create';
  icon: LucideIcon;
  highlight?: HighlightedText;
  path?: string;
  snippet?: HighlightedText;
  /** Lowercased text matched besides the label, such as a setting's keywords. */
  keywords?: string;
  /** Lowercased app names/aliases matched strictly by prefix in unscoped Ctrl+K Spotlight mode. */
  appPrefixes?: readonly string[];
  /** Shown only once the User types, as settings are. */
  searchOnly?: boolean;
  /** Pillar that owns this result or navigation target, when applicable. */
  pillar?: SearchPillar;
  /** Raw query string to restore when picking a recent search entry. */
  recentQuery?: string;
  /** Optional scope to restore when picking a recent search entry. */
  recentScope?: SearchPillar;
  /** Inline operator autocomplete payload when `kind === 'operator'`. */
  operatorSuggestion?: OperatorSuggestion;
  /** Universal Create action payload when `kind === 'create'`. */
  createAction?: CreateActionDefinition;
  /** True when the entry is currently unavailable (e.g. read-only storage). */
  disabled?: boolean;
  /** True when this hit matched an exact `T-` ref (or bare number in Tasks scope) and should pin to the very top. */
  pinned?: boolean;
  /** Normalized tags without leading `#` attached to this search hit (Notes, Tasks, Drive). */
  tags?: readonly string[];
  run: () => void;
}

export interface SearchGroup {
  id: string;
  title: string;
  pillar?: SearchPillar;
  entries: SearchEntry[];
}

export type SearchScopeSource = 'typed' | 'manual' | 'auto';

export interface ParsedSearchQuery {
  term: string;
  commandsOnly: boolean;
  createMode: boolean;
  typedPillar: SearchPillar | undefined;
  autoScope: SearchPillar | undefined;
  effectiveScope: SearchPillar | undefined;
  scopeSource: SearchScopeSource | undefined;
  allowedPillars: SearchPillar[] | undefined;
  operators: ParsedOperator[];
  q: string;
}

export function isSearchPillar(value: unknown): value is SearchPillar {
  return typeof value === 'string' && (SEARCH_PILLARS as readonly string[]).includes(value);
}

export function activePillarForPath(path: string): SearchPillar | undefined {
  if (path === '/mail' || path.startsWith('/mail/')) return 'mail';
  if (path === '/drive' || path.startsWith('/drive/')) return 'drive';
  if (path === '/notes' || path.startsWith('/notes/')) return 'notes';
  if (path === '/calendar' || path.startsWith('/calendar/')) return 'calendar';
  if (path === '/contacts' || path.startsWith('/contacts/')) return 'contacts';
  if (path === '/tasks' || path.startsWith('/tasks/')) return 'tasks';
  return undefined;
}

export function parseSearchQuery(
  raw: string,
  searchablePillars: readonly SearchPillar[],
  scope?: SearchPillar,
  mailAccounts?: readonly SearchMailAccount[],
): ParsedSearchQuery {
  const term = raw.trimStart();
  const commandsOnly = term.startsWith('>');
  if (commandsOnly) {
    return {
      term,
      commandsOnly: true,
      createMode: false,
      typedPillar: undefined,
      autoScope: undefined,
      effectiveScope: undefined,
      scopeSource: undefined,
      allowedPillars: undefined,
      operators: [],
      q: term.slice(1).trim(),
    };
  }
  if (isCreateQuery(term)) {
    return {
      term,
      commandsOnly: false,
      createMode: true,
      typedPillar: undefined,
      autoScope: undefined,
      effectiveScope: undefined,
      scopeSource: undefined,
      allowedPillars: undefined,
      operators: [],
      q: term.slice(7).trim(),
    };
  }
  const candidate = term.match(/^(mail|drive|notes|contacts|calendar|tasks):/i)?.[1]?.toLowerCase();
  const typedPillar = candidate && isSearchPillar(candidate) && searchablePillars.includes(candidate)
    ? candidate
    : undefined;
  const q = term.slice(typedPillar ? typedPillar.length + 1 : 0).trim();
  const { operators, allowedPillars, autoScope } = parseQueryOperators(q, searchablePillars, {
    mailAccounts,
    scope: typedPillar ?? scope,
  });
  const effectiveScope = typedPillar ?? scope ?? autoScope;
  const scopeSource: SearchScopeSource | undefined = typedPillar
    ? 'typed'
    : scope
      ? 'manual'
      : autoScope
        ? 'auto'
        : undefined;
  return {
    term,
    commandsOnly: false,
    createMode: false,
    typedPillar,
    autoScope,
    effectiveScope,
    scopeSource,
    allowedPillars: effectiveScope ? [effectiveScope] : allowedPillars,
    operators,
    q,
  };
}

/**
 * True when `pillar` should be queried for `parsed` in the Unified Search
 * dropdown. Respects explicit scope chips, typed pillar prefixes, operator
 * auto-scoping, and shared-operator Pillar narrowing (e.g. `in:trash` queries
 * Mail and Drive only, skipping Notes, Calendar, and Contacts).
 */
export function shouldQueryPillar(
  parsed: ParsedSearchQuery,
  pillar: SearchPillar,
  searchablePillars: readonly SearchPillar[],
): boolean {
  if (parsed.commandsOnly || parsed.createMode || parsed.q === '' || !searchablePillars.includes(pillar)) return false;
  if (parsed.effectiveScope) return parsed.effectiveScope === pillar;
  if (parsed.allowedPillars) return parsed.allowedPillars.includes(pillar);
  return true;
}

export function orderPillarGroups<T extends { pillar: SearchPillar }>(
  groups: readonly T[],
  activePillar: SearchPillar | undefined,
): T[] {
  if (!activePillar) return [...groups];
  const active = groups.filter((group) => group.pillar === activePillar);
  const others = groups.filter((group) => group.pillar !== activePillar);
  return [...active, ...others];
}

/**
 * Returns the Pillar whose explicit "See all in [Pillar]" row should be
 * promoted to the default Enter option (index 0) for the current query.
 */
export function resolveSeeAllPillar(
  parsed: ParsedSearchQuery,
  activePillar: SearchPillar | undefined,
  searchablePillars: readonly SearchPillar[],
): SearchPillar | undefined {
  if (parsed.commandsOnly || parsed.createMode || parsed.q === '') return undefined;
  if (!parsed.typedPillar && !parsed.effectiveScope && isTaskRefQuery(parsed.q)) return undefined;
  const candidate = parsed.effectiveScope ?? activePillar;
  if (!candidate || !searchablePillars.includes(candidate)) return undefined;
  if (parsed.allowedPillars && !parsed.allowedPillars.includes(candidate)) return undefined;
  return candidate;
}

const TASK_REF_QUERY_RE = /^t-\d+$/i;
const TASK_REF_PREFIX_RE = /^t-/i;

/**
 * True when `q` is an explicit `T-<digits>` task reference or partial prefix
 * (including zero-leading partials like `T-0` and `T-00`).
 */
export function isTaskRefQuery(q: string): boolean {
  return TASK_REF_QUERY_RE.test(q.trim());
}

/**
 * True when the `Tasks` group should be promoted to primary position: either a
 * pinned exact task hit returned from search, or an unscoped `T-<digits>` query
 * such as `T-0` or `T-1`.
 */
export function shouldPromoteTasksGroup(
  parsed: ParsedSearchQuery,
  hasPinnedTaskHit: boolean,
): boolean {
  if (hasPinnedTaskHit) return true;
  return !parsed.commandsOnly
    && !parsed.createMode
    && !parsed.typedPillar
    && !parsed.effectiveScope
    && isTaskRefQuery(parsed.q);
}

/**
 * True when an unscoped `Ctrl+K` query is eligible for Spotlight-style top-level
 * App launcher promotion at index 0.
 */
export function canPromoteAppEntries(parsed: ParsedSearchQuery): boolean {
  if (parsed.commandsOnly || parsed.createMode) return false;
  if (parsed.typedPillar || parsed.effectiveScope) return false;
  if (parsed.operators.length > 0) return false;
  const q = parsed.q.trim();
  if (q.length < 2) return false;
  if (q.includes(':')) return false;
  if (TASK_REF_PREFIX_RE.test(q)) return false;
  return true;
}

/**
 * Returns top-level App destinations whose declared `appPrefixes` start with
 * the typed query (strictly query-is-prefix-of-app-name, never the reverse).
 */
export function matchPromotedAppEntries<T extends Pick<SearchEntry, 'appPrefixes'>>(
  parsed: ParsedSearchQuery,
  entries: readonly T[],
): T[] {
  if (!canPromoteAppEntries(parsed)) return [];
  const needle = parsed.q.trim().toLowerCase();
  return entries.filter((entry) =>
    Boolean(entry.appPrefixes?.some((prefix) => prefix.startsWith(needle))),
  );
}
