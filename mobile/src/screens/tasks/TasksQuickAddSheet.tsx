import type { OutpostApiClient } from '@outpost/api-client';
import {
  normalizeTag,
  parseQuickAddInput,
  removeQuickAddChip,
  type QuickAddKnownContact,
  type QuickAddParsedChip,
  type QuickAddParserExtension,
} from '@outpost/tasks-quick-add';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Calendar,
  Hash,
  Link2,
  Maximize2,
  User,
  X,
} from 'lucide-react-native';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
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

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import type {
  PendingChangesEngine,
  TaskWaitingOnInputPayload,
} from '@/queue';
import type { DurableWave2StagingStore } from '@/storage';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import {
  executeTaskCreate,
  type TaskMutationOutcome,
} from './tasks-queries';
import {
  formatTaskDueLabel,
  type TaskColumnResource,
  type TaskResource,
} from './types';

export interface TasksQuickAddExpandDraft {
  readonly rawInput: string;
  readonly title: string;
  readonly stageId?: string;
  readonly tags: readonly string[];
  readonly dueDate?: string;
  readonly dueTime?: string;
  readonly contacts: readonly string[];
  readonly links: readonly string[];
  readonly chips: readonly QuickAddParsedChip[];
}

export interface TasksQuickAddSheetProps {
  readonly visible: boolean;
  readonly stages: readonly TaskColumnResource[];
  readonly initialStageId?: string;
  readonly initialText?: string;
  readonly today: string;
  readonly timezone: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly knownContacts?: readonly QuickAddKnownContact[];
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  readonly onCreated?: (outcome: TaskMutationOutcome<TaskResource>) => void;
  /** Expand button hook wired to the full Task sheet in #1124. */
  readonly onExpandToFullSheet?: (draft: TasksQuickAddExpandDraft) => void;
  readonly onClose: () => void;
  readonly testID?: string;
}

function buildChipRemoveKey(chip: QuickAddParsedChip, index: number): string {
  if (chip.kind === 'tag' && chip.tag) {
    return `tag-${chip.tag}`;
  }
  if (chip.kind === 'due') {
    return 'due';
  }
  if (chip.kind === 'contact') {
    const slug = (chip.contactId ?? chip.contactQuery ?? String(index))
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-');
    return `contact-${slug}`;
  }
  const slug = (chip.linkTarget ?? String(index))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  return `link-${slug}`;
}

/**
 * Shared-parser Quick-Add sheet (#1123):
 * - Powered by `@outpost/tasks-quick-add` (`parseQuickAddInput`, `removeQuickAddChip`, `normalizeTag`).
 * - Shows live removable `#tag`, `@contact`, `[[link]]`, and natural date/time chips.
 * - Refuses token-only input cleanly with inline feedback.
 * - Supports pre-selected `Stage` (using `"Stage"` wording everywhere).
 * - Submits online (`POST /api/v1/tasks` with `Idempotency-Key`) or offline (`enqueueTaskCreate`).
 * - Exposes expand button (`onExpandToFullSheet(draft)`) ready for #1124's full `Task` sheet.
 * - Uses `react-native-keyboard-controller`'s `KeyboardAvoidingView` (`behavior="padding"`)
 *   and `Modal` `animationType="fade"`.
 */
