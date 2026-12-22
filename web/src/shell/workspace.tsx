import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { WifiOff } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from 'react';
import { forgetHiddenNotices } from '../admin/hidden-notices';
import { AdminNotices } from '../admin/notices';
import { StepUpProvider } from '../account/step-up';
import { apiClient } from '../api/client';
import { endSession, instanceQuery, preferencesQuery, profileQuery, useCapabilities } from '../api/queries';
import { CalendarReminderToasts } from '../calendar/reminder-toasts';
import { applyServerAppearance, useAppearanceSyncEnabled } from '../appearance/use-appearance';
import { DriveUploads } from '../drive/uploads';
import { resolveTimeZone } from '../lib/date-time';
import { isAndroidMobileBrowser } from '../lib/mobile-app';
import { MailLiveHost, mailTabTitle } from '../mail/live-mail';
import { MailDockedComposerMount, useMailShellSlots } from '../mail/shell-slots';
import { clearNoteDrafts } from '../notes/note-recovery';
import { useNotificationDismissalSync } from '../notifications/dismissals';
import { useSyncWebPushSubscription } from '../notifications/web-push';
import { useWorkspaceEvents, WorkspaceEventsProvider } from '../realtime/use-workspace-events';
import { validateNext } from '../routing/next';
import { configuredShortcuts, isSharedShortcutScope, type ShortcutActionId } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import { ToastHost } from '../components/ui/toast';
import { openCompose } from '../mail/compose/store';
import { TaskReminderToasts } from '../tasks/reminder-toasts';
import { requestToggleWorkbench, useWorkbenchStore } from '../workbench/workbench-store';
import { WorkbenchStub } from '../workbench/workbench-stub';
import { createPillarForPath, primaryCreateAction, runRegisteredCreateHandler, useCreateRegistry } from './create-actions';
import { clearAllDraftsForUser, useCrossPillarUnloadGuard } from './drafts';
import { flushHeldDeletes } from './held-deletes';
import { usePhoneHeaderScroll } from './phone-header-scroll';
import { PillarSwitcher, type SwitcherDirection } from './pillar-switcher';
import { pillars } from './pillars';
import { Rail } from './rail';
import { activePillarForPath } from './search-entries';
import { ShellShortcutActions, ShellShortcuts } from './shortcut-actions';
import { ShortcutCard } from './shortcut-card';
import { useShellState } from './state';
import { setUnloadGuardSuppressed } from './unload-guard';
import { WorkspaceHeader } from './workspace-header';
import type { components } from '../api/schema';

type User = components['schemas']['UserProfileResponse'];

const LazyMobileHandoffBar = lazy(() =>
  import('./mobile-handoff-bar').then((m) => ({ default: m.MobileHandoffBar })),
);

export function Workspace() {
  const { data: user } = useQuery(profileQuery);
  const navigate = useNavigate();
  const href = useLocation({ select: (location) => location.href });
  const lastWorkspaceURL = useRef(href);
  useEffect(() => {
    if (user) lastWorkspaceURL.current = href;
  }, [user, href]);
  useEffect(() => {
    if (user === null) {
      void navigate({ to: '/login', search: { next: validateNext(lastWorkspaceURL.current) }, replace: true });
    }
  }, [user, navigate]);

  if (!user) return null;
  return <WorkspaceChrome key={user.id} user={user} />;
}

