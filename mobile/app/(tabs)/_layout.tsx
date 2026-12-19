import { Tabs, usePathname, useRouter, type Href } from 'expo-router';
import React, { useCallback, useState } from 'react';

import { useOptionalCoreRuntime } from '../../src/core';
import {
  ALL_SHELL_ROUTES,
  AppShell,
  getShellRouteDefinition,
  resolveShellRouteFromPathname,
  type ShellRouteId,
} from '../../src/navigation';
import {
  SignedInCompatibilityBanner,
  resolveSignedInCompatibilityNotice,
} from '../../src/screens/auth';
import { useTheme } from '../../src/theme';

const renderEmptyTabBar = () => null;

export default function TabsLayout() {
  const pathname = usePathname();
  const router = useRouter();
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

  const activeRoute = resolveShellRouteFromPathname(pathname);

  const handleNavigate = useCallback(
    (routeId: ShellRouteId) => {
      const def = getShellRouteDefinition(routeId);
      router.navigate(def.href as Href);
    },
    [router],
  );

  return (
    <AppShell
      activeRoute={activeRoute}
      onNavigate={handleNavigate}
      topBanner={
        showCompatibilityBanner ? (
          <SignedInCompatibilityBanner onDismiss={() => setDismissedBannerKey(sessionBannerKey)} />
        ) : null
      }
    >
      <Tabs
        tabBar={renderEmptyTabBar}
        screenOptions={{
          headerShown: false,
          sceneStyle: { backgroundColor: theme.colors.bgChrome },
        }}
      >
        {ALL_SHELL_ROUTES.map((route) => (
          <Tabs.Screen
            key={route.id}
            name={route.id}
            options={{
              title: route.label,
              href: route.id === 'settings' ? null : undefined,
            }}
          />
        ))}
      </Tabs>
    </AppShell>
  );
}
