import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export const OUTPOST_BACKGROUND_REFRESH_MODULE_NAME = 'OutpostBackgroundRefresh';

export const OUTPOST_BACKGROUND_REFRESH_STATUS = {
  Restricted: 1,
  Available: 2,
} as const;

export type OutpostBackgroundRefreshStatusCode =
  (typeof OUTPOST_BACKGROUND_REFRESH_STATUS)[keyof typeof OUTPOST_BACKGROUND_REFRESH_STATUS];

export interface OutpostBackgroundRefreshRegisterOptions {
  /** Daytime iOS `BGAppRefreshTask` and Android `PeriodicWorkRequest` interval (minutes, >= 15). */
  readonly minimumInterval?: number;
  /** Heavier overnight/charging iOS `BGProcessingTask` interval (minutes, >= 15). */
  readonly processingInterval?: number;
  /** Whether iOS `BGProcessingTask` requests external power (default `true`). */
  readonly processingRequiresExternalPower?: boolean;
}

export interface OutpostBackgroundRefreshExpirationEvent {
  readonly trigger?: string;
}

interface OutpostBackgroundRefreshNativeModule {
  getStatusAsync(): Promise<number>;
  registerTaskAsync(taskName: string, options: Record<string, unknown>): Promise<void>;
  unregisterTaskAsync(taskName: string): Promise<void>;
  addListener?(
    eventName: 'onTasksExpired',
    listener: (event: OutpostBackgroundRefreshExpirationEvent) => void,
  ): EventSubscription;
}

function getNativeModule(): OutpostBackgroundRefreshNativeModule | null {
  return requireOptionalNativeModule<OutpostBackgroundRefreshNativeModule>(
    OUTPOST_BACKGROUND_REFRESH_MODULE_NAME,
  );
}

export function isOutpostBackgroundRefreshAvailable(): boolean {
  return getNativeModule() !== null;
}

export async function getStatusAsync(): Promise<number> {
  const native = getNativeModule();
  if (!native || typeof native.getStatusAsync !== 'function') {
    return OUTPOST_BACKGROUND_REFRESH_STATUS.Restricted;
  }
  try {
    return await native.getStatusAsync();
  } catch {
    return OUTPOST_BACKGROUND_REFRESH_STATUS.Restricted;
  }
}

export async function registerTaskAsync(
  taskName: string,
  options: OutpostBackgroundRefreshRegisterOptions = {},
): Promise<void> {
  const native = getNativeModule();
  if (!native || typeof native.registerTaskAsync !== 'function') {
    return;
  }
  await native.registerTaskAsync(taskName, { ...options });
}

export async function unregisterTaskAsync(taskName: string): Promise<void> {
  const native = getNativeModule();
  if (!native || typeof native.unregisterTaskAsync !== 'function') {
    return;
  }
  await native.unregisterTaskAsync(taskName);
}

export function addExpirationListener(
  listener: (event?: OutpostBackgroundRefreshExpirationEvent) => void,
): { remove(): void } {
  const native = getNativeModule();
  if (!native || typeof native.addListener !== 'function') {
    return { remove: () => undefined };
  }
  try {
    return native.addListener('onTasksExpired', listener);
  } catch {
    return { remove: () => undefined };
  }
}
