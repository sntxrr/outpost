import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { PREFERENCES_QUERY_KEY } from '../calendar-primitives/calendars';
import {
  getDeviceTimeZone,
  instantToWallClock,
  resolveTimeZone,
} from '../calendar-primitives/timezone';
import type { ServerPreferences } from '../calendar-primitives/types';
import { isValidCivilDate } from '../calendar-primitives/wall-clock';
import { useOptionalCoreRuntime } from '../core';

export type ShellBadgeMode = 'dot' | 'count' | 'off';

export type ShellBadgeTarget = 'mail' | 'tasks' | 'workbench';

export type ShellBadgeDisplay =
  | { readonly kind: 'none' }
  | { readonly kind: 'dot' }
  | { readonly kind: 'count'; readonly count: number; readonly label: string };

export interface ShellBadgeSnapshot {
  readonly mode: ShellBadgeMode;
  readonly mailUnread: number;
  readonly tasksDue: number;
}

export const EMPTY_SHELL_BADGES: ShellBadgeSnapshot = {
  mode: 'dot',
  mailUnread: 0,
  tasksDue: 0,
};

/**
 * Shared TanStack Query keys for live shell badges, intentionally rooted under
 * `['mail', ...]`, `['tasks', ...]`, and `['me', 'preferences']` so
 * `mobile/src/sync/invalidation.ts` (`invalidateQueriesForChanges` and
 * `invalidateQueriesForOperationalEvent`) refreshes them automatically on SSE
 * (`mail.counts_updated`, `item.changed`) and delta catch-up sync, and shares
 * cache entries directly with Email, Tasks, and Settings screens.
 */
export const SHELL_BADGE_QUERY_KEYS = {
  preferences: PREFERENCES_QUERY_KEY,
  mailRoot: ['mail'] as const,
  mailAccounts: ['mail', 'accounts'] as const,
  mailFolders: ['mail', 'folders'] as const,
  tasksRoot: ['tasks'] as const,
  taskCounts: (timezone: string) => ['tasks', 'counts', timezone] as const,
} as const;

export interface BadgeModePreferencesLike {
  readonly badge_mode?: string | null;
  readonly mail_badge_mode?: string | null;
  readonly tasks_badge_mode?: string | null;
  readonly calendar_timezone?: string | null;
}

export interface BadgeMailAccountLike {
  readonly id: string;
  readonly include_in_all_inboxes: boolean;
}

export interface BadgeMailFolderLike {
  readonly account_id: string;
  readonly role?: string | null;
  readonly unread_count: number;
}

export type BadgeTaskCountsLike = Partial<components['schemas']['CountsResource']>;

export interface BadgeTaskLike {
  readonly due_date?: string | null;
  readonly completed_at?: string | null;
  readonly return_date?: string | null;
  readonly archived_at?: string | null;
  readonly deleted_at?: string | null;
  readonly subtasks?: readonly BadgeTaskLike[] | null;
}

function isShellBadgeMode(value: unknown): value is ShellBadgeMode {
  return value === 'dot' || value === 'count' || value === 'off';
}

function clampNonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Resolves the synced Workspace `badge_mode` (`dot`, `count`, or `off`),
 * honoring legacy `mail_badge_mode` / `tasks_badge_mode` aliases and
 * falling back to the server default (`dot`).
 */
export function resolveShellBadgeMode(
  prefs: BadgeModePreferencesLike | null | undefined,
): ShellBadgeMode {
  if (!prefs) {
    return 'dot';
  }
  if (isShellBadgeMode(prefs.badge_mode)) {
    return prefs.badge_mode;
  }
  if (isShellBadgeMode(prefs.mail_badge_mode)) {
    return prefs.mail_badge_mode;
  }
  if (isShellBadgeMode(prefs.tasks_badge_mode)) {
    return prefs.tasks_badge_mode;
  }
  return 'dot';
}

