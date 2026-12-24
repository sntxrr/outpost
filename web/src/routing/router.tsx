import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Link,
  Outlet,
  redirect,
  useLocation,
  useRouter,
  type ErrorComponentProps,
  type RouteComponent,
} from '@tanstack/react-router';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { Suspense, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { accountLinkToken } from '../account/auth-links';
import { Standalone } from '../account/standalone';
import { adminRedirects } from '../admin/sections';
import { instanceQuery, profileQuery } from '../api/queries';
import { useAppearance } from '../appearance/use-appearance';
import { validateCalendarSearch } from '../calendar/dates';
import {
  clearPendingWebcalSubscription,
  extractRawWebcalParam,
  parseWebcal,
  queueWebcalSubscription,
  WEBCAL_HANDLER_PATH,
} from '../calendar/webcal';
import { showToast } from '../components/ui/toast';
import { validateContactSearch } from '../contacts/search-query';
import { validateDriveSearch } from '../drive/search-query';
import { bindDateTimePreferencesQueryClient } from '../lib/date-time';
import { bindOverlayRouter, type OverlayRouterBinding } from '../lib/overlay-history';
import { extractRawMailtoParam, MAILTO_HANDLER_PATH, parseMailto } from '../mail/mailto';
import { validateMailSearch, type MailPhoneScreen } from '../mail/search-query';
import { validateNoteSearch } from '../notes/search-query';
import { pillars } from '../shell/pillars';
import { validateTasksSearch } from '../tasks/search-params';
import {
  ChunkLoadError,
  clearChunkReloadGuard,
  isChunkLoadError,
  isChunkReloadInFlight,
  subscribeChunkReloadInFlight,
  tryChunkReload,
  wrapChunkLoadError,
} from './chunk-reload';
import { validateNext } from './next';

export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
bindDateTimePreferencesQueryClient(queryClient);

function lazyPage<T extends Record<string, unknown>, TKey extends keyof T>(
  importer: () => Promise<T>,
  exportName: TKey,
) {
  return lazyRouteComponent(
    () => importer().then((mod) => {
      if (!mod) {
        throw new ChunkLoadError('Reloading after stale chunk');
      }
      return mod;
    }).catch((error) => {
      throw wrapChunkLoadError(error);
    }),
    exportName,
  );
}

function withPreload(
  component: RouteComponent,
  ...preloadables: ReadonlyArray<{ preload?: () => Promise<void> | undefined }>
): RouteComponent {
  component.preload = () => {
    const pending = preloadables
      .map((target) => target.preload?.())
      .filter((promise): promise is Promise<void> => Boolean(promise));
    if (pending.length === 0) return undefined;
    return pending.length === 1 ? pending[0] : Promise.all(pending).then(() => undefined);
  };
  return component;
}

const LazyWorkspace = lazyPage(() => import('../shell/workspace'), 'Workspace');
const LazyMailPage = lazyPage(() => import('../mail/mail-page'), 'MailPage');
const LazyCalendarPage = lazyPage(() => import('../calendar/agenda'), 'CalendarPage');
const LazyContactsPage = lazyPage(() => import('../contacts/contacts-page'), 'ContactsPage');
const LazyTasksPage = lazyPage(() => import('../tasks/tasks-page'), 'TasksPage');
const LazyNotesPage = lazyPage(() => import('../notes/notes-page'), 'NotesPage');
const LazyDriveBrowser = lazyPage(() => import('../drive/browser'), 'DriveBrowser');

const LazySettingsLayout = lazyPage(() => import('../settings/layout'), 'SettingsLayout');
const LazyProfileAndAppearance = lazyPage(() => import('../settings/layout'), 'ProfileAndAppearance');
const LazyUserStorageSettings = lazyPage(() => import('../settings/storage'), 'UserStorageSettings');
const LazyMailSettings = lazyPage(() => import('../settings/mail'), 'MailSettings');
const LazyMailAccountDetails = lazyPage(() => import('../settings/mail-account-details'), 'MailAccountDetails');
const LazyNotificationSettings = lazyPage(() => import('../settings/notifications'), 'NotificationSettings');
const LazyDateTimeSettings = lazyPage(() => import('../settings/date-time'), 'DateTimeSettings');
const LazyNotesSettings = lazyPage(() => import('../settings/notes'), 'NotesSettings');
const LazyCalendarSettings = lazyPage(() => import('../settings/calendar'), 'CalendarSettings');
const LazyTasksSettings = lazyPage(() => import('../settings/tasks'), 'TasksSettings');
const LazySyncDAVSettings = lazyPage(() => import('../settings/sync-dav'), 'SyncDAVSettings');
const LazySyncConnectionDetails = lazyPage(() => import('../settings/sync-dav'), 'SyncConnectionDetails');
const LazySecurity = lazyPage(() => import('../settings/security'), 'Security');
const LazySecurityActivity = lazyPage(() => import('../settings/activity'), 'SecurityActivity');
const LazyConnectedApps = lazyPage(() => import('../settings/connected-apps'), 'ConnectedApps');
const LazyShortcutSettings = lazyPage(() => import('../settings/shortcuts'), 'ShortcutSettings');

const LazyAdminLayout = lazyPage(() => import('../admin/layout'), 'AdminLayout');
const LazyUsers = lazyPage(() => import('../admin/users'), 'Users');
const LazyGeneral = lazyPage(() => import('../admin/general'), 'General');
const LazySignInSettings = lazyPage(() => import('../admin/general'), 'SignInSettings');
const LazyAdminStorageUsage = lazyPage(() => import('../admin/storage-usage'), 'AdminStorageUsage');
const LazyStorageSettings = lazyPage(() => import('../admin/storage'), 'StorageSettings');
const LazyOIDC = lazyPage(() => import('../admin/oidc'), 'OIDC');
const LazyConnectedAccounts = lazyPage(() => import('../admin/connected-accounts'), 'ConnectedAccounts');
const LazyAdminSystem = lazyPage(() => import('../admin/system'), 'AdminSystem');
const LazyAdminJobs = lazyPage(() => import('../admin/jobs'), 'AdminJobs');
const LazyAdminLogs = lazyPage(() => import('../admin/logs'), 'AdminLogs');
const LazyAdminAudit = lazyPage(() => import('../admin/audit'), 'AdminAudit');
const LazyAdminBackups = lazyPage(() => import('../admin/backups'), 'AdminBackups');
const LazyAdminSMTP = lazyPage(() => import('../admin/smtp'), 'AdminSMTP');
const LazyAdminAI = lazyPage(() => import('../admin/ai'), 'AdminAI');

const LazyLogin = lazyPage(() => import('../account/auth'), 'Login');
const LazySetup = lazyPage(() => import('../account/auth'), 'Setup');
const LazyForgotPassword = lazyPage(() => import('../account/auth'), 'ForgotPassword');
const LazyRegister = lazyPage(() => import('../account/auth'), 'Register');
const LazyReset = lazyPage(() => import('../account/auth'), 'Reset');

const LazyComposeWindow = lazyPage(() => import('../mail/compose/compose-window'), 'ComposeWindow');

const LazyPublicSharePage = lazyPage(() => import('../shares/public'), 'PublicSharePage');
const LazyPublicShareUnavailable = lazyPage(() => import('../shares/public'), 'PublicShareUnavailable');
const LazyOAuthConsent = lazyPage(() => import('../oauth/consent'), 'OAuthConsentPage');
const LazyUIKit = lazyPage(() => import('../components/ui/kit'), 'UIKit');

function OpeningPending() {
  return <Standalone title="Opening Outpost…" loading />;
}

function OpeningDraftPending() {
  return <Standalone title="Opening draft…" loading />;
}

function WorkspacePending() {
  return (
    <div className="work-surface pillar-surface" role="status" data-testid="workspace-pending">
      <p className="muted">Loading…</p>
    </div>
  );
}

function SettingsPending() {
  return <p role="status" className="muted">Loading settings…</p>;
}

const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Root,
  pendingComponent: OpeningPending,
  errorComponent: RouteError,
  notFoundComponent: () => <Standalone title="Page not found"><Link to="/mail">Back to the workspace</Link></Standalone>,
});

