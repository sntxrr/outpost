import * as Clipboard from 'expo-clipboard';
import { AlertTriangle, Check, Copy, RefreshCw, Upload, X } from 'lucide-react-native';
import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ModalProps,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import {
  copyTaskDescriptionConflictText,
  resolveTaskDescriptionConflictOverwrite,
  resolveTaskDescriptionConflictReloadLatest,
  type PendingChangesEngine,
} from '@/queue';
import type { DurableWave2StagingStore } from '@/storage';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

export interface TaskDescriptionConflictModalProps {
  readonly visible: boolean;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly taskRef?: string;
  readonly localDescription: string;
  readonly serverDescription: string;
  readonly serverEtag: string | null;
  /** Durable pending change ID when backed by `task_description_conflicts` in `durable.db`. */
  readonly pendingChangeId?: string | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Injectable clipboard writer (defaults to `expo-clipboard`). */
  readonly copyToClipboard?: (text: string) => void | Promise<void>;
  readonly onReloadLatest: (result: {
    readonly serverDescription: string;
    readonly serverEtag: string | null;
  }) => void | Promise<void>;
  readonly onOverwrite: (result: {
    readonly description: string;
    readonly serverEtag: string | null;
  }) => void | Promise<void>;
  readonly onClose: () => void;
  readonly testID?: string;
}

/**
 * Two-version compare modal for `412 Precondition Failed` conflicts on a Task's
 * Markdown `description` (ADR-0036 / #1117 / #1124).
 *
 * Works seamlessly for both durable offline conflicts (`task_description_conflicts`
 * in `durable.db`) and online `412` conflicts, offering **Reload latest**,
 * **Overwrite** (anchored to the reviewed server ETag/prose), and **Copy unsaved text**.
 */