/**
 * Sums unread counts across Inbox folders matching web's `allInboxesUnread`:
 * when `accounts` is provided, only accounts with `include_in_all_inboxes: true`
 * contribute; when `accounts` is omitted, all Inbox folders contribute.
 */
export function computeMailInboxUnreadCount(
  folders: readonly BadgeMailFolderLike[] | null | undefined,
  accounts?: readonly BadgeMailAccountLike[] | null,
): number {
  if (!folders || folders.length === 0) {
    return 0;
  }
  let includedAccountIds: Set<string> | null = null;
  if (accounts !== undefined && accounts !== null) {
    includedAccountIds = new Set(
      accounts.filter((account) => account.include_in_all_inboxes).map((account) => account.id),
    );
    if (includedAccountIds.size === 0) {
      return 0;
    }
  }

  let total = 0;
  for (const folder of folders) {
    if (folder.role?.trim().toLowerCase() !== 'inbox') {
      continue;
    }
    if (includedAccountIds !== null && !includedAccountIds.has(folder.account_id)) {
      continue;
    }
    total += clampNonNegativeInt(folder.unread_count);
  }
  return total;
}

/**
 * Reads the open due+overdue Task + Subtask count from `/api/v1/tasks/counts`
 * (`today_count`, falling back to `due_today_count + overdue_count`).
 */
export function computeTasksDueCountFromCounts(
  counts: BadgeTaskCountsLike | null | undefined,
): number {
  if (!counts) {
    return 0;
  }
  if (typeof counts.today_count === 'number' && Number.isFinite(counts.today_count)) {
    return clampNonNegativeInt(counts.today_count);
  }
  return (
    clampNonNegativeInt(counts.due_today_count) + clampNonNegativeInt(counts.overdue_count)
  );
}

function isTaskOpenOnDay(task: BadgeTaskLike, todayKey: string): boolean {
  if (task.archived_at || task.deleted_at) {
    return false;
  }
  if (!task.completed_at) {
    return true;
  }
  return Boolean(
    task.return_date && isValidCivilDate(task.return_date) && task.return_date <= todayKey,
  );
}

/**
 * Pure local calculation of open Tasks and Subtasks due on or before `todayKey`
 * (`YYYY-MM-DD`). Mirrors `/api/v1/tasks/counts` `today_count` when evaluating
 * cached task lists across local midnight rollover.
 */
export function computeTasksDueCountFromList(
  tasks: readonly BadgeTaskLike[] | null | undefined,
  todayKey: string,
): number {
  if (!tasks || tasks.length === 0 || !isValidCivilDate(todayKey)) {
    return 0;
  }
  let total = 0;
  const countNode = (task: BadgeTaskLike) => {
    if (task.archived_at || task.deleted_at) {
      return;
    }
    if (
      isTaskOpenOnDay(task, todayKey) &&
      task.due_date &&
      isValidCivilDate(task.due_date) &&
      task.due_date <= todayKey
    ) {
      total += 1;
    }
    if (task.subtasks && task.subtasks.length > 0) {
      for (const subtask of task.subtasks) {
        countNode(subtask);
      }
    }
  };
  for (const task of tasks) {
    countNode(task);
  }
  return total;
}

/**
 * Formats a badge count according to Workspace `badge_mode`, capping numeric
 * counts at `99+` to match web's Navigation Rail and Workbench toggle badges.
 */
export function formatShellBadge(count: number, mode: ShellBadgeMode): ShellBadgeDisplay {
  const normalized = clampNonNegativeInt(count);
  if (mode === 'off' || normalized <= 0) {
    return { kind: 'none' };
  }
  if (mode === 'dot') {
    return { kind: 'dot' };
  }
  return {
    kind: 'count',
    count: normalized,
    label: normalized > 99 ? '99+' : String(normalized),
  };
}

/**
 * Produces accessible labels for Mail, Tasks, and Workbench chrome buttons
 * matching web's rail and Workbench toggle wording. Returns `baseLabel`
 * unchanged when count is 0 or `badge_mode === 'off'`.
 */
