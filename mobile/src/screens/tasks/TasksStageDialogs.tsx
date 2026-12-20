import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Pencil,
  Plus,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS, shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import {
  executeStageArchiveDone,
  executeStageCreate,
  executeStageDelete,
  executeStageRename,
  executeStageReorder,
} from './tasks-queries';
import { moveStageByDelta, type TaskColumnResource } from './types';

export type StageDialogMode =
  | { readonly kind: 'menu'; readonly stage: TaskColumnResource }
  | { readonly kind: 'add'; readonly afterStageId?: string }
  | { readonly kind: 'rename'; readonly stage: TaskColumnResource }
  | { readonly kind: 'delete'; readonly stage: TaskColumnResource }
  | { readonly kind: 'reorder' };

export interface TasksStageDialogsProps {
  readonly mode: StageDialogMode | null;
  readonly stages: readonly TaskColumnResource[];
  readonly stageTaskCounts?: Readonly<Record<string, number>>;
  readonly timezone: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly onChangeMode: (next: StageDialogMode | null) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onClose: () => void;
}

function isProtectedStage(stage: TaskColumnResource): boolean {
  return stage.role === 'inbox' || stage.role === 'done';
}

/**
 * Native `Stage` management dialogs (#1123):
 * - Always uses the word `"Stage"` in every user-facing string (never `"Column"`).
 * - Strictly online-only: displays a clear offline indicator and disables Stage
 *   create, rename, delete, reorder, and `"Archive all done"` when disconnected.
 * - Protects Inbox and Done from deletion, lets the user pick a destination `Stage`
 *   when deleting a custom `Stage`, offers `"Archive all done"` on Done, and
 *   provides a `"Reorder Stages"` sheet for phone group-header menus and tablets.
 * - Honors 3 tablet `Surface style`s (`inset`, `hybrid`, `flat`) and `Phone look`.
 */
