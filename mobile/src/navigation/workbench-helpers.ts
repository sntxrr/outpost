import type { components, OutpostApiClient } from '@outpost/api-client';
import {
  normalizeTag,
  parseQuickAddInput,
  type QuickAddKnownContact,
  type QuickAddParserExtension,
} from '@outpost/tasks-quick-add';
import type { QueryClient } from '@tanstack/react-query';

import { PREFERENCES_QUERY_KEY } from '../calendar-primitives/calendars';
import type { CalendarWeekStart, ServerPreferences } from '../calendar-primitives/types';
import {
  addCivilDays,
  isValidCivilDate,
  weekdayOfCivilDate,
} from '../calendar-primitives/wall-clock';
import type { TaskLinkInputPayload, TaskLinkKind } from '../queue';
import { matchSingleTokenContact } from '../screens/tasks/cross-app-helpers';
import type { TaskResource } from '../screens/tasks/types';

export type WorkbenchTaskResource = TaskResource;
export type WorkbenchStageResource = components['schemas']['ColumnResource'];

/** Minimum tablet window width (pt) where Workbench stays open across navigating taps. */
export const WORKBENCH_STAY_OPEN_MIN_WIDTH = 1024;
export const MAX_WORKBENCH_TASK_TAGS = 20;

const WORKBENCH_DRAG_DEFAULT_ROW_HEIGHT = 56;
const WORKBENCH_DRAG_DEFAULT_HEADER_HEIGHT = 36;
const WORKBENCH_DRAG_DEFAULT_FOOTER_HEIGHT = 34;

export type WorkbenchTaskScope = ServerPreferences['workbench_task_scope'];

export interface WorkbenchTaskFilterState {
  readonly scope: WorkbenchTaskScope;
  readonly columns: readonly string[];
  readonly tags: readonly string[];
}

export interface WorkbenchTaskFilterPatch {
  readonly workbench_task_scope?: WorkbenchTaskScope;
  readonly workbench_task_columns?: string[];
  readonly workbench_task_tags?: string[];
}

