import {
  CalendarDays,
  ContactRound,
  FolderOpen,
  Mail,
  NotebookPen,
  Settings,
  SquareCheckBig,
  type LucideIcon,
} from 'lucide-react-native';

export type AppId = 'email' | 'calendar' | 'contacts' | 'tasks' | 'drive' | 'notes';
export type ShellRouteId = AppId | 'settings';

export interface ShellRouteDefinition<TId extends ShellRouteId = ShellRouteId> {
  readonly id: TId;
  readonly label: string;
  readonly href: `/(tabs)/${TId}`;
  readonly icon: LucideIcon;
  readonly description: string;
}

/**
 * Outpost's six Apps in canonical shell order, using the exact Lucide icons
 * defined in `web/src/shell/pillars.ts`.
 */
export const OUTPOST_APPS: readonly ShellRouteDefinition<AppId>[] = [
  {
    id: 'email',
    label: 'Email',
    href: '/(tabs)/email',
    icon: Mail,
    description: 'Inbox threads and reading canvas on synthetic data.',
  },
  {
    id: 'calendar',
    label: 'Calendar',
    href: '/(tabs)/calendar',
    icon: CalendarDays,
    description: 'Schedule and upcoming studio events.',
  },
  {
    id: 'contacts',
    label: 'Contacts',
    href: '/(tabs)/contacts',
    icon: ContactRound,
    description: 'People and organizations in your workspace.',
  },
  {
    id: 'tasks',
    label: 'Tasks',
    href: '/(tabs)/tasks',
    icon: SquareCheckBig,
    description: 'Lists everywhere and Kanban Board on tablets from 768pt.',
  },
  {
    id: 'drive',
    label: 'Drive',
    href: '/(tabs)/drive',
    icon: FolderOpen,
    description: 'Workspace files, spreads, and shared folders.',
  },
  {
    id: 'notes',
    label: 'Notes',
    href: '/(tabs)/notes',
    icon: NotebookPen,
    description: 'Markdown notes and keyboard-attached formatting bar.',
  },
] as const;

export const SETTINGS_ROUTE: ShellRouteDefinition<'settings'> = {
  id: 'settings',
  label: 'Settings',
  href: '/(tabs)/settings',
  icon: Settings,
  description: 'Appearance, palettes, Light/Dark mode, and tablet Surface styles.',
};

export const ALL_SHELL_ROUTES: readonly ShellRouteDefinition[] = [
  ...OUTPOST_APPS,
  SETTINGS_ROUTE,
];

export function resolveShellRouteFromPathname(pathname: string | null | undefined): ShellRouteId {
  if (!pathname) {
    return 'email';
  }
  const normalized = pathname.replace(/^\/\(tabs\)\/?/, '').replace(/^\/+/, '');
  const segment = normalized.split('/')[0];
  const matched = ALL_SHELL_ROUTES.find((route) => route.id === segment);
  return matched ? matched.id : 'email';
}

export function getShellRouteDefinition(routeId: ShellRouteId): ShellRouteDefinition {
  return ALL_SHELL_ROUTES.find((route) => route.id === routeId) ?? OUTPOST_APPS[0]!;
}

/**
 * Canonical Drive folder route params, shared so Notes "Show in Drive" (and any other
 * App) can open Drive without importing Drive's screens. Mirrors web's
 * `/drive?folder=<id>&select=<id>`:
 * - `folder`: the Drive folder to open; omitted for the top of Drive.
 * - `select`: an item inside that folder to scroll to and highlight.
 */
export interface DriveFolderRouteParams {
  readonly folderId?: string | null;
  readonly selectItemId?: string | null;
}

export interface DriveFolderHref {
  readonly pathname: '/(tabs)/drive';
  readonly params: { folder?: string; select?: string };
}

function cleanRouteId(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Builds an Expo Router href that opens Drive at `folderId`, highlighting `selectItemId`. */
export function buildDriveFolderHref(target: DriveFolderRouteParams = {}): DriveFolderHref {
  const folder = cleanRouteId(target.folderId);
  const select = cleanRouteId(target.selectItemId);
  return {
    pathname: '/(tabs)/drive',
    params: {
      ...(folder ? { folder } : {}),
      ...(select ? { select } : {}),
    },
  };
}

/** Reads Drive's route params (from `useLocalSearchParams`), ignoring blanks and repeats. */
export function parseDriveFolderParams(
  params: Readonly<Record<string, string | string[] | undefined>> | null | undefined,
): { readonly folderId: string | null; readonly selectItemId: string | null } {
  return {
    folderId: cleanRouteId(params?.folder) ?? null,
    selectItemId: cleanRouteId(params?.select) ?? null,
  };
}
