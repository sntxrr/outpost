import { requireOptionalNativeModule } from 'expo-modules-core';

export interface NativeHardwareKeyShortcutPayload {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
}

export interface NativeKeyboardShortcutsSubscription {
  remove(): void;
}

export interface NativeOutpostKeyboardShortcutsModule {
  addListener(
    eventName: 'onHardwareKeyShortcut',
    listener: (payload: NativeHardwareKeyShortcutPayload) => void,
  ): NativeKeyboardShortcutsSubscription;
}

let testNativeModuleOverride: NativeOutpostKeyboardShortcutsModule | null | undefined;

export function setOutpostKeyboardShortcutsNativeModuleForTests(
  mod: NativeOutpostKeyboardShortcutsModule | null | undefined,
): void {
  testNativeModuleOverride = mod;
}

function getNativeModule(): NativeOutpostKeyboardShortcutsModule | null {
  if (testNativeModuleOverride !== undefined) {
    return testNativeModuleOverride;
  }
  return requireOptionalNativeModule<NativeOutpostKeyboardShortcutsModule>(
    'OutpostKeyboardShortcuts',
  );
}

/**
 * Subscribes to native iPadOS `UIKeyCommand` (`Cmd+K`) and Android hardware
 * keyboard (`Ctrl+K` / `Meta+K`) shortcut events. Returns an unsubscribe callback
 * and safely no-ops when the native module is absent (e.g. Jest or Expo Go).
 */
export function subscribeNativeHardwareKeyShortcuts(
  listener: (payload: NativeHardwareKeyShortcutPayload) => void,
  nativeModule: NativeOutpostKeyboardShortcutsModule | null = getNativeModule(),
): () => void {
  if (!nativeModule || typeof nativeModule.addListener !== 'function') {
    return () => {};
  }
  const sub = nativeModule.addListener('onHardwareKeyShortcut', listener);
  return () => {
    sub.remove();
  };
}