export type WorkbenchFilterSaveResult =
  | {
      readonly status: 'ok';
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export interface MiniCalendarDayCell {
  readonly date: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly inCurrentMonth: boolean;
  readonly isToday: boolean;
}

export interface MiniCalendarWeekRow {
  readonly weekNumber: number;
  readonly days: readonly MiniCalendarDayCell[];
}

export interface MiniCalendarMonthGrid {
  readonly monthPrefix: string;
  readonly monthLabel: string;
  readonly weekdayHeaders: readonly string[];
  readonly weeks: readonly MiniCalendarWeekRow[];
}

export interface WorkbenchSection {
  readonly key: string;
  readonly title: string;
  readonly stage?: WorkbenchStageResource;
  readonly tone?: 'overdue';
  readonly totalCount: number;
  readonly collapsed: boolean;
  readonly showInlineAdd?: boolean;
  readonly data: readonly WorkbenchTaskResource[];
}

export interface WorkbenchDragTarget {
  readonly targetStage: WorkbenchStageResource;
  readonly targetTask: WorkbenchTaskResource | null;
  readonly edge: 'before' | 'after';
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const SUNDAY_WEEKDAY_HEADERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;
const MONDAY_WEEKDAY_HEADERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as const;

/**
 * Tablet Workbench responsive auto-close rule:
 * - `768–1023pt`: auto-closes after a navigating tap.
 * - `>= 1024pt`: stays open while using the `App` underneath.
 */
export function shouldAutoCloseWorkbenchOnNavigate(windowWidth: number): boolean {
  return windowWidth < WORKBENCH_STAY_OPEN_MIN_WIDTH;
}

/* -------------------------------------------------------------------------- */
/* Pin-to-Dock, tabs and open/close state (tablet shell)                       */
/* -------------------------------------------------------------------------- */

/** Minimum tablet window width (pt) where `Workbench` can be pinned beside the App. */
export const WORKBENCH_DOCK_MIN_WIDTH = 1024;
/** Width of the `Workbench` drawer, floating or docked. */
export const WORKBENCH_DRAWER_WIDTH = 320;
/** `cache.db` key holding this device's Pin-to-Dock choice. */
export const WORKBENCH_DOCK_PREFS_KEY = 'shell:workbench-dock';

export type WorkbenchTab = 'tasks' | 'scratchpad';

export function canDockWorkbench(input: {
  readonly windowWidth: number;
  readonly canShowWorkbench: boolean;
}): boolean {
  return input.canShowWorkbench && input.windowWidth >= WORKBENCH_DOCK_MIN_WIDTH;
}

/** Inside the Tasks App the Tasks tab would repeat the page, so Scratchpad shows instead. */
export function effectiveWorkbenchTab(tab: WorkbenchTab, activeRoute: string): WorkbenchTab {
  return activeRoute === 'tasks' ? 'scratchpad' : tab;
}

/** What this device remembers between launches. */
export interface WorkbenchDockPrefs {
  readonly pinned: boolean;
  /** Workbench was open while pinned, so it comes back docked on the next launch. */
  readonly dockOpen: boolean;
}

export function parseWorkbenchDockPrefs(value: unknown): WorkbenchDockPrefs {
  if (!value || typeof value !== 'object') {
    return { pinned: false, dockOpen: false };
  }
  const record = value as Record<string, unknown>;
  const pinned = record.pinned === true;
  return { pinned, dockOpen: pinned && record.dockOpen === true };
}

export interface WorkbenchShellState extends WorkbenchDockPrefs {
  /** Opened as a floating drawer (unpinned, or pinned but too narrow to dock). */
  readonly floatingRequested: boolean;
  /** Chosen tab, kept while the drawer is hidden by a narrower window. */
  readonly tab: WorkbenchTab;
  /** Bumped when something asks for the Scratchpad editor to take focus. */
  readonly focusScratchpadRequest: number;
}

export const INITIAL_WORKBENCH_SHELL_STATE: WorkbenchShellState = {
  pinned: false,
  dockOpen: false,
  floatingRequested: false,
  tab: 'tasks',
  focusScratchpadRequest: 0,
};

export interface WorkbenchShellContext {
  readonly canDock: boolean;
  readonly canShowWorkbench: boolean;
}

export type WorkbenchShellAction =
  | { readonly type: 'toggle' }
  | { readonly type: 'open'; readonly tab?: WorkbenchTab }
  | { readonly type: 'close' }
  | { readonly type: 'toggle-pin' }
  | { readonly type: 'navigate-auto-close' }
  | { readonly type: 'set-tab'; readonly tab: WorkbenchTab }
  | { readonly type: 'hydrate'; readonly prefs: WorkbenchDockPrefs }
  /** The window just widened to 1024pt or more, so a pinned Workbench can dock again. */
  | { readonly type: 'dock-available' };

/**
 * Whether `Workbench` shows, and how:
 * - Docked: pinned, open, and the window is at least 1024pt wide.
 * - Floating: opened while unpinned (or while pinned but too narrow to dock).
 * A docked `Workbench` hides when the window narrows and docks again when it widens.
 */
export function resolveWorkbenchVisibility(
  state: WorkbenchShellState,
  ctx: WorkbenchShellContext,
): { readonly open: boolean; readonly docked: boolean } {
  const docked = ctx.canDock && state.pinned && state.dockOpen;
  const floating = !docked && ctx.canShowWorkbench && state.floatingRequested;
  return { open: docked || floating, docked };
}

export function workbenchDockPrefsOf(state: WorkbenchDockPrefs): WorkbenchDockPrefs {
  return { pinned: state.pinned, dockOpen: state.dockOpen };
}

function openWorkbenchState(
  state: WorkbenchShellState,
  ctx: WorkbenchShellContext,
  tab?: WorkbenchTab,
): WorkbenchShellState {
  const next: WorkbenchShellState =
    state.pinned && ctx.canDock
      ? { ...state, dockOpen: true, floatingRequested: false }
      : { ...state, floatingRequested: true };
  if (!tab) {
    return next;
  }
  return {
    ...next,
    tab,
    focusScratchpadRequest:
      tab === 'scratchpad' ? state.focusScratchpadRequest + 1 : state.focusScratchpadRequest,
  };
}

export function reduceWorkbenchShellState(
  state: WorkbenchShellState,
  action: WorkbenchShellAction,
  ctx: WorkbenchShellContext,
): WorkbenchShellState {
  switch (action.type) {
    case 'toggle':
      return resolveWorkbenchVisibility(state, ctx).open
        ? { ...state, dockOpen: false, floatingRequested: false }
        : openWorkbenchState(state, ctx);
    case 'open':
      return openWorkbenchState(state, ctx, action.tab);
    case 'close':
      return { ...state, dockOpen: false, floatingRequested: false };
    case 'toggle-pin': {
      const { open, docked } = resolveWorkbenchVisibility(state, ctx);
      if (state.pinned) {
        return { ...state, pinned: false, dockOpen: false, floatingRequested: docked || state.floatingRequested };
      }
      return {
        ...state,
        pinned: true,
        dockOpen: open && ctx.canDock,
        floatingRequested: open && !ctx.canDock,
      };
    }
    case 'navigate-auto-close':
      return state.floatingRequested ? { ...state, floatingRequested: false } : state;
    case 'set-tab':
      return state.tab === action.tab ? state : { ...state, tab: action.tab };
    case 'dock-available':
      // A pinned Workbench that was floating because the window was too narrow becomes
      // docked, so it never floats while pinned and hides cleanly on the next narrowing.
      return state.pinned && state.floatingRequested
        ? { ...state, dockOpen: true, floatingRequested: false }
        : state;
    case 'hydrate':
      return { ...state, pinned: action.prefs.pinned, dockOpen: action.prefs.pinned && action.prefs.dockOpen };
    default:
      return state;
  }
}

/** Computes canonical ISO-8601 week number (1..53) for a civil date (`YYYY-MM-DD`). */
export function getIsoWeekNumber(civilDate: string): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(civilDate);
  if (!parts) {
    return 1;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]) - 1;
  const day = Number(parts[3]);
  const utc = new Date(Date.UTC(year, month, day));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

/** Builds a Mini Calendar month grid with ISO week numbers, honoring `weekStart`. */
export function buildMiniCalendarMonthGrid({
  monthDate,
  today,
  weekStart = 'sunday',
}: {
  readonly monthDate: string;
  readonly today: string;
  readonly weekStart?: CalendarWeekStart;
}): MiniCalendarMonthGrid {
  const safeMonthDate = isValidCivilDate(monthDate)
    ? monthDate
    : isValidCivilDate(today)
      ? today
      : '2026-01-01';
  const year = Number(safeMonthDate.slice(0, 4));
  const monthIdx = Number(safeMonthDate.slice(5, 7)) - 1;
  const firstOfMonth = `${safeMonthDate.slice(0, 7)}-01`;
  const firstWeekday = weekdayOfCivilDate(firstOfMonth); // 0 = Sunday .. 6 = Saturday
  const leadDays = weekStart === 'monday' ? (firstWeekday + 6) % 7 : firstWeekday;
  const gridStart = addCivilDays(firstOfMonth, -leadDays);
  const daysInMonth = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  const totalWeeks = Math.ceil((leadDays + daysInMonth) / 7);

  const weeks: MiniCalendarWeekRow[] = [];
  for (let w = 0; w < totalWeeks; w += 1) {
    const days: MiniCalendarDayCell[] = [];
    for (let d = 0; d < 7; d += 1) {
      const iso = addCivilDays(gridStart, w * 7 + d);
      const cellYear = Number(iso.slice(0, 4));
      const cellMonth = Number(iso.slice(5, 7)) - 1;
      const cellDay = Number(iso.slice(8, 10));
      days.push({
        date: iso,
        year: cellYear,
        month: cellMonth,
        day: cellDay,
        inCurrentMonth: cellYear === year && cellMonth === monthIdx,
        isToday: iso === today,
      });
    }
    // Index 3 is Wed (Sun-start) or Thu (Mon-start): always in this row's Mon–Sun ISO week.
    const anchor = days[3] ?? days[0]!;
    weeks.push({
      weekNumber: getIsoWeekNumber(anchor.date),
      days,
    });
  }

  return {
    monthPrefix: firstOfMonth.slice(0, 7),
    monthLabel: `${MONTH_NAMES[monthIdx] ?? 'January'} ${year}`,
    weekdayHeaders:
      weekStart === 'monday' ? MONDAY_WEEKDAY_HEADERS : SUNDAY_WEEKDAY_HEADERS,
    weeks,
  };
}

/** Active non-Done Stages in display order (Done is always excluded from Workbench). */
export function activeWorkbenchStages(
  stages: readonly WorkbenchStageResource[],
): WorkbenchStageResource[] {
  return stages.filter((stage) => stage.role !== 'done');
}

/**
 * Resolves effective selected non-Done Stage IDs for `columns` scope.
 * Empty stored list (or stale IDs matching no active Stage) shows all active non-Done Stages.
 */
export function resolveSelectedWorkbenchStageIds(
  storedColumnIds: readonly string[],
  activeStages: readonly WorkbenchStageResource[],
): string[] {
  if (activeStages.length === 0) {
    return [];
  }
  if (storedColumnIds.length === 0) {
    return activeStages.map((s) => s.id);
  }
  const storedSet = new Set(storedColumnIds);
  const matching = activeStages.filter((s) => storedSet.has(s.id)).map((s) => s.id);
  return matching.length > 0 ? matching : activeStages.map((s) => s.id);
}

/**
 * Toggles one active non-Done Stage in the multi-select Stage filter.
 * - Prevents unchecking the last remaining Stage (returns `null`).
 * - Selecting every active Stage normalizes back to `[]` ("all").
 */
export function toggleWorkbenchStageFilter(
  storedColumnIds: readonly string[],
  stageId: string,
  activeStages: readonly WorkbenchStageResource[],
): string[] | null {
  if (!activeStages.some((s) => s.id === stageId)) {
    return null;
  }
  const current = resolveSelectedWorkbenchStageIds(storedColumnIds, activeStages);
  const currentSet = new Set(current);
  if (currentSet.has(stageId)) {
    if (current.length <= 1) {
      return null;
    }
    return current.filter((id) => id !== stageId);
  }
  currentSet.add(stageId);
  const next = activeStages.filter((s) => currentSet.has(s.id)).map((s) => s.id);
  return next.length === activeStages.length ? [] : next;
}

/**
 * Toggles a `#tag` in the multi-select OR tag filter (normalized lowercase, max 20).
 * Returns `null` if empty/invalid or adding would exceed `maxTags`.
 */
export function toggleWorkbenchTagFilter(
  storedTags: readonly string[],
  rawTag: string,
  maxTags = MAX_WORKBENCH_TASK_TAGS,
): string[] | null {
  const normalized = normalizeTag(rawTag);
  if (!normalized) {
    return null;
  }
  const existing: string[] = [];
  for (const raw of storedTags) {
    const clean = normalizeTag(raw);
    if (clean && !existing.includes(clean)) {
      existing.push(clean);
    }
  }
  if (existing.includes(normalized)) {
    return existing.filter((t) => t !== normalized);
  }
  if (existing.length >= maxTags) {
    return null;
  }
  return [...existing, normalized];
}

export function hasActiveWorkbenchTaskFilter(
  state: WorkbenchTaskFilterState,
  activeStages: readonly WorkbenchStageResource[],
): boolean {
  if (state.scope !== 'columns') {
    return true;
  }
  if (state.tags.length > 0) {
    return true;
  }
  if (activeStages.length > 0 && state.columns.length > 0) {
    const resolved = resolveSelectedWorkbenchStageIds(state.columns, activeStages);
    if (resolved.length < activeStages.length) {
      return true;
    }
  }
  return false;
}

export function resolveWorkbenchFilterState(
  prefs:
    | Pick<
        ServerPreferences,
        'workbench_task_scope' | 'workbench_task_columns' | 'workbench_task_tags'
      >
    | undefined,
  pending: Readonly<WorkbenchTaskFilterPatch>,
): WorkbenchTaskFilterState {
  const scope: WorkbenchTaskScope =
    pending.workbench_task_scope ?? prefs?.workbench_task_scope ?? 'columns';
  const columns = pending.workbench_task_columns ?? prefs?.workbench_task_columns ?? [];
  const tags = pending.workbench_task_tags ?? prefs?.workbench_task_tags ?? [];
  return {
    scope,
    columns: [...columns],
    tags: [...tags],
  };
}

/**
 * True when `taskTags` satisfies the active Workbench `#tag` OR filter
 * (including hierarchical descendants like `#work/q4` matching `#work`).
 */
export function taskMatchesAnyWorkbenchTagFilter(
  taskTags: readonly string[] | null | undefined,
  activeFilterTags: readonly string[],
): boolean {
  if (activeFilterTags.length === 0) {
    return true;
  }
  if (!taskTags || taskTags.length === 0) {
    return false;
  }
  const normalizedFilters = activeFilterTags
    .map((t) => normalizeTag(t))
    .filter((t): t is string => Boolean(t));
  if (normalizedFilters.length === 0) {
    return true;
  }
  for (const raw of taskTags) {
    const tag = normalizeTag(raw);
    if (!tag) {
      continue;
    }
    if (normalizedFilters.some((f) => tag === f || tag.startsWith(`${f}/`))) {
      return true;
    }
  }
  return false;
}

function extractErrorDetail(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.detail === 'string' && rec.detail.trim()) {
      return rec.detail.trim();
    }
    if (typeof rec.title === 'string' && rec.title.trim()) {
      return rec.title.trim();
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim();
    }
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

/**
 * Persists Workbench task filter fields (`workbench_task_scope`,
 * `workbench_task_columns`, `workbench_task_tags`) via `PATCH /api/v1/me/preferences`
 * with `If-Match` and transparent `412` recovery (`GET` fresh preferences + single retry).
 */
export async function patchWorkbenchTaskFilterPreferences(input: {
  readonly apiClient: OutpostApiClient;
  readonly queryClient?: QueryClient | null;
  readonly patch: WorkbenchTaskFilterPatch;
  readonly ifMatch?: string | null;
}): Promise<WorkbenchFilterSaveResult> {
  const { apiClient, queryClient, patch } = input;
  const body: WorkbenchTaskFilterPatch = {
    ...(patch.workbench_task_scope !== undefined
      ? { workbench_task_scope: patch.workbench_task_scope }
      : {}),
    ...(patch.workbench_task_columns !== undefined
      ? { workbench_task_columns: [...patch.workbench_task_columns] }
      : {}),
    ...(patch.workbench_task_tags !== undefined
      ? { workbench_task_tags: [...patch.workbench_task_tags] }
      : {}),
  };

  const cachedPrefs = queryClient?.getQueryData<ServerPreferences>(PREFERENCES_QUERY_KEY);
  const initialIfMatch =
    (input.ifMatch !== undefined ? input.ifMatch : cachedPrefs?.etag)?.trim() || undefined;

  const sendPatch = (etag?: string) =>
    apiClient.PATCH('/api/v1/me/preferences', {
      ...(etag ? { params: { header: { 'If-Match': etag } } } : {}),
      body,
    });

  try {
    let result = await sendPatch(initialIfMatch);

    if (result.response.status === 412) {
      const freshResult = await apiClient.GET('/api/v1/me/preferences');
      if (!freshResult.response.ok || !freshResult.data) {
        return {
          status: 'error',
          statusCode: freshResult.response.status,
          message: extractErrorDetail(
            freshResult.error,
            'Could not refresh preferences after conflict.',
          ),
        };
      }
      const freshEtag =
        freshResult.data.etag?.trim() ||
        freshResult.response.headers.get('ETag')?.trim() ||
        undefined;
      queryClient?.setQueryData(PREFERENCES_QUERY_KEY, freshResult.data);

      result = await sendPatch(freshEtag);
      if (result.response.status === 412) {
        void queryClient?.invalidateQueries({ queryKey: PREFERENCES_QUERY_KEY });
        return {
          status: 'conflict',
          latest: freshResult.data,
          etag: freshEtag ?? null,
          message: 'Task filters changed in another session. Try again.',
        };
      }
    }

    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractErrorDetail(
          result.error,
          `Could not save task filters (${result.response.status}).`,
        ),
      };
    }

    const etag =
      result.data.etag?.trim() || result.response.headers.get('ETag')?.trim() || null;
    queryClient?.setQueryData(PREFERENCES_QUERY_KEY, result.data);
    return {
      status: 'ok',
      preferences: result.data,
      etag,
    };
  } catch (err) {
    return {
      status: 'error',
      message: extractErrorDetail(err, 'Could not reach Instance to save task filters.'),
    };
  }
}

