import type { OutpostApiClient } from '@outpost/api-client';
import { normalizeTag } from '@outpost/tasks-quick-add';
import {
  CheckSquare,
  Hash,
  Hourglass,
  MessageSquareText,
  Plus,
  Search,
  User,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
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

import { useResponsiveLayout } from '@/layout';
import type { TaskWaitingOnInputPayload, TaskWaitingOnKind } from '@/queue';
import { PersonAvatar, shadowTokenToStyle } from '@/surfaces';
import { useSharedTagsQuery } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import {
  wouldCreateWaitingCycle,
  type TaskResource,
  type TaskWaitingOnResource,
} from './types';

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

export interface TaskWaitingContactCandidate {
  readonly id: string;
  readonly label: string;
  readonly email?: string | null;
  readonly photoUrl?: string | null;
}

export interface TaskWaitingOnPickerProps {
  readonly task: TaskResource;
  readonly knownTasks?: readonly TaskResource[];
  readonly knownContacts?: readonly TaskWaitingContactCandidate[];
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly disabled?: boolean;
  readonly timezone?: string;
  readonly onAddWaitingOn: (
    item: TaskWaitingOnInputPayload,
    optimisticMeta?: Partial<TaskWaitingOnResource>,
  ) => void | Promise<string | null | void>;
  readonly onRemoveWaitingOn: (item: TaskWaitingOnResource) => void | Promise<void>;
  readonly onDismissDeletedBlocker?: (targetId: string) => void | Promise<void>;
  readonly onPressTaskBlocker?: (taskIdOrRef: string) => void;
  readonly testID?: string;
}

type WaitingTab = 'all' | TaskWaitingOnKind;

const WAITING_TABS: readonly { readonly id: WaitingTab; readonly label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'task', label: 'Task' },
  { id: 'contact', label: 'Contact' },
  { id: 'tag', label: 'Tag' },
  { id: 'text', label: 'Text' },
];

const CYCLE_ERROR_MESSAGE = "Can't add that task: it would create a dependency cycle.";

function flattenKnownTasks(tasks: readonly TaskResource[]): TaskResource[] {
  const out: TaskResource[] = [];
  const seen = new Set<string>();
  for (const t of tasks) {
    if (!t.deleted_at && !t.archived_at && !seen.has(t.id)) {
      seen.add(t.id);
      out.push(t);
    }
    for (const sub of t.subtasks ?? []) {
      if (!sub.deleted_at && !sub.archived_at && !seen.has(sub.id)) {
        seen.add(sub.id);
        out.push(sub);
      }
    }
  }
  return out;
}

/**
 * `Waiting On` editor & picker (#1124):
 * - Renders active blockers in a sunken waiting surface (`colors.waitingSurface`)
 *   with Contact `@` via `#1111`'s `PersonAvatar`, Task `T-` refs, Tag `#`, and plain text.
 * - Enforces a strict client-side dependency cycle guard (refusing self, parent/child
 *   ancestor/descendant, and transitive `waiting_on` loops) alongside server error mapping.
 * - Supports `"Blocker deleted"` Dismiss action and removable chips saved via op-based list ops.
 */