export function formatShellBadgeAccessibilityLabel(
  baseLabel: string,
  target: ShellBadgeTarget,
  count: number,
  mode: ShellBadgeMode,
): string {
  const normalized = clampNonNegativeInt(count);
  if (mode === 'off' || normalized <= 0) {
    return baseLabel;
  }
  if (target === 'mail') {
    return mode === 'count' ? `${baseLabel}, ${normalized} unread` : `${baseLabel}, unread mail`;
  }
  if (target === 'workbench') {
    if (mode === 'count') {
      return `${baseLabel}, ${normalized} ${normalized === 1 ? 'task' : 'tasks'} due today`;
    }
    return `${baseLabel}, tasks due today`;
  }
  return mode === 'count'
    ? `${baseLabel}, ${normalized} due today`
    : `${baseLabel}, tasks due today`;
}

/**
 * Returns today's civil date (`YYYY-MM-DD`) in `timeZone` (defaulting to the
 * device's local IANA timezone).
 */
export function todayDateKeyForBadges(
  now: Date = new Date(),
  timeZone?: string | null,
): string {
  const zone = resolveTimeZone(timeZone ?? getDeviceTimeZone());
  const wall = instantToWallClock(now.getTime(), zone);
  const day = wall.slice(0, 10);
  if (isValidCivilDate(day)) {
    return day;
  }
  return Number.isNaN(now.getTime()) ? '1970-01-01' : now.toISOString().slice(0, 10);
}

function wallClockParts(
  ms: number,
  timeZone: string,
): { readonly date: string; readonly hour: number; readonly minute: number; readonly second: number } | null {
  const wall = instantToWallClock(ms, timeZone);
  const date = wall.slice(0, 10);
  if (!isValidCivilDate(date)) {
    return null;
  }
  const hour = Number(wall.slice(11, 13));
  const minute = Number(wall.slice(14, 16));
  const second = Number(wall.slice(17, 19));
  if (Number.isNaN(hour) || Number.isNaN(minute) || Number.isNaN(second)) {
    return null;
  }
  return { date, hour, minute, second };
}

/**
 * Milliseconds until `00:00:01` on the next calendar day in `timeZone`
 * (defaulting to the device's local IANA timezone), minimum 1,000 ms.
 * Handles DST spring-forward and fall-back transitions cleanly.
 */
export function msUntilNextLocalMidnight(
  now: Date = new Date(),
  timeZone?: string | null,
): number {
  const zone = resolveTimeZone(timeZone ?? getDeviceTimeZone());
  const cur = wallClockParts(now.getTime(), zone);
  if (!cur) {
    return 60_000;
  }
  const today = cur.date;
  let target =
    now.getTime() + ((24 - cur.hour) * 3600 - cur.minute * 60 - cur.second + 1) * 1000;

  for (let i = 0; i < 3; i += 1) {
    const cand = wallClockParts(target, zone);
    if (!cand) {
      break;
    }
    if (cand.date <= today) {
      target += ((24 - cand.hour) * 3600 - cand.minute * 60 - cand.second + 1) * 1000;
    } else {
      const secsIntoDay = cand.hour * 3600 + cand.minute * 60 + cand.second;
      if (secsIntoDay > 5) {
        const earlier = target - (secsIntoDay - 1) * 1000;
        const earlierParts = wallClockParts(earlier, zone);
        if (earlierParts && earlierParts.date > today) {
          target = earlier;
        } else {
          // Midnight itself was skipped by DST (e.g. 00:00 -> 01:00); keep first instant of new day.
          break;
        }
      } else {
        break;
      }
    }
  }
  return Math.max(1000, target - now.getTime());
}

/**
 * Shared inert QueryClient used only when `useShellBadgeCounts` is called
 * outside a `QueryClientProvider` (e.g., standalone shell layout tests).
 * All queries stay disabled so zero timers or fetches are ever created.
 */