export const TasksStageDialogs = memo(function TasksStageDialogs({
  mode,
  stages,
  stageTaskCounts = {},
  timezone,
  apiClient = null,
  isOffline = false,
  onChangeMode,
  onNotice,
  onClose,
}: TasksStageDialogsProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [nameInput, setNameInput] = useState('');
  const [transferToStageId, setTransferToStageId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const deleteDestinations = useMemo(() => {
    if (mode?.kind !== 'delete') {
      return [];
    }
    return stages.filter((s) => s.id !== mode.stage.id);
  }, [mode, stages]);

  // S8: Key form initialization strictly on dialog mode identity so background
  // `stages` SSE reloads never wipe typed input or reset `busy`.
  const modeKey = mode
    ? 'stage' in mode
      ? `${mode.kind}:${mode.stage.id}`
      : mode.kind
    : null;
  const latestModeRef = useRef(mode);
  const latestStagesRef = useRef(stages);
  latestModeRef.current = mode;
  latestStagesRef.current = stages;

  useEffect(() => {
    const activeMode = latestModeRef.current;
    if (!modeKey || !activeMode) {
      return;
    }
    setErrorMessage(null);
    setBusy(false);
    if (activeMode.kind === 'add') {
      setNameInput('');
    } else if (activeMode.kind === 'rename') {
      setNameInput(activeMode.stage.name);
    } else if (activeMode.kind === 'delete') {
      const currentStages = latestStagesRef.current;
      const inbox = currentStages.find(
        (s) => s.role === 'inbox' && s.id !== activeMode.stage.id,
      );
      const fallback = currentStages.find((s) => s.id !== activeMode.stage.id);
      setTransferToStageId(inbox?.id ?? fallback?.id ?? '');
    }
  }, [modeKey]);

  const handleSubmitName = useCallback(async () => {
    if (!mode || (mode.kind !== 'add' && mode.kind !== 'rename') || busy) {
      return;
    }
    const trimmed = nameInput.trim();
    if (!trimmed) {
      setErrorMessage('Enter a Stage name.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const outcome =
        mode.kind === 'add'
          ? await executeStageCreate({
              apiClient,
              isOffline,
              name: trimmed,
              afterId: mode.afterStageId,
              queryClient,
            })
          : await executeStageRename({
              apiClient,
              isOffline,
              stage: mode.stage,
              name: trimmed,
              timezone,
              queryClient,
            });
      if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
        setErrorMessage(outcome.message);
        return;
      }
      onNotice?.(
        mode.kind === 'add'
          ? `Added Stage “${trimmed}”`
          : `Renamed Stage to “${trimmed}”`,
      );
      onClose();
    } finally {
      setBusy(false);
    }
  }, [apiClient, busy, isOffline, mode, nameInput, onClose, onNotice, queryClient, timezone]);

  const handleConfirmDelete = useCallback(async () => {
    if (mode?.kind !== 'delete' || busy) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const outcome = await executeStageDelete({
        apiClient,
        isOffline,
        stage: mode.stage,
        transferToStageId: transferToStageId || undefined,
        queryClient,
      });
      if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
        setErrorMessage(outcome.message);
        return;
      }
      onNotice?.(`Deleted Stage “${mode.stage.name}”`);
      onClose();
    } finally {
      setBusy(false);
    }
  }, [apiClient, busy, isOffline, mode, onClose, onNotice, queryClient, transferToStageId]);

  const handleArchiveAllDone = useCallback(
    async (stage: TaskColumnResource) => {
      if (busy) {
        return;
      }
      setBusy(true);
      setErrorMessage(null);
      try {
        const outcome = await executeStageArchiveDone({
          apiClient,
          isOffline,
          stage,
          queryClient,
        });
        if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
          setErrorMessage(outcome.message);
          return;
        }
        const count =
          outcome.status === 'sent' ? (outcome.data?.archived_count ?? 0) : 0;
        onNotice?.(
          count > 0
            ? `Archived ${count} completed ${count === 1 ? 'task' : 'tasks'}`
            : 'No completed tasks to archive',
        );
        onClose();
      } finally {
        setBusy(false);
      }
    },
    [apiClient, busy, isOffline, onClose, onNotice, queryClient],
  );

  const handleReorderStep = useCallback(
    async (stage: TaskColumnResource, delta: -1 | 1) => {
      if (busy) {
        return;
      }
      const neighbor = moveStageByDelta(stages, stage.id, delta);
      if (!neighbor) {
        return;
      }
      setBusy(true);
      setErrorMessage(null);
      try {
        const outcome = await executeStageReorder({
          apiClient,
          isOffline,
          stage,
          beforeId: neighbor.before_id,
          afterId: neighbor.after_id,
          timezone,
          queryClient,
        });
        if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
          setErrorMessage(outcome.message);
          return;
        }
      } finally {
        setBusy(false);
      }
    },
    [apiClient, busy, isOffline, queryClient, stages, timezone],
  );

  const modalShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  const dialogRadius =
    effectiveSurface === 'flat' ? radii.xs : radii.sheet;

  const sheetSurfaceStyle =
    effectiveSurface === 'inset'
      ? {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderHairline,
          borderRadius: dialogRadius,
        }
      : effectiveSurface === 'hybrid'
        ? {
            backgroundColor: colors.bgCanvas,
            borderColor: colors.borderHairline,
            borderRadius: dialogRadius,
          }
        : effectiveSurface === 'flat'
          ? {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: dialogRadius,
            }
          : {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderHairline,
              borderTopLeftRadius: dialogRadius,
              borderTopRightRadius: dialogRadius,
              borderBottomLeftRadius: 0,
              borderBottomRightRadius: 0,
            };

  const renderOfflineIndicator = () => {
    if (!isOffline) {
      return null;
    }
    return (
      <View
        testID="tasks-stage-offline-indicator"
        accessibilityRole="alert"
        style={[
          styles.offlineBanner,
          {
            backgroundColor: colors.bgSubtle,
            borderColor: colors.borderHairline,
            borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
          },
        ]}
      >
        <WifiOff size={15} color={colors.statusWarn} strokeWidth={2} />
        <Text style={[typography.caption, styles.flexOne, { color: colors.textSecondary }]}>
          Offline — managing Stages requires a connection.
        </Text>
      </View>
    );
  };

  const title =
    mode?.kind === 'menu'
      ? `${mode.stage.name} Stage`
      : mode?.kind === 'add'
        ? 'Add Stage'
        : mode?.kind === 'rename'
          ? 'Rename Stage'
          : mode?.kind === 'delete'
            ? `Delete “${mode.stage.name}” Stage?`
            : mode?.kind === 'reorder'
              ? 'Reorder Stages'
              : '';

  return (
    <Modal
      visible={mode !== null}
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={() => {
        if (!busy) {
          onClose();
        }
      }}
    >
      <KeyboardAvoidingView behavior="padding" style={styles.keyboardRoot}>
        <Pressable
          testID="tasks-stage-dialog-backdrop"
          onPress={() => {
            if (!busy) {
              onClose();
            }
          }}
          style={[
            styles.backdrop,
            layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
            { backgroundColor: overlayScrim[colorMode] },
          ]}
        >
          <Pressable
            testID="tasks-stage-dialog"
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.dialog,
              layout.isPhone ? styles.dialogPhone : styles.dialogTablet,
              sheetSurfaceStyle,
              modalShadow,
              layout.isPhone
                ? { paddingBottom: Math.max(spacing.md, insets.bottom) }
                : { paddingBottom: spacing.md },
            ]}
          >
            {/* Header */}
            <View
              style={[
                styles.header,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                style={[typography.bodySemibold, styles.flexOne, { color: colors.textPrimary }]}
              >
                {title}
              </Text>
              <Pressable
                testID="tasks-stage-dialog-close"
                disabled={busy}
                onPress={onClose}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close Stage dialog"
              >
                <X size={18} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>

            {/* Body */}
            <View style={styles.body}>
              {renderOfflineIndicator()}

              {errorMessage ? (
                <Text
                  testID="tasks-stage-dialog-error"
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.statusErr }]}
                >
                  {errorMessage}
                </Text>
              ) : null}

              {mode?.kind === 'menu' ? (
                <View style={styles.menuList}>
                  <Pressable
                    testID="tasks-stage-menu-add"
                    disabled={isOffline || busy}
                    onPress={() => onChangeMode({ kind: 'add', afterStageId: mode.stage.id })}
                    accessibilityRole="button"
                    accessibilityLabel="Add Stage"
                    accessibilityState={{ disabled: isOffline || busy }}
                    style={({ pressed }) => [
                      styles.menuRow,
                      {
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                        opacity: isOffline || busy ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Plus size={16} color={colors.textSecondary} strokeWidth={2} />
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      Add Stage
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="tasks-stage-menu-rename"
                    disabled={isOffline || busy}
                    onPress={() => onChangeMode({ kind: 'rename', stage: mode.stage })}
                    accessibilityRole="button"
                    accessibilityLabel="Rename Stage"
                    accessibilityState={{ disabled: isOffline || busy }}
                    style={({ pressed }) => [
                      styles.menuRow,
                      {
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                        opacity: isOffline || busy ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Pencil size={16} color={colors.textSecondary} strokeWidth={2} />
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      Rename Stage
                    </Text>
                  </Pressable>

                  <Pressable
                    testID="tasks-stage-menu-reorder"
                    disabled={isOffline || busy || stages.length < 2}
                    onPress={() => onChangeMode({ kind: 'reorder' })}
                    accessibilityRole="button"
                    accessibilityLabel="Reorder Stages"
                    accessibilityState={{ disabled: isOffline || busy || stages.length < 2 }}
                    style={({ pressed }) => [
                      styles.menuRow,
                      {
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                        opacity: isOffline || busy || stages.length < 2 ? 0.45 : 1,
                      },
                    ]}
                  >
                    <ArrowUpDown size={16} color={colors.textSecondary} strokeWidth={2} />
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      Reorder Stages
                    </Text>
                  </Pressable>

                  {mode.stage.role === 'done' ? (
                    <Pressable
                      testID="tasks-stage-menu-archive-done"
                      disabled={isOffline || busy}
                      onPress={() => void handleArchiveAllDone(mode.stage)}
                      accessibilityRole="button"
                      accessibilityLabel="Archive all done"
                      accessibilityState={{ disabled: isOffline || busy }}
                      style={({ pressed }) => [
                        styles.menuRow,
                        {
                          backgroundColor: pressed ? colors.bgHover : 'transparent',
                          opacity: isOffline || busy ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Archive size={16} color={colors.accentText} strokeWidth={2} />
                      <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                        Archive all done
                      </Text>
                    </Pressable>
                  ) : null}

                  {!isProtectedStage(mode.stage) ? (
                    <Pressable
                      testID="tasks-stage-menu-delete"
                      disabled={isOffline || busy}
                      onPress={() => onChangeMode({ kind: 'delete', stage: mode.stage })}
                      accessibilityRole="button"
                      accessibilityLabel="Delete Stage"
                      accessibilityState={{ disabled: isOffline || busy }}
                      style={({ pressed }) => [
                        styles.menuRow,
                        styles.menuDividerTop,
                        {
                          borderTopColor: colors.borderHairline,
                          backgroundColor: pressed ? colors.bgHover : 'transparent',
                          opacity: isOffline || busy ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Trash2 size={16} color={colors.statusErr} strokeWidth={2} />
                      <Text style={[typography.bodyMedium, { color: colors.statusErr }]}>
                        Delete Stage
                      </Text>
                    </Pressable>
                  ) : (
                    <View
                      testID="tasks-stage-protected-note"
                      style={[
                        styles.protectedNote,
                        { borderTopColor: colors.borderHairline },
                      ]}
                    >
                      <Text style={[typography.caption, { color: colors.textMuted }]}>
                        {`${mode.stage.name} is a built-in Stage and cannot be deleted.`}
                      </Text>
                    </View>
                  )}
                </View>
              ) : null}

              {mode?.kind === 'add' || mode?.kind === 'rename' ? (
                <View style={styles.formGap}>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Stage name
                  </Text>
                  <TextInput
                    testID="tasks-stage-name-input"
                    value={nameInput}
                    onChangeText={setNameInput}
                    onSubmitEditing={() => void handleSubmitName()}
                    placeholder="e.g. In Review"
                    placeholderTextColor={colors.textMuted}
                    maxLength={120}
                    autoFocus
                    editable={!isOffline && !busy}
                    accessibilityLabel="Stage name"
                    style={[
                      typography.bodyMedium,
                      styles.textInput,
                      {
                        color: colors.textPrimary,
                        backgroundColor:
                          effectiveSurface === 'inset' ? colors.bgSubtle : colors.bgElevated,
                        borderColor: colors.borderHairline,
                        borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                      },
                    ]}
                  />
                  <View style={styles.actionsRow}>
                    <Pressable
                      testID="tasks-stage-name-cancel"
                      disabled={busy}
                      onPress={onClose}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel"
                      style={[
                        styles.secondaryBtn,
                        {
                          borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                          borderColor: colors.borderHairline,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                        Cancel
                      </Text>
                    </Pressable>
                    <Pressable
                      testID="tasks-stage-name-submit"
                      disabled={isOffline || busy || nameInput.trim().length === 0}
                      onPress={() => void handleSubmitName()}
                      accessibilityRole="button"
                      accessibilityLabel={mode.kind === 'add' ? 'Create Stage' : 'Save Stage'}
                      accessibilityState={{
                        disabled: isOffline || busy || nameInput.trim().length === 0,
                      }}
                      style={[
                        styles.primaryBtn,
                        {
                          borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                          backgroundColor: colors.accent,
                          opacity:
                            isOffline || busy || nameInput.trim().length === 0 ? 0.5 : 1,
                        },
                      ]}
                    >
                      {busy ? (
                        <ActivityIndicator size="small" color={colors.accentFg} />
                      ) : (
                        <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                          {mode.kind === 'add' ? 'Add Stage' : 'Save'}
                        </Text>
                      )}
                    </Pressable>
                  </View>
                </View>
              ) : null}

              {mode?.kind === 'delete' ? (
                <View style={styles.formGap}>
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    {(() => {
                      const count = stageTaskCounts[mode.stage.id] ?? mode.stage.task_count ?? 0;
                      return count > 0
                        ? `Choose which Stage receives the ${count} ${count === 1 ? 'task' : 'tasks'} currently in “${mode.stage.name}”:`
                        : `Choose which Stage receives any tasks from “${mode.stage.name}”:`;
                    })()}
                  </Text>

                  <ScrollView style={styles.destList} showsVerticalScrollIndicator={false}>
                    {deleteDestinations.map((dest) => {
                      const selected = dest.id === transferToStageId;
                      return (
                        <Pressable
                          key={dest.id}
                          testID={`tasks-stage-delete-dest-${dest.id}`}
                          disabled={isOffline || busy}
                          onPress={() => setTransferToStageId(dest.id)}
                          accessibilityRole="radio"
                          accessibilityLabel={`Move tasks to ${dest.name} Stage`}
                          accessibilityState={{ checked: selected, disabled: isOffline || busy }}
                          style={[
                            styles.destRow,
                            {
                              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                              backgroundColor: selected ? colors.selectionBg : 'transparent',
                              borderColor: selected
                                ? colors.selectionBorder
                                : colors.borderHairline,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              selected ? typography.bodySemibold : typography.bodyMedium,
                              styles.flexOne,
                              { color: selected ? colors.accentText : colors.textPrimary },
                            ]}
                          >
                            {dest.name}
                          </Text>
                          {selected ? (
                            <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </ScrollView>

                  <View style={styles.actionsRow}>
                    <Pressable
                      testID="tasks-stage-delete-cancel"
                      disabled={busy}
                      onPress={onClose}
                      accessibilityRole="button"
                      accessibilityLabel="Cancel"
                      style={[
                        styles.secondaryBtn,
                        {
                          borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                          borderColor: colors.borderHairline,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                        Cancel
                      </Text>
                    </Pressable>
                    <Pressable
                      testID="tasks-stage-delete-confirm"
                      disabled={isOffline || busy || !transferToStageId}
                      onPress={() => void handleConfirmDelete()}
                      accessibilityRole="button"
                      accessibilityLabel="Delete Stage"
                      accessibilityState={{ disabled: isOffline || busy || !transferToStageId }}
                      style={[
                        styles.primaryBtn,
                        {
                          borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                          backgroundColor: colors.statusErr,
                          opacity: isOffline || busy || !transferToStageId ? 0.5 : 1,
                        },
                      ]}
                    >
                      {busy ? (
                        <ActivityIndicator size="small" color={colors.accentFg} />
                      ) : (
                        <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                          Delete Stage
                        </Text>
                      )}
                    </Pressable>
                  </View>
                </View>
              ) : null}

              {mode?.kind === 'reorder' ? (
                <View style={styles.formGap}>
                  <ScrollView style={styles.destList} showsVerticalScrollIndicator={false}>
                    {stages.map((stage, idx) => {
                      const canUp = !isOffline && !busy && idx > 0;
                      const canDown = !isOffline && !busy && idx < stages.length - 1;
                      return (
                        <View
                          key={stage.id}
                          testID={`tasks-stage-reorder-row-${stage.id}`}
                          style={[
                            styles.reorderRow,
                            { borderBottomColor: colors.borderHairline },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              typography.bodyMedium,
                              styles.flexOne,
                              { color: colors.textPrimary },
                            ]}
                          >
                            {stage.name}
                          </Text>
                          <View style={styles.reorderButtons}>
                            <Pressable
                              testID={`tasks-stage-reorder-up-${stage.id}`}
                              disabled={!canUp}
                              onPress={() => void handleReorderStep(stage, -1)}
                              accessibilityRole="button"
                              accessibilityLabel={`Move ${stage.name} Stage earlier`}
                              accessibilityState={{ disabled: !canUp }}
                              style={[
                                styles.iconSquareBtn,
                                {
                                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                                  borderColor: colors.borderHairline,
                                  opacity: canUp ? 1 : 0.35,
                                },
                              ]}
                            >
                              <ArrowUp size={15} color={colors.textPrimary} strokeWidth={2} />
                            </Pressable>
                            <Pressable
                              testID={`tasks-stage-reorder-down-${stage.id}`}
                              disabled={!canDown}
                              onPress={() => void handleReorderStep(stage, 1)}
                              accessibilityRole="button"
                              accessibilityLabel={`Move ${stage.name} Stage later`}
                              accessibilityState={{ disabled: !canDown }}
                              style={[
                                styles.iconSquareBtn,
                                {
                                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                                  borderColor: colors.borderHairline,
                                  opacity: canDown ? 1 : 0.35,
                                },
                              ]}
                            >
                              <ArrowDown size={15} color={colors.textPrimary} strokeWidth={2} />
                            </Pressable>
                          </View>
                        </View>
                      );
                    })}
                  </ScrollView>
                  <View style={styles.actionsRow}>
                    <Pressable
                      testID="tasks-stage-reorder-done"
                      onPress={onClose}
                      accessibilityRole="button"
                      accessibilityLabel="Done reordering Stages"
                      style={[
                        styles.primaryBtn,
                        {
                          borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                          backgroundColor: colors.accent,
                        },
                      ]}
                    >
                      <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                        Done
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
            </View>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
});

const styles = StyleSheet.create({
  keyboardRoot: {
    flex: 1,
  },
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
  dialog: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  dialogPhone: {
    width: '100%',
  },
  dialogTablet: {
    width: '100%',
    maxWidth: 420,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  flexOne: {
    flex: 1,
    minWidth: 0,
  },
  body: {
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
  },
  menuList: {
    gap: 2,
  },
  menuRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: 6,
  },
  menuDividerTop: {
    borderTopWidth: 1,
    marginTop: 4,
    paddingTop: 4,
  },
  protectedNote: {
    borderTopWidth: 1,
    marginTop: 6,
    paddingTop: 10,
    paddingHorizontal: 8,
  },
  formGap: {
    gap: 10,
  },
  textInput: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
  },
  destList: {
    maxHeight: 240,
  },
  destRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    marginBottom: 6,
  },
  reorderRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
    paddingVertical: 6,
  },
  reorderButtons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconSquareBtn: {
    width: 36,
    height: 36,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionsRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    paddingTop: 4,
  },
  secondaryBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
