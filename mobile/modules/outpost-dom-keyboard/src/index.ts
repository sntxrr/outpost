import { requireOptionalNativeModule } from 'expo-modules-core';

interface NativeOutpostDomKeyboardModule {
  enableProgrammaticFocusKeyboard(): Promise<boolean>;
}

let pending: Promise<boolean> | null = null;

/**
 * Lets Outpost's Expo DOM editors raise the iOS keyboard when they focus from
 * code (a sheet opening with the cursor at the end of the text). Safe to call
 * many times; resolves false where the native module is absent (Android, Jest,
 * web) or the patch could not be installed.
 */
export function enableDomEditorProgrammaticKeyboard(): Promise<boolean> {
  if (pending) return pending;
  const native = requireOptionalNativeModule<NativeOutpostDomKeyboardModule>('OutpostDomKeyboard');
  if (!native) return Promise.resolve(false);
  pending = native.enableProgrammaticFocusKeyboard().catch(() => {
    pending = null;
    return false;
  });
  return pending;
}
