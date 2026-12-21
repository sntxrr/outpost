/**
 * Node stand-in for `@/core` in the integration suites. Some modules pair pure API
 * helpers with React hooks that read the app runtime; the suites call only the pure
 * helpers, so the runtime hooks here report "no runtime" instead of loading React Native.
 */
export function useOptionalCoreRuntime(): null {
  return null;
}

export function useOptionalMobileRuntime(): null {
  return null;
}
