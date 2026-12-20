import * as Haptics from 'expo-haptics';
import React, { useEffect, useRef } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, {
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

/** Quick squeeze before the pop (ms). */
export const TASK_CHECK_PRESS_DURATION_MS = 70;

/** Scale the check squeezes to before popping. */
export const TASK_CHECK_PRESS_SCALE = 0.82;

/** Peak scale of the pop. */
export const TASK_CHECK_POP_SCALE = 1.22;

/** Bouncy settle back to 1 after the pop. */
export const TASK_CHECK_SETTLE_SPRING = {
  damping: 9,
  stiffness: 320,
  mass: 0.7,
  overshootClamping: false,
  reduceMotion: ReduceMotion.System,
} as const;

/** Ring burst: grows from the check and fades out (ms). */
export const TASK_CHECK_RING_DURATION_MS = 420;
export const TASK_CHECK_RING_MAX_SCALE = 1.9;

export interface TaskCheckMotionProps {
  /** Whether the task is done. The motion plays only when this turns from false to true. */
  readonly checked: boolean;
  /** The checkbox / check glyph to animate. */
  readonly children: React.ReactNode;
  /** Ring color for the burst (usually the accent or success color). Omit for no ring. */
  readonly ringColor?: string;
  /** Ring diameter in points (default 26). */
  readonly ringSize?: number;
  /** Play a success haptic on check-off (default true). */
  readonly haptics?: boolean;
  /** Turn the motion off entirely (e.g. multi-select mode). Default true. */
  readonly enabled?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Rewarding check-off motion for Tasks (Tasks App and the Tasks calendar): when a task is
 * ticked, the check squeezes, pops past full size, settles with a bounce, and a soft ring
 * bursts outward, with a success haptic. It never plays on first render or when a task is
 * un-ticked, so lists that load already-done tasks stay calm. Honors the system
 * Reduce Motion setting.
 */
export function TaskCheckMotion({
  checked,
  children,
  ringColor,
  ringSize = 26,
  haptics = true,
  enabled = true,
  style,
  testID,
}: TaskCheckMotionProps) {
  const scale = useSharedValue(1);
  const ringScale = useSharedValue(0.6);
  const ringOpacity = useSharedValue(0);
  const previousCheckedRef = useRef(checked);

  useEffect(() => {
    const wasChecked = previousCheckedRef.current;
    previousCheckedRef.current = checked;
    if (!enabled || wasChecked || !checked) {
      return;
    }

    scale.value = withSequence(
      withTiming(TASK_CHECK_PRESS_SCALE, {
        duration: TASK_CHECK_PRESS_DURATION_MS,
        reduceMotion: ReduceMotion.System,
      }),
      withSpring(TASK_CHECK_POP_SCALE, { ...TASK_CHECK_SETTLE_SPRING, damping: 14 }),
      withSpring(1, TASK_CHECK_SETTLE_SPRING),
    );

    if (ringColor) {
      ringScale.value = 0.6;
      ringOpacity.value = 0.55;
      ringScale.value = withTiming(TASK_CHECK_RING_MAX_SCALE, {
        duration: TASK_CHECK_RING_DURATION_MS,
        reduceMotion: ReduceMotion.System,
      });
      ringOpacity.value = withTiming(0, {
        duration: TASK_CHECK_RING_DURATION_MS,
        reduceMotion: ReduceMotion.System,
      });
    }

    if (haptics) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
        () => undefined,
      );
    }
  }, [checked, enabled, haptics, ringColor, ringOpacity, ringScale, scale]);

  const checkStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));
  const ringStyle = useAnimatedStyle(() => ({
    opacity: ringOpacity.value,
    transform: [{ scale: ringScale.value }],
  }));

  return (
    <View testID={testID} style={[styles.root, style]}>
      {ringColor ? (
        <Animated.View
          pointerEvents="none"
          testID={testID ? `${testID}-ring` : undefined}
          style={[
            styles.ring,
            {
              width: ringSize,
              height: ringSize,
              borderRadius: ringSize / 2,
              borderColor: ringColor,
            },
            ringStyle,
          ]}
        />
      ) : null}
      <Animated.View testID={testID ? `${testID}-check` : undefined} style={checkStyle}>
        {children}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  ring: {
    position: 'absolute',
    borderWidth: 2,
  },
});