function Root() {
  useAppearance();
  return <Outlet />;
}

function RouteError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const chunkError = isChunkLoadError(error);
  const reloadInFlight = useSyncExternalStore(subscribeChunkReloadInFlight, isChunkReloadInFlight, () => false);

  useEffect(() => {
    if (!chunkError) return;
    if (!isChunkReloadInFlight()) {
      tryChunkReload();
    }
  }, [chunkError, error]);

  if (chunkError && reloadInFlight) {
    return <Standalone title="Opening Outpost…" loading />;
  }

  return (
    <Standalone title="Could not open this page">
      <button
        className="secondary-button"
        type="button"
        onClick={() => {
          clearChunkReloadGuard();
          if (chunkError) {
            window.location.reload();
            return;
          }
          reset();
          void router.invalidate();
        }}
      >
        Try again
      </button>
    </Standalone>
  );
}

async function requireUser({ context, location }: { context: { queryClient: QueryClient }; location: { href: string } }) {
  const user = await context.queryClient.ensureQueryData(profileQuery);
  if (user) return { user };
  const instance = await context.queryClient.ensureQueryData(instanceQuery);
  const next = validateNext(location.href);
  throw redirect({ to: instance.initialized ? '/login' : '/setup', search: { next }, replace: true });
}

const workspace = createRoute({
  getParentRoute: () => root,
  id: 'workspace',
  beforeLoad: requireUser,
  pendingComponent: OpeningPending,
  component: LazyWorkspace,
});

const home = createRoute({
  getParentRoute: () => workspace,
  path: '/',
  beforeLoad: () => { throw redirect({ to: '/mail', replace: true }); },
});

