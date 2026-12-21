import type { DOMProps } from 'expo/dom';
import React, { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

import { enableDomEditorProgrammaticKeyboard } from '../../modules/outpost-dom-keyboard/src';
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
 * - Lets a focus from code raise the keyboard (`keyboardDisplayRequiresUserAction: false`),
 *   so an editor that opens with `autoFocus` is ready to type. `@expo/dom-webview`
 *   ignores this prop on iOS, so `WarmDomEditorHost` also turns on the
 *   `outpost-dom-keyboard` native patch, which does the same for DOM editors only.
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
    keyboardDisplayRequiresUserAction: false,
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
  /**
   * Holds off mounting the web view while true (for example, a hidden sheet
   * whose warm slot belongs to another sheet). Once mounted it stays mounted.
   */
  readonly deferMount?: boolean;
  readonly onRecover?: () => void;
}): WarmDomLifecycleState {
  const warmImmediately = options?.warmImmediately ?? false;
  const deferMount = options?.deferMount ?? false;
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
      mountStartedAtRef.current ??= Date.now();
      return;
    }
    if (deferMount) return;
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
  }, [deferMount, mounted]);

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

/**
 * Warm web view slots. Phones and active tabs use `primary`; tablet `Workbench`
 * keeps `workbench` so its `Scratchpad` stays instant while a Note is open
 * underneath; `OverlayDetailHost` (`NoteOverlayPane`, embedded Drive `.md`) uses
 * `overlay` so opening a note in an overlay never contends with or clobbers the
 * active tab's editor.
 */
export type WarmDomHostSlot = 'primary' | 'workbench' | 'overlay';

export const MAX_WARM_DOM_HOSTS = 3;

export interface WarmDomHostRegistry {
  /** Claims `slot` for `owner`. Returns false when another owner holds it or both slots are taken. */
  claim(slot: WarmDomHostSlot, owner: string): boolean;
  release(slot: WarmDomHostSlot, owner: string): void;
  owner(slot: WarmDomHostSlot): string | null;
  activeCount(): number;
  /** Calls `listener` whenever a slot changes hands. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
}

export function createWarmDomHostRegistry(): WarmDomHostRegistry {
  const owners = new Map<WarmDomHostSlot, string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  };
  return {
    claim(slot, owner) {
      const current = owners.get(slot);
      if (current === owner) return true;
      if (current !== undefined || owners.size >= MAX_WARM_DOM_HOSTS) return false;
      owners.set(slot, owner);
      notify();
      return true;
    },
    release(slot, owner) {
      if (owners.get(slot) !== owner) return;
      owners.delete(slot);
      notify();
    },
    owner: (slot) => owners.get(slot) ?? null,
    activeCount: () => owners.size,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** App-wide registry: at most one warm editor web view per slot. */
export const warmDomHostRegistry = createWarmDomHostRegistry();

/**
 * Claims a warm web view slot while the calling component is mounted.
 * Returns whether this component owns the slot. A second sheet asking for a
 * slot that is already in use waits: it mounts its web view on first use, and
 * takes the slot over as soon as the current owner unmounts.
 *
 * The slot is only claimed from an effect, so a render React throws away
 * never holds one.
 */
export function useWarmDomHostSlot(
  slot: WarmDomHostSlot,
  registry: WarmDomHostRegistry = warmDomHostRegistry,
): boolean {
  const owner = useId();
  useEffect(() => {
    const tryClaim = () => {
      if (registry.owner(slot) === null) registry.claim(slot, owner);
    };
    const unsubscribe = registry.subscribe(tryClaim);
    tryClaim();
    return () => {
      unsubscribe();
      registry.release(slot, owner);
    };
  }, [owner, registry, slot]);
  return useSyncExternalStore(
    registry.subscribe,
    () => registry.owner(slot) === owner,
    () => false,
  );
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
  useEffect(() => {
    void enableDomEditorProgrammaticKeyboard();
  }, []);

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