const INERT_QUERY_CLIENT = new QueryClient({
  defaultOptions: {
    queries: {
      enabled: false,
      retry: false,
      gcTime: 0,
    },
  },
});

export interface UseShellBadgeCountsOptions {
  /** Optional API client override (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Disable live badge fetching (e.g., when an explicit override snapshot is supplied). */
  readonly enabled?: boolean;
  /** Optional deterministic clock override for unit tests. */
  readonly now?: () => Date;
  /** Optional explicit IANA timezone override (defaults to `prefs.calendar_timezone` / local device zone). */
  readonly timeZone?: string;
}

export interface UseShellBadgeCountsResult extends ShellBadgeSnapshot {
  readonly today: string;
  readonly timeZone: string;
}

/**
 * Subscribes to live Workspace `badge_mode`, unread Inbox Mail count, and
 * due/overdue Tasks count (driving both the Tasks tab badge and tablet
 * Workbench toggle badge). Automatically refreshes on SSE / delta sync
 * invalidations and recalculates at local midnight (and on `AppState` `'active'`).
 */
export function useShellBadgeCounts(
  options: UseShellBadgeCountsOptions = {},
): UseShellBadgeCountsResult {
  const existingQueryClient = useContext(QueryClientContext);
  const coreRuntime = useOptionalCoreRuntime();
  const hasQueryClient = existingQueryClient !== null;
  const queryClient = existingQueryClient ?? INERT_QUERY_CLIENT;

  const apiClient = options.apiClient !== undefined ? options.apiClient : (coreRuntime?.apiClient ?? null);
  const isSignedIn = !coreRuntime || coreRuntime.authSession.state.status === 'signed_in';
  const canUseBadges = hasQueryClient && options.enabled !== false && isSignedIn;
  const canFetch = canUseBadges && Boolean(apiClient);

  const nowFn = options.now;
  const nowRef = useRef<() => Date>(() => (nowFn ? nowFn() : new Date()));
  useLayoutEffect(() => {
    nowRef.current = nowFn ?? (() => new Date());
  }, [nowFn]);

  const prefsQuery = useQuery<ServerPreferences | null>(
    {
      queryKey: SHELL_BADGE_QUERY_KEYS.preferences,
      enabled: canFetch,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!apiClient) {
          return null;
        }
        const res = await apiClient.GET('/api/v1/me/preferences', { signal });
        if (!res.response.ok) {
          throw new Error(`Preferences request failed (${res.response.status})`);
        }
        return res.data ?? null;
      },
    },
    queryClient,
  );

  const fallbackSettingsPrefs = hasQueryClient
    ? queryClient.getQueryData<BadgeModePreferencesLike>(['settings', 'preferences'])
    : undefined;
  const resolvedPrefs: BadgeModePreferencesLike | null | undefined =
    prefsQuery.data ?? fallbackSettingsPrefs;

  const modeReady = !canFetch || resolvedPrefs !== undefined || prefsQuery.isError;
  const mode: ShellBadgeMode = resolvedPrefs
    ? resolveShellBadgeMode(resolvedPrefs)
    : 'dot';
  const badgesActive = modeReady && mode !== 'off';
  const shouldFetchCounts = canFetch && badgesActive;

  const timeZone = useMemo(
    () => resolveTimeZone(options.timeZone ?? resolvedPrefs?.calendar_timezone ?? getDeviceTimeZone()),
    [options.timeZone, resolvedPrefs?.calendar_timezone],
  );

  const [today, setToday] = useState<string>(() =>
    todayDateKeyForBadges(nowFn ? nowFn() : new Date(), timeZone),
  );
  const todayRef = useRef(today);

  useEffect(() => {
    const currentDay = todayDateKeyForBadges(nowRef.current(), timeZone);
    if (currentDay !== todayRef.current) {
      todayRef.current = currentDay;
      setToday(currentDay);
    }
  }, [timeZone]);

  const accountsQuery = useQuery<readonly BadgeMailAccountLike[]>(
    {
      queryKey: SHELL_BADGE_QUERY_KEYS.mailAccounts,
      enabled: shouldFetchCounts,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!apiClient) {
          return [];
        }
        const res = await apiClient.GET('/api/v1/mail/accounts', { signal });
        if (!res.response.ok) {
          throw new Error(`Mail accounts request failed (${res.response.status})`);
        }
        return res.data?.items ?? [];
      },
    },
    queryClient,
  );

  const foldersQuery = useQuery<readonly BadgeMailFolderLike[]>(
    {
      queryKey: SHELL_BADGE_QUERY_KEYS.mailFolders,
      enabled: shouldFetchCounts,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!apiClient) {
          return [];
        }
        const res = await apiClient.GET('/api/v1/mail/folders', { signal });
        if (!res.response.ok) {
          throw new Error(`Mail folders request failed (${res.response.status})`);
        }
        return res.data?.items ?? [];
      },
    },
    queryClient,
  );

  const taskCountsQuery = useQuery<BadgeTaskCountsLike | null>(
    {
      queryKey: SHELL_BADGE_QUERY_KEYS.taskCounts(timeZone),
      enabled: shouldFetchCounts,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!apiClient) {
          return null;
        }
        const res = await apiClient.GET('/api/v1/tasks/counts', {
          signal,
          params: { query: { timezone: timeZone } },
        });
        if (!res.response.ok) {
          throw new Error(`Task counts request failed (${res.response.status})`);
        }
        return res.data ?? null;
      },
    },
    queryClient,
  );

  // Schedule local midnight rollover (and AppState 'active' foreground check)
  // whenever live badges are active inside a signed-in QueryClientProvider.
  useEffect(() => {
    if (!canUseBadges || !badgesActive) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const syncToday = () => {
      const nextToday = todayDateKeyForBadges(nowRef.current(), timeZone);
      if (nextToday !== todayRef.current) {
        todayRef.current = nextToday;
        setToday(nextToday);
        void queryClient.invalidateQueries({ queryKey: SHELL_BADGE_QUERY_KEYS.tasksRoot });
        return true;
      }
      return false;
    };

    const schedule = () => {
      clearTimer();
      const delay = msUntilNextLocalMidnight(nowRef.current(), timeZone);
      timer = setTimeout(() => {
        syncToday();
        schedule();
      }, delay);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
    };

    syncToday();
    schedule();

    const handleForeground = () => {
      if (syncToday()) {
        schedule();
      }
    };

    const unsubForeground = coreRuntime?.foregroundLifecycle.subscribe((state) => {
      if (state === 'foreground') {
        handleForeground();
      }
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        handleForeground();
      }
    });

    return () => {
      clearTimer();
      unsubForeground?.();
      appStateSub.remove();
    };
  }, [
    badgesActive,
    canUseBadges,
    coreRuntime?.foregroundLifecycle,
    queryClient,
    timeZone,
  ]);

  const mailUnread = useMemo(() => {
    if (!canUseBadges || !badgesActive) {
      return 0;
    }
    const accountsForUnread =
      accountsQuery.data !== undefined
        ? accountsQuery.data
        : accountsQuery.fetchStatus === 'fetching'
          ? []
          : undefined;
    return computeMailInboxUnreadCount(foldersQuery.data, accountsForUnread);
  }, [
    accountsQuery.data,
    accountsQuery.fetchStatus,
    badgesActive,
    canUseBadges,
    foldersQuery.data,
  ]);

  const tasksDue = useMemo(() => {
    if (!canUseBadges || !badgesActive) {
      return 0;
    }
    return computeTasksDueCountFromCounts(taskCountsQuery.data);
  }, [badgesActive, canUseBadges, taskCountsQuery.data]);

  return useMemo(
    () => ({
      mode,
      mailUnread,
      tasksDue,
      today,
      timeZone,
    }),
    [mailUnread, mode, tasksDue, timeZone, today],
  );
}