export const TasksQuickAddSheet = memo(function TasksQuickAddSheet({
  visible,
  stages,
  initialStageId,
  initialText = '',
  today,
  timezone,
  dateTimePrefs,
  knownContacts,
  apiClient = null,
  queueEngine = null,
  stagingStore = null,
  isOffline = false,
  onCreated,
  onExpandToFullSheet,
  onClose,
  testID = 'tasks-quick-add-sheet',
}: TasksQuickAddSheetProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const defaultStageId = useMemo(() => {
    if (initialStageId && stages.some((s) => s.id === initialStageId)) {
      return initialStageId;
    }
    return stages.find((s) => s.role === 'inbox')?.id ?? stages[0]?.id;
  }, [initialStageId, stages]);

  const [inputText, setInputText] = useState(initialText);
  const [selectedStageId, setSelectedStageId] = useState<string | undefined>(defaultStageId);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setInputText(initialText);
      setSelectedStageId(defaultStageId);
      setErrorMessage(null);
      setSubmitting(false);
    }
  }, [defaultStageId, initialText, visible]);

  const parserExtensions = useMemo<QuickAddParserExtension>(
    () => ({
      knownContacts,
      parseContact: (rawToken: string) => {
        const clean = rawToken.replace(/^@+/, '').trim();
        if (!clean) {
          return null;
        }
        return {
          label: `@${clean}`,
          contactQuery: clean,
        };
      },
      parseLink: (rawInner: string) => {
        const parts = rawInner.split('|');
        const target = (parts[0] ?? '').trim();
        const label = (parts[1] ?? parts[0] ?? '').trim();
        if (!target) {
          return null;
        }
        return {
          label,
          linkTarget: target,
        };
      },
    }),
    [knownContacts],
  );

  const parsed = useMemo(
    () =>
      parseQuickAddInput(inputText, {
        today,
        extensions: parserExtensions,
      }),
    [inputText, parserExtensions, today],
  );

  const canSubmit = !submitting && !parsed.tokenOnly && parsed.title.trim().length > 0;

  const handleRemoveChip = useCallback((chip: QuickAddParsedChip) => {
    setInputText((prev) => removeQuickAddChip(prev, chip));
    setErrorMessage(null);
  }, []);

  const handleExpand = useCallback(() => {
    if (!onExpandToFullSheet) {
      return;
    }
    const normalizedTags = parsed.tags
      .map((t) => normalizeTag(t))
      .filter((t): t is string => Boolean(t));
    onExpandToFullSheet({
      rawInput: inputText,
      title: parsed.title,
      stageId: selectedStageId,
      tags: normalizedTags,
      dueDate: parsed.dueDate,
      dueTime: parsed.dueTime,
      contacts: parsed.contacts,
      links: parsed.links,
      chips: parsed.chips,
    });
  }, [inputText, onExpandToFullSheet, parsed, selectedStageId]);

  const handleSubmit = useCallback(async () => {
    if (submitting) {
      return;
    }
    if (parsed.tokenOnly) {
      setErrorMessage('Add a task title alongside your tags, people, links, or due date.');
      return;
    }
    if (!parsed.title.trim()) {
      setErrorMessage('Enter a task title.');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const normalizedTags = parsed.tags
        .map((t) => normalizeTag(t))
        .filter((t): t is string => Boolean(t));

      const waitingOn: TaskWaitingOnInputPayload[] = [];
      for (const chip of parsed.chips) {
        if (chip.kind !== 'contact') {
          continue;
        }
        if (chip.contactId) {
          waitingOn.push({ kind: 'contact', target_id: chip.contactId });
        } else if (chip.contactQuery) {
          waitingOn.push({ kind: 'text', label: `@${chip.contactQuery}` });
        }
      }

      const outcome = await executeTaskCreate({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        title: parsed.title,
        columnId: selectedStageId,
        dueDate: parsed.dueDate,
        dueTime: parsed.dueTime,
        tags: normalizedTags,
        waitingOn: waitingOn.length > 0 ? waitingOn : undefined,
        timezone,
        queryClient,
      });

      if (outcome.status === 'error' || outcome.status === 'offline_blocked') {
        setErrorMessage(outcome.message);
        return;
      }

      setInputText('');
      onCreated?.(outcome);
      onClose();
    } finally {
      setSubmitting(false);
    }
  }, [
    apiClient,
    isOffline,
    onClose,
    onCreated,
    parsed,
    queryClient,
    queueEngine,
    selectedStageId,
    stagingStore,
    submitting,
    timezone,
  ]);

  const sheetShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  const sheetRadius =
    effectiveSurface === 'phone'
      ? radii.sheet
      : effectiveSurface === 'flat'
        ? radii.xs
        : radii.sheet;

  const chipRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.pill;

  const sheetSurfaceStyle =
    effectiveSurface === 'inset'
      ? {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderHairline,
          borderRadius: sheetRadius,
        }
      : effectiveSurface === 'hybrid'
        ? {
            backgroundColor: colors.bgCanvas,
            borderColor: colors.borderHairline,
            borderRadius: sheetRadius,
          }
        : effectiveSurface === 'flat'
          ? {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: sheetRadius,
            }
          : {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderHairline,
              borderTopLeftRadius: sheetRadius,
              borderTopRightRadius: sheetRadius,
              borderBottomLeftRadius: 0,
              borderBottomRightRadius: 0,
            };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior="padding"
        style={styles.keyboardRoot}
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
              styles.sheet,
              layout.isPhone ? styles.sheetPhone : styles.sheetTablet,
              sheetSurfaceStyle,
              sheetShadow,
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
                style={[typography.bodySemibold, { color: colors.textPrimary, flex: 1 }]}
              >
                New task
              </Text>

              {onExpandToFullSheet ? (
                <Pressable
                  testID="tasks-quick-add-expand"
                  onPress={handleExpand}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Expand to full Task editor"
                  style={({ pressed }) => [
                    styles.headerIconBtn,
                    {
                      borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                      backgroundColor: pressed ? colors.bgHover : 'transparent',
                    },
                  ]}
                >
                  <Maximize2 size={15} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    More
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                testID="tasks-quick-add-close"
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Close quick add"
                style={styles.closeBtn}
              >
                <X size={18} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>

            {/* One-line shorthand input */}
            <View style={styles.body}>
              <TextInput
                testID="tasks-quick-add-input"
                value={inputText}
                onChangeText={(next) => {
                  setInputText(next);
                  if (errorMessage) {
                    setErrorMessage(null);
                  }
                }}
                onSubmitEditing={() => void handleSubmit()}
                placeholder="Task title  #tag  @contact  [[link]]  tomorrow 5pm"
                placeholderTextColor={colors.textMuted}
                returnKeyType="done"
                autoFocus
                editable={!submitting}
                accessibilityLabel="New task title and shorthand"
                style={[
                  typography.bodyMedium,
                  styles.input,
                  {
                    color: colors.textPrimary,
                    backgroundColor:
                      effectiveSurface === 'inset' ? colors.bgSubtle : colors.bgElevated,
                    borderColor: parsed.tokenOnly
                      ? colors.statusErr
                      : colors.borderHairline,
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                  },
                ]}
              />

              {/* Live removable token chips */}
              {parsed.chips.length > 0 ? (
                <View
                  testID="tasks-quick-add-chips"
                  style={styles.chipsWrap}
                >
                  {parsed.chips.map((chip, idx) => {
                    const removeKey = buildChipRemoveKey(chip, idx);
                    const chipLabel =
                      chip.kind === 'due' && chip.dueDate
                        ? (formatTaskDueLabel(
                            chip.dueDate,
                            chip.dueTime,
                            today,
                            dateTimePrefs,
                          ) ?? chip.label)
                        : chip.label;

                    return (
                      <View
                        key={`${chip.kind}-${chip.start}-${chip.end}`}
                        testID={
                          chip.kind === 'due'
                            ? 'tasks-quick-add-chip-due'
                            : `tasks-quick-add-chip-${removeKey}`
                        }
                        style={[
                          styles.chip,
                          {
                            borderRadius: chipRadius,
                            borderColor:
                              chip.kind === 'due'
                                ? colors.selectionBorder
                                : colors.borderHairline,
                            backgroundColor:
                              chip.kind === 'due'
                                ? colors.selectionBg
                                : colors.bgSubtle,
                          },
                        ]}
                      >
                        {chip.kind === 'tag' ? (
                          <Hash size={11} color={colors.accentText} strokeWidth={2} />
                        ) : chip.kind === 'contact' ? (
                          <User size={11} color={colors.statusWarn} strokeWidth={2} />
                        ) : chip.kind === 'link' ? (
                          <Link2 size={11} color={colors.accentText} strokeWidth={2} />
                        ) : (
                          <Calendar size={11} color={colors.accentText} strokeWidth={2} />
                        )}
                        <Text
                          numberOfLines={1}
                          style={[
                            typography.caption,
                            {
                              color:
                                chip.kind === 'due'
                                  ? colors.accentText
                                  : colors.textPrimary,
                            },
                          ]}
                        >
                          {chipLabel}
                        </Text>
                        <Pressable
                          testID={`tasks-quick-add-chip-remove-${removeKey}`}
                          onPress={() => handleRemoveChip(chip)}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove ${chipLabel}`}
                        >
                          <X size={12} color={colors.textMuted} strokeWidth={2.2} />
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {/* Token-only refusal or submit error */}
              {parsed.tokenOnly ? (
                <Text
                  testID="tasks-quick-add-token-only-error"
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.statusErr }]}
                >
                  Add a task title alongside your tags, people, links, or due date.
                </Text>
              ) : errorMessage ? (
                <Text
                  testID="tasks-quick-add-error"
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.statusErr }]}
                >
                  {errorMessage}
                </Text>
              ) : isOffline ? (
                <Text
                  testID="tasks-quick-add-offline-note"
                  style={[typography.caption, { color: colors.textSecondary }]}
                >
                  Offline — this task will save locally and sync when reconnected.
                </Text>
              ) : null}

              {/* Stage selector row ("Stage", never "Column") */}
              {stages.length > 0 ? (
                <View style={styles.stageRow}>
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    Stage
                  </Text>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.stagePills}
                  >
                    {stages.map((stage) => {
                      const active = stage.id === selectedStageId;
                      return (
                        <Pressable
                          key={stage.id}
                          testID={`tasks-quick-add-stage-${stage.id}`}
                          onPress={() => setSelectedStageId(stage.id)}
                          accessibilityRole="button"
                          accessibilityLabel={`Stage ${stage.name}`}
                          accessibilityState={{ selected: active }}
                          style={[
                            styles.stagePill,
                            {
                              borderRadius: chipRadius,
                              borderColor: active
                                ? colors.selectionBorder
                                : colors.borderHairline,
                              backgroundColor: active
                                ? colors.selectionBg
                                : colors.bgSubtle,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              typography.caption,
                              {
                                color: active ? colors.accentText : colors.textSecondary,
                              },
                            ]}
                          >
                            {stage.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                </View>
              ) : null}

              {/* Footer submit button */}
              <View style={styles.footerRow}>
                <Pressable
                  testID="tasks-quick-add-submit"
                  disabled={!canSubmit}
                  onPress={() => void handleSubmit()}
                  accessibilityRole="button"
                  accessibilityLabel="Add task"
                  accessibilityState={{ disabled: !canSubmit }}
                  style={({ pressed }) => [
                    styles.submitBtn,
                    {
                      borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                      backgroundColor: !canSubmit
                        ? colors.bgHover
                        : pressed
                          ? colors.accent
                          : colors.accent,
                      opacity: !canSubmit ? 0.5 : 1,
                    },
                  ]}
                >
                  {submitting ? (
                    <ActivityIndicator size="small" color={colors.accentFg} />
                  ) : (
                    <>
                      <Text
                        style={[
                          typography.bodySemibold,
                          { color: !canSubmit ? colors.textMuted : colors.accentFg },
                        ]}
                      >
                        Add task
                      </Text>
                      <ArrowUpRight
                        size={15}
                        color={!canSubmit ? colors.textMuted : colors.accentFg}
                        strokeWidth={2.2}
                      />
                    </>
                  )}
                </Pressable>
              </View>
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
  sheet: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  sheetPhone: {
    width: '100%',
  },
  sheetTablet: {
    width: '100%',
    maxWidth: 520,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  headerIconBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 32,
  },
  closeBtn: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
  },
  input: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    maxWidth: '100%',
  },
  stageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stagePills: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingRight: 8,
  },
  stagePill: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderWidth: 1,
    justifyContent: 'center',
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingTop: 2,
  },
  submitBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
});
