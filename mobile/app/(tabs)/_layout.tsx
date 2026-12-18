import { Tabs, usePathname, useRouter, type Href } from 'expo-router';
import React, { useCallback } from 'react';

import {
  ALL_SHELL_ROUTES,
  AppShell,
  getShellRouteDefinition,
  resolveShellRouteFromPathname,
  type ShellRouteId,
} from '../../src/navigation';
import { useTheme } from '../../src/theme';

const renderEmptyTabBar = () => null;

export default function TabsLayout() {
  const pathname = usePathname();
  const router = useRouter();
  const { theme } = useTheme();

  const activeRoute = resolveShellRouteFromPathname(pathname);

  const handleNavigate = useCallback(
    (routeId: ShellRouteId) => {
      const def = getShellRouteDefinition(routeId);
      router.navigate(def.href as Href);
    },
    [router],
  );

  return (
    <AppShell activeRoute={activeRoute} onNavigate={handleNavigate}>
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
