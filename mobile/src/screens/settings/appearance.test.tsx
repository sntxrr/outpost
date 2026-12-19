import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  paletteIds,
  paletteNames,
  ThemeProvider,
  useTheme,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '@/theme';

import { AppearanceScreen } from './AppearanceScreen';

function ThemeProbe() {
  const { paletteId, mode, colorScheme, surface, effectiveSurface, isPhone } =
    useTheme();
  return (
    <Text testID="theme-probe">
      {`${paletteId}|${mode}|${colorScheme}|${surface}|${effectiveSurface}|${isPhone ? 'phone' : 'tablet'}`}
    </Text>
  );
}

async function renderAppearance(options: {
  width: number;
  height: number;
  initialPaletteId?: PaletteId;
  initialMode?: ModePreference;
  initialSurface?: SurfaceStyle;
}) {
  const {
    width,
    height,
    initialPaletteId = 'graphite',
    initialMode = 'light',
    initialSurface = 'inset',
  } = options;

  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  const initialMetrics = {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };

  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId={initialPaletteId}
        initialMode={initialMode}
        initialSurface={initialSurface}
      >
        <ThemeProbe />
        <AppearanceScreen />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Settings -> AppearanceScreen', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('switches Light/Dark/System mode and all 14 palettes live on tablet without showing a Surface picker', async () => {
    await renderAppearance({
      width: 1024,
      height: 768,
      initialPaletteId: 'graphite',
      initialMode: 'light',
      initialSurface: 'inset',
    });

    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|light|light|inset|flat|tablet',
    );
    expect(screen.getByTestId('settings-profile-header')).toBeTruthy();
    expect(screen.getByText('Maya Lin')).toBeTruthy();
    expect(screen.queryByTestId('appearance-surface-picker')).toBeNull();
    expect(screen.queryByTestId('appearance-phone-surface-notice')).toBeNull();

    // Switch color mode: Light -> Dark -> System.
    await fireEvent.press(screen.getByTestId('appearance-mode-dark'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|dark|dark|inset|flat|tablet',
    );
    expect(
      screen.getByTestId('appearance-mode-dark').props.accessibilityState,
    ).toEqual({ selected: true });

    await fireEvent.press(screen.getByTestId('appearance-mode-system'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|system|light|inset|flat|tablet',
    );

    await fireEvent.press(screen.getByTestId('appearance-mode-light'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|light|light|inset|flat|tablet',
    );

    // Confirm all 14 Outpost palettes render and update useTheme() live on tap.
    expect(paletteIds).toHaveLength(14);
    for (const id of paletteIds) {
      const swatch = screen.getByTestId(`appearance-palette-${id}`);
      expect(swatch.props.accessibilityRole).toBe('radio');
      expect(swatch.props.accessibilityLabel).toBe(`${paletteNames[id]} palette`);
      expect(screen.getByTestId(`palette-preview-${id}`)).toBeTruthy();
    }

    await fireEvent.press(screen.getByTestId('appearance-palette-tokyo-night'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'tokyo-night|light|light|inset|flat|tablet',
    );
    expect(screen.getByTestId('appearance-summary-palette').props.children).toBe(
      'Tokyo Night',
    );

    await fireEvent.press(screen.getByTestId('appearance-palette-ethereal'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'ethereal|light|light|inset|flat|tablet',
    );

    // Future Wave 0 Stage B sections navigate cleanly without dead buttons.
    await fireEvent.press(screen.getByTestId('settings-stage-b-security'));
    expect(screen.getByText(/Arrives in Wave 0 Stage B/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('settings-nav-appearance'));
    expect(screen.getByTestId('appearance-palette-grid')).toBeTruthy();
  });

  it('hides the tablet Surface style picker on phones where the single phone look always applies', async () => {
    await renderAppearance({
      width: 375,
      height: 667,
      initialPaletteId: 'graphite',
      initialMode: 'light',
      initialSurface: 'inset',
    });

    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|light|light|inset|phone|phone',
    );
    expect(screen.queryByTestId('appearance-surface-picker')).toBeNull();
    expect(screen.queryByTestId('appearance-surface-flat')).toBeNull();

    // Color mode and 14 palettes still work normally on phones.
    await fireEvent.press(screen.getByTestId('appearance-mode-dark'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|dark|dark|inset|phone|phone',
    );

    // Stage B rows expand inline on single-pane phone.
    expect(screen.queryByTestId('settings-stage-b-detail-storage')).toBeNull();
    await fireEvent.press(screen.getByTestId('settings-stage-b-storage'));
    expect(screen.getByTestId('settings-stage-b-detail-storage')).toBeTruthy();
  });
});
