import { Tabs, useIsFocused } from 'expo-router';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';

import { useOptionalCoreRuntime } from '../../src/core';
import {
  ALL_SHELL_ROUTES,
  AppShell,
  ShellTabScene,
  closeAllOverlayDetails,
  registerLazyWave2OverlayRenderers,
  registerLazyWave3OverlayRenderers,
  resolveShellRouteFromPathname,
  type ShellRouteId,
} from '../../src/navigation';
import {
  SignedInCompatibilityBanner,
  resolveSignedInCompatibilityNotice,
} from '../../src/screens/auth';
import { registerContactsOverlayRenderer } from '../../src/screens/contacts/ContactDetailPane';
import { OsImportSheetHost } from '../../src/imports';
import { MailComposerHost } from '../../src/screens/email/composer';
import { registerEmailOverlayDetailRenderers } from '../../src/screens/email/EmailThreadView';
import {
  UnifiedSearchHost,
  openUnifiedSearch,
  subscribeUnifiedSearchRequests,
} from '../../src/screens/search';
import { useTheme } from '../../src/theme';

type TabsComponentProps = React.ComponentProps<typeof Tabs>;
type TabsLayoutRenderer = NonNullable<TabsComponentProps['layout']>;
type TabsScreenLayoutRenderer = NonNullable<TabsComponentProps['screenLayout']>;
type TabsScreenOptions = NonNullable<TabsComponentProps['screenOptions']>;

const renderEmptyTabBar = () => null;

const TAB_SCREEN_OPTIONS_BY_ROUTE = Object.fromEntries(
  ALL_SHELL_ROUTES.map((route) => [
    route.id,
    {
      title: route.label,
      href: route.id === 'settings' ? null : undefined,
    },
  ]),
) as Readonly<
  Record<
    ShellRouteId,
    {
      readonly title: string;
      readonly href: null | undefined;
    }
  >
>;

function TabSceneFreezeBoundary({ children }: { readonly children: React.ReactNode }) {
  const isFocused = useIsFocused();
  return <ShellTabScene isActive={isFocused}>{children}</ShellTabScene>;
}

const renderFrozenTabScreenLayout: TabsScreenLayoutRenderer = ({ children }) => (
  <TabSceneFreezeBoundary>{children}</TabSceneFreezeBoundary>
);

interface TabsShellHostProps {
  readonly activeRoute: ShellRouteId;
  readonly stateKey: string;
  readonly dispatch: (action: {
    readonly type: 'JUMP_TO';
    readonly payload: { readonly name: ShellRouteId };
    readonly target?: string;
  }) => void;
  readonly topBanner: React.ReactNode;
  readonly children: React.ReactNode;
}

const STABLE_SHELL_OVERLAY_HOSTS = (
  <>
    <UnifiedSearchHost />
    <MailComposerHost />
    <OsImportSheetHost />
  </>
);