export function TaskWaitingOnPicker({
  task,
  knownTasks = EMPTY_TASKS,
  knownContacts = EMPTY_CONTACTS,
  apiClient = null,
  isOffline = false,
  disabled = false,
  timezone = 'UTC',
  onAddWaitingOn,
  onRemoveWaitingOn,
  onDismissDeletedBlocker,
  onPressTaskBlocker,
  testID = 'task-waiting-on-section',
}: TaskWaitingOnPickerProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [tab, setTab] = useState<WaitingTab>('all');
  const [query, setQuery] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [remoteResult, setRemoteResult] = useState<{
    readonly key: string;
    readonly tasks: readonly TaskResource[];
    readonly contacts: readonly TaskWaitingContactCandidate[];
  }>({ key: '', tasks: [], contacts: [] });

  const blockers = useMemo(() => task.waiting_on ?? [], [task.waiting_on]);
  const existingKeys = useMemo(
    () => new Set(blockers.map((b) => `${b.kind}:${b.target_id}`)),
    [blockers],
  );

  // Prefix-aware routing in "All" mode: @ -> contact, # -> tag
  const effectiveTab: WaitingTab = useMemo(() => {
    if (tab !== 'all') return tab;
    if (query.startsWith('@')) return 'contact';
    if (query.startsWith('#')) return 'tag';
    return 'all';
  }, [query, tab]);

  const strippedQuery = useMemo(() => {
    const trimmed = query.trim();
    if (effectiveTab === 'contact') return trimmed.replace(/^@+/, '').trim();
    if (effectiveTab === 'tag') return trimmed.replace(/^#+/, '').trim();
    return trimmed;
  }, [effectiveTab, query]);

  const remoteSearchKey =
    pickerOpen && !isOffline && apiClient && strippedQuery
      ? `${effectiveTab}:${strippedQuery}`
      : '';
  const remoteTasks = useMemo(
    () => (remoteSearchKey && remoteResult.key === remoteSearchKey ? remoteResult.tasks : EMPTY_TASKS),
    [remoteResult, remoteSearchKey],
  );
  const remoteContacts = useMemo(
    () =>
      remoteSearchKey && remoteResult.key === remoteSearchKey
        ? remoteResult.contacts
        : EMPTY_CONTACTS,
    [remoteResult, remoteSearchKey],
  );

  const contactById = useMemo(() => {
    const map = new Map<string, TaskWaitingContactCandidate>();
    for (const c of knownContacts) {
      map.set(c.id, c);
    }
    for (const c of remoteContacts) {
      if (!map.has(c.id)) {
        map.set(c.id, c);
      }
    }
    return map;
  }, [knownContacts, remoteContacts]);

  const sharedTagsQuery = useSharedTagsQuery({
    apiClient,
    enabled: pickerOpen && !isOffline && Boolean(apiClient),
  });

  // Live remote search when online & typing inside the picker
  useEffect(() => {
    if (!remoteSearchKey || !apiClient) {
      return;
    }
    let cancelled = false;
    const run = async () => {
      let nextTasks: TaskResource[] = [];
      let nextContacts: TaskWaitingContactCandidate[] = [];
      if (effectiveTab === 'all' || effectiveTab === 'task') {
        try {
          const res = await apiClient.GET('/api/v1/tasks/search', {
            params: { query: { q: strippedQuery, timezone, limit: 10 } },
          });
          if (res.data?.items) {
            nextTasks = res.data.items.map((hit) => ({
              id: hit.id,
              task_number: hit.task_number,
              ref: hit.ref,
              column_id: hit.column_id,
              parent_id: hit.parent_id,
              parent_title: hit.parent_title,
              title: hit.title_highlight?.text ?? hit.title,
              description: '',
              priority: hit.priority,
              position: '0',
              has_recurrence: hit.has_recurrence,
              created_at: '',
              updated_at: '',
              version: 1,
              etag: '',
            }));
          }
        } catch {
          // Keep local candidates
        }
      }
      if (effectiveTab === 'all' || effectiveTab === 'contact') {
        try {
          const res = await apiClient.GET('/api/v1/contacts/search', {
            params: { query: { q: strippedQuery, limit: 10 } },
          });
          if (res.data?.items) {
            nextContacts = res.data.items.map((item) => ({
              id: item.id,
              label:
                item.name_highlight?.text?.trim() ||
                item.emails?.[0] ||
                'Unnamed contact',
              email: item.emails?.[0] ?? null,
              photoUrl: null,
            }));
          }
        } catch {
          // Keep local candidates
        }
      }
      if (!cancelled) {
        setRemoteResult({
          key: remoteSearchKey,
          tasks: nextTasks,
          contacts: nextContacts,
        });
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [apiClient, effectiveTab, remoteSearchKey, strippedQuery, timezone]);

  const allFlatTasks = useMemo(() => {
    const local = flattenKnownTasks(knownTasks);
    const seen = new Set(local.map((t) => t.id));
    const merged = [...local];
    for (const rt of remoteTasks) {
      if (!seen.has(rt.id)) {
        seen.add(rt.id);
        merged.push(rt);
      }
    }
    return merged;
  }, [knownTasks, remoteTasks]);

  const taskCandidates = useMemo(() => {
    if (effectiveTab !== 'all' && effectiveTab !== 'task') return [];
    const q = strippedQuery.toLowerCase();
    return allFlatTasks
      .filter((candidate) => {
        if (existingKeys.has(`task:${candidate.id}`)) return false;
        if (!q) return true;
        return (
          candidate.title.toLowerCase().includes(q) ||
          candidate.ref.toLowerCase().includes(q)
        );
      })
      .slice(0, 12)
      .map((candidate) => ({
        task: candidate,
        isCycle: wouldCreateWaitingCycle(task, candidate.id, allFlatTasks),
      }));
  }, [allFlatTasks, effectiveTab, existingKeys, strippedQuery, task]);

  const contactCandidates = useMemo(() => {
    if (effectiveTab !== 'all' && effectiveTab !== 'contact') return [];
    const q = strippedQuery.toLowerCase();
    const all = [...knownContacts];
    const seen = new Set(all.map((c) => c.id));
    for (const rc of remoteContacts) {
      if (!seen.has(rc.id)) {
        seen.add(rc.id);
        all.push(rc);
      }
    }
    return all
      .filter((c) => {
        if (existingKeys.has(`contact:${c.id}`)) return false;
        if (!q) return true;
        return (
          c.label.toLowerCase().includes(q) ||
          (c.email?.toLowerCase().includes(q) ?? false)
        );
      })
      .slice(0, 10);
  }, [effectiveTab, existingKeys, knownContacts, remoteContacts, strippedQuery]);

  const tagCandidates = useMemo(() => {
    if (effectiveTab !== 'all' && effectiveTab !== 'tag') return [];
    const q = strippedQuery.toLowerCase();
    const out: string[] = [];
    const seen = new Set<string>();
    const pushTag = (raw: string) => {
      const norm = normalizeTag(raw);
      if (!norm || seen.has(norm) || existingKeys.has(`tag:${norm}`)) return;
      if (q && !norm.includes(q)) return;
      seen.add(norm);
      out.push(norm);
    };
    for (const t of sharedTagsQuery.data ?? []) {
      pushTag(t.path);
    }
    for (const item of knownTasks) {
      for (const t of item.tags ?? []) {
        pushTag(t);
      }
    }
    if (q) {
      const normalizedQuery = normalizeTag(q);
      if (normalizedQuery && !seen.has(normalizedQuery) && !existingKeys.has(`tag:${normalizedQuery}`)) {
        out.unshift(normalizedQuery);
      }
    }
    return out.slice(0, 10);
  }, [effectiveTab, existingKeys, knownTasks, sharedTagsQuery.data, strippedQuery]);

  const plainTextCandidate = useMemo(() => {
    if (effectiveTab !== 'all' && effectiveTab !== 'text') return null;
    const clean = strippedQuery.trim();
    if (!clean) return null;
    if (existingKeys.has(`text:${clean}`)) return null;
    return clean;
  }, [effectiveTab, existingKeys, strippedQuery]);

  const handleSelectTaskBlocker = useCallback(
    async (candidate: TaskResource, isCycle: boolean) => {
      if (isCycle || wouldCreateWaitingCycle(task, candidate.id, allFlatTasks)) {
        setErrorMsg(CYCLE_ERROR_MESSAGE);
        return;
      }
      setErrorMsg(null);
      const err = await onAddWaitingOn(
        { kind: 'task', target_id: candidate.id },
        { label: candidate.title, task_ref: candidate.ref, status: 'live' },
      );
      if (typeof err === 'string' && err) {
        setErrorMsg(err);
        return;
      }
      setQuery('');
      setPickerOpen(false);
    },
    [allFlatTasks, onAddWaitingOn, task],
  );

  const handleSelectContactBlocker = useCallback(
    async (contact: TaskWaitingContactCandidate) => {
      setErrorMsg(null);
      const err = await onAddWaitingOn(
        { kind: 'contact', target_id: contact.id },
        { label: contact.label, status: 'live' },
      );
      if (typeof err === 'string' && err) {
        setErrorMsg(err);
        return;
      }
      setQuery('');
      setPickerOpen(false);
    },
    [onAddWaitingOn],
  );

  const handleSelectTagBlocker = useCallback(
    async (tag: string) => {
      setErrorMsg(null);
      const err = await onAddWaitingOn(
        { kind: 'tag', target_id: tag },
        { label: tag, status: 'live' },
      );
      if (typeof err === 'string' && err) {
        setErrorMsg(err);
        return;
      }
      setQuery('');
      setPickerOpen(false);
    },
    [onAddWaitingOn],
  );

  const handleSelectTextBlocker = useCallback(
    async (label: string) => {
      setErrorMsg(null);
      const err = await onAddWaitingOn(
        { kind: 'text', target_id: label, label },
        { label, status: 'live' },
      );
      if (typeof err === 'string' && err) {
        setErrorMsg(err);
        return;
      }
      setQuery('');
      setPickerOpen(false);
    },
    [onAddWaitingOn],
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
          <Hourglass size={13} color={colors.statusWarn} strokeWidth={2} />
          <Text style={[typography.micro, { color: colors.textMuted }]}>
            WAITING ON
          </Text>
        </View>
        {!disabled ? (
          <Pressable
            testID="task-waiting-add-button"
            onPress={() => {
              setErrorMsg(null);
              setQuery('');
              setTab('all');
              setPickerOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel="Add Waiting On blocker"
            style={({ pressed }) => [
              styles.addTrigger,
              {
                borderRadius: chipRadius,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              },
            ]}
          >
            <Plus size={12} color={colors.accentText} strokeWidth={2.2} />
            <Text style={[typography.caption, { color: colors.accentText }]}>
              Add blocker
            </Text>
          </Pressable>
        ) : null}
      </View>

      {blockers.length > 0 ? (
        <View
          testID="task-waiting-surface"
          style={[
            styles.waitingSurface,
            {
              backgroundColor: colors.waitingSurface,
              borderColor: colors.borderHairline,
              borderRadius: controlRadius,
            },
          ]}
        >
          {blockers.map((blocker) => {
            const chipKey = `${blocker.kind}:${blocker.target_id}`;
            const isDeleted = blocker.status === 'deleted';
            const contactMeta =
              blocker.kind === 'contact' ? contactById.get(blocker.target_id) : undefined;
            const safeLabel =
              blocker.label?.trim() ||
              contactMeta?.label?.trim() ||
              blocker.task_ref?.trim() ||
              blocker.target_id ||
              '';

            return (
              <View
                key={chipKey}
                testID={`task-waiting-chip-${blocker.kind}-${blocker.target_id}`}
                style={[
                  styles.chip,
                  {
                    borderRadius: chipRadius,
                    borderColor: isDeleted ? colors.borderHairline : colors.borderStrong,
                    backgroundColor: isDeleted ? colors.bgSubtle : colors.bgElevated,
                    opacity: isDeleted ? 0.8 : 1,
                  },
                ]}
              >
                {blocker.kind === 'contact' ? (
                  <PersonAvatar
                    testID={`task-waiting-avatar-${blocker.target_id}`}
                    name={contactMeta?.label ?? safeLabel}
                    email={contactMeta?.email ?? null}
                    photoUrl={contactMeta?.photoUrl ?? null}
                    size={20}
                  />
                ) : blocker.kind === 'task' ? (
                  <CheckSquare size={13} color={colors.textSecondary} strokeWidth={2} />
                ) : blocker.kind === 'tag' ? (
                  <Hash size={13} color={colors.accentText} strokeWidth={2} />
                ) : (
                  <MessageSquareText size={13} color={colors.textSecondary} strokeWidth={2} />
                )}

                {blocker.kind === 'task' && isDeleted ? (
                  <View style={styles.deletedBlockerRow}>
                    <Text
                      numberOfLines={1}
                      style={[typography.caption, { color: colors.statusWarn }]}
                    >
                      Blocker deleted
                    </Text>
                    {!disabled && onDismissDeletedBlocker ? (
                      <Pressable
                        testID={`task-waiting-dismiss-${blocker.target_id}`}
                        onPress={() => void onDismissDeletedBlocker(blocker.target_id)}
                        accessibilityRole="button"
                        accessibilityLabel="Dismiss deleted blocker"
                        style={[
                          styles.dismissBtn,
                          {
                            borderRadius: radii.xs,
                            backgroundColor: colors.bgHover,
                          },
                        ]}
                      >
                        <Text style={[typography.micro, { color: colors.textPrimary }]}>
                          Dismiss
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : blocker.kind === 'task' && onPressTaskBlocker ? (
                  <Pressable
                    onPress={() => onPressTaskBlocker(blocker.task_ref || blocker.target_id)}
                    style={styles.chipTextPress}
                  >
                    <Text
                      numberOfLines={1}
                      style={[typography.caption, { color: colors.accentText }]}
                    >
                      {blocker.task_ref
                        ? `${blocker.task_ref} · ${safeLabel}`
                        : safeLabel}
                    </Text>
                  </Pressable>
                ) : (
                  <Text
                    numberOfLines={1}
                    style={[
                      typography.caption,
                      styles.chipLabel,
                      {
                        color: isDeleted ? colors.textMuted : colors.textPrimary,
                        textDecorationLine: isDeleted ? 'line-through' : 'none',
                      },
                    ]}
                  >
                    {blocker.kind === 'contact'
                      ? safeLabel.startsWith('@')
                        ? safeLabel
                        : `@${safeLabel}`
                      : blocker.kind === 'tag'
                        ? safeLabel.startsWith('#')
                          ? safeLabel
                          : `#${safeLabel}`
                        : safeLabel}
                  </Text>
                )}

                {!disabled && !(blocker.kind === 'task' && isDeleted && onDismissDeletedBlocker) ? (
                  <Pressable
                    testID={`task-waiting-remove-${blocker.kind}-${blocker.target_id}`}
                    onPress={() => void onRemoveWaitingOn(blocker)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove waiting on ${safeLabel}`}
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
          Not waiting on anything
        </Text>
      )}

      {/* Waiting On Picker Modal */}
      <Modal
        visible={pickerOpen}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setPickerOpen(false)}
      >
        <KeyboardAvoidingView behavior="padding" style={styles.keyboardRoot}>
          <Pressable
            testID="task-waiting-picker-backdrop"
            onPress={() => setPickerOpen(false)}
            style={[
              styles.backdrop,
              layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
              { backgroundColor: overlayScrim[colorMode] },
            ]}
          >
            <Pressable
              testID="task-waiting-picker-modal"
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
                <Hourglass size={16} color={colors.statusWarn} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodySemibold,
                    { color: colors.textPrimary, flex: 1 },
                  ]}
                >
                  Waiting on
                </Text>
                <Pressable
                  testID="task-waiting-picker-close"
                  onPress={() => setPickerOpen(false)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="Close Waiting On picker"
                >
                  <X size={18} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
              </View>

              {/* Kind tabs */}
              <View style={styles.tabsRow}>
                {WAITING_TABS.map((t) => {
                  const active = tab === t.id;
                  return (
                    <Pressable
                      key={t.id}
                      testID={`task-waiting-tab-${t.id}`}
                      onPress={() => {
                        setTab(t.id);
                        setErrorMsg(null);
                      }}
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
                        {t.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {/* Search input */}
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
                  testID="task-waiting-search-input"
                  value={query}
                  onChangeText={(next) => {
                    setQuery(next);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="Search task, @contact, #tag, or type text…"
                  placeholderTextColor={colors.textMuted}
                  autoFocus
                  style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
                />
              </View>

              {errorMsg ? (
                <Text
                  testID="task-waiting-cycle-error"
                  accessibilityRole="alert"
                  style={[
                    typography.caption,
                    styles.errorText,
                    { color: colors.statusErr },
                  ]}
                >
                  {errorMsg}
                </Text>
              ) : null}

              <ScrollView
                style={styles.resultsList}
                contentContainerStyle={styles.resultsContent}
                keyboardShouldPersistTaps="handled"
              >
                {taskCandidates.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      TASKS
                    </Text>
                    {taskCandidates.map(({ task: candidate, isCycle }) => (
                      <Pressable
                        key={candidate.id}
                        testID={`task-waiting-option-task-${candidate.id}`}
                        onPress={() => void handleSelectTaskBlocker(candidate, isCycle)}
                        accessibilityRole="button"
                        accessibilityLabel={
                          isCycle
                            ? `${candidate.ref} ${candidate.title} (would create cycle)`
                            : `${candidate.ref} ${candidate.title}`
                        }
                        accessibilityState={{ disabled: isCycle }}
                        style={({ pressed }) => [
                          styles.optionRow,
                          {
                            borderRadius: controlRadius,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                            opacity: isCycle ? 0.55 : 1,
                          },
                        ]}
                      >
                        <CheckSquare size={15} color={colors.textSecondary} strokeWidth={2} />
                        <Text
                          style={[
                            typography.monoSmall,
                            { color: colors.textMuted },
                          ]}
                        >
                          {candidate.ref}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[
                            typography.body,
                            styles.optionTitle,
                            { color: colors.textPrimary },
                          ]}
                        >
                          {candidate.title}
                        </Text>
                        {isCycle ? (
                          <Text
                            testID={`task-waiting-cycle-badge-${candidate.id}`}
                            style={[typography.micro, { color: colors.statusErr }]}
                          >
                            Cycle
                          </Text>
                        ) : null}
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                {contactCandidates.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      CONTACTS
                    </Text>
                    {contactCandidates.map((contact) => (
                      <Pressable
                        key={contact.id}
                        testID={`task-waiting-option-contact-${contact.id}`}
                        onPress={() => void handleSelectContactBlocker(contact)}
                        accessibilityRole="button"
                        accessibilityLabel={`Wait on ${contact.label}`}
                        style={({ pressed }) => [
                          styles.optionRow,
                          {
                            borderRadius: controlRadius,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                          },
                        ]}
                      >
                        <PersonAvatar
                          testID={`task-waiting-option-avatar-${contact.id}`}
                          name={contact.label}
                          email={contact.email ?? null}
                          photoUrl={contact.photoUrl ?? null}
                          size={24}
                        />
                        <View style={styles.optionCopy}>
                          <Text
                            numberOfLines={1}
                            style={[typography.body, { color: colors.textPrimary }]}
                          >
                            @{contact.label}
                          </Text>
                          {contact.email ? (
                            <Text
                              numberOfLines={1}
                              style={[typography.micro, { color: colors.textMuted }]}
                            >
                              {contact.email}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                {tagCandidates.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      TAGS
                    </Text>
                    {tagCandidates.map((tag) => (
                      <Pressable
                        key={tag}
                        testID={`task-waiting-option-tag-${tag}`}
                        onPress={() => void handleSelectTagBlocker(tag)}
                        accessibilityRole="button"
                        accessibilityLabel={`Wait on #${tag}`}
                        style={({ pressed }) => [
                          styles.optionRow,
                          {
                            borderRadius: controlRadius,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                          },
                        ]}
                      >
                        <Hash size={15} color={colors.accentText} strokeWidth={2} />
                        <Text
                          numberOfLines={1}
                          style={[
                            typography.body,
                            styles.optionTitle,
                            { color: colors.textPrimary },
                          ]}
                        >
                          #{tag}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                {plainTextCandidate ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      PLAIN TEXT
                    </Text>
                    <Pressable
                      testID="task-waiting-option-text"
                      onPress={() => void handleSelectTextBlocker(plainTextCandidate)}
                      accessibilityRole="button"
                      accessibilityLabel={`Wait on ${plainTextCandidate}`}
                      style={({ pressed }) => [
                        styles.optionRow,
                        {
                          borderRadius: controlRadius,
                          backgroundColor: pressed ? colors.bgHover : 'transparent',
                        },
                      ]}
                    >
                      <MessageSquareText
                        size={15}
                        color={colors.textSecondary}
                        strokeWidth={2}
                      />
                      <Text
                        numberOfLines={1}
                        style={[
                          typography.body,
                          styles.optionTitle,
                          { color: colors.textPrimary },
                        ]}
                      >
                        Add “{plainTextCandidate}”
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {taskCandidates.length === 0 &&
                contactCandidates.length === 0 &&
                tagCandidates.length === 0 &&
                !plainTextCandidate ? (
                  <View style={styles.emptyWrap}>
                    <User size={18} color={colors.textMuted} strokeWidth={1.8} />
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      Type to search tasks, @contacts, #tags, or add a note
                    </Text>
                  </View>
                ) : null}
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
  addTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderWidth: 1,
    minHeight: 28,
  },
  waitingSurface: {
    borderWidth: 1,
    padding: 8,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: '100%',
  },
  chipTextPress: {
    flexShrink: 1,
  },
  chipLabel: {
    flexShrink: 1,
  },
  deletedBlockerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  dismissBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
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
  errorText: {
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  resultsList: {
    maxHeight: 320,
    marginTop: 8,
  },
  resultsContent: {
    paddingHorizontal: 12,
    paddingBottom: 12,
    gap: 10,
  },
  group: {
    gap: 4,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  optionTitle: {
    flex: 1,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
  },
  emptyWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 24,
    gap: 6,
  },
});
