import type { OutpostApiClient } from '@outpost/api-client';
import {
  Calendar,
  CheckSquare,
  FileText,
  Folder,
  Link2,
  Mail,
  Plus,
  Search,
  User,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ModalProps,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { addCivilDays } from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { openInAppLink } from '@/navigation';
import type { TaskLinkInputPayload, TaskLinkKind } from '@/queue';
import { useCalendarOccurrencesQuery } from '@/screens/calendar';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import type { TaskWaitingContactCandidate } from './TaskWaitingOnPicker';
import type { TaskLinkResource, TaskResource } from './types';

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

type LinkPickerTab = 'task' | 'event' | 'contact' | 'email';

const LINK_PICKER_TABS: readonly { readonly id: LinkPickerTab; readonly label: string }[] = [
  { id: 'task', label: 'Tasks' },
  { id: 'event', label: 'Calendar' },
  { id: 'contact', label: 'Contacts' },
  { id: 'email', label: 'Email' },
];

export interface TaskLinkCandidate {
  readonly kind: TaskLinkKind;
  readonly targetId: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly taskRef?: string;
  readonly accountId?: string;
  readonly threadId?: string;
  readonly calendarId?: string;
}

export interface TaskLinkPickerProps {
  readonly task: TaskResource;
  readonly today: string;
  readonly timezone: string;
  readonly knownTasks?: readonly TaskResource[];
  readonly knownContacts?: readonly TaskWaitingContactCandidate[];
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly disabled?: boolean;
  readonly onAddLink: (
    link: TaskLinkInputPayload,
    optimisticMeta?: Partial<TaskLinkResource>,
  ) => void | Promise<void>;
  readonly onRemoveLink: (link: TaskLinkResource) => void | Promise<void>;
  readonly onOpenLink?: (link: TaskLinkResource) => void | Promise<void>;
  readonly onNavigateTask?: (taskIdOrRef: string) => void;
  readonly testID?: string;
}

function isUnbuiltLinkKind(kind: TaskLinkKind): boolean {
  return kind === 'note' || kind === 'file';
}

function renderLinkIcon(kind: TaskLinkKind, color: string, size = 13): React.ReactNode {
  switch (kind) {
    case 'task':
      return <CheckSquare size={size} color={color} strokeWidth={2} />;
    case 'event':
      return <Calendar size={size} color={color} strokeWidth={2} />;
    case 'contact':
      return <User size={size} color={color} strokeWidth={2} />;
    case 'email':
      return <Mail size={size} color={color} strokeWidth={2} />;
    case 'note':
      return <FileText size={size} color={color} strokeWidth={2} />;
    case 'file':
      return <Folder size={size} color={color} strokeWidth={2} />;
  }
}

/**
 * Cross-`App` links section & `"+ Add link"` picker (#1124):
 * - Renders removable link chips (`task`, `event`, `contact`, `email`, `note`, `file`).
 * - Tapping built targets invokes `onOpenLink` / in-app link router (or navigates tasks
 *   in the same sheet); unbuilt Notes/Drive targets stay plain read-only chips until Wave 3.
 * - `"+ Add link"` searches Tasks, Calendar events, Contacts, and Email and saves via
 *   op-based list ops (`executeTaskListOps`).
 */
export function TaskLinkPicker({
  task,
  today,
  timezone,
  knownTasks = EMPTY_TASKS,
  knownContacts = EMPTY_CONTACTS,
  apiClient = null,
  isOffline = false,
  disabled = false,
  onAddLink,
  onRemoveLink,
  onOpenLink,
  onNavigateTask,
  testID = 'task-links-section',
}: TaskLinkPickerProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<LinkPickerTab>('task');
  const [query, setQuery] = useState('');
  const trimmedQuery = query.trim();
  const canQueryRemote = Boolean(
    pickerOpen && !isOffline && apiClient && trimmedQuery.length > 0,
  );
  const [remoteState, setRemoteState] = useState<{
    readonly queryKey: string;
    readonly items: readonly TaskLinkCandidate[];
    readonly loading: boolean;
  }>({ queryKey: '', items: [], loading: false });
  const remoteQueryKey = canQueryRemote ? `${activeTab}:${trimmedQuery}` : '';
  const remoteCandidates = useMemo(
    () =>
      remoteQueryKey && remoteState.queryKey === remoteQueryKey
        ? remoteState.items
        : EMPTY_LINK_CANDIDATES,
    [remoteQueryKey, remoteState],
  );
  const loadingRemote =
    Boolean(remoteQueryKey) &&
    (remoteState.queryKey !== remoteQueryKey || remoteState.loading);

  const links = useMemo(() => task.links ?? [], [task.links]);
  const existingKeys = useMemo(
    () => new Set(links.map((l) => `${l.kind}:${l.target_id}`)),
    [links],
  );

  const rangeEnd = useMemo(() => addCivilDays(today, 90), [today]);
  const occurrencesQuery = useCalendarOccurrencesQuery(apiClient, {
    start: today,
    end: rangeEnd,
    timezone,
    enabled:
      pickerOpen &&
      activeTab === 'event' &&
      !query.trim() &&
      !isOffline &&
      Boolean(apiClient),
  });

  useEffect(() => {
    if (!canQueryRemote || !apiClient || !remoteQueryKey) {
      return;
    }
    const q = trimmedQuery;
    let cancelled = false;

    const run = async () => {
      try {
        let items: TaskLinkCandidate[] = [];
        if (activeTab === 'task') {
          const res = await apiClient.GET('/api/v1/tasks/search', {
            params: { query: { q, timezone, limit: 15 } },
          });
          items = (res.data?.items ?? [])
            .filter((item) => item.id !== task.id)
            .map((item) => ({
              kind: 'task' as const,
              targetId: item.id,
              title: item.title_highlight?.text ?? item.title,
              taskRef: item.ref,
              subtitle: item.column_name,
            }));
        } else if (activeTab === 'event') {
          const res = await apiClient.GET('/api/v1/calendar/search', {
            params: { query: { q, limit: 15 } },
          });
          items = (res.data?.items ?? []).map((item) => ({
            kind: 'event' as const,
            targetId: item.id,
            title: item.summary_highlight?.text || 'Untitled event',
            subtitle: `${item.calendar} · ${item.start.slice(0, 10)}`,
            calendarId: item.calendar_id,
          }));
        } else if (activeTab === 'contact') {
          const res = await apiClient.GET('/api/v1/contacts/search', {
            params: { query: { q, limit: 15 } },
          });
          items = (res.data?.items ?? []).map((item) => ({
            kind: 'contact' as const,
            targetId: item.id,
            title:
              item.name_highlight?.text?.trim() ||
              item.emails?.[0] ||
              'Unnamed contact',
            subtitle: item.emails?.[0],
          }));
        } else if (activeTab === 'email') {
          const res = await apiClient.GET('/api/v1/mail/search', {
            params: { query: { q, limit: 15 } },
          });
          items = (res.data?.items ?? []).map((item) => ({
            kind: 'email' as const,
            targetId: item.id,
            title: item.subject_highlight?.text || item.subject || '(No subject)',
            subtitle: item.from?.name || item.from?.address || item.folder_name,
            accountId: item.account_id,
            threadId: item.thread_id,
          }));
        }
        if (!cancelled) {
          setRemoteState({ queryKey: remoteQueryKey, items, loading: false });
        }
      } catch {
        if (!cancelled) {
          setRemoteState({ queryKey: remoteQueryKey, items: [], loading: false });
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [activeTab, apiClient, canQueryRemote, remoteQueryKey, task.id, timezone, trimmedQuery]);

  const candidates = useMemo<readonly TaskLinkCandidate[]>(() => {
    const q = query.trim().toLowerCase();
    const merged: TaskLinkCandidate[] = [];
    const seen = new Set<string>();
    const push = (c: TaskLinkCandidate) => {
      const key = `${c.kind}:${c.targetId}`;
      if (existingKeys.has(key) || seen.has(key)) return;
      if (c.kind === 'task' && c.targetId === task.id) return;
      seen.add(key);
      merged.push(c);
    };

    for (const rc of remoteCandidates) {
      push(rc);
    }

    if (activeTab === 'task') {
      for (const t of knownTasks) {
        if (t.deleted_at || t.archived_at || t.id === task.id) continue;
        if (
          !q ||
          t.title.toLowerCase().includes(q) ||
          t.ref.toLowerCase().includes(q)
        ) {
          push({
            kind: 'task',
            targetId: t.id,
            title: t.title,
            taskRef: t.ref,
          });
        }
      }
    } else if (activeTab === 'event' && !q) {
      for (const ev of occurrencesQuery.data?.items ?? []) {
        push({
          kind: 'event',
          targetId: ev.id,
          title: ev.summary || 'Untitled event',
          subtitle: ev.start.slice(0, 10),
          calendarId: ev.calendar_id,
        });
      }
    } else if (activeTab === 'contact') {
      for (const c of knownContacts) {
        if (
          !q ||
          c.label.toLowerCase().includes(q) ||
          (c.email?.toLowerCase().includes(q) ?? false)
        ) {
          push({
            kind: 'contact',
            targetId: c.id,
            title: c.label,
            subtitle: c.email ?? undefined,
          });
        }
      }
    }

    return merged.slice(0, 20);
  }, [
    activeTab,
    existingKeys,
    knownContacts,
    knownTasks,
    occurrencesQuery.data?.items,
    query,
    remoteCandidates,
    task.id,
  ]);

  const handlePressLinkChip = useCallback(
    (link: TaskLinkResource) => {
      if (link.status === 'deleted' || isUnbuiltLinkKind(link.kind)) {
        return;
      }
      if (link.kind === 'task' && onNavigateTask && !onOpenLink) {
        onNavigateTask(link.task_ref || link.target_id);
        return;
      }
      if (onOpenLink) {
        void onOpenLink(link);
        return;
      }
      if (link.kind === 'email') {
        openInAppLink(`outpost-item://email/${encodeURIComponent(link.target_id)}`, {
          label: link.title,
        });
      } else if (link.kind === 'contact') {
        openInAppLink(`outpost-item://contact/${encodeURIComponent(link.target_id)}`, {
          label: link.title,
        });
      } else if (link.kind === 'event') {
        openInAppLink(`outpost-item://event/${encodeURIComponent(link.target_id)}`, {
          label: link.title,
        });
      } else if (link.kind === 'task') {
        openInAppLink(`outpost-item://task/${encodeURIComponent(link.target_id)}`, {
          label: link.title,
        });
      }
    },
    [onNavigateTask, onOpenLink],
  );

  const chipRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.pill;
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const modalShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  return (
    <View testID={testID} style={styles.section}>
      <View style={styles.headerRow}>
        <View style={styles.labelRow}>
          <Link2 size={13} color={colors.textMuted} strokeWidth={2} />
          <Text style={[typography.micro, { color: colors.textMuted }]}>LINKS</Text>
        </View>
        {!disabled ? (
          <Pressable
            testID="task-links-add-button"
            onPress={() => {
              setQuery('');
              setActiveTab('task');
              setPickerOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel="Add link"
            style={({ pressed }) => [
              styles.addBtn,
              {
                borderRadius: chipRadius,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              },
            ]}
          >
            <Plus size={12} color={colors.accentText} strokeWidth={2.2} />
            <Text style={[typography.caption, { color: colors.accentText }]}>
              Add link
            </Text>
          </Pressable>
        ) : null}
      </View>

      {links.length > 0 ? (
        <View style={styles.chipsWrap}>
          {links.map((link) => {
            const key = `${link.kind}:${link.target_id}`;
            const isDeleted = link.status === 'deleted';
            const isReadOnly = isDeleted || isUnbuiltLinkKind(link.kind);
            const iconColor = isDeleted
              ? colors.textMuted
              : isUnbuiltLinkKind(link.kind)
                ? colors.textSecondary
                : colors.accentText;
            const displayLabel =
              link.kind === 'task' && link.task_ref
                ? `${link.task_ref} · ${link.title}`
                : link.title || link.target_id;

            return (
              <View
                key={key}
                testID={`task-link-chip-${link.kind}-${link.target_id}`}
                style={[
                  styles.chip,
                  {
                    borderRadius: chipRadius,
                    borderColor: isDeleted
                      ? colors.borderHairline
                      : colors.borderStrong,
                    backgroundColor: isReadOnly
                      ? colors.bgSubtle
                      : colors.bgElevated,
                    opacity: isDeleted ? 0.65 : 1,
                  },
                ]}
              >
                {isReadOnly ? (
                  <View
                    testID={`task-link-readonly-${link.kind}-${link.target_id}`}
                    style={styles.chipBody}
                  >
                    {renderLinkIcon(link.kind, iconColor)}
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        styles.chipText,
                        {
                          color: isDeleted
                            ? colors.textMuted
                            : colors.textSecondary,
                          textDecorationLine: isDeleted ? 'line-through' : 'none',
                        },
                      ]}
                    >
                      {displayLabel}
                    </Text>
                  </View>
                ) : (
                  <Pressable
                    testID={`task-link-open-${link.kind}-${link.target_id}`}
                    onPress={() => handlePressLinkChip(link)}
                    accessibilityRole="link"
                    accessibilityLabel={`Open linked ${link.kind}: ${displayLabel}`}
                    style={({ pressed }) => [
                      styles.chipBody,
                      { opacity: pressed ? 0.7 : 1 },
                    ]}
                  >
                    {renderLinkIcon(link.kind, iconColor)}
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        styles.chipText,
                        { color: colors.accentText },
                      ]}
                    >
                      {displayLabel}
                    </Text>
                  </Pressable>
                )}

                {!disabled ? (
                  <Pressable
                    testID={`task-link-remove-${link.kind}-${link.target_id}`}
                    onPress={() => void onRemoveLink(link)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove link ${displayLabel}`}
                    style={styles.removeBtn}
                  >
                    <X size={12} color={colors.textMuted} strokeWidth={2.2} />
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : (
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          No linked items
        </Text>
      )}

      {/* + Add Link Picker Modal */}
      <Modal
        visible={pickerOpen}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setPickerOpen(false)}
      >
        <KeyboardAvoidingView behavior="padding" style={styles.keyboardRoot}>
          <Pressable
            testID="task-link-picker-backdrop"
            onPress={() => setPickerOpen(false)}
            style={[
              styles.backdrop,
              layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
              { backgroundColor: overlayScrim[colorMode] },
            ]}
          >
            <Pressable
              testID="task-link-picker-modal"
              onPress={(e) => e.stopPropagation()}
              style={[
                styles.sheet,
                layout.isPhone ? styles.sheetPhone : styles.sheetTablet,
                {
                  backgroundColor:
                    effectiveSurface === 'inset' ? colors.bgElevated : colors.bgCanvas,
                  borderColor:
                    effectiveSurface === 'flat'
                      ? colors.borderStrong
                      : colors.borderHairline,
                  borderTopLeftRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                  borderTopRightRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                  borderBottomLeftRadius: layout.isPhone
                    ? 0
                    : effectiveSurface === 'flat'
                      ? radii.xs
                      : radii.sheet,
                  borderBottomRightRadius: layout.isPhone
                    ? 0
                    : effectiveSurface === 'flat'
                      ? radii.xs
                      : radii.sheet,
                  paddingBottom: layout.isPhone
                    ? Math.max(spacing.md, insets.bottom)
                    : spacing.md,
                },
                modalShadow,
              ]}
            >
              <View
                style={[styles.modalHeader, { borderBottomColor: colors.borderHairline }]}
              >
                <Link2 size={16} color={colors.accentText} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodySemibold,
                    { color: colors.textPrimary, flex: 1 },
                  ]}
                >
                  Add link
                </Text>
                <Pressable
                  testID="task-link-picker-close"
                  onPress={() => setPickerOpen(false)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="Close Add link picker"
                >
                  <X size={18} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
              </View>

              <View style={styles.tabsRow}>
                {LINK_PICKER_TABS.map((tab) => {
                  const active = activeTab === tab.id;
                  return (
                    <Pressable
                      key={tab.id}
                      testID={`task-link-tab-${tab.id}`}
                      onPress={() => setActiveTab(tab.id)}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      style={[
                        styles.tabPill,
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
                        style={[
                          typography.caption,
                          { color: active ? colors.accentText : colors.textSecondary },
                        ]}
                      >
                        {tab.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View
                style={[
                  styles.searchBox,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: controlRadius,
                  },
                ]}
              >
                <Search size={15} color={colors.textMuted} strokeWidth={2} />
                <TextInput
                  testID="task-link-search-input"
                  value={query}
                  onChangeText={setQuery}
                  placeholder={`Search ${LINK_PICKER_TABS.find((t) => t.id === activeTab)?.label ?? 'items'}…`}
                  placeholderTextColor={colors.textMuted}
                  autoFocus
                  style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
                />
              </View>

              <ScrollView
                style={styles.resultsList}
                contentContainerStyle={styles.resultsContent}
                keyboardShouldPersistTaps="handled"
              >
                {loadingRemote || occurrencesQuery.isLoading ? (
                  <View style={styles.emptyWrap}>
                    <ActivityIndicator size="small" color={colors.accent} />
                  </View>
                ) : candidates.length > 0 ? (
                  candidates.map((cand) => (
                    <Pressable
                      key={`${cand.kind}:${cand.targetId}`}
                      testID={`task-link-option-${cand.kind}-${cand.targetId}`}
                      onPress={() => {
                        void onAddLink(
                          { kind: cand.kind, target_id: cand.targetId },
                          {
                            title: cand.title,
                            status: 'live',
                            ...(cand.taskRef ? { task_ref: cand.taskRef } : {}),
                            ...(cand.accountId ? { account_id: cand.accountId } : {}),
                            ...(cand.threadId ? { thread_id: cand.threadId } : {}),
                            ...(cand.calendarId ? { calendar_id: cand.calendarId } : {}),
                          },
                        );
                        setPickerOpen(false);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`Link ${cand.title}`}
                      style={({ pressed }) => [
                        styles.optionRow,
                        {
                          borderRadius: controlRadius,
                          backgroundColor: pressed ? colors.bgHover : 'transparent',
                        },
                      ]}
                    >
                      {renderLinkIcon(cand.kind, colors.accentText, 15)}
                      <View style={styles.optionCopy}>
                        <Text
                          numberOfLines={1}
                          style={[typography.body, { color: colors.textPrimary }]}
                        >
                          {cand.taskRef ? `${cand.taskRef} · ${cand.title}` : cand.title}
                        </Text>
                        {cand.subtitle ? (
                          <Text
                            numberOfLines={1}
                            style={[typography.micro, { color: colors.textMuted }]}
                          >
                            {cand.subtitle}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  ))
                ) : (
                  <View style={styles.emptyWrap}>
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      {activeTab === 'email' && !query.trim()
                        ? 'Type to search emails'
                        : 'No matching items found'}
                    </Text>
                  </View>
                )}
              </ScrollView>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_CONTACTS: readonly TaskWaitingContactCandidate[] = [];
const EMPTY_LINK_CANDIDATES: readonly TaskLinkCandidate[] = [];

const styles = StyleSheet.create({
  section: {
    gap: 8,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderWidth: 1,
    minHeight: 28,
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: '100%',
  },
  chipBody: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 1,
  },
  chipText: {
    flexShrink: 1,
  },
  removeBtn: {
    padding: 2,
  },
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
    maxHeight: '82%',
  },
  sheetPhone: {
    width: '100%',
  },
  sheetTablet: {
    width: '100%',
    maxWidth: 480,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  tabsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  tabPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
    minHeight: 30,
    justifyContent: 'center',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 10,
    borderWidth: 1,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 8,
  },
  resultsList: {
    maxHeight: 320,
    marginTop: 8,
  },
  resultsContent: {
    paddingHorizontal: 12,
    paddingBottom: 12,
    gap: 4,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
  },
  emptyWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 24,
  },
});
