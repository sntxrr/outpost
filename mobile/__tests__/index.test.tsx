import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import IndexRedirect from '../app/index';
import { AppShell } from '../src/navigation';
import { WorkSurface } from '../src/surfaces';
import { ThemeProvider, useTheme } from '../src/theme';

jest.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Text: RNText } = require('react-native');
    return <RNText testID="index-redirect">{href}</RNText>;
  },
}));

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function ThemeProbe() {
  const { theme } = useTheme();
  return (
    <WorkSurface>
      <Text testID="outpost-theme-summary">
        {`${theme.paletteName} · ${theme.colorMode} · ${theme.effectiveSurface}`}
      </Text>
    </WorkSurface>
  );
}

describe('App entry and shell integration', () => {
  it('redirects root index directly into the six-App Email tab', async () => {
    await render(<IndexRedirect />);
    expect(screen.getByTestId('index-redirect').props.children).toBe('/(tabs)/email');
  });

  it('renders the Outpost shell with resolved design tokens', async () => {
    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="tokyo-night" initialMode="dark" initialSurface="inset">
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <ThemeProbe />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('outpost-app-shell')).toBeTruthy();
    expect(screen.getByTestId('outpost-theme-summary').props.children).toContain('Tokyo Night');
    expect(screen.getByTestId('outpost-theme-summary').props.children).toContain('dark');
  });
});