function TabsShellHost({
  activeRoute,
  stateKey,
  dispatch,
  topBanner,
  children,
}: TabsShellHostProps) {
  const latestRef = useRef({ activeRoute, stateKey, dispatch });

  useLayoutEffect(() => {
    latestRef.current = { activeRoute, stateKey, dispatch };
  }, [activeRoute, stateKey, dispatch]);

  // Register Email, Contacts, lazy Calendar/Tasks, and lazy Notes/Drive overlay detail
  // renderers eagerly at AppShell level so cross-App links work across all six Apps before
  // any lazy tab has mounted WITHOUT pulling CalendarEventDetailPane, TaskDetailPane,
  // NoteOverlayPane, DriveOverlayPreview, or the Markdown parser into cold startup.
  useEffect(() => {
    const unregisterEmail = registerEmailOverlayDetailRenderers();
    const unregisterContacts = registerContactsOverlayRenderer({
      onShowAllInMail: (query) => {
        closeAllOverlayDetails();
        openUnifiedSearch({ scope: 'email', query });
      },
    });
    const onPressOverlayTag = (tag: string) => {
      closeAllOverlayDetails();
      const normalized = tag.trim().replace(/^#+/, '');
      if (normalized) {
        openUnifiedSearch({ scope: 'all', query: `#${normalized}` });
      }
    };
    const unregisterWave2 = registerLazyWave2OverlayRenderers({
      loadCalendarEventDetailPane: () =>
        import('../../src/screens/calendar/CalendarEventDetailPane').then((mod) => ({
          default: mod.CalendarEventDetailPane,
        })),
      loadTaskDetailPane: () =>
        import('../../src/screens/tasks/TaskDetailPane').then((mod) => ({
          default: mod.TaskDetailPane,
        })),
      onPressTag: onPressOverlayTag,
    });
    const unregisterWave3 = registerLazyWave3OverlayRenderers({
      loadNoteOverlayPane: () =>
        import('../../src/screens/notes/NoteOverlayPane').then((mod) => ({
          default: mod.NoteOverlayPane,
        })),
      loadDriveOverlayPreview: () =>
        import('../../src/screens/drive/DriveOverlayPreview').then((mod) => ({
          default: mod.DriveOverlayPreview,
        })),
      onPressTag: onPressOverlayTag,
    });

    // Close any open detail overlays cleanly whenever Unified Search opens
    // (e.g. tapping a #tag pill) so UnifiedSearchHost is never obscured underneath.
    const unsubSearch = subscribeUnifiedSearchRequests(() => {
      closeAllOverlayDetails();
    });

    return () => {
      unregisterEmail();
      unregisterContacts();
      unregisterWave2();
      unregisterWave3();
      unsubSearch();
    };
  }, []);

  const handleNavigate = useCallback((routeId: ShellRouteId) => {
    const { activeRoute: currentRoute, stateKey: target, dispatch: navDispatch } =
      latestRef.current;
    if (routeId === currentRoute) {
      return;
    }
    navDispatch({
      type: 'JUMP_TO',
      payload: { name: routeId },
      target,
    });
  }, []);

  return (
    <AppShell
      activeRoute={activeRoute}
      onNavigate={handleNavigate}
      topBanner={topBanner}
      overlayHost={STABLE_SHELL_OVERLAY_HOSTS}
    >
      {children}
    </AppShell>
  );
}

export default function TabsLayout() {
  const { theme } = useTheme();
  const coreRuntime = useOptionalCoreRuntime();

  const [dismissedBannerKey, setDismissedBannerKey] = useState<string | null>(null);

  const authState = coreRuntime?.authSession.state;
  const sessionBannerKey =
    authState?.status === 'signed_in'
      ? `${authState.instanceUrl}|${authState.familyId}|${authState.protocolStatus}`
      : 'none';
  const bannerDismissed = dismissedBannerKey === sessionBannerKey;
  const showCompatibilityBanner =
    !bannerDismissed && resolveSignedInCompatibilityNotice(authState) !== null;

  const topBanner = useMemo(
    () =>
      showCompatibilityBanner ? (
        <SignedInCompatibilityBanner onDismiss={() => setDismissedBannerKey(sessionBannerKey)} />
      ) : null,
    [sessionBannerKey, showCompatibilityBanner],
  );

  const screenOptions = useMemo<TabsScreenOptions>(
    () => ({
      headerShown: false,
      sceneStyle: { backgroundColor: theme.colors.bgChrome },
    }),
    [theme.colors.bgChrome],
  );

  const renderShellLayout = useCallback<TabsLayoutRenderer>(
    ({ state, navigation, children }) => {
      const focusedRouteName = state.routes[state.index]?.name;
      const activeRoute = resolveShellRouteFromPathname(focusedRouteName);
      return (
        <TabsShellHost
          activeRoute={activeRoute}
          stateKey={state.key}
          dispatch={navigation.dispatch}
          topBanner={topBanner}
        >
          {children}
        </TabsShellHost>
      );
    },
    [topBanner],
  );

  // Keep the six-App tabs attached on Android so react-native-screens stops
  // synchronously detaching/re-attaching Android Fragments on every tab switch.
  const detachInactiveScreens = Platform.OS !== 'android';

  return (
    <Tabs
      detachInactiveScreens={detachInactiveScreens}
      tabBar={renderEmptyTabBar}
      screenOptions={screenOptions}
      layout={renderShellLayout}
      screenLayout={renderFrozenTabScreenLayout}
    >
      {ALL_SHELL_ROUTES.map((route) => (
        <Tabs.Screen
          key={route.id}
          name={route.id}
          options={TAB_SCREEN_OPTIONS_BY_ROUTE[route.id]}
        />
      ))}
    </Tabs>
  );
}