function WorkspaceChrome({ user }: { user: User }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const path = useLocation({ select: (location) => location.pathname });
  const scrollResetKey = useLocation({ select: (location) => `${location.pathname}${location.searchStr}` });
  const headerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const phoneHeader = usePhoneHeaderScroll(headerRef, mainRef, scrollResetKey);
  const currentPillar = pillars.find((pillar) => path === pillar.path || path.startsWith(pillar.path + '/'));
  const { status, dispatcher } = useWorkspaceEvents(user.id);
  const { data: capabilities } = useCapabilities(user.id);
  useSyncWebPushSubscription(user.id);
  useNotificationDismissalSync(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const shortcuts = useMemo(() => {
    const all = configuredShortcuts(prefs?.shortcuts);
    return user.is_admin ? all : all.filter(({ id }) => id !== 'nav.admin');
  }, [prefs?.shortcuts, user.is_admin]);
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const shortcutCardOpen = useShellState((s) => s.shortcutCardOpen);
  const setShortcutCardOpen = useShellState((s) => s.setShortcutCardOpen);
  const toggleShortcutCard = useShellState((s) => s.toggleShortcutCard);
  const focusHeaderSearch = useShellState((s) => s.focusHeaderSearch);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  const titleUnreadCount = useMailShellSlots((s) => s.titleUnreadCount);
  const openPillarSwitcherRef = useRef<((direction?: SwitcherDirection) => void) | null>(null);

  const appearanceSyncEnabled = useAppearanceSyncEnabled();
  useEffect(() => {
    if (prefs) applyServerAppearance({ theme: prefs.theme, mode: prefs.mode, surface: prefs.surface });
  }, [prefs, appearanceSyncEnabled]);
  useEffect(() => {
    const page = currentPillar?.title ?? (path.startsWith('/admin') ? 'Admin' : 'User Settings');
    document.title = mailTabTitle(page + ' | Outpost', titleUnreadCount);
  }, [currentPillar, path, titleUnreadCount]);
  useCrossPillarUnloadGuard(user.id);
  useEffect(() => {
    setUnloadGuardSuppressed(false);
    return () => {
      setUnloadGuardSuppressed(false);
      setShortcutCardOpen(false);
      useMailShellSlots.getState().resetMailShellSlots();
      useWorkbenchStore.getState().reset(user.id);
      clearAllDraftsForUser(user.id);
    };
  }, [setShortcutCardOpen, user.id]);

  const onAction = useCallback((action: ShortcutActionId) => {
    const target = pillars.find((pillar) => pillar.action === action);
    if (target) {
      void navigate({ to: target.path });
      return;
    }
    switch (action) {
      case 'palette.open': focusHeaderSearch(null); break;
      case 'shell.newMenu': useCreateRegistry.getState().openCreateMenu(); break;
      case 'shell.create': {
        const active = createPillarForPath(path);
        if (!active) break;
        const primary = primaryCreateAction(active);
        if (runRegisteredCreateHandler(primary.id)) break;
        if (primary.id === 'mail.compose') void openCompose();
        break;
      }
      case 'shell.cheatSheet': toggleShortcutCard(); break;
      case 'shell.toggleWorkbench': requestToggleWorkbench(); break;
      case 'shell.toggleSidebar': if (currentPillar) setSidebarOpen(!sidebarOpen); break;
      case 'shell.focusFilter':
        if (currentPillar) {
          focusHeaderSearch(activePillarForPath(path) ?? null);
        }
        break;
      case 'nav.switchPillar': openPillarSwitcherRef.current?.(); break;
      case 'nav.settings': void navigate({ to: '/settings' }); break;
      case 'nav.admin': if (user.is_admin) void navigate({ to: '/admin' }); break;
    }
  }, [currentPillar, focusHeaderSearch, navigate, path, setSidebarOpen, sidebarOpen, toggleShortcutCard, user.is_admin]);
  const shellShortcuts = useMemo(() => shortcuts.filter(({ scope }) => isSharedShortcutScope(scope)), [shortcuts]);
  // Stay registered on /calendar too so Global/Navigation shortcuts never go
  // dead while LazyCalendarPage loads; globalCoordinator merges Calendar's
  // higher-order registration into the same matcher once mounted.
  useShortcuts(onAction, false, shellShortcuts);

  const signOutForm = useRef<HTMLFormElement>(null);
  const signOut = useMutation({
    mutationFn: async () => {
      // Held deletes waiting on Undo across Pillars go now, while the session can send them.
      await flushHeldDeletes();
      const instance = await queryClient.ensureQueryData(instanceQuery);
      if (instance.oidc.available) {
        // A browser form follows the provider's logout redirect as a navigation.
        // Bypass the unload guard for this navigation without wiping drafts if
        // submission fails; for a 204, the revoked session clears via SSE.
        setUnloadGuardSuppressed(true);
        try {
          signOutForm.current?.requestSubmit();
        } catch (error) {
          setUnloadGuardSuppressed(false);
          throw error;
        }
        return false;
      }
      const { response } = await apiClient.POST('/api/v1/auth/logout', { redirect: 'manual' });
      if (!response.ok && response.status !== 401) {
        throw new Error('Could not sign out. Try again.');
      }
      clearAllDraftsForUser(user.id);
      forgetHiddenNotices();
      await clearNoteDrafts(user.id).catch(() => undefined);
      return true;
    },
    onSuccess: (sessionEnded) => {
      if (sessionEnded) return endSession(queryClient, user.id);
    },
  });

  return (
    <WorkspaceEventsProvider value={dispatcher}>
      <StepUpProvider user={user}>
        <DriveUploads userID={user.id}>
          <div className="workspace" data-testid="workspace-shell">
            <a className="skip-link" href="#workspace-main">Skip to main content</a>
            <ShellShortcuts.Provider value={shortcuts}>
              <ShellShortcutActions.Provider value={onAction}>
                <WorkspaceHeader
                  headerRef={headerRef}
                  phoneHidden={phoneHeader.hidden}
                  scrollSource={phoneHeader.scrollSource}
                  user={user}
                  path={path}
                  pillar={currentPillar}
                  shortcuts={shortcuts}
                  signingOut={signOut.isPending}
                  signOut={() => signOut.mutate()}
                />
                <Rail userID={user.id} shortcuts={shortcuts} />
                <form ref={signOutForm} method="post" action="/api/v1/auth/logout" hidden />
                <main id="workspace-main" ref={mainRef} className="workspace-main" tabIndex={-1}>
                  {isAndroidMobileBrowser() && (
                    <Suspense fallback={null}>
                      <LazyMobileHandoffBar />
                    </Suspense>
                  )}
                  {user.is_admin && <AdminNotices userID={user.id} />}
                  <Outlet />
                  {signOut.error && <p className="connection-notice" role="alert">{signOut.error.message}</p>}
                  <div role="status" className="connection-notice" data-testid="connection-status">
                    {status === 'reconnecting' && <><WifiOff size={15} aria-hidden="true" /> Reconnecting…</>}
                  </div>
                </main>
              </ShellShortcutActions.Provider>
              <WorkbenchStub userID={user.id} />
            </ShellShortcuts.Provider>
            <MailDockedComposerMount userID={user.id} />
            {capabilities?.features.mail && <MailLiveHost userID={user.id} />}
            {capabilities?.features.calendar && prefs && <CalendarReminderToasts userID={user.id}
              timezone={resolveTimeZone(prefs.calendar_timezone)}
              desktop={prefs.calendar_desktop_notifications} />}
            {prefs && <TaskReminderToasts userID={user.id}
              timezone={resolveTimeZone(prefs.calendar_timezone)}
              desktop={prefs.tasks_desktop_notifications} />}
            <ToastHost shortcuts={shortcuts} />
            <PillarSwitcher
              userID={user.id}
              path={path}
              shortcuts={shortcuts}
              onOpen={() => setShortcutCardOpen(false)}
              openManualRef={openPillarSwitcherRef}
            />
            {shortcutCardOpen && <ShortcutCard shortcuts={shortcuts} path={path} close={() => setShortcutCardOpen(false)} />}
          </div>
        </DriveUploads>
      </StepUpProvider>
    </WorkspaceEventsProvider>
  );
}