const mail = createRoute({
  getParentRoute: () => workspace,
  path: '/mail',
  validateSearch: validateMailSearch,
  pendingComponent: WorkspacePending,
  component: withPreload(function MailRoute() {
    const navigate = mail.useNavigate();
    const router = useRouter();
    const { q, message, folder, mail_view, view, sort } = mail.useSearch();
    const onMessageOpened = useCallback(() => {
      void navigate({ search: (current) => ({ ...current, message: undefined }), replace: true, resetScroll: false });
    }, [navigate]);
    const onFolderOpened = useCallback(() => {
      void navigate({ search: (current) => ({ ...current, folder: undefined }), replace: true, resetScroll: false });
    }, [navigate]);
    const onMailViewOpened = useCallback(() => {
      void navigate({ search: (current) => ({ ...current, mail_view: undefined }), replace: true, resetScroll: false });
    }, [navigate]);
    const onPhoneScreen = useCallback((next: MailPhoneScreen | undefined, how: 'push' | 'replace' | 'back') => {
      if (how === 'back') router.history.back();
      else void navigate({ search: (current) => ({ ...current, view: next }), replace: how === 'replace', resetScroll: false });
    }, [navigate, router]);
    const onQueryChange = useCallback((query: string) => {
      void navigate({ search: (current) => ({ ...current, q: query || undefined }), replace: true, resetScroll: false });
    }, [navigate]);
    return <LazyMailPage userID={mail.useRouteContext().user.id} query={q ?? ''} openMessageID={message}
      openFolderID={folder} onFolderOpened={onFolderOpened}
      openMailViewID={mail_view} onMailViewOpened={onMailViewOpened}
      phoneScreen={view} sort={sort} onPhoneScreen={onPhoneScreen}
      onQueryChange={onQueryChange}
      onMessageOpened={onMessageOpened} />;
  }, LazyMailPage),
});

const mailCompose = createRoute({
  getParentRoute: () => workspace,
  path: MAILTO_HANDLER_PATH,
  validateSearch: (search: Record<string, unknown>): { mailto?: string } => ({
    mailto: typeof search.mailto === 'string' ? search.mailto : undefined,
  }),
  component: function MailComposeRoute() {
    const navigate = mailCompose.useNavigate();
    const { mailto } = mailCompose.useSearch();
    const searchStr = useLocation({ select: (location) => location.searchStr });
    const handledRef = useRef<string | symbol>(Symbol('unhandled'));

    useEffect(() => {
      let cancelled = false;
      const raw = extractRawMailtoParam(searchStr, mailto);
      const key = raw ?? '';
      const handle = async () => {
        await Promise.resolve();
        if (cancelled || handledRef.current === key) return;
        handledRef.current = key;
        if (raw !== undefined) {
          const parsed = parseMailto(raw);
          if (parsed) {
            try {
              const mod = await import('../mail/compose/compose-sheet');
              if (!mod && isChunkReloadInFlight()) return;
              if (cancelled) {
                handledRef.current = Symbol('unhandled');
                return;
              }
              const opened = await mod.openMailtoCompose(parsed);
              if (!opened) {
                showToast({ message: 'Save or close the current draft before opening this email link.' });
              }
            } catch (error) {
              if (isChunkLoadError(error) && (isChunkReloadInFlight() || tryChunkReload())) return;
              if (!cancelled) {
                showToast({ message: 'Could not open the email composer. Try again.' });
              }
            }
          } else if (raw.trim() !== '') {
            showToast({ message: 'That link is not a valid email link.' });
          }
        }
        if (!cancelled) {
          void navigate({ to: '/mail', replace: true });
        }
      };
      void handle();
      return () => { cancelled = true; };
    }, [mailto, navigate, searchStr]);

    return null;
  },
});

const calendar = createRoute({
  getParentRoute: () => workspace,
  path: '/calendar',
  validateSearch: validateCalendarSearch,
  pendingComponent: WorkspacePending,
  component: withPreload(function CalendarRoute() {
    const navigate = calendar.useNavigate();
    return <LazyCalendarPage pillar={pillars.find((pillar) => pillar.path === '/calendar')!}
      userID={calendar.useRouteContext().user.id} search={calendar.useSearch()}
      onNavigate={(search) => { void navigate({ search, resetScroll: false }); }} />;
  }, LazyCalendarPage),
});

