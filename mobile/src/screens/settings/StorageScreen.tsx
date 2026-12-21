import { useQueryClient } from '@tanstack/react-query';
import { HardDrive, RefreshCw, Trash2 } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import { useOptionalMobileRuntime } from '@/core';
import {
  createDeviceSettingsStore,
  DEVICE_SETTING_KEYS,
  type DeviceSettingsStore,
  type MobileStorage,
} from '@/storage';
import { SurfaceCard, SurfaceSection, WorkSurface } from '@/surfaces';
import { useTheme } from '@/theme';

import type { DriveTransferManager } from '../drive/drive-transfer-manager';
import {
  clearRebuildableCache,
  formatStorageBytes,
  loadStorageBreakdown,
  removeAllOfflineCopies,
  type StorageBreakdown,
} from './storage-service';

export interface StorageScreenProps {
  readonly storage?: MobileStorage | null;
  /** Defaults to the signed-in runtime's Drive transfer manager. */
  readonly driveTransferManager?: Pick<
    DriveTransferManager,
    'unmarkAvailableOffline' | 'getAllowCellularLargeTransfers' | 'setAllowCellularLargeTransfers'
  > | null;
}

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function pluralize(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * User Settings -> Storage (#1047, #1158, ADR-0036). One line per kind of data,
 * so the User can see what each control frees:
 * - Automatic cache (`Clear cache`): rebuildable copies; sign-in, Pending Changes,
 *   queued uploads and Available Offline files are never touched.
 * - Notes offline text: Note text kept for reading and searching offline (500 MiB cap).
 * - Available Offline (`Remove offline copies`, after a confirmation): Drive files
 *   the User chose to keep on this device. The files stay in Drive.
 * - Total storage.
 * - "Allow large transfers over cellular": saved per device and account, off by default.
 */
export function StorageScreen({
  storage: explicitStorage,
  driveTransferManager: explicitTransferManager,
}: StorageScreenProps) {
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useOptionalQueryClient();
  const { theme } = useTheme();
  const { colors, spacing, surfaceMetrics, typography } = theme;

  const storage =
    explicitStorage !== undefined ? explicitStorage : (mobileRuntime?.storage ?? null);
  const transferManager =
    explicitTransferManager !== undefined
      ? explicitTransferManager
      : (mobileRuntime?.driveTransferManager ?? null);
  const deviceSettings = useMemo<DeviceSettingsStore | null>(
    () => (storage ? createDeviceSettingsStore({ durableStore: storage.durable }) : null),
    [storage],
  );

  const [breakdown, setBreakdown] = useState<StorageBreakdown | null>(null);
  const [loading, setLoading] = useState(Boolean(storage));
  const [clearing, setClearing] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [clearStatus, setClearStatus] = useState<string | null>(null);
  const [removeStatus, setRemoveStatus] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [allowCellular, setAllowCellular] = useState(false);
  const [savingCellular, setSavingCellular] = useState(false);
  // The switch waits for the saved choice, so an early tap cannot be overwritten by it.
  const [cellularLoaded, setCellularLoaded] = useState(false);

  const loadUsage = useCallback(async () => {
    if (!storage) {
      setBreakdown(null);
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    try {
      setBreakdown(await loadStorageBreakdown(storage));
    } catch (error) {
      setErrorMessage(errorText(error, 'Could not measure storage on this device.'));
    } finally {
      setLoading(false);
    }
  }, [storage]);

  useEffect(() => {
    if (!storage) {
      return;
    }
    let cancelled = false;
    void loadStorageBreakdown(storage)
      .then((next) => {
        if (!cancelled) {
          setBreakdown(next);
          setErrorMessage(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setErrorMessage(errorText(error, 'Could not measure storage on this device.'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [storage]);

  useEffect(() => {
    if (!deviceSettings) {
      return;
    }
    let cancelled = false;
    void deviceSettings
      .getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false)
      .then((saved) => {
        if (!cancelled) {
          setAllowCellular(saved);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setCellularLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [deviceSettings]);

  const handleClearCache = useCallback(async () => {
    if (!storage || clearing) {
      return;
    }
    setClearing(true);
    setErrorMessage(null);
    setClearStatus(null);
    setRemoveStatus(null);
    try {
      await clearRebuildableCache({ storage, queryClient });
      setBreakdown(await loadStorageBreakdown(storage));
      setClearStatus(
        'Cache cleared. Your sign-in, offline changes and Available Offline files were kept. Note text for offline reading downloads again.',
      );
    } catch (error) {
      setErrorMessage(errorText(error, 'Could not clear the cache.'));
    } finally {
      setClearing(false);
    }
  }, [storage, clearing, queryClient]);

  const handleRemoveOfflineCopies = useCallback(async () => {
    if (!storage || !transferManager || removing) {
      return;
    }
    setConfirmingRemove(false);
    setRemoving(true);
    setErrorMessage(null);
    setClearStatus(null);
    setRemoveStatus(null);
    try {
      const { removedCount, breakdownAfter } = await removeAllOfflineCopies({
        storage,
        driveTransferManager: transferManager,
        queryClient,
      });
      setBreakdown(breakdownAfter);
      setRemoveStatus(
        `Removed ${pluralize(removedCount, 'offline copy', 'offline copies')} from this device. The files are still in Drive.`,
      );
    } catch (error) {
      setErrorMessage(errorText(error, 'Could not remove offline copies.'));
      void loadUsage();
    } finally {
      setRemoving(false);
    }
  }, [storage, transferManager, removing, queryClient, loadUsage]);

  const handleToggleCellular = useCallback(
    async (next: boolean) => {
      if (!deviceSettings || savingCellular || !cellularLoaded) {
        return;
      }
      const previous = allowCellular;
      setAllowCellular(next);
      setSavingCellular(true);
      setErrorMessage(null);
      try {
        // Saved first: if this fails, nothing changed anywhere and the switch flips back.
        await deviceSettings.setBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, next);
      } catch (error) {
        setAllowCellular(previous);
        setErrorMessage(errorText(error, 'Could not save this setting.'));
        setSavingCellular(false);
        return;
      }
      // Only flips the policy and starts held transfers; never waits for them.
      await transferManager?.setAllowCellularLargeTransfers(next).catch(() => undefined);
      setSavingCellular(false);
    },
    [deviceSettings, savingCellular, cellularLoaded, allowCellular, transferManager],
  );

  const offlineItemCount = breakdown?.availableOfflineItemCount ?? 0;
  const canRemoveOffline = Boolean(transferManager) && offlineItemCount > 0 && !removing;

  const metricLine = (
    testID: string,
    label: string,
    bytes: number | undefined,
    detail?: string | null,
  ) => (
    <View style={styles.metricRow}>
      <View style={styles.metricCopy}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{label}</Text>
        {detail ? (
          <Text style={[typography.caption, { color: colors.textSecondary }]}>{detail}</Text>
        ) : null}
      </View>
      <Text
        testID={testID}
        style={[typography.mono, styles.tabular, { color: colors.textPrimary }]}
      >
        {formatStorageBytes(bytes ?? 0)}
      </Text>
    </View>
  );

  const actionButton = (options: {
    readonly testID: string;
    readonly label: string;
    readonly busyLabel: string;
    readonly busy: boolean;
    readonly disabled: boolean;
    readonly destructive?: boolean;
    readonly onPress: () => void;
  }) => {
    const tint = options.destructive ? colors.statusErr : colors.textPrimary;
    return (
      <Pressable
        testID={options.testID}
        onPress={options.onPress}
        disabled={options.disabled}
        accessibilityRole="button"
        accessibilityLabel={options.label}
        accessibilityState={{ disabled: options.disabled, busy: options.busy }}
        style={({ pressed }) => [
          styles.actionButton,
          {
            borderColor: colors.borderStrong,
            backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            opacity: options.disabled ? 0.5 : 1,
          },
        ]}
      >
        {options.busy ? (
          <ActivityIndicator size="small" color={tint} />
        ) : (
          <Trash2 size={15} color={tint} strokeWidth={1.9} />
        )}
        <Text style={[typography.bodyMedium, { color: tint }]}>
          {options.busy ? options.busyLabel : options.label}
        </Text>
      </Pressable>
    );
  };

  const divider = { borderTopWidth: 1, borderTopColor: colors.borderHairline, paddingTop: spacing.sm };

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
          title="On this device"
          description="What Outpost keeps on this device for your account."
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
                Storage use
              </Text>
            </View>
            <Pressable
              testID="storage-refresh-usage"
              onPress={() => void loadUsage()}
              disabled={loading || !storage}
              accessibilityRole="button"
              accessibilityLabel="Refresh storage use"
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

          {!storage ? (
            <SurfaceCard testID="storage-unavailable" isLast>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                Sign in to an Outpost Instance to see and manage storage on this device.
              </Text>
            </SurfaceCard>
          ) : loading && !breakdown ? (
            <SurfaceCard testID="storage-loading" isLast>
              <View style={styles.loadingRow}>
                <ActivityIndicator size="small" color={colors.accentText} />
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Measuring storage…
                </Text>
              </View>
            </SurfaceCard>
          ) : (
            <SurfaceCard testID="storage-usage-card" isLast>
              <View style={{ gap: spacing.md }}>
                <View style={{ gap: spacing.xs }}>
                  {metricLine(
                    'storage-automatic-cache-size',
                    'Automatic cache',
                    breakdown?.automaticCacheBytes,
                    'Copies of mail, events, previews and attachments. Outpost downloads them again when needed.',
                  )}
                  {actionButton({
                    testID: 'storage-clear-cache-button',
                    label: 'Clear cache',
                    busyLabel: 'Clearing cache…',
                    busy: clearing,
                    disabled: clearing,
                    onPress: () => void handleClearCache(),
                  })}
                  {clearStatus ? (
                    <Text
                      testID="storage-clear-status"
                      style={[typography.caption, { color: colors.statusOk }]}
                    >
                      {clearStatus}
                    </Text>
                  ) : null}
                </View>

                <View style={[{ gap: spacing.xs }, divider]}>
                  {metricLine(
                    'storage-notes-offline-size',
                    'Notes offline text',
                    breakdown?.notesOfflineBytes,
                    breakdown
                      ? pluralize(breakdown.notesOfflineCount, 'note', 'notes')
                      : null,
                  )}
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Note text kept for reading and searching offline, up to 500 MB.
                  </Text>
                </View>

                <View style={[{ gap: spacing.xs }, divider]}>
                  {metricLine(
                    'storage-available-offline-size',
                    'Available Offline',
                    breakdown?.availableOfflineBytes,
                    breakdown
                      ? pluralize(breakdown.availableOfflineItemCount, 'item', 'items')
                      : null,
                  )}
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Drive files and folders you chose to keep on this device. Clear cache never
                    removes them.
                  </Text>
                  {confirmingRemove ? (
                    <View
                      testID="storage-remove-offline-confirm"
                      style={[
                        styles.confirmPanel,
                        { borderColor: colors.borderStrong, backgroundColor: colors.bgSubtle },
                      ]}
                    >
                      <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                        Remove {pluralize(offlineItemCount, 'offline copy', 'offline copies')} from
                        this device? The files stay in Drive, and you can make them Available
                        Offline again later.
                      </Text>
                      <View style={styles.confirmActions}>
                        <Pressable
                          testID="storage-remove-offline-cancel"
                          onPress={() => setConfirmingRemove(false)}
                          accessibilityRole="button"
                          accessibilityLabel="Keep offline copies"
                          style={({ pressed }) => [
                            styles.confirmButton,
                            {
                              borderColor: colors.borderHairline,
                              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                            },
                          ]}
                        >
                          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                            Cancel
                          </Text>
                        </Pressable>
                        <Pressable
                          testID="storage-remove-offline-confirm-button"
                          onPress={() => void handleRemoveOfflineCopies()}
                          accessibilityRole="button"
                          accessibilityLabel="Remove offline copies"
                          style={({ pressed }) => [
                            styles.confirmButton,
                            {
                              borderColor: colors.statusErr,
                              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                            },
                          ]}
                        >
                          <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                            Remove
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : (
                    actionButton({
                      testID: 'storage-remove-offline-button',
                      label: 'Remove offline copies',
                      busyLabel: 'Removing offline copies…',
                      busy: removing,
                      disabled: !canRemoveOffline,
                      destructive: true,
                      onPress: () => setConfirmingRemove(true),
                    })
                  )}
                  {removeStatus ? (
                    <Text
                      testID="storage-remove-offline-status"
                      style={[typography.caption, { color: colors.statusOk }]}
                    >
                      {removeStatus}
                    </Text>
                  ) : null}
                </View>

                <View style={divider}>
                  <View style={styles.metricRow}>
                    <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
                      Total storage
                    </Text>
                    <Text
                      testID="storage-total-size"
                      style={[typography.mono, styles.tabular, { color: colors.accentText }]}
                    >
                      {formatStorageBytes(breakdown?.totalBytes ?? 0)}
                    </Text>
                  </View>
                </View>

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
            title="Transfers"
            description="Drive uploads and offline downloads over 100 MB wait for Wi-Fi unless you allow them on cellular."
            grouped
          >
            <SurfaceCard isLast>
              <View style={styles.switchRow}>
                <View style={styles.metricCopy}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Allow large transfers over cellular
                  </Text>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Saved on this device only.
                  </Text>
                </View>
                <Switch
                  testID="storage-cellular-switch"
                  value={allowCellular}
                  disabled={savingCellular || !deviceSettings || !cellularLoaded}
                  onValueChange={(next) => void handleToggleCellular(next)}
                  accessibilityLabel="Allow large transfers over cellular"
                  trackColor={{ false: colors.borderHairline, true: colors.accent }}
                  thumbColor={colors.bgElevated}
                />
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
  metricCopy: {
    flex: 1,
    gap: 2,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  actionButton: {
    marginTop: 4,
    minHeight: 42,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
  },
  confirmPanel: {
    marginTop: 4,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  confirmButton: {
    minHeight: 40,
    minWidth: 88,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
});
