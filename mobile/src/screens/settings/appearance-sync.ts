import {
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
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import type {
  PreFirstPaintAppearanceSnapshot,
  PreFirstPaintAppearanceStore,
} from '../../auth/wipe';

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
  }
}