const calendarSubscribe = createRoute({
  getParentRoute: () => workspace,
  path: WEBCAL_HANDLER_PATH,
  validateSearch: (search: Record<string, unknown>): { url?: string } => ({
    url: typeof search.url === 'string' ? search.url : undefined,
  }),
  component: function CalendarSubscribeRoute() {
    const navigate = calendarSubscribe.useNavigate();
    const { url } = calendarSubscribe.useSearch();
    const searchStr = useLocation({ select: (location) => location.searchStr });
    const handledRef = useRef<string | symbol>(Symbol('unhandled'));

    useEffect(() => {
      let cancelled = false;
      const raw = extractRawWebcalParam(searchStr, url);
      const key = raw ?? '';
      const handle = async () => {
        await Promise.resolve();
        if (cancelled || handledRef.current === key) return;
        handledRef.current = key;
        if (raw !== undefined) {
          const parsed = parseWebcal(raw);
          if (parsed) {
            const queued = queueWebcalSubscription(parsed);
            if (!cancelled) {
              void navigate({ to: '/settings/calendar-contacts', replace: true }).catch(() => {
                clearPendingWebcalSubscription(queued.id);
              });
            }
            return;
          }
          if (raw.trim() !== '') {
            showToast({ message: 'That link is not a valid calendar link.' });
          }
        }
        if (!cancelled) {
          void navigate({ to: '/calendar', replace: true });
        }
      };
      void handle();
      return () => { cancelled = true; };
    }, [navigate, searchStr, url]);

    return null;
  },
});

const contacts = createRoute({
  getParentRoute: () => workspace,
  path: '/contacts',
  validateSearch: validateContactSearch,
  pendingComponent: WorkspacePending,
  component: withPreload(function ContactsRoute() {
    const navigate = contacts.useNavigate();
    const { contact, book, q, books, reveal, view } = contacts.useSearch();
    return <LazyContactsPage userID={contacts.useRouteContext().user.id} contactID={contact ?? ''} trashBookID={book ?? ''} query={q ?? ''}
      allBooks={books === 'all'}
      reveal={reveal === '1'}
      onRevealTaken={() => {
        void navigate({ search: (current) => ({ ...current, reveal: undefined }), replace: true, resetScroll: false });
      }}
      trashView={view === 'trash'}
      onTrashViewChange={(inTrash, selectedID, selectedBookID) => {
        void navigate({
          search: (current) => ({
            ...current,
            view: inTrash ? 'trash' : undefined,
            contact: inTrash && !selectedBookID ? (selectedID || undefined) : undefined,
            book: inTrash ? (selectedBookID || undefined) : undefined,
            q: inTrash ? undefined : current.q,
            reveal: undefined,
          }),
          replace: true,
          resetScroll: false,
        });
      }}
      onSelectTrashBook={(id) => {
        void navigate({
          search: (current) => ({ ...current, book: id || undefined, contact: id ? undefined : current.contact, reveal: undefined }),
          replace: true,
          resetScroll: false,
        });
      }}
      onAllBooksTaken={() => {
        void navigate({ search: (current) => ({ ...current, books: undefined }), replace: true, resetScroll: false });
      }}
      onSelectContact={(id) => {
        void navigate({ search: (current) => ({ ...current, contact: id || undefined, book: id ? undefined : current.book, reveal: undefined }), replace: true, resetScroll: false });
      }}
      onQueryChange={(query) => {
        void navigate({ search: (current) => ({ ...current, q: query || undefined, reveal: undefined }), replace: true, resetScroll: false });
      }} />;
  }, LazyContactsPage),
});

const tasks = createRoute({
  getParentRoute: () => workspace,
  path: '/tasks',
  validateSearch: validateTasksSearch,
  pendingComponent: WorkspacePending,
  component: withPreload(function TasksRoute() {
    return <LazyTasksPage userID={tasks.useRouteContext().user.id} search={tasks.useSearch()} />;
  }, LazyTasksPage),
});

const tasksIndex = createRoute({
  getParentRoute: () => tasks,
  path: '/',
  component: () => null,
});

const taskDetail = createRoute({
  getParentRoute: () => tasks,
  path: '/$taskRef',
  component: () => null,
});

const notes = createRoute({
  getParentRoute: () => workspace,
  path: '/notes',
  validateSearch: validateNoteSearch,
  pendingComponent: WorkspacePending,
  component: withPreload(function NotesRoute() {
    return <LazyNotesPage userID={notes.useRouteContext().user.id} search={notes.useSearch()} />;
  }, LazyNotesPage),
});

const notesIndex = createRoute({
  getParentRoute: () => notes,
  path: '/',
  component: () => null,
});

const noteDetail = createRoute({
  getParentRoute: () => notes,
  path: '/$noteId',
  validateSearch: (search: Record<string, unknown>): { line?: number } => {
    const { line } = search;
    return typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? { line } : {};
  },
  component: () => null,
});

const drive = createRoute({
  getParentRoute: () => workspace,
  path: '/drive',
  validateSearch: validateDriveSearch,
  pendingComponent: WorkspacePending,
  component: withPreload(function DriveRoute() {
    const { folder, view, file, preview, select, q, tags, type, scope, hidden, sort } = drive.useSearch();
    return (
      <LazyDriveBrowser
        userID={drive.useRouteContext().user.id}
        folder={folder}
        view={view}
        file={file}
        preview={preview}
        select={select}
        showHiddenPreview={preview ? hidden : undefined}
        search={{ q, tags, type, scope, hidden: preview ? undefined : hidden, sort }}
      />
    );
  }, LazyDriveBrowser),
});

