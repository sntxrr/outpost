import { render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import {
  AnimatedProgressBar,
  clampProgress,
  clearMonotonicProgressStore,
  getMonotonicProgress,
  resetMonotonicProgress,
  resolveMonotonicProgress,
} from './AnimatedProgressBar';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider initialMode="light">{ui}</ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('AnimatedProgressBar', () => {
  beforeEach(() => {
    clearMonotonicProgressStore();
    jest.clearAllMocks();
  });

  it('clamps non-finite, negative, and >1 values into [0, 1]', () => {
    expect(clampProgress(-0.5)).toBe(0);
    expect(clampProgress(Number.NaN)).toBe(0);
    expect(clampProgress(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampProgress(0.42)).toBe(0.42);
    expect(clampProgress(1.8)).toBe(1);
  });

  it('tracks monotonic high-water marks per key and resets when resetKey or resetMonotonicProgress is used', () => {
    expect(resolveMonotonicProgress('dl-1', 0.25)).toBe(0.25);
    expect(resolveMonotonicProgress('dl-1', 0.6)).toBe(0.6);
    // Stale lower snapshot cannot step backward.
    expect(resolveMonotonicProgress('dl-1', 0.45)).toBe(0.6);
    expect(getMonotonicProgress('dl-1')).toBe(0.6);

    // Different key tracks independently.
    expect(resolveMonotonicProgress('dl-2', 0.15)).toBe(0.15);
    expect(getMonotonicProgress('dl-1')).toBe(0.6);

    // Changing resetKey resets the high-water mark cleanly.
    expect(resolveMonotonicProgress('dl-1', 0.1, { resetKey: 'attempt-2' })).toBe(0.1);
    expect(resolveMonotonicProgress('dl-1', 0.05, { resetKey: 'attempt-2' })).toBe(0.1);

    // Explicit reset clears stored high-water mark.
    resetMonotonicProgress('dl-1');
    expect(getMonotonicProgress('dl-1')).toBeUndefined();
    expect(resolveMonotonicProgress('dl-1', 0.05)).toBe(0.05);
  });

  it('never regresses fill width across stale updates and remounts for the same progressKey', async () => {
    const view = await renderWithProviders(
      <AnimatedProgressBar progress={0.4} progressKey="transfer-42" testID="dl-bar" />,
    );

    expect(screen.getByTestId('dl-bar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 40,
    });
    expect(StyleSheet.flatten(screen.getByTestId('dl-bar-fill').props.style).width).toBe('40%');

    // Advance forward to 0.72 -> animates smoothly via withTiming.
    const withTimingSpy = Reanimated.withTiming as jest.Mock;
    withTimingSpy.mockClear();
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <AnimatedProgressBar progress={0.72} progressKey="transfer-42" testID="dl-bar" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('dl-bar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 72,
    });
    expect(withTimingSpy).toHaveBeenCalledWith(0.72, expect.any(Object));

    // Stale SQLite snapshot regresses to 0.55 -> bar holds 72% and triggers no animation.
    withTimingSpy.mockClear();
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <AnimatedProgressBar progress={0.55} progressKey="transfer-42" testID="dl-bar" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('dl-bar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 72,
    });
    expect(withTimingSpy).not.toHaveBeenCalled();

    // Unmount and remount (e.g. FlatList recycle or closing/reopening Transfers sheet) with stale 0.5 -> still 72%.
    await view.unmount();
    await renderWithProviders(
      <AnimatedProgressBar progress={0.5} progressKey="transfer-42" testID="dl-bar" />,
    );
    expect(screen.getByTestId('dl-bar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 72,
    });
    expect(StyleSheet.flatten(screen.getByTestId('dl-bar-fill').props.style).width).toBe('72%');
  });

  it('resets monotonic progress when resetKey changes and supports local non-regressing mode without progressKey', async () => {
    const withTimingSpy = Reanimated.withTiming as jest.Mock;
    const cancelSpy = Reanimated.cancelAnimation as jest.Mock;

    const view = await renderWithProviders(
      <AnimatedProgressBar progress={0.65} resetKey={1} testID="local-bar" />,
    );
    expect(screen.getByTestId('local-bar').props.accessibilityValue.now).toBe(65);

    // Without resetKey change, lower value is clamped to high-water mark.
    withTimingSpy.mockClear();
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <AnimatedProgressBar progress={0.3} resetKey={1} testID="local-bar" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('local-bar').props.accessibilityValue.now).toBe(65);
    expect(withTimingSpy).not.toHaveBeenCalled();

    // Changing resetKey cancels any in-flight animation and resets immediately to 0.1 without animating backward.
    cancelSpy.mockClear();
    withTimingSpy.mockClear();
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <AnimatedProgressBar progress={0.1} resetKey={2} testID="local-bar" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('local-bar').props.accessibilityValue.now).toBe(10);
    expect(cancelSpy).toHaveBeenCalled();
    expect(withTimingSpy).not.toHaveBeenCalled();
  });

  it('uses Reanimated withTiming and honors Reduce Motion', async () => {
    const withTimingSpy = Reanimated.withTiming as jest.Mock;

    const view = await renderWithProviders(
      <AnimatedProgressBar progress={0.2} progressKey="rm-1" testID="rm-bar" />,
    );

    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <AnimatedProgressBar progress={0.5} progressKey="rm-1" testID="rm-bar" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(withTimingSpy).toHaveBeenCalledWith(
      0.5,
      expect.objectContaining({
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    withTimingSpy.mockClear();

    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <AnimatedProgressBar progress={0.8} progressKey="rm-1" reduceMotion testID="rm-bar" />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(withTimingSpy).toHaveBeenCalledWith(
      0.8,
      expect.objectContaining({
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
    );
  });
});
