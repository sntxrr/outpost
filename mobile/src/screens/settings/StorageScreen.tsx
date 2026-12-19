import { useQueryClient } from '@tanstack/react-query';
import { HardDrive, RefreshCw, Trash2 } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { useOptionalMobileRuntime } from '@/core';
import type { MobileStorage, StorageUsageBytes } from '@/storage';
import { SurfaceCard, SurfaceSection, WorkSurface } from '@/surfaces';
import { useTheme } from '@/theme';

import { clearRebuildableCache, formatStorageBytes } from './storage-service';

export interface StorageScreenProps {
  readonly storage?: MobileStorage | null;
}

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

/**
 * User Settings -> Storage screen (#1047, ADR-0036):
 * Displays live rebuildable cache usage (`cache.db` + automatic file cache tier)
 * and lets the User clear rebuildable cache without signing out and without
 * touching `durable.db` (Pending Changes, uploads, Available Offline) or durable files.
 */
export function StorageScreen({ storage: explicitStorage }: StorageScreenProps) {
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useOptionalQueryClient();
  const { theme } = useTheme();
  const { colors, spacing, surfaceMetrics, typography } = theme;

  const storage =
    explicitStorage !== undefined ? explicitStorage : (mobileRuntime?.storage ?? null);

  const [usage, setUsage] = useState<StorageUsageBytes | null>(null);
  const [loading, setLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadUsage = useCallback(async () => {
    if (!storage) {
      setUsage(null);
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    try {
      const nextUsage = await storage.getStorageUsage();
      setUsage(nextUsage);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Could not calculate local storage usage.',
      );
    } finally {
      setLoading(false);
    }
  }, [storage]);

  useEffect(() => {
    if (!storage) {
      return;
    }
    let cancelled = false;
    void storage
      .getStorageUsage()
      .then((nextUsage) => {
        if (!cancelled) {
          setUsage(nextUsage);
          setErrorMessage(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setErrorMessage(
            error instanceof Error ? error.message : 'Could not calculate local storage usage.',
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [storage]);

  const handleClearCache = useCallback(async () => {
    if (!storage || clearing) {
      return;
    }
    setClearing(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const { usageAfter } = await clearRebuildableCache({
        storage,
        queryClient,
      });
      setUsage(usageAfter);
      setStatusMessage('Cache cleared. Your sign-in and offline changes were left untouched.');
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'Could not clear local cache.',
      );
    } finally {
      setClearing(false);
    }
  }, [storage, clearing, queryClient]);

  const durableTotalBytes = usage ? usage.durableDbBytes + usage.durableFilesBytes : 0;

  return (
    <WorkSurface testID="storage-screen">
      <ScrollView
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        <SurfaceSection
          title="On-device cache"
          description="Cached copies from your Instance that can be rebuilt anytime."
          grouped
        >
          <View
            style={[
              styles.toolbar,
              {
                paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                paddingVertical: spacing.xs,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <View style={styles.toolbarTitle}>
              <HardDrive size={15} color={colors.accentText} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Rebuildable cache
              </Text>
            </View>
            <Pressable
              testID="storage-refresh-usage"
              onPress={() => void loadUsage()}
              disabled={loading || !storage}
              accessibilityRole="button"
              accessibilityLabel="Refresh storage usage"
              style={({ pressed }) => [
                styles.inlineButton,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <RefreshCw size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText }]}>Refresh</Text>
            </Pressable>
          </View>

          {loading && !usage ? (
            <SurfaceCard testID="storage-loading" isLast>
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={colors.accentText} />
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Measuring on-device cache…
                </Text>
              </View>
            </SurfaceCard>
          ) : !storage ? (
            <SurfaceCard testID="storage-unavailable" isLast>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                Sign in to an Outpost Instance to inspect and manage local cache storage.
              </Text>
            </SurfaceCard>
          ) : (
            <SurfaceCard testID="storage-usage-card" isLast>
              <View style={{ gap: spacing.sm }}>
                <View style={styles.metricRow}>
                  <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
                    Total cache size
                  </Text>
                  <Text
                    testID="storage-total-cache-size"
                    style={[typography.mono, styles.tabular, { color: colors.accentText }]}
                  >
                    {formatStorageBytes(usage?.totalCacheBytes ?? 0)}
                  </Text>
                </View>

                <View style={[styles.metricRow, { borderTopWidth: 1, borderTopColor: colors.borderHairline, paddingTop: spacing.sm }]}>
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    Cache database
                  </Text>
                  <Text
                    testID="storage-cache-db-size"
                    style={[typography.monoSmall, styles.tabular, { color: colors.textPrimary }]}
                  >
                    {formatStorageBytes(usage?.cacheDbBytes ?? 0)}
                  </Text>
                </View>

                <View style={styles.metricRow}>
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    Cached previews &amp; attachments
                  </Text>
                  <Text
                    testID="storage-automatic-files-size"
                    style={[typography.monoSmall, styles.tabular, { color: colors.textPrimary }]}
                  >
                    {formatStorageBytes(usage?.automaticCacheBytes ?? 0)}
                  </Text>
                </View>

                <Pressable
                  testID="storage-clear-cache-button"
                  onPress={() => void handleClearCache()}
                  disabled={clearing}
                  accessibilityRole="button"
                  accessibilityLabel="Clear cache"
                  style={({ pressed }) => [
                    styles.clearButton,
                    {
                      borderColor: colors.borderStrong,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      opacity: clearing ? 0.55 : 1,
                    },
                  ]}
                >
                  {clearing ? (
                    <ActivityIndicator size="small" color={colors.textPrimary} />
                  ) : (
                    <Trash2 size={15} color={colors.textPrimary} strokeWidth={1.9} />
                  )}
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {clearing ? 'Clearing cache…' : 'Clear cache'}
                  </Text>
                </Pressable>

                {statusMessage ? (
                  <Text
                    testID="storage-clear-status"
                    style={[typography.caption, { color: colors.statusOk }]}
                  >
                    {statusMessage}
                  </Text>
                ) : null}

                {errorMessage ? (
                  <Text
                    testID="storage-error-message"
                    style={[typography.caption, { color: colors.statusErr }]}
                  >
                    {errorMessage}
                  </Text>
                ) : null}
              </View>
            </SurfaceCard>
          )}
        </SurfaceSection>

        {storage ? (
          <SurfaceSection
            title="Protected offline data"
            description="Pending Changes, queued uploads, and files saved for offline use are never removed by Clear cache."
            grouped
          >
            <SurfaceCard isLast>
              <View style={styles.metricRow}>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Pending changes &amp; offline files
                </Text>
                <Text
                  testID="storage-durable-size"
                  style={[typography.monoSmall, styles.tabular, { color: colors.textPrimary }]}
                >
                  {formatStorageBytes(durableTotalBytes)}
                </Text>
              </View>
            </SurfaceCard>
          </SurfaceSection>
        ) : null}
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  toolbarTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  inlineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  metricRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  clearButton: {
    marginTop: 4,
    minHeight: 42,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
});