function LoadingSettings({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<SettingsPending />}>{children}</Suspense>;
}

const settings = createRoute({
  getParentRoute: () => workspace,
  path: '/settings',
  pendingComponent: WorkspacePending,
  component: LazySettingsLayout,
});

const appearance = createRoute({
  getParentRoute: () => settings,
  path: '/',
  pendingComponent: SettingsPending,
  component: withPreload(function AppearanceRoute() {
    return <LoadingSettings><LazyProfileAndAppearance user={appearance.useRouteContext().user} /></LoadingSettings>;
  }, LazyProfileAndAppearance),
});

const profileSettings = createRoute({
  getParentRoute: () => settings,
  path: '/profile',
  pendingComponent: SettingsPending,
  component: withPreload(function ProfileSettingsRoute() {
    return <LoadingSettings><LazyProfileAndAppearance user={profileSettings.useRouteContext().user} /></LoadingSettings>;
  }, LazyProfileAndAppearance),
});

const storageSettings = createRoute({
  getParentRoute: () => settings,
  path: '/storage',
  pendingComponent: SettingsPending,
  component: withPreload(function StorageSettingsRoute() {
    return <LazyUserStorageSettings userID={storageSettings.useRouteContext().user.id} />;
  }, LazyUserStorageSettings),
});

const mailSettings = createRoute({
  getParentRoute: () => settings,
  path: '/mail',
  pendingComponent: SettingsPending,
  component: withPreload(function MailSettingsRoute() {
    return <LazyMailSettings userID={mailSettings.useRouteContext().user.id} />;
  }, LazyMailSettings),
});

const mailAccountSettings = createRoute({
  getParentRoute: () => settings,
  path: '/mail/$accountId',
  pendingComponent: SettingsPending,
  component: withPreload(function MailAccountSettingsRoute() {
    return (
      <LazyMailAccountDetails userID={mailAccountSettings.useRouteContext().user.id} accountID={mailAccountSettings.useParams().accountId} />
    );
  }, LazyMailAccountDetails),
});

const notificationSettings = createRoute({
  getParentRoute: () => settings,
  path: '/notifications',
  pendingComponent: SettingsPending,
  component: withPreload(function NotificationSettingsRoute() {
    return <LazyNotificationSettings userID={notificationSettings.useRouteContext().user.id} />;
  }, LazyNotificationSettings),
});

const notesSettings = createRoute({
  getParentRoute: () => settings,
  path: '/notes',
  pendingComponent: SettingsPending,
  component: withPreload(function NotesSettingsRoute() {
    return <LazyNotesSettings userID={notesSettings.useRouteContext().user.id} />;
  }, LazyNotesSettings),
});

const dateTimeSettings = createRoute({
  getParentRoute: () => settings,
  path: '/date-time',
  pendingComponent: SettingsPending,
  component: withPreload(function DateTimeSettingsRoute() {
    return <LazyDateTimeSettings userID={dateTimeSettings.useRouteContext().user.id} />;
  }, LazyDateTimeSettings),
});

// Legacy Calendar anchors moved to User Settings -> General -> Date & time.
const calendarDateTimeAnchorRedirects: Record<string, string> = {
  'calendar-time-zone': 'date-time-zone',
  'calendar-time-format': 'date-time-time-format',
  'calendar-week-start': 'date-time-week-start',
};

