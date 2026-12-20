import type { DOMProps } from 'expo/dom';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

export interface SecureDomPropsOptions {
  readonly bgCanvas: string;
  readonly scrollEnabled?: boolean;
  readonly bounces?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly containerStyle?: StyleProp<ViewStyle>;
}

/**
 * Shared locked-down `DOMProps` for every first-party Expo `"use dom"` editor
 * in Outpost (ADR-0035):
 * - Uses `@expo/dom-webview` (`useExpoDOMWebView: true`)
 * - Disables the JSI native-module eval bridge (`unstable_useExpoModulesBridge: false`)
 * - Hides the native iOS gray WebView keyboard accessory bar (`hideKeyboardAccessoryView: true`)
 * - Matches the WebView background to `--bg-canvas` to prevent white flashes
 */
export function createSecureDomProps({
  bgCanvas,
  scrollEnabled = true,
  bounces = true,
  style,
  containerStyle,
}: SecureDomPropsOptions): DOMProps {
  return {
    useExpoDOMWebView: true,
    unstable_useExpoModulesBridge: false,
    hideKeyboardAccessoryView: true,
    scrollEnabled,
    bounces,
    showsHorizontalScrollIndicator: false,
    overScrollMode: 'never',
    automaticallyAdjustContentInsets: false,
    contentInsetAdjustmentBehavior: 'never',
    style: style ? [{ flex: 1, backgroundColor: bgCanvas }, style] : { flex: 1, backgroundColor: bgCanvas },
    containerStyle: containerStyle
      ? [{ flex: 1, backgroundColor: bgCanvas }, containerStyle]
      : { flex: 1, backgroundColor: bgCanvas },
  };
}

export interface WarmDomLifecycleState {
  readonly mounted: boolean;
  readonly domReady: boolean;
  readonly warmDurationMs: number | null;
  readonly readyCount: number;
  readonly recoveryCount: number;
  readonly notifyDomReady: () => boolean;
}

/**
 * Coordinates lazy warm mounting (after initial screen interactions settle so
 * cold startup and tab switches stay smooth) and renderer-kill recovery:
 * any subsequent `DOM_READY` signal increments `recoveryCount` so the host
 * automatically re-pushes the latest React Native / SQLite draft into the
 * reloaded WebView.
 */
export function useWarmDomLifecycle(options?: {
  readonly warmImmediately?: boolean;
  readonly onRecover?: () => void;
}): WarmDomLifecycleState {
  const warmImmediately = options?.warmImmediately ?? false;
  const onRecoverRef = useRef(options?.onRecover);
  useEffect(() => {
    onRecoverRef.current = options?.onRecover;
  }, [options?.onRecover]);

  const [mounted, setMounted] = useState(warmImmediately);
  const [domReady, setDomReady] = useState(false);
  const [warmDurationMs, setWarmDurationMs] = useState<number | null>(null);
  const [readyCount, setReadyCount] = useState(0);
  const readyCountRef = useRef(0);
  const mountStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (mounted) {
      mountStartedAtRef.current = Date.now();
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const rafId = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        if (!cancelled) {
          mountStartedAtRef.current = Date.now();
          setMounted(true);
        }
      }, 0);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [mounted]);

  const notifyDomReady = useCallback((): boolean => {
    const startedAt = mountStartedAtRef.current ?? Date.now();
    const elapsed = Math.max(0, Date.now() - startedAt);
    const nextReadyCount = readyCountRef.current + 1;
    readyCountRef.current = nextReadyCount;
    const recovered = nextReadyCount > 1;
    setDomReady(true);
    setWarmDurationMs((prev) => (prev === null ? elapsed : prev));
    setReadyCount(nextReadyCount);
    if (recovered) {
      onRecoverRef.current?.();
    }
    return recovered;
  }, []);

  return {
    mounted,
    domReady,
    warmDurationMs,
    readyCount,
    recoveryCount: Math.max(0, readyCount - 1),
    notifyDomReady,
  };
}

export interface WarmDomEditorHostProps {
  readonly visible: boolean;
  readonly bgCanvas: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
  readonly children: React.ReactNode;
}

/**
 * Keeps a single pre-warmed Expo `"use dom"` editor WebView mounted across
 * compose/edit opens without ever using `display: 'none'` (which pauses
 * Android Chromium WebView JS/layout and re-introduces cold-start lag).
 */
export function WarmDomEditorHost({
  visible,
  bgCanvas,
  style,
  testID = 'warm-dom-editor-host',
  children,
}: WarmDomEditorHostProps) {
  return (
    <View
      testID={testID}
      pointerEvents={visible ? 'auto' : 'none'}
      importantForAccessibility={visible ? 'yes' : 'no-hide-descendants'}
      accessibilityElementsHidden={!visible}
      style={[
        visible ? styles.visibleHost : styles.parkedWarmHost,
        { backgroundColor: bgCanvas },
        style,
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  visibleHost: {
    flex: 1,
    opacity: 1,
  },
  // Parked warm: mounted offscreen with real layout dimensions and opacity 0
  // so Fabric/Android WebView keeps its native view tag + JS context alive
  // without clipping or culling the DomWebView.
  parkedWarmHost: {
    position: 'absolute',
    left: -10000,
    top: 0,
    width: '100%',
    height: 220,
    opacity: 0,
  },
});
