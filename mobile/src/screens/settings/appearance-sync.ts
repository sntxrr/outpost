import {
  getQuerySeq,
  recordQuerySeq,
  type OutpostApiClient,
  type components,
} from '@outpost/api-client';
import {
  paletteIds,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '@outpost/design-tokens';
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';

import type {
  PreFirstPaintAppearanceSnapshot,
  PreFirstPaintAppearanceStore,
} from '../../auth/wipe';
import type { SyncChangeItem } from '../../sync/types';

export type ServerPreferences = components['schemas']['Preferences'];
export type ServerPreferencePatch = components['schemas']['PreferencePatch'];

/**
 * Mobile Appearance patch payload. Explicitly omits `surface` so mobile sync
 * NEVER overwrites or resets a user's saved desktop Surface style preference (#1032).
 */
export interface MobileAppearancePatch {
  readonly paletteId?: PaletteId;
  readonly mode?: ModePreference;
}

export interface SyncedAppearanceState {
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  /** Saved desktop Surface style preserved untouched from server preferences (#1032). */
  readonly desktopSurface: SurfaceStyle;
  readonly etag: string | null;
}

export type FetchAppearanceResult =
  | {
      readonly status: 'ok';
      readonly appearance: SyncedAppearanceState;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type PatchAppearanceResult =
  | {
      readonly status: 'ok';
      readonly appearance: SyncedAppearanceState;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: SyncedAppearanceState | null;
      readonly latestPreferences: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export const APPEARANCE_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;
const APPEARANCE_PREFERENCES_QUERY_HASH = hashKey(APPEARANCE_PREFERENCES_QUERY_KEY);

const inFlightAppearancePatches = new WeakMap<OutpostApiClient, number>();

/**
 * Returns true while `patchAppearancePreferences` is actively in flight for `apiClient`,
 * allowing live SSE/catch-up preference handlers to avoid racing mobile's own PATCH.
 */
export function hasInFlightAppearancePatch(apiClient: OutpostApiClient): boolean {
  return (inFlightAppearancePatches.get(apiClient) ?? 0) > 0;
}

const VALID_PALETTES = new Set<string>(paletteIds);
const VALID_MODES = new Set<string>(['system', 'light', 'dark']);
const VALID_SURFACES = new Set<string>(['inset', 'hybrid', 'flat']);

export function normalizeServerAppearance(
  prefs: Pick<ServerPreferences, 'theme' | 'mode' | 'surface' | 'etag'>,
  responseEtag?: string | null,
): SyncedAppearanceState {
  const paletteId: PaletteId = VALID_PALETTES.has(prefs.theme)
    ? (prefs.theme as PaletteId)
    : 'graphite';
  const mode: ModePreference = VALID_MODES.has(prefs.mode)
    ? (prefs.mode as ModePreference)
    : 'system';
  const desktopSurface: SurfaceStyle = VALID_SURFACES.has(prefs.surface)
    ? (prefs.surface as SurfaceStyle)
    : 'flat';
  const rawEtag = prefs.etag?.trim() || responseEtag?.trim() || null;

  return {
    paletteId,
    mode,
    desktopSurface,
    etag: rawEtag,
  };
}

/**
 * Converts a mobile Appearance change into a `PreferencePatch` containing ONLY
 * `theme` and/or `mode` — never `surface` (#1032 desktop surface preservation).
 */
export function buildMobilePreferencePatchBody(
  patch: MobileAppearancePatch,
): Pick<ServerPreferencePatch, 'theme' | 'mode'> {
  const body: Pick<ServerPreferencePatch, 'theme' | 'mode'> = {};
  if (patch.paletteId !== undefined && VALID_PALETTES.has(patch.paletteId)) {
    body.theme = patch.paletteId;
  }
  if (patch.mode !== undefined && VALID_MODES.has(patch.mode)) {
    body.mode = patch.mode;
  }
  return body;
}

function toPreFirstPaintSnapshot(
  appearance: SyncedAppearanceState,
): PreFirstPaintAppearanceSnapshot {
  return {
    paletteId: appearance.paletteId,
    mode: appearance.mode,
    desktopSurface: appearance.desktopSurface,
    etag: appearance.etag,
  };
}

function extractProblemMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.title === 'string' && record.title.trim()) {
      return record.title.trim();
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

export async function fetchAppearancePreferences(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
    readonly appearanceCacheStore?: PreFirstPaintAppearanceStore | null;
  },
): Promise<FetchAppearanceResult> {
  try {
    const result = await apiClient.GET('/api/v1/me/preferences', {
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load preferences (${result.response.status}).`,
        ),
      };
    }

    const appearance = normalizeServerAppearance(
      result.data,
      result.response.headers.get('ETag'),
    );

    if (options?.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    if (options?.appearanceCacheStore) {
      await options.appearanceCacheStore.write(toPreFirstPaintSnapshot(appearance)).catch(() => undefined);
    }

    return {
      status: 'ok',
      appearance,
      preferences: result.data,
      etag: appearance.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(error, 'Could not reach Instance to load preferences.'),
    };
  }
}

export interface PatchAppearancePreferencesOptions {
  readonly patch: MobileAppearancePatch;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly queryKey?: QueryKey;
  readonly appearanceCacheStore?: PreFirstPaintAppearanceStore | null;
  /**
   * When `true` and the server returns `412 Precondition Failed`, automatically
   * reloads the latest preferences ETag and retries the mobile-only patch once
   * so concurrent desktop edits (like changing desktop `surface`) are preserved.
   */
  readonly retryOnConflict?: boolean;
}

export async function patchAppearancePreferences(
  apiClient: OutpostApiClient,
  options: PatchAppearancePreferencesOptions,
): Promise<PatchAppearanceResult> {
  const body = buildMobilePreferencePatchBody(options.patch);
  if (body.theme === undefined && body.mode === undefined) {
    return {
      status: 'error',
      message: 'No appearance fields specified to update.',
    };
  }

  const sendPatch = async (ifMatch?: string | null) => {
    const trimmedIfMatch = ifMatch?.trim();
    return apiClient.PATCH('/api/v1/me/preferences', {
      ...(trimmedIfMatch ? { params: { header: { 'If-Match': trimmedIfMatch } } } : {}),
      body,
    });
  };

  inFlightAppearancePatches.set(apiClient, (inFlightAppearancePatches.get(apiClient) ?? 0) + 1);
  try {
    let result = await sendPatch(options.ifMatch);

    if (result.response.status === 412) {
      const refreshed = await fetchAppearancePreferences(apiClient, {
        queryClient: options.queryClient,
        queryKey: options.queryKey,
        appearanceCacheStore: options.appearanceCacheStore,
      });

      if (options.retryOnConflict && refreshed.status === 'ok' && refreshed.etag) {
        result = await sendPatch(refreshed.etag);
      } else {
        return {
          status: 'conflict',
          latest: refreshed.status === 'ok' ? refreshed.appearance : null,
          latestPreferences: refreshed.status === 'ok' ? refreshed.preferences : null,
          etag: refreshed.status === 'ok' ? refreshed.etag : null,
          message: 'Appearance changed in another session. Reloaded latest settings — try again.',
        };
      }
    }

    if (result.response.status === 412) {
      const refreshed = await fetchAppearancePreferences(apiClient, {
        queryClient: options.queryClient,
        queryKey: options.queryKey,
        appearanceCacheStore: options.appearanceCacheStore,
      });
      return {
        status: 'conflict',
        latest: refreshed.status === 'ok' ? refreshed.appearance : null,
        latestPreferences: refreshed.status === 'ok' ? refreshed.preferences : null,
        etag: refreshed.status === 'ok' ? refreshed.etag : null,
        message: 'Appearance changed in another session. Reloaded latest settings — try again.',
      };
    }

    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not save appearance (${result.response.status}).`,
        ),
      };
    }

    const appearance = normalizeServerAppearance(
      result.data,
      result.response.headers.get('ETag'),
    );

    if (options.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    if (options.appearanceCacheStore) {
      await options.appearanceCacheStore
        .write(toPreFirstPaintSnapshot(appearance))
        .catch(() => undefined);
    }

    return {
      status: 'ok',
      appearance,
      preferences: result.data,
      etag: appearance.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(error, 'Could not reach Instance to save appearance.'),
    };
  } finally {
    const remaining = (inFlightAppearancePatches.get(apiClient) ?? 1) - 1;
    if (remaining <= 0) {
      inFlightAppearancePatches.delete(apiClient);
    } else {
      inFlightAppearancePatches.set(apiClient, remaining);
    }
  }
}

export interface LiveAppearanceSyncControllerOptions {
  readonly apiClient: OutpostApiClient;
  readonly queryClient: QueryClient;
  readonly getAppearanceCacheStore?: () => PreFirstPaintAppearanceStore | null;
  readonly onApply: (appearance: SyncedAppearanceState) => void;
}

export interface LiveAppearanceSyncTriggerOptions {
  /**
   * Originating Workspace sync change when triggered by SSE `item.changed` or
   * delta catch-up. Enables sequence/ETag deduplication so mobile's own PATCH
   * echoes never trigger re-entrant preference fetches.
   */
  readonly syncChange?: SyncChangeItem;
}

export interface LiveAppearanceSyncController {
  sync(options?: LiveAppearanceSyncTriggerOptions): Promise<void>;
}

/**
 * Coordinates live Appearance synchronization across sign-in, foreground resume,
 * and live SSE / delta catch-up `['me', 'preferences']` invalidations:
 * - Protects offline pending local picks (`pendingSync: true`) by flushing them
 *   with `retryOnConflict: true` rather than clobbering them with a server GET.
 * - Guards against re-entrant loops when mobile itself just patched preferences
 *   by skipping `syncChange` echoes whose `seq` or `etag` is already applied or
 *   while a mobile PATCH is actively in flight.
 * - Coalesces overlapping triggers so rapid updates never race or loop.
 */
export function createLiveAppearanceSyncController(
  options: LiveAppearanceSyncControllerOptions,
): LiveAppearanceSyncController {
  const { apiClient, queryClient, getAppearanceCacheStore, onApply } = options;

  let activePromise: Promise<void> | null = null;
  let queuedTrigger: { readonly force: boolean; readonly syncChange?: SyncChangeItem } | null = null;

  function isAlreadyObservedChange(change: SyncChangeItem): boolean {
    const recordedSeq = getQuerySeq(queryClient, APPEARANCE_PREFERENCES_QUERY_HASH);
    if (recordedSeq !== undefined && Number.isSafeInteger(change.seq) && change.seq >= 0) {
      if (BigInt(change.seq) <= recordedSeq) {
        return true;
      }
    }
    return false;
  }

  async function runSinglePass(syncChange?: SyncChangeItem): Promise<void> {
    if (syncChange) {
      if (isAlreadyObservedChange(syncChange) || hasInFlightAppearancePatch(apiClient)) {
        return;
      }
    }

    const appearanceStore = getAppearanceCacheStore?.() ?? null;
    try {
      const cached = appearanceStore ? await appearanceStore.read().catch(() => null) : null;
      if (cached?.syncWithAccount === false) {
        return;
      }
      if (cached?.pendingSync) {
        const synced = await patchAppearancePreferences(apiClient, {
          patch: { paletteId: cached.paletteId, mode: cached.mode },
          ifMatch: cached.etag,
          queryClient,
          retryOnConflict: true,
        });
        if (synced.status === 'ok') {
          const latestCached = appearanceStore
            ? await appearanceStore.read().catch(() => null)
            : null;
          if (latestCached?.syncWithAccount === false) {
            return;
          }
          if (appearanceStore) {
            await appearanceStore
              .write(toPreFirstPaintSnapshot(synced.appearance))
              .catch(() => undefined);
          }
          onApply(synced.appearance);
        }
        return;
      }

      if (
        syncChange &&
        ((syncChange.etag && cached?.etag && syncChange.etag === cached.etag) ||
          isAlreadyObservedChange(syncChange))
      ) {
        return;
      }

      const fetched = await fetchAppearancePreferences(apiClient, {
        queryClient,
      });
      if (fetched.status !== 'ok') {
        return;
      }

      // Re-check before writing/applying so an offline pick or opt-out made while
      // the GET was in flight is never overwritten.
      const latestCached = appearanceStore ? await appearanceStore.read().catch(() => null) : null;
      if (latestCached?.pendingSync || latestCached?.syncWithAccount === false) {
        return;
      }

      if (appearanceStore) {
        await appearanceStore
          .write(toPreFirstPaintSnapshot(fetched.appearance))
          .catch(() => undefined);
      }
      onApply(fetched.appearance);
    } catch {
      // Ignore offline/transient failure; pre-first-paint cache stays applied.
    }
  }

  function sync(trigger?: LiveAppearanceSyncTriggerOptions): Promise<void> {
    const syncChange = trigger?.syncChange;
    if (syncChange) {
      if (isAlreadyObservedChange(syncChange) || hasInFlightAppearancePatch(apiClient)) {
        return activePromise ?? Promise.resolve();
      }
    }

    if (activePromise) {
      if (!syncChange) {
        queuedTrigger = { force: true };
      } else if (!queuedTrigger?.force) {
        const prevSeq = queuedTrigger?.syncChange?.seq ?? -1;
        if (syncChange.seq >= prevSeq) {
          queuedTrigger = { force: false, syncChange };
        }
      }
      return activePromise;
    }

    const run = (async () => {
      let nextSyncChange = syncChange;
      for (;;) {
        await runSinglePass(nextSyncChange);
        const pending = queuedTrigger;
        if (!pending) {
          break;
        }
        queuedTrigger = null;
        nextSyncChange = pending.force ? undefined : pending.syncChange;
      }
    })().finally(() => {
      activePromise = null;
    });

    activePromise = run;
    return run;
  }

  return { sync };
}