const calendarSettings = createRoute({
  getParentRoute: () => settings,
  path: '/calendar',
  beforeLoad: ({ location }) => {
    const hash = location.hash.replace(/^#/, '');
    const targetHash = calendarDateTimeAnchorRedirects[hash];
    if (targetHash) {
      throw redirect({ to: '/settings/date-time', search: location.search, hash: targetHash, replace: true });
    }
  },
  pendingComponent: SettingsPending,
  component: withPreload(function CalendarSettingsRoute() {
    const navigate = calendarSettings.useNavigate();
    const hash = useLocation({ select: (location) => location.hash.replace(/^#/, '') });
    const redirectHash = calendarDateTimeAnchorRedirects[hash];
    useEffect(() => {
      if (redirectHash) {
        void navigate({ to: '/settings/date-time', hash: redirectHash, replace: true });
      }
    }, [navigate, redirectHash]);
    if (redirectHash) return null;
    return <LazyCalendarSettings userID={calendarSettings.useRouteContext().user.id} />;
  }, LazyCalendarSettings),
});

const tasksSettings = createRoute({
  getParentRoute: () => settings,
  path: '/tasks',
  pendingComponent: SettingsPending,
  component: withPreload(function TasksSettingsRoute() {
    return <LazyTasksSettings userID={tasksSettings.useRouteContext().user.id} />;
  }, LazyTasksSettings),
});

// The old Sync & DAV address, which provider sign-in still returns to.
const syncDAVRedirect = createRoute({
  getParentRoute: () => settings,
  path: '/sync-dav',
  beforeLoad: ({ location }) => {
    throw redirect({ to: '/settings/calendar-contacts', search: location.search, hash: location.hash, replace: true });
  },
});

const syncDAV = createRoute({
  getParentRoute: () => settings,
  path: '/calendar-contacts',
  pendingComponent: SettingsPending,
  component: withPreload(function SyncDAVRoute() {
    const { user } = syncDAV.useRouteContext();
    return <LazySyncDAVSettings userID={user.id} admin={user.is_admin} />;
  }, LazySyncDAVSettings),
});

const syncConnection = createRoute({
  getParentRoute: () => settings,
  path: '/calendar-contacts/$connectionId',
  pendingComponent: SettingsPending,
  component: withPreload(function SyncConnectionRoute() {
    return (
      <LazySyncConnectionDetails userID={syncConnection.useRouteContext().user.id} connectionID={syncConnection.useParams().connectionId} />
    );
  }, LazySyncConnectionDetails),
});

const security = createRoute({
  getParentRoute: () => settings,
  path: '/security',
  beforeLoad: ({ location }) => {
    if (location.hash.replace(/^#/, '') === 'app-passwords') {
      throw redirect({ to: '/settings/connected-apps', search: location.search, hash: 'app-passwords', replace: true });
    }
  },
  pendingComponent: SettingsPending,
  component: withPreload(function SecurityRoute() {
    const navigate = security.useNavigate();
    const hash = useLocation({ select: (location) => location.hash.replace(/^#/, '') });
    const redirectAppPasswords = hash === 'app-passwords';
    useEffect(() => {
      if (redirectAppPasswords) {
        void navigate({ to: '/settings/connected-apps', hash: 'app-passwords', replace: true });
      }
    }, [navigate, redirectAppPasswords]);
    const { data: user } = useQuery(profileQuery);
    if (redirectAppPasswords) return null;
    return user ? <LazySecurity user={user} /> : null;
  }, LazySecurity),
});

const securityActivity = createRoute({
  getParentRoute: () => settings,
  path: '/security/activity',
  pendingComponent: SettingsPending,
  component: withPreload(function SecurityActivityRoute() {
    return <LazySecurityActivity userID={securityActivity.useRouteContext().user.id} />;
  }, LazySecurityActivity),
});

const connectedApps = createRoute({
  getParentRoute: () => settings,
  path: '/connected-apps',
  pendingComponent: SettingsPending,
  component: withPreload(function ConnectedAppsRoute() {
    return <LazyConnectedApps userID={connectedApps.useRouteContext().user.id} />;
  }, LazyConnectedApps),
});

const shortcutSettings = createRoute({
  getParentRoute: () => settings,
  path: '/shortcuts',
  pendingComponent: SettingsPending,
  component: withPreload(function ShortcutSettingsRoute() {
    return <LoadingSettings><LazyShortcutSettings userID={shortcutSettings.useRouteContext().user.id} /></LoadingSettings>;
  }, LazyShortcutSettings),
});

const admin = createRoute({
  getParentRoute: () => workspace,
  path: '/admin',
  beforeLoad: ({ context }) => {
    if (!context.user.is_admin) throw redirect({ to: '/mail', replace: true });
  },
  pendingComponent: WorkspacePending,
  component: LazyAdminLayout,
});

// The list route: Users & invites beside the section list on desktop.
const adminIndex = createRoute({
  getParentRoute: () => admin,
  path: '/',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminIndexRoute() {
    return <LazyUsers userID={adminIndex.useRouteContext().user.id} />;
  }, LazyUsers),
});

const adminUsers = createRoute({
  getParentRoute: () => admin,
  path: '/users',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminUsersRoute() {
    return <LazyUsers userID={adminUsers.useRouteContext().user.id} />;
  }, LazyUsers),
});

// A User's details open in a sheet over the list; a full page on phone.
const adminUser = createRoute({
  getParentRoute: () => admin,
  path: '/users/$userId',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminUserRoute() {
    return <LazyUsers userID={adminUser.useRouteContext().user.id} openUserID={adminUser.useParams().userId} />;
  }, LazyUsers),
});

// Addresses from before Admin had grouped sections.
const adminRedirectRoutes = Object.entries(adminRedirects).map(([from, to]) => createRoute({
  getParentRoute: () => admin,
  path: from.slice('/admin'.length),
  beforeLoad: ({ location }) => {
    throw redirect({ to, search: location.search, hash: location.hash, replace: true });
  },
}));

const adminGeneral = createRoute({
  getParentRoute: () => admin,
  path: '/general',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminGeneralRoute() {
    return <LoadingSettings><LazyGeneral userID={adminGeneral.useRouteContext().user.id} /></LoadingSettings>;
  }, LazyGeneral),
});

const adminStorage = createRoute({
  getParentRoute: () => admin,
  path: '/storage',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminStorageRoute() {
    const { user } = adminStorage.useRouteContext();
    return (
      <>
        <LazyAdminStorageUsage userID={user.id} />
        <LoadingSettings><LazyStorageSettings userID={user.id} /></LoadingSettings>
      </>
    );
  }, LazyAdminStorageUsage, LazyStorageSettings),
});

const adminSignIn = createRoute({
  getParentRoute: () => admin,
  path: '/sign-in',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminSignInRoute() {
    const { user } = adminSignIn.useRouteContext();
    return (
      <LoadingSettings>
        <LazySignInSettings userID={user.id} />
        <LazyOIDC userID={user.id} />
      </LoadingSettings>
    );
  }, LazySignInSettings, LazyOIDC),
});

const adminConnectedAccounts = createRoute({
  getParentRoute: () => admin,
  path: '/connected-accounts',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminConnectedAccountsRoute() {
    return <LoadingSettings><LazyConnectedAccounts userID={adminConnectedAccounts.useRouteContext().user.id} /></LoadingSettings>;
  }, LazyConnectedAccounts),
});

const adminSystem = createRoute({
  getParentRoute: () => admin,
  path: '/system',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminSystemRoute() {
    return <LazyAdminSystem userID={adminSystem.useRouteContext().user.id} />;
  }, LazyAdminSystem),
});

