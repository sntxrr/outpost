import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import HomeScreen from '../app/index';
import { ThemeProvider } from '../src/theme';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

describe('HomeScreen scaffold', () => {
  it('renders the Outpost scaffold with resolved design tokens', async () => {
    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="tokyo-night" initialMode="dark" initialSurface="inset">
          <HomeScreen />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('Outpost')).toBeTruthy();
    expect(screen.getByTestId('outpost-theme-summary').props.children).toContain('Tokyo Night');
    expect(screen.getByTestId('outpost-theme-summary').props.children).toContain('dark');
  });
});
