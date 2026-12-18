import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text } from 'react-native';

import { ThemeProvider, type SurfaceStyle } from '../theme';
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

  it('renders inset, hybrid, and flat distinctly on tablets', async () => {
    mockWindow(1024, 768);

    const renderSurface = async (surface: SurfaceStyle) => {
      const view = await render(
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface={surface}>
          <WorkSurface testID={`ws-${surface}`}>
            <SurfaceRow testID={`row-${surface}`}>
              <Text>Row</Text>
            </SurfaceRow>
          </WorkSurface>
        </ThemeProvider>,
      );
      const wsStyle = StyleSheet.flatten(screen.getByTestId(`ws-${surface}`).props.style);
      const rowStyle = StyleSheet.flatten(screen.getByTestId(`row-${surface}`).props.style);
      await view.unmount();
      return { wsStyle, rowStyle };
    };

    const inset = await renderSurface('inset');
    const hybrid = await renderSurface('hybrid');
    const flat = await renderSurface('flat');

    // Inset & Cards: outer margin, rounded sheet, shadow + carded rounded rows
    // Outer shadow View must not set overflow: 'hidden' or iOS clips drop shadows.
    expect(inset.wsStyle.margin).toBe(12);
    expect(inset.wsStyle.borderRadius).toBe(10);
    expect(inset.wsStyle.borderWidth).toBe(1);
    expect(inset.wsStyle.overflow).not.toBe('hidden');
    expect(inset.rowStyle.borderRadius).toBe(10);
    expect(inset.rowStyle.marginHorizontal).toBe(12);

    // Inset & Flat: outer margin + rounded sheet, but flat hairline-divided rows inside
    expect(hybrid.wsStyle.margin).toBe(12);
    expect(hybrid.wsStyle.borderRadius).toBe(10);
    expect(hybrid.rowStyle.borderRadius).toBe(0);
    expect(hybrid.rowStyle.marginHorizontal).toBe(0);
    expect(hybrid.rowStyle.borderBottomWidth).toBe(1);

    // Flat Architectural: full-bleed 0pt margin, 0pt radius, flat hairline rows
    expect(flat.wsStyle.margin).toBe(0);
    expect(flat.wsStyle.borderRadius).toBe(0);
    expect(flat.wsStyle.borderWidth).toBeUndefined();
    expect(flat.rowStyle.borderRadius).toBe(0);
    expect(flat.rowStyle.borderBottomWidth).toBe(1);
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

  it('shows two side-by-side panes on tablets >= 800pt and single pane with back control below 800pt', async () => {
    // Two-pane on 1024x768 tablet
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
    const listStyle = StyleSheet.flatten(
      screen.getByTestId('two-pane-layout-list-pane').props.style,
    );
    expect(listStyle.borderRadius).toBe(10);
    await tabletView.unmount();

    // Hybrid 2-pane renders a single sheet with a vertical hairline divider
    const hybridView = await render(
      <ThemeProvider initialSurface="hybrid">
        <TwoPaneLayout
          listPane={<Text>List pane content</Text>}
          detailPane={<Text>Detail pane content</Text>}
          hasSelection
        />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('two-pane-layout-divider')).toBeTruthy();
    await hybridView.unmount();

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