const adminJobs = createRoute({
  getParentRoute: () => admin,
  path: '/jobs',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminJobsRoute() {
    return <LazyAdminJobs userID={adminJobs.useRouteContext().user.id} />;
  }, LazyAdminJobs),
});

const adminLogs = createRoute({
  getParentRoute: () => admin,
  path: '/logs',
  pendingComponent: SettingsPending,
  component: LazyAdminLogs,
});

const adminAudit = createRoute({
  getParentRoute: () => admin,
  path: '/audit',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminAuditRoute() {
    return <LazyAdminAudit userID={adminAudit.useRouteContext().user.id} />;
  }, LazyAdminAudit),
});

const adminBackups = createRoute({
  getParentRoute: () => admin,
  path: '/backups',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminBackupsRoute() {
    return <LazyAdminBackups userID={adminBackups.useRouteContext().user.id} />;
  }, LazyAdminBackups),
});

const adminEmail = createRoute({
  getParentRoute: () => admin,
  path: '/email',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminEmailRoute() {
    const { user } = adminEmail.useRouteContext();
    return <LoadingSettings><LazyAdminSMTP userID={user.id} adminEmail={user.email} /></LoadingSettings>;
  }, LazyAdminSMTP),
});

const adminAI = createRoute({
  getParentRoute: () => admin,
  path: '/ai',
  pendingComponent: SettingsPending,
  component: withPreload(function AdminAIRoute() {
    return <LoadingSettings><LazyAdminAI userID={adminAI.useRouteContext().user.id} /></LoadingSettings>;
  }, LazyAdminAI),
});

const validateAuthSearch = (search: Record<string, unknown>) => ({ next: validateNext(search.next) });

async function loadFreshInstanceMeta({ context }: { context: { queryClient: QueryClient } }) {
  return context.queryClient.fetchQuery({ ...instanceQuery, staleTime: 0 });
}

const login = createRoute({
  getParentRoute: () => root,
  path: '/login',
  validateSearch: validateAuthSearch,
  beforeLoad: async ({ context, search }) => {
    const instance = await loadFreshInstanceMeta({ context });
    if (!instance.sign_in_refused_reason && !instance.initialized) {
      throw redirect({ to: '/setup', search, replace: true });
    }
  },
  pendingComponent: OpeningPending,
  component: withPreload(function LoginRoute() {
    return <LazyLogin next={login.useSearch().next} />;
  }, LazyLogin),
});

const forgotPassword = createRoute({
  getParentRoute: () => root,
  path: '/forgot-password',
  validateSearch: validateAuthSearch,
  beforeLoad: async ({ context, search }) => {
    const instance = await loadFreshInstanceMeta({ context });
    if (!instance.sign_in_refused_reason && !instance.initialized) {
      throw redirect({ to: '/setup', search, replace: true });
    }
  },
  pendingComponent: OpeningPending,
  component: withPreload(function ForgotPasswordRoute() {
    return <LazyForgotPassword next={forgotPassword.useSearch().next} />;
  }, LazyForgotPassword),
});

const setup = createRoute({
  getParentRoute: () => root,
  path: '/setup',
  validateSearch: validateAuthSearch,
  beforeLoad: async ({ context, search }) => {
    const instance = await loadFreshInstanceMeta({ context });
    if (!instance.sign_in_refused_reason && instance.initialized) {
      throw redirect({ to: '/login', search, replace: true });
    }
  },
  pendingComponent: OpeningPending,
  component: withPreload(function SetupRoute() {
    return <LazySetup next={setup.useSearch().next} />;
  }, LazySetup),
});