/**
 * Pure hit-test resolver for Workbench long-press drag between non-Done `Stage`s,
 * accounting for measured section headers, section footers (`+ Add task` / inline form),
 * variable row heights, and Inset & Cards inter-row `rowGap` spacing.
 */
export function resolveWorkbenchDragTarget(input: {
  readonly sourceTask: WorkbenchTaskResource;
  readonly sections: readonly WorkbenchSection[];
  readonly rowHeights: ReadonlyMap<string, number>;
  readonly headerHeights: ReadonlyMap<string, number>;
  readonly footerHeights?: ReadonlyMap<string, number>;
  readonly rowGap?: number;
  readonly translationY: number;
}): WorkbenchDragTarget | null {
  const {
    sourceTask,
    sections,
    rowHeights,
    headerHeights,
    footerHeights,
    rowGap = 0,
    translationY,
  } = input;

  type TimelineEntry =
    | {
        readonly kind: 'header';
        readonly stage: WorkbenchStageResource;
        readonly firstTask: WorkbenchTaskResource | null;
        readonly top: number;
        readonly bottom: number;
      }
    | {
        readonly kind: 'row';
        readonly task: WorkbenchTaskResource;
        readonly stage: WorkbenchStageResource;
        readonly top: number;
        readonly mid: number;
        readonly bottom: number;
      }
    | {
        readonly kind: 'footer';
        readonly stage: WorkbenchStageResource;
        readonly lastTask: WorkbenchTaskResource | null;
        readonly top: number;
        readonly bottom: number;
      };

  const entries: TimelineEntry[] = [];
  let cursorY = 0;
  let sourceMidY: number | null = null;

  for (const sec of sections) {
    if (!sec.stage) {
      continue;
    }
    const headerH = headerHeights.get(sec.key) ?? WORKBENCH_DRAG_DEFAULT_HEADER_HEIGHT;
    entries.push({
      kind: 'header',
      stage: sec.stage,
      firstTask: sec.data[0] ?? null,
      top: cursorY,
      bottom: cursorY + headerH,
    });
    cursorY += headerH;

    for (let i = 0; i < sec.data.length; i += 1) {
      const task = sec.data[i]!;
      const rowH = rowHeights.get(task.id) ?? WORKBENCH_DRAG_DEFAULT_ROW_HEIGHT;
      const gap = i < sec.data.length - 1 ? rowGap : 0;
      const top = cursorY;
      const mid = top + rowH / 2;
      const bottom = top + rowH + gap;
      if (task.id === sourceTask.id) {
        sourceMidY = mid;
      }
      entries.push({
        kind: 'row',
        task,
        stage: sec.stage,
        top,
        mid,
        bottom,
      });
      cursorY = bottom;
    }

    if (sec.showInlineAdd) {
      const footerH = footerHeights?.get(sec.key) ?? WORKBENCH_DRAG_DEFAULT_FOOTER_HEIGHT;
      if (footerH > 0) {
        entries.push({
          kind: 'footer',
          stage: sec.stage,
          lastTask: sec.data[sec.data.length - 1] ?? null,
          top: cursorY,
          bottom: cursorY + footerH,
        });
        cursorY += footerH;
      }
    }
  }

  if (sourceMidY === null || entries.length === 0) {
    return null;
  }

  const pointerY = Math.max(0, Math.min(cursorY - 1, sourceMidY + translationY));
  const hit =
    entries.find((e) => pointerY >= e.top && pointerY < e.bottom) ??
    entries[entries.length - 1];
  if (!hit) {
    return null;
  }

  if (hit.kind === 'header') {
    if (hit.stage.id === sourceTask.column_id) {
      if (!hit.firstTask || hit.firstTask.id === sourceTask.id) {
        return null;
      }
      return {
        targetStage: hit.stage,
        targetTask: hit.firstTask,
        edge: 'before',
      };
    }
    return {
      targetStage: hit.stage,
      targetTask: hit.firstTask,
      edge: 'before',
    };
  }

  if (hit.kind === 'footer') {
    if (hit.stage.id === sourceTask.column_id) {
      if (!hit.lastTask || hit.lastTask.id === sourceTask.id) {
        return null;
      }
      return {
        targetStage: hit.stage,
        targetTask: hit.lastTask,
        edge: 'after',
      };
    }
    return {
      targetStage: hit.stage,
      targetTask: hit.lastTask,
      edge: hit.lastTask ? 'after' : 'before',
    };
  }

  if (hit.task.id === sourceTask.id) {
    return null;
  }
  const edge: 'before' | 'after' = pointerY < hit.mid ? 'before' : 'after';
  return {
    targetStage: hit.stage,
    targetTask: hit.task,
    edge,
  };
}

