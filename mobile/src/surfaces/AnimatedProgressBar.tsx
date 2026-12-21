import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { useTheme } from '../theme';

/** Default smooth interpolation duration (ms) for forward progress updates. */
export const PROGRESS_BAR_DURATION_MS = 220;

/** Default track height in pt/dp. */
export const PROGRESS_BAR_DEFAULT_HEIGHT = 4;

const MAX_STORE_ENTRIES = 500;

interface MonotonicProgressEntry {
  readonly value: number;
  readonly resetKey: string | number | undefined;
}

const monotonicProgressStore = new Map<string, MonotonicProgressEntry>();

export interface ResolveMonotonicProgressOptions {
  /**
   * Optional generation/attempt token. Changing `resetKey` resets the stored
   * high-water mark to the newly clamped value.
   */
  readonly resetKey?: string | number;
  /** When `true`, allows progress to step backward without resetting. Defaults to `false`. */
  readonly allowRegression?: boolean;
}

/** Clamps arbitrary numeric progress input into `[0, 1]` (non-finite -> `0`). */
export function clampProgress(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function computeMonotonicValue(
  previous: MonotonicProgressEntry | undefined,
  nextClamped: number,
  options?: ResolveMonotonicProgressOptions,
): number {
  if (!previous) {
    return nextClamped;
  }
  if (options?.allowRegression) {
    return nextClamped;
  }
  if (previous.resetKey !== options?.resetKey) {
    return nextClamped;
  }
  return Math.max(previous.value, nextClamped);
}

/**
 * Pure read-only preview of what `resolveMonotonicProgress` will return for
 * `key`, without mutating the in-memory store.
 */
function peekMonotonicProgress(
  key: string,
  nextValue: number,
  options?: ResolveMonotonicProgressOptions,
): number {
  return computeMonotonicValue(
    monotonicProgressStore.get(key),
    clampProgress(nextValue),
    options,
  );
}

/**
 * Advances and stores the in-memory monotonic high-water mark for `key`.
 * Prevents stale SQLite or throttled polling snapshots from making download or
 * job progress bars step backward mid-transfer (even across remounts).
 */
export function resolveMonotonicProgress(
  key: string,
  nextValue: number,
  options?: ResolveMonotonicProgressOptions,
): number {
  const clamped = clampProgress(nextValue);
  const previous = monotonicProgressStore.get(key);
  const resolved = computeMonotonicValue(previous, clamped, options);

  if (!previous && monotonicProgressStore.size >= MAX_STORE_ENTRIES) {
    const oldestKey = monotonicProgressStore.keys().next().value;
    if (oldestKey !== undefined) {
      monotonicProgressStore.delete(oldestKey);
    }
  }
  // Refresh insertion order so active keys are not evicted while in flight.
  if (previous) {
    monotonicProgressStore.delete(key);
  }
  monotonicProgressStore.set(key, {
    value: resolved,
    resetKey: options?.resetKey,
  });
  return resolved;
}

/** Reads the currently stored monotonic high-water mark for `key`, if any. */
export function getMonotonicProgress(key: string): number | undefined {
  return monotonicProgressStore.get(key)?.value;
}

/** Clears the stored high-water mark for a single transfer/item key. */
export function resetMonotonicProgress(key: string): void {
  monotonicProgressStore.delete(key);
}

/** Clears all stored monotonic progress entries (primarily for tests/sign-out). */
export function clearMonotonicProgressStore(): void {
  monotonicProgressStore.clear();
}

export interface AnimatedProgressBarProps {
  /** Normalized progress in `[0, 1]`. Non-finite and out-of-range values are clamped. */
  readonly progress: number;
  /**
   * Optional transfer or job ID. When set, the monotonic high-water mark is kept
   * in memory across unmounts/remounts (e.g. `FlatList` recycling or closing and
   * reopening the Transfers sheet) so stale snapshots never jump backward.
   */
  readonly progressKey?: string;
  /**
   * Optional generation or retry token. Changing `resetKey` resets the high-water
   * mark immediately to the new `progress`.
   */
  readonly resetKey?: string | number;
  /** Opt out of monotonic clamping when backward motion is intentional (default `false`). */
  readonly allowRegression?: boolean;
  /** Bar thickness in pt/dp (default `4`). */
  readonly height?: number;
  /** Track background color (defaults to `colors.borderHairline`). */
  readonly trackColor?: string;
  /** Fill color (defaults to `colors.accent`). */
  readonly fillColor?: string;
  /** Corner radius (defaults to `radii.xs`). */
  readonly borderRadius?: number;
  /** Interpolation duration in ms (default `220`). */
  readonly durationMs?: number;
  /** Explicit Reduced Motion override; defaults to `ReduceMotion.System`. */
  readonly reduceMotion?: boolean;
  readonly accessibilityLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Shared monotonic progress bar with smooth Reanimated width interpolation
 * respecting system Reduce Motion (ADR-0035, ADR-0038).
 */
export function AnimatedProgressBar({
  progress,
  progressKey,
  resetKey,
  allowRegression = false,
  height = PROGRESS_BAR_DEFAULT_HEIGHT,
  trackColor,
  fillColor,
  borderRadius,
  durationMs = PROGRESS_BAR_DURATION_MS,
  reduceMotion = false,
  accessibilityLabel = 'Progress',
  style,
  testID = 'animated-progress-bar',
}: AnimatedProgressBarProps) {
  const { theme } = useTheme();
  const { colors, radii } = theme;
  const clamped = clampProgress(progress);

  // Component-local monotonic state when no `progressKey` is supplied.
  const [localState, setLocalState] = useState<{
    readonly resetKey: string | number | undefined;
    readonly value: number;
  }>(() => ({ resetKey, value: clamped }));

  let effectiveProgress: number;
  if (progressKey !== undefined) {
    effectiveProgress = peekMonotonicProgress(progressKey, clamped, {
      resetKey,
      allowRegression,
    });
  } else {
    const resetChanged = localState.resetKey !== resetKey;
    const nextLocal =
      resetChanged || allowRegression
        ? clamped
        : Math.max(localState.value, clamped);
    if (resetChanged || nextLocal !== localState.value) {
      setLocalState({ resetKey, value: nextLocal });
    }
    effectiveProgress = nextLocal;
  }

  // Commit keyed high-water mark synchronously after render so rapid unmount/remount
  // preserves the latest value without mutating shared state during render.
  useLayoutEffect(() => {
    if (progressKey !== undefined) {
      resolveMonotonicProgress(progressKey, clamped, {
        resetKey,
        allowRegression,
      });
    }
  }, [progressKey, clamped, resetKey, allowRegression]);

  const animatedProgress = useSharedValue(effectiveProgress);
  const previousRef = useRef<{
    readonly value: number;
    readonly progressKey: string | undefined;
    readonly resetKey: string | number | undefined;
  }>({
    value: effectiveProgress,
    progressKey,
    resetKey,
  });

  const reduceMotionMode = reduceMotion
    ? ReduceMotion.Always
    : ReduceMotion.System;

  useEffect(() => {
    const prev = previousRef.current;
    const contextReset =
      prev.progressKey !== progressKey || prev.resetKey !== resetKey;
    previousRef.current = {
      value: effectiveProgress,
      progressKey,
      resetKey,
    };

    if (contextReset) {
      cancelAnimation(animatedProgress);
      animatedProgress.value = effectiveProgress;
      return;
    }

    if (prev.value === effectiveProgress) {
      return;
    }

    animatedProgress.value = withTiming(effectiveProgress, {
      duration: Math.max(0, durationMs),
      reduceMotion: reduceMotionMode,
    });
  }, [
    animatedProgress,
    durationMs,
    effectiveProgress,
    progressKey,
    reduceMotionMode,
    resetKey,
  ]);

  useEffect(() => {
    return () => {
      cancelAnimation(animatedProgress);
    };
  }, [animatedProgress]);

  const fillAnimatedStyle = useAnimatedStyle(() => ({
    width: `${Math.round(animatedProgress.value * 1000) / 10}%`,
  }));

  const resolvedRadius = borderRadius ?? radii.xs;
  const percent = Math.round(effectiveProgress * 100);

  return (
    <View
      testID={testID}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={[
        styles.track,
        {
          height,
          borderRadius: resolvedRadius,
          backgroundColor: trackColor ?? colors.borderHairline,
        },
        style,
      ]}
    >
      <Animated.View
        testID={`${testID}-fill`}
        style={[
          styles.fill,
          {
            borderRadius: resolvedRadius,
            backgroundColor: fillColor ?? colors.accent,
          },
          fillAnimatedStyle,
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    width: '100%',
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
  },
});
