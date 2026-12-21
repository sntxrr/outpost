import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Monitor, Moon, RefreshCw, Sun, type LucideIcon } from 'lucide-react-native';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';

import { useDeferAppIconSync } from '../../../modules/outpost-app-icon/src';
import type { PreFirstPaintAppearanceStore } from '@/auth';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useIsShellRouteActive } from '@/navigation';
import {
  shadowTokenToStyle,
  SurfaceRow,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import {
  MODE_PREFERENCE_OPTIONS,
  useTheme,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '@/theme';
import { useDesktopSurfaceSync } from '@/theme/desktop-surface-sync';

import {
  fetchAppearancePreferences,
  patchAppearancePreferences,
  type MobileAppearancePatch,
} from './appearance-sync';
import { AppearancePreviewCard } from './AppearancePreviewCard';
import { PaletteSwatchGrid } from './PaletteSwatchGrid';

const MODE_ICONS: Readonly<Record<ModePreference, LucideIcon>> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

export interface AppearanceScreenProps {
  readonly apiClient?: OutpostApiClient | null;
  readonly appearanceCacheStore?: PreFirstPaintAppearanceStore | null;
}

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

/**
 * User Settings -> Appearance screen (#1032, #1047):
 * - Drives live Light/Dark/System mode and all 14 Outpost palettes.
 * - Unifies on Flat Architectural everywhere with NO Surface style picker on mobile (#1032).
 * - Syncs with `GET`/`PATCH /api/v1/me/preferences` using `If-Match` (handling `412` conflicts),
 *   preserving any saved desktop Surface style preference untouched.
 * - Persists a pre-first-paint local copy so the chosen mode + palette apply immediately on launch,
 *   and retains offline picks (`pendingSync`) until they sync cleanly when back online.
 */
export function AppearanceScreen({
  apiClient: explicitApiClient,
  appearanceCacheStore: explicitAppearanceCache,
}: AppearanceScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const isSettingsActive = useIsShellRouteActive('settings', true);
  const queryClient = useOptionalQueryClient();

  // Hold off calling iOS setAlternateIconName while the User is actively browsing
  // palettes and modes on Appearance; applies once as soon as they leave.
  useDeferAppIconSync(isSettingsActive);

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const appearanceCacheStore =
    explicitAppearanceCache !== undefined
      ? explicitAppearanceCache
      : (mobileRuntime?.appearanceCache ?? null);
  const reachabilityStatus = coreRuntime?.reachability.status ?? 'unknown';

  const {
    theme,
    mode,
    paletteId,
    colorScheme,
    syncWithAccount,
    setMode,
    setPaletteId,
    setSyncWithAccount,
  } = useTheme();
  const { desktopSurface, setDesktopSurface } = useDesktopSurfaceSync();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [hasPendingSync, setHasPendingSync] = useState(false);

  const etagRef = useRef<string | null>(null);
  const desktopSurfaceRef = useRef<SurfaceStyle>(desktopSurface);
  const syncWithAccountRef = useRef(syncWithAccount);
  const cacheWriteRef = useRef<Promise<void>>(Promise.resolve());
  const mutationSeqRef = useRef(0);
  const pendingPatchRef = useRef<MobileAppearancePatch>({});
  const patchInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    desktopSurfaceRef.current = desktopSurface;
  }, [desktopSurface]);

  useEffect(() => {
    syncWithAccountRef.current = syncWithAccount;
  }, [syncWithAccount]);

  const persistLocalAppearance = useCallback(
    (
      nextPaletteId: PaletteId,
      nextMode: ModePreference,
      pendingSync: boolean,
      nextSyncWithAccount: boolean = syncWithAccountRef.current,
    ) => {
      if (!appearanceCacheStore) {
        return;
      }
      const nextWrite = cacheWriteRef.current.then(() =>
        appearanceCacheStore
          .write({
            paletteId: nextPaletteId,
            mode: nextMode,
            desktopSurface: desktopSurfaceRef.current,
            etag: etagRef.current,
            ...(pendingSync && nextSyncWithAccount ? { pendingSync: true } : {}),
            ...(nextSyncWithAccount ? {} : { syncWithAccount: false }),
          })
          .catch(() => undefined),
      );
      cacheWriteRef.current = nextWrite;
    },
    [appearanceCacheStore],
  );

  const flushPendingPatch = useCallback(
    async (options?: { readonly retryOnConflict?: boolean }) => {
      if (!apiClient || !syncWithAccountRef.current || patchInFlightRef.current) {
        return;
      }
      patchInFlightRef.current = true;
      try {
        while (mountedRef.current && syncWithAccountRef.current) {
          const nextPatch = pendingPatchRef.current;
          if (nextPatch.mode === undefined && nextPatch.paletteId === undefined) {
            setHasPendingSync(false);
            break;
          }
          pendingPatchRef.current = {};

          if (appearanceCacheStore) {
            const latestCached = await appearanceCacheStore.read().catch(() => null);
            if (latestCached?.etag) {
              etagRef.current = latestCached.etag;
            }
          }

          const result = await patchAppearancePreferences(apiClient, {
            patch: nextPatch,
            ifMatch: etagRef.current,
            queryClient: queryClient ?? undefined,
            retryOnConflict: options?.retryOnConflict,
          });

          if (!mountedRef.current || !syncWithAccountRef.current) {
            break;
          }

          if (result.status === 'ok') {
            etagRef.current = result.etag;
            desktopSurfaceRef.current = result.appearance.desktopSurface;
            setDesktopSurface(result.appearance.desktopSurface);
            setSyncNotice(null);
            const hasMorePending =
              pendingPatchRef.current.mode !== undefined ||
              pendingPatchRef.current.paletteId !== undefined;
            if (!hasMorePending) {
              setHasPendingSync(false);
            }
            persistLocalAppearance(
              result.appearance.paletteId,
              result.appearance.mode,
              hasMorePending,
              true,
            );
            continue;
          }

          if (result.status === 'conflict') {
            etagRef.current = result.etag;
            pendingPatchRef.current = {};
            setHasPendingSync(false);
            if (result.latest) {
              desktopSurfaceRef.current = result.latest.desktopSurface;
              setDesktopSurface(result.latest.desktopSurface);
              setPaletteId(result.latest.paletteId);
              setMode(result.latest.mode);
              persistLocalAppearance(
                result.latest.paletteId,
                result.latest.mode,
                false,
                true,
              );
            }
            setSyncNotice(result.message);
            break;
          }

          // Offline / transient error: keep the user's pick queued (with any newer
          // picks taking precedence) so it can retry once back online instead of being lost.
          pendingPatchRef.current = {
            ...nextPatch,
            ...pendingPatchRef.current,
          };
          setHasPendingSync(true);
          setSyncNotice(result.message);
          break;
        }
      } finally {
        patchInFlightRef.current = false;
      }
    },
    [
      apiClient,
      appearanceCacheStore,
      persistLocalAppearance,
      queryClient,
      setDesktopSurface,
      setMode,
      setPaletteId,
    ],
  );

  // Hydrate ETag & latest server preferences when signed in and sync is enabled.
  // Never overwrite a newer local pick, an unsynced offline pick, or a device-only opt-out.
  useEffect(() => {
    if (!apiClient || !syncWithAccount) {
      return;
    }
    const controller = new AbortController();
    const startSeq = mutationSeqRef.current;

    void (async () => {
      await cacheWriteRef.current;
      const cachedLocal = appearanceCacheStore
        ? await appearanceCacheStore.read().catch(() => null)
        : null;
      if (!mountedRef.current || controller.signal.aborted || !syncWithAccountRef.current) {
        return;
      }
      if (cachedLocal?.syncWithAccount === false) {
        syncWithAccountRef.current = false;
        setSyncWithAccount(false);
        return;
      }
      if (cachedLocal?.etag && etagRef.current === null) {
        etagRef.current = cachedLocal.etag;
      }
      if (cachedLocal?.pendingSync) {
        // Restore unsynced offline choice and flush to server rather than clobbering it.
        pendingPatchRef.current = {
          paletteId: cachedLocal.paletteId,
          mode: cachedLocal.mode,
          ...pendingPatchRef.current,
        };
        setHasPendingSync(true);
        await flushPendingPatch({ retryOnConflict: true });
        return;
      }

      const result = await fetchAppearancePreferences(apiClient, {
        signal: controller.signal,
        queryClient: queryClient ?? undefined,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        !syncWithAccountRef.current ||
        result.status !== 'ok'
      ) {
        return;
      }
      // If the user made a local pick while the initial GET was in flight, do NOT
      // overwrite etagRef or UI state with the stale pre-pick GET response.
      if (mutationSeqRef.current !== startSeq) {
        return;
      }
      etagRef.current = result.etag;
      desktopSurfaceRef.current = result.appearance.desktopSurface;
      setDesktopSurface(result.appearance.desktopSurface);
      setPaletteId(result.appearance.paletteId);
      setMode(result.appearance.mode);
      persistLocalAppearance(
        result.appearance.paletteId,
        result.appearance.mode,
        false,
        true,
      );
    })();

    return () => {
      controller.abort();
    };
  }, [
    apiClient,
    appearanceCacheStore,
    flushPendingPatch,
    persistLocalAppearance,
    queryClient,
    setDesktopSurface,
    setMode,
    setPaletteId,
    setSyncWithAccount,
    syncWithAccount,
  ]);

  // Automatically flush any unsynced offline pick when the Instance becomes reachable again.
  useEffect(() => {
    if (reachabilityStatus === 'online' && hasPendingSync && apiClient && syncWithAccount) {
      void flushPendingPatch({ retryOnConflict: true });
    }
  }, [reachabilityStatus, hasPendingSync, apiClient, syncWithAccount, flushPendingPatch]);

  const handleToggleSync = useCallback(
    (nextSync: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      syncWithAccountRef.current = nextSync;
      setSyncNotice(null);
      if (!nextSync) {
        mutationSeqRef.current += 1;
        pendingPatchRef.current = {};
        setHasPendingSync(false);
      }
      persistLocalAppearance(paletteId, mode, false, nextSync);
      setSyncWithAccount(nextSync);
    },
    [mode, paletteId, persistLocalAppearance, setSyncWithAccount],
  );

  const handleSelectMode = useCallback(
    (nextMode: ModePreference) => {
      void Haptics.selectionAsync().catch(() => undefined);
      mutationSeqRef.current += 1;
      setSyncNotice(null);
      setMode(nextMode);
      const shouldSync = Boolean(apiClient) && syncWithAccountRef.current;
      persistLocalAppearance(paletteId, nextMode, shouldSync, syncWithAccountRef.current);
      if (shouldSync) {
        pendingPatchRef.current = { ...pendingPatchRef.current, mode: nextMode };
        setHasPendingSync(true);
        void flushPendingPatch();
      }
    },
    [apiClient, flushPendingPatch, paletteId, persistLocalAppearance, setMode],
  );

  const handleSelectPalette = useCallback(
    (nextPaletteId: PaletteId) => {
      mutationSeqRef.current += 1;
      setSyncNotice(null);
      setPaletteId(nextPaletteId);
      const shouldSync = Boolean(apiClient) && syncWithAccountRef.current;
      persistLocalAppearance(nextPaletteId, mode, shouldSync, syncWithAccountRef.current);
      if (shouldSync) {
        pendingPatchRef.current = { ...pendingPatchRef.current, paletteId: nextPaletteId };
        setHasPendingSync(true);
        void flushPendingPatch();
      }
    },
    [apiClient, flushPendingPatch, mode, persistLocalAppearance, setPaletteId],
  );

  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  return (
    <WorkSurface testID="appearance-screen">
      <ScrollView
        testID="appearance-scroll"
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        {syncNotice ? (
          <View
            testID="appearance-sync-notice"
            accessibilityRole="alert"
            style={[
              styles.noticeBanner,
              {
                paddingHorizontal: horizontalPadding,
                paddingVertical: spacing.sm,
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <Text style={[typography.caption, styles.noticeText, { color: colors.statusWarn }]}>
              {syncNotice}
            </Text>
            {hasPendingSync && apiClient ? (
              <Pressable
                testID="appearance-retry-sync"
                onPress={() => void flushPendingPatch({ retryOnConflict: true })}
                accessibilityRole="button"
                accessibilityLabel="Retry saving appearance"
                style={({ pressed }) => [
                  styles.retryButton,
                  {
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                  },
                ]}
              >
                <RefreshCw size={12} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText }]}>Retry</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <SurfaceSection title="Sync">
          <SurfaceRow
            testID="appearance-sync-toggle-row"
            isLast
            onPress={() => handleToggleSync(!syncWithAccount)}
            accessibilityLabel="Sync theme and color mode across devices"
          >
            <View style={styles.syncRow}>
              <View style={styles.syncCopy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Sync across devices
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  {syncWithAccount
                    ? 'Color mode and palette sync between this device and the web.'
                    : 'Color mode and palette stay on this device only.'}
                </Text>
              </View>
              <Switch
                testID="appearance-sync-switch"
                value={syncWithAccount}
                onValueChange={handleToggleSync}
                accessibilityLabel="Sync theme and color mode across devices"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>
        </SurfaceSection>

        <SurfaceSection
          title="Color mode"
          description={
            mode === 'system'
              ? `Following device setting — currently ${colorScheme === 'dark' ? 'Dark' : 'Light'}.`
              : `Always using ${mode === 'dark' ? 'Dark' : 'Light'} mode.`
          }
        >
          <View style={{ paddingHorizontal: horizontalPadding }}>
            <View
              testID="appearance-mode-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Color mode"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {MODE_PREFERENCE_OPTIONS.map((option) => {
                const selected = mode === option.id;
                const Icon = MODE_ICONS[option.id];
                return (
                  <Pressable
                    key={option.id}
                    testID={`appearance-mode-${option.id}`}
                    onPress={() => handleSelectMode(option.id)}
                    accessibilityRole="radio"
                    accessibilityLabel={`${option.label} mode`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Icon
                      size={15}
                      color={selected ? colors.accentText : colors.textSecondary}
                      strokeWidth={selected ? 2.1 : 1.75}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.bodyMedium,
                        {
                          color: selected ? colors.textPrimary : colors.textSecondary,
                        },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </SurfaceSection>

        <SurfaceSection
          title="Palette (14)"
          description={
            syncWithAccount
              ? 'Syncs across web and mobile.'
              : 'Applies to this device only.'
          }
        >
          <PaletteSwatchGrid onSelectPalette={handleSelectPalette} />
        </SurfaceSection>

        <SurfaceSection title="Live preview">
          <AppearancePreviewCard />
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  syncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  syncCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  noticeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    borderBottomWidth: 1,
    marginBottom: 8,
  },
  noticeText: {
    flex: 1,
  },
  retryButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 30,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexShrink: 0,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    gap: 3,
  },
  segmentedItem: {
    flex: 1,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 8,
  },
});