/**
 * Builds `@outpost/tasks-quick-add` parser extensions for Workbench inline `+ Add task`
 * matching `TasksQuickAddSheet` and web (`@contact` matched against known Contacts,
 * `[[T-12]]` / `[[Task title]]` matched against loaded Tasks; unmatched tokens stay
 * verbatim in the title).
 */
export function buildWorkbenchQuickAddExtensions(
  knownContacts: readonly QuickAddKnownContact[],
  knownTasks: readonly WorkbenchTaskResource[],
): QuickAddParserExtension {
  const linkLookup = new Map<
    string,
    { readonly kind: TaskLinkKind; readonly targetId: string; readonly label: string }
  >();
  for (const task of knownTasks) {
    if (task.deleted_at || task.archived_at) {
      continue;
    }
    const entry = {
      kind: 'task' as const,
      targetId: task.id,
      label: task.ref,
    };
    if (task.ref?.trim()) {
      linkLookup.set(task.ref.trim().toLowerCase(), entry);
      const numMatch = /^t-0*(\d+)$/i.exec(task.ref.trim());
      if (numMatch?.[1]) {
        linkLookup.set(`t-${numMatch[1]}`, entry);
      }
    }
    if (task.title?.trim()) {
      const titleKey = task.title.trim().toLowerCase();
      if (!linkLookup.has(titleKey)) {
        linkLookup.set(titleKey, {
          kind: 'task' as const,
          targetId: task.id,
          label: task.title.trim(),
        });
      }
    }
  }

  return {
    knownContacts,
    parseContact: (rawToken) => matchSingleTokenContact(rawToken, knownContacts),
    parseLink: (rawInner) => {
      const clean = rawInner.trim();
      if (!clean) {
        return null;
      }
      const found = linkLookup.get(clean.toLowerCase());
      if (!found) {
        return null;
      }
      return {
        label: found.label,
        linkTarget: clean,
        linkKind: found.kind,
        targetId: found.targetId,
      };
    },
  };
}