export function TaskDescriptionConflictModal({
  visible,
  taskId,
  taskTitle,
  taskRef,
  localDescription,
  serverDescription,
  serverEtag,
  pendingChangeId = null,
  queueEngine = null,
  stagingStore = null,
  copyToClipboard,
  onReloadLatest,
  onOverwrite,
  onClose,
  testID = 'task-desc-conflict-modal',
}: TaskDescriptionConflictModalProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [busyAction, setBusyAction] = useState<'reload' | 'overwrite' | 'copy' | null>(null);
  const [copied, setCopied] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const resetKey = `${visible}:${taskId}:${pendingChangeId ?? ''}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    if (visible) {
      setBusyAction(null);
      setCopied(false);
      setErrorMsg(null);
    }
  }

  const writeClipboard = useCallback(
    async (text: string) => {
      if (copyToClipboard) {
        await copyToClipboard(text);
        return;
      }
      await Clipboard.setStringAsync(text);
    },
    [copyToClipboard],
  );

  const handleCopyUnsaved = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('copy');
    setErrorMsg(null);
    try {
      if (stagingStore && pendingChangeId) {
        await copyTaskDescriptionConflictText(
          stagingStore,
          pendingChangeId,
          writeClipboard,
        );
      } else {
        await writeClipboard(localDescription);
      }
      setCopied(true);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not copy unsaved text.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, localDescription, pendingChangeId, stagingStore, writeClipboard]);

  const handleReloadLatest = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('reload');
    setErrorMsg(null);
    try {
      let resolvedServerDesc = serverDescription;
      let resolvedServerEtag = serverEtag;
      if (pendingChangeId && queueEngine && stagingStore) {
        const res = await resolveTaskDescriptionConflictReloadLatest(
          queueEngine,
          stagingStore,
          pendingChangeId,
        );
        resolvedServerDesc = res.serverDescription;
        resolvedServerEtag = res.serverEtag;
      } else if (stagingStore) {
        await stagingStore.deleteTaskDescriptionConflict(taskId).catch(() => undefined);
      }
      await onReloadLatest({
        serverDescription: resolvedServerDesc,
        serverEtag: resolvedServerEtag,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not reload latest description.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    onReloadLatest,
    pendingChangeId,
    queueEngine,
    serverDescription,
    serverEtag,
    stagingStore,
    taskId,
  ]);

  const handleOverwrite = useCallback(async () => {
    if (busyAction) return;
    setBusyAction('overwrite');
    setErrorMsg(null);
    try {
      if (pendingChangeId && queueEngine && stagingStore) {
        await resolveTaskDescriptionConflictOverwrite(
          queueEngine,
          stagingStore,
          pendingChangeId,
          {
            description: localDescription,
            ...(serverEtag ? { serverEtag } : {}),
          },
        );
      } else if (stagingStore) {
        await stagingStore.deleteTaskDescriptionConflict(taskId).catch(() => undefined);
      }
      await onOverwrite({
        description: localDescription,
        serverEtag,
      });
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not overwrite description.',
      );
    } finally {
      setBusyAction(null);
    }
  }, [
    busyAction,
    localDescription,
    onOverwrite,
    pendingChangeId,
    queueEngine,
    serverEtag,
    stagingStore,
    taskId,
  ]);

  const sheetShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  const containerRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'phone'
        ? radii.sheet
        : radii.sheet;

  const panelRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.md;

  const buttonRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const sideBySide = !layout.isPhone && layout.windowWidth >= 768;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <Pressable
        testID={`${testID}-backdrop`}
        onPress={onClose}
        style={[
          styles.backdrop,
          layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
          { backgroundColor: overlayScrim[colorMode] },
        ]}
      >
        <Pressable
          testID={testID}
          onPress={(e) => e.stopPropagation()}
          style={[
            styles.card,
            layout.isPhone ? styles.cardPhone : styles.cardTablet,
            {
              backgroundColor:
                effectiveSurface === 'inset' ? colors.bgElevated : colors.bgCanvas,
              borderColor:
                effectiveSurface === 'flat'
                  ? colors.borderStrong
                  : colors.borderHairline,
              borderTopLeftRadius: containerRadius,
              borderTopRightRadius: containerRadius,
              borderBottomLeftRadius: layout.isPhone ? 0 : containerRadius,
              borderBottomRightRadius: layout.isPhone ? 0 : containerRadius,
              paddingBottom: layout.isPhone
                ? Math.max(spacing.md, insets.bottom)
                : spacing.md,
            },
            sheetShadow,
          ]}
        >
          {/* Header */}
          <View
            style={[
              styles.header,
              { borderBottomColor: colors.borderHairline },
            ]}
          >
            <AlertTriangle size={18} color={colors.statusWarn} strokeWidth={2} />
            <View style={styles.headerCopy}>
              <Text
                accessibilityRole="header"
                style={[typography.bodySemibold, { color: colors.textPrimary }]}
              >
                Description conflict
              </Text>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textSecondary }]}
              >
                {taskRef ? `${taskRef} · ${taskTitle}` : taskTitle}
              </Text>
            </View>
            <Pressable
              testID="task-desc-conflict-close"
              onPress={onClose}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Close description conflict"
              style={styles.closeBtn}
            >
              <X size={18} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              This task’s description was updated on another device while you were
              editing. Compare both versions before choosing how to resolve it.
            </Text>

            <View
              style={[
                styles.compareGrid,
                sideBySide ? styles.compareRow : styles.compareCol,
              ]}
            >
              {/* Local unsaved version */}
              <View
                testID="task-desc-conflict-local"
                style={[
                  styles.versionPanel,
                  sideBySide && styles.versionPanelHalf,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.selectionBorder,
                    borderRadius: panelRadius,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    styles.panelLabel,
                    { color: colors.accentText },
                  ]}
                >
                  Your unsaved version
                </Text>
                <Text
                  testID="task-desc-conflict-local-text"
                  selectable
                  style={[
                    typography.body,
                    {
                      color: localDescription
                        ? colors.textPrimary
                        : colors.textMuted,
                    },
                  ]}
                >
                  {localDescription || '(Empty description)'}
                </Text>
              </View>

              {/* Latest on server */}
              <View
                testID="task-desc-conflict-server"
                style={[
                  styles.versionPanel,
                  sideBySide && styles.versionPanelHalf,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: panelRadius,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    styles.panelLabel,
                    { color: colors.textSecondary },
                  ]}
                >
                  Latest on server
                </Text>
                <Text
                  testID="task-desc-conflict-server-text"
                  selectable
                  style={[
                    typography.body,
                    {
                      color: serverDescription
                        ? colors.textPrimary
                        : colors.textMuted,
                    },
                  ]}
                >
                  {serverDescription || '(Empty description)'}
                </Text>
              </View>
            </View>

            {errorMsg ? (
              <Text
                testID="task-desc-conflict-error"
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.statusErr }]}
              >
                {errorMsg}
              </Text>
            ) : null}
          </ScrollView>

          {/* Actions */}
          <View
            style={[
              styles.actions,
              { borderTopColor: colors.borderHairline },
            ]}
          >
            <Pressable
              testID="task-desc-conflict-copy"
              disabled={busyAction !== null}
              onPress={() => void handleCopyUnsaved()}
              accessibilityRole="button"
              accessibilityLabel="Copy unsaved text"
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              {copied ? (
                <Check size={15} color={colors.statusOk} strokeWidth={2.2} />
              ) : (
                <Copy size={15} color={colors.textPrimary} strokeWidth={2} />
              )}
              <Text
                style={[
                  typography.bodyMedium,
                  { color: copied ? colors.statusOk : colors.textPrimary },
                ]}
              >
                {copied ? 'Copied unsaved text' : 'Copy unsaved text'}
              </Text>
            </Pressable>

            <View style={styles.primaryActionsRow}>
              <Pressable
                testID="task-desc-conflict-reload"
                disabled={busyAction !== null}
                onPress={() => void handleReloadLatest()}
                accessibilityRole="button"
                accessibilityLabel="Reload latest"
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.actionFlex,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                  },
                ]}
              >
                {busyAction === 'reload' ? (
                  <ActivityIndicator size="small" color={colors.textPrimary} />
                ) : (
                  <RefreshCw size={15} color={colors.textPrimary} strokeWidth={2} />
                )}
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Reload latest
                </Text>
              </Pressable>

              <Pressable
                testID="task-desc-conflict-overwrite"
                disabled={busyAction !== null}
                onPress={() => void handleOverwrite()}
                accessibilityRole="button"
                accessibilityLabel="Overwrite"
                style={({ pressed }) => [
                  styles.actionBtn,
                  styles.actionFlex,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.accent,
                    backgroundColor: pressed ? colors.accentHover : colors.accent,
                  },
                ]}
              >
                {busyAction === 'overwrite' ? (
                  <ActivityIndicator size="small" color={colors.accentFg} />
                ) : (
                  <Upload size={15} color={colors.accentFg} strokeWidth={2} />
                )}
                <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                  Overwrite
                </Text>
              </Pressable>
            </View>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
  },
  backdropPhone: {
    justifyContent: 'flex-end',
  },
  backdropTablet: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    borderWidth: 1,
    overflow: 'hidden',
    maxHeight: '88%',
  },
  cardPhone: {
    width: '100%',
  },
  cardTablet: {
    width: '100%',
    maxWidth: 720,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  headerCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  closeBtn: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    flexShrink: 1,
  },
  scrollContent: {
    padding: 16,
    gap: 12,
  },
  compareGrid: {
    gap: 10,
  },
  compareRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  compareCol: {
    flexDirection: 'column',
  },
  versionPanel: {
    borderWidth: 1,
    padding: 12,
    gap: 6,
  },
  versionPanelHalf: {
    flex: 1,
  },
  panelLabel: {
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  actions: {
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
  },
  primaryActionsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  actionBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  actionFlex: {
    flex: 1,
  },
});