// A draft popped out of the docked composer: just the form, in its own window.
const composeWindow = createRoute({
  getParentRoute: () => root,
  path: '/compose/$draftId',
  beforeLoad: requireUser,
  pendingComponent: OpeningDraftPending,
  component: withPreload(function ComposeWindowRoute() {
    return (
      <LazyComposeWindow userID={composeWindow.useRouteContext().user.id} draftID={composeWindow.useParams().draftId} />
    );
  }, LazyComposeWindow),
});

const registration = createRoute({
  getParentRoute: () => root,
  path: '/register',
  validateSearch: validateAuthSearch,
  beforeLoad: loadFreshInstanceMeta,
  pendingComponent: OpeningPending,
  component: withPreload(function RegistrationRoute() {
    return <LazyRegister next={registration.useSearch().next} />;
  }, LazyRegister),
});

const invite = createRoute({
  getParentRoute: () => root,
  path: '/invite',
  beforeLoad: loadFreshInstanceMeta,
  pendingComponent: OpeningPending,
  component: withPreload(function InviteRoute() {
    const token = accountLinkToken(useLocation({ select: (location) => location.hash }));
    return <LazyRegister key={token} next="/" invite token={token} />;
  }, LazyRegister),
});

const resetRoutes = (['password', 'totp'] as const).map((kind) => createRoute({
  getParentRoute: () => root,
  path: kind === 'password' ? '/reset/password' : '/reset/totp',
  beforeLoad: loadFreshInstanceMeta,
  pendingComponent: OpeningPending,
  component: withPreload(function ResetRoute() {
    const token = accountLinkToken(useLocation({ select: (location) => location.hash }));
    return <LazyReset key={kind + token} kind={kind} token={token} />;
  }, LazyReset),
}));

const oauthConsent = createRoute({
  getParentRoute: () => root,
  path: '/oauth/consent',
  validateSearch: (search: Record<string, unknown>): { approval?: string } => ({
    approval: typeof search.approval === 'string' && search.approval.trim() !== '' ? search.approval : undefined,
  }),
  beforeLoad: requireUser,
  pendingComponent: OpeningPending,
  component: withPreload(function OAuthConsentRoute() {
    const { user } = oauthConsent.useRouteContext();
    const { approval } = oauthConsent.useSearch();
    return <LazyOAuthConsent user={user} approval={approval} />;
  }, LazyOAuthConsent),
});

const publicShareIndex = createRoute({
  getParentRoute: () => root,
  path: '/s',
  pendingComponent: OpeningPending,
  component: LazyPublicShareUnavailable,
});

const publicShare = createRoute({
  getParentRoute: () => root,
  path: '/s/$token',
  beforeLoad: loadFreshInstanceMeta,
  pendingComponent: OpeningPending,
  component: withPreload(function PublicShareRoute() {
    const { token } = publicShare.useParams();
    return <LazyPublicSharePage token={token} />;
  }, LazyPublicSharePage),
});

const publicShareCatchAll = createRoute({
  getParentRoute: () => root,
  path: '/s/$',
  pendingComponent: OpeningPending,
  component: LazyPublicShareUnavailable,
});

// The shared interface pieces, one example each (not linked from the app).
const uiKit = createRoute({
  getParentRoute: () => workspace,
  path: '/ui-kit',
  pendingComponent: WorkspacePending,
  component: LazyUIKit,
});

const uiKitSection = createRoute({
  getParentRoute: () => uiKit,
  path: '$section',
});

const routeTree = root.addChildren([
  workspace.addChildren([
    home, mail, mailCompose, drive, calendar, calendarSubscribe, contacts, tasks.addChildren([tasksIndex, taskDetail]), notes.addChildren([notesIndex, noteDetail]),
    settings.addChildren([appearance, profileSettings, storageSettings, mailSettings, mailAccountSettings, dateTimeSettings, calendarSettings, tasksSettings, notesSettings, notificationSettings, syncDAVRedirect, syncDAV, syncConnection, security, securityActivity, connectedApps, shortcutSettings]),
    uiKit.addChildren([uiKitSection]),
    admin.addChildren([adminIndex, adminUsers, adminUser, ...adminRedirectRoutes, adminSystem, adminJobs, adminLogs, adminAudit, adminBackups, adminGeneral, adminSignIn, adminConnectedAccounts, adminStorage, adminEmail, adminAI]),
  ]),
  composeWindow, oauthConsent, login, setup, forgotPassword, registration, invite, ...resetRoutes, publicShareIndex, publicShare, publicShareCatchAll,
]);

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPendingMs: 150,
  defaultPreload: 'intent',
});

bindOverlayRouter(router as unknown as OverlayRouterBinding);

let activeSpeculativePreloads = 0;
const basePreloadRoute = router.preloadRoute.bind(router);
router.preloadRoute = async (...args) => {
  activeSpeculativePreloads += 1;
  try {
    return await basePreloadRoute(...args);
  } finally {
    activeSpeculativePreloads = Math.max(0, activeSpeculativePreloads - 1);
  }
};

export function isSpeculativePreload(): boolean {
  return activeSpeculativePreloads > 0 && router.state.status !== 'pending';
}

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