export interface WorkbenchInlineQuickAddPayload {
  readonly title: string;
  readonly tags: readonly string[];
  readonly links: readonly TaskLinkInputPayload[];
  readonly dueDate?: string;
  readonly dueTime?: string;
}

/**
 * Parses Workbench inline `+ Add task` input via `@outpost/tasks-quick-add`
 * with optional `@contact` and `[[link]]` extensions.
 * Never injects active `#tag` filters onto newly created tasks (matching web).
 */
export function parseWorkbenchInlineQuickAdd(input: {
  readonly rawText: string;
  readonly today: string;
  readonly extensions?: QuickAddParserExtension;
  readonly defaultDueDate?: string;
}): WorkbenchInlineQuickAddPayload | null {
  const trimmed = input.rawText.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = parseQuickAddInput(trimmed, {
    today: input.today,
    extensions: input.extensions,
  });
  if (parsed.tokenOnly || !parsed.title.trim()) {
    return null;
  }

  const seenLinks = new Set<string>();
  const links: TaskLinkInputPayload[] = [];
  for (const chip of parsed.chips) {
    if (chip.kind === 'contact' && chip.contactId) {
      const key = `contact:${chip.contactId}`;
      if (!seenLinks.has(key)) {
        seenLinks.add(key);
        links.push({ kind: 'contact', target_id: chip.contactId });
      }
    } else if (chip.kind === 'link' && chip.targetId) {
      const kind: TaskLinkKind = chip.linkKind ?? 'task';
      const key = `${kind}:${chip.targetId}`;
      if (!seenLinks.has(key)) {
        seenLinks.add(key);
        links.push({ kind, target_id: chip.targetId });
      }
    }
  }

  return {
    title: parsed.title.trim(),
    tags: parsed.tags,
    links,
    dueDate: parsed.dueDate ?? input.defaultDueDate,
    dueTime: parsed.dueTime,
  };
}
