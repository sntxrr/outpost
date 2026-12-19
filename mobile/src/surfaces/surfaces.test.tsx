import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text } from 'react-native';

import { ThemeProvider } from '../theme';
import { SurfaceRow } from './SurfaceCard';
import { TwoPaneLayout } from './TwoPaneLayout';
import { WorkSurface } from './WorkSurface';

function mockWindow(width: number, height: number) {
  return jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
}

describe('Surface primitives', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders unified Flat Architectural surfaces on tablets regardless of saved Surface style', async () => {
    mockWindow(1024, 768);

    for (const saved of ['inset', 'hybrid', 'flat'] as const) {
      const view = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface={saved}>
          <WorkSurface testID={`ws-${saved}`}>
            <SurfaceRow testID={`row-${saved}`}>
              <Text>Row</Text>
            </SurfaceRow>
          </WorkSurface>
        </ThemeProvider>,
      );
      const wsStyle = StyleSheet.flatten(screen.getByTestId(`ws-${saved}`).props.style);
      const rowStyle = StyleSheet.flatten(screen.getByTestId(`row-${saved}`).props.style);

      // Flat Architectural: full-bleed 0pt margin, 0pt radius, flat hairline rows
      expect(wsStyle.margin).toBe(0);
      expect(wsStyle.borderRadius).toBe(0);
      expect(wsStyle.borderWidth).toBeUndefined();
      expect(rowStyle.borderRadius).toBe(0);
      expect(rowStyle.marginHorizontal).toBe(0);
      expect(rowStyle.borderBottomWidth).toBe(1);

      await view.unmount();
    }
  });

  it('forces the edge-to-edge single phone look on phones regardless of saved Surface style', async () => {
    mockWindow(375, 667);

    for (const saved of ['inset', 'hybrid', 'flat'] as const) {
      const view = await render(
        <ThemeProvider initialPaletteId="cobalt" initialMode="dark" initialSurface={saved}>
          <WorkSurface testID="phone-ws">
            <SurfaceRow testID="phone-row">
              <Text>Item</Text>
            </SurfaceRow>
          </WorkSurface>
        </ThemeProvider>,
      );

      const wsStyle = StyleSheet.flatten(screen.getByTestId('phone-ws').props.style);
      const rowStyle = StyleSheet.flatten(screen.getByTestId('phone-row').props.style);

      expect(wsStyle.margin).toBe(0);
      expect(wsStyle.borderRadius).toBe(0);
      expect(rowStyle.borderRadius).toBe(0);
      expect(rowStyle.paddingHorizontal).toBe(12);
      expect(rowStyle.borderBottomWidth).toBe(1);

      await view.unmount();
    }
  });

  it('shows two side-by-side Flat Architectural panes on tablets >= 800pt and single pane with back control below 800pt', async () => {
    // Two-pane on 1024x768 tablet (always Flat Architectural with a hairline vertical divider)
    mockWindow(1024, 768);
    const tabletView = await render(
      <ThemeProvider initialSurface="inset">
        <TwoPaneLayout
          listPane={<Text>List pane content</Text>}
          detailPane={<Text>Detail pane content</Text>}
          hasSelection
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('two-pane-layout-list-pane')).toBeTruthy();
    expect(screen.getByTestId('two-pane-layout-detail-pane')).toBeTruthy();
    expect(screen.getByTestId('two-pane-layout-divider')).toBeTruthy();
    const listStyle = StyleSheet.flatten(
      screen.getByTestId('two-pane-layout-list-pane').props.style,
    );
    expect(listStyle.borderRadius).toBeUndefined();
    await tabletView.unmount();

    // Single-pane on 375x667 phone
    jest.restoreAllMocks();
    mockWindow(375, 667);
    const onBack = jest.fn();
    await render(
      <ThemeProvider initialSurface="inset">
        <TwoPaneLayout
          listPane={<Text>List pane content</Text>}
          detailPane={<Text>Detail pane content</Text>}
          hasSelection
          isDetailOpen
          onBack={onBack}
          backLabel="Inbox"
        />
      </ThemeProvider>,
    );

    expect(screen.queryByTestId('two-pane-layout-list-pane')).toBeNull();
    expect(screen.getByTestId('two-pane-layout-detail-pane')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('two-pane-layout-back-button'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
