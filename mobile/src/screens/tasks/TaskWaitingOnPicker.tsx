import type { OutpostApiClient } from '@outpost/api-client';
import { normalizeTag } from '@outpost/tasks-quick-add';
import {
  CheckSquare,
  Hash,
  Hourglass,
  Mail,
  MessageSquareText,
  Plus,
  Search,
  User,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  MOBILE_CAPABILITIES,
  hasCapability,
  type CapabilitySource,
} from '@/auth/capabilities';
import { useOptionalCoreRuntime } from '@/core';
import { openInAppLink } from '@/navigation';
import type { TaskWaitingOnInputPayload, TaskWaitingOnKind } from '@/queue';
import { useMeCapabilitiesQuery } from '@/settings/me-capabilities';
import {
  PersonAvatar,
  SingleLineSearchInput,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
} from '@/surfaces';
import { useSharedTagsQuery } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
} from '@/theme';

import {
  wouldCreateWaitingCycle,
  type TaskResource,
  type TaskWaitingOnResource,
} from './types';

export interface TaskWaitingContactCandidate {
  readonly id: string;
  readonly label: string;
  readonly email?: string | null;
  readonly photoUrl?: string | null;
}

export interface TaskWaitingEmailCandidate {
  readonly id: string;
  readonly subject: string;
  readonly subtitle?: string;
  readonly accountId?: string;
  readonly threadId?: string;
}

export interface TaskWaitingOnPickerProps {
  readonly task: TaskResource;
  readonly knownTasks?: readonly TaskResource[];
  readonly knownContacts?: readonly TaskWaitingContactCandidate[];
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly disabled?: boolean;
  readonly timezone?: string;
  /** Optional explicit server capabilities override (defaults to `/api/v1/me/capabilities` + session). */
  readonly capabilities?: CapabilitySource;
  readonly onAddWaitingOn: (
    item: TaskWaitingOnInputPayload,
    optimisticMeta?: Partial<TaskWaitingOnResource>,
  ) => void | Promise<string | null | void>;
  readonly onRemoveWaitingOn: (item: TaskWaitingOnResource) => void | Promise<void>;
  readonly onDismissDeletedBlocker?: (targetId: string) => void | Promise<void>;
  readonly onPressTaskBlocker?: (taskIdOrRef: string) => void;
  readonly onPressEmailBlocker?: (blocker: TaskWaitingOnResource) => void | Promise<void>;
  /** Optional controlled open state for launching the Waiting On picker sheet directly (e.g. from BulkActionBar). */
  readonly pickerOpen?: boolean;
  readonly onPickerOpenChange?: (open: boolean) => void;
  /** When `false`, renders only the picker `SwipeDismissSheet` without the inline section card. Defaults to `true`. */
  readonly renderInlineSection?: boolean;
  readonly testID?: string;
}

type WaitingTab = 'all' | TaskWaitingOnKind;

const WAITING_TABS: readonly { readonly id: WaitingTab; readonly label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'task', label: 'Task' },
  { id: 'contact', label: 'Contact' },
  { id: 'email', label: 'Email' },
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
  capabilities: explicitCapabilities,
  onAddWaitingOn,
  onRemoveWaitingOn,
  onDismissDeletedBlocker,
  onPressTaskBlocker,
  onPressEmailBlocker,
  pickerOpen: controlledPickerOpen,
  onPickerOpenChange,
  renderInlineSection = true,
  testID = 'task-waiting-on-section',
}: TaskWaitingOnPickerProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;

  const [internalPickerOpen, setInternalPickerOpen] = useState(false);
  const pickerOpen = controlledPickerOpen ?? internalPickerOpen;
  const setPickerOpen = useCallback(
    (next: boolean) => {
      if (controlledPickerOpen === undefined) {
        setInternalPickerOpen(next);
      }
      onPickerOpenChange?.(next);
    },
    [controlledPickerOpen, onPickerOpenChange],
  );
  const [tab, setTab] = useState<WaitingTab>('all');
  const [query, setQuery] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [prevPickerOpen, setPrevPickerOpen] = useState(pickerOpen);
  if (prevPickerOpen !== pickerOpen) {
    setPrevPickerOpen(pickerOpen);
    if (pickerOpen) {
      setErrorMsg(null);
      setQuery('');
      setTab('all');
    }
  }
  const [remoteResult, setRemoteResult] = useState<{
    readonly key: string;
    readonly tasks: readonly TaskResource[];
    readonly contacts: readonly TaskWaitingContactCandidate[];
    readonly emails: readonly TaskWaitingEmailCandidate[];
  }>({ key: '', tasks: [], contacts: [], emails: [] });

  const sessionState = coreRuntime?.authSession.state;
  const sessionCapabilities =
    sessionState?.status === 'signed_in' ? sessionState.capabilities : undefined;
  const capabilitiesQuery = useMeCapabilitiesQuery({
    apiClient,
    enabled: explicitCapabilities === undefined && !isOffline && Boolean(apiClient),
  });
  const effectiveCapabilities =
    explicitCapabilities !== undefined
      ? explicitCapabilities
      : (capabilitiesQuery.data?.capabilities ?? sessionCapabilities);
  const mailFeatureEnabled = capabilitiesQuery.data?.features?.mail !== false;
  const emailWaitingSupported =
    mailFeatureEnabled &&
    hasCapability(effectiveCapabilities, MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL);

  const visibleTabs = useMemo(
    () =>
      emailWaitingSupported
        ? WAITING_TABS
        : WAITING_TABS.filter((item) => item.id !== 'email'),
    [emailWaitingSupported],
  );
  const activeTab: WaitingTab = tab === 'email' && !emailWaitingSupported ? 'all' : tab;

  const blockers = useMemo(() => task.waiting_on ?? [], [task.waiting_on]);
  const existingKeys = useMemo(
    () => new Set(blockers.map((b) => `${b.kind}:${b.target_id}`)),
    [blockers],
  );

  // Prefix-aware routing in "All" mode: @ -> contact, # -> tag
  const effectiveTab: WaitingTab = useMemo(() => {
    if (activeTab !== 'all') return activeTab;
    if (query.startsWith('@')) return 'contact';
    if (query.startsWith('#')) return 'tag';
    return 'all';
  }, [activeTab, query]);

  const strippedQuery = useMemo(() => {
    const trimmed = query.trim();
    if (effectiveTab === 'contact') return trimmed.replace(/^@+/, '').trim();
    if (effectiveTab === 'tag') return trimmed.replace(/^#+/, '').trim();
    return trimmed;
  }, [effectiveTab, query]);

  const remoteSearchKey =
    pickerOpen && !isOffline && apiClient && strippedQuery
      ? `${effectiveTab}:${emailWaitingSupported ? '1' : '0'}:${strippedQuery}`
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
  const remoteEmails = useMemo(
    () =>
      remoteSearchKey && remoteResult.key === remoteSearchKey
        ? remoteResult.emails
        : EMPTY_EMAILS,
    [remoteResult, remoteSearchKey],
  );

  const contactById = useMemo(() => {
    const map = new Map<string, TaskWaitingContactCandidate>();
    for (const c of knownContacts) {
      map.set(c.id, c);
    }
    for (const c of remoteContacts) {
      const prev = map.get(c.id);
      if (!prev) {
        map.set(c.id, c);
      } else if (!prev.photoUrl && c.photoUrl) {
        map.set(c.id, { ...prev, photoUrl: c.photoUrl });
      }
    }
    return map;
  }, [knownContacts, remoteContacts]);

  const sharedTagsQuery = useSharedTagsQuery({
    apiClient,
    enabled: pickerOpen && !isOffline && Boolean(apiClient),
  });

  // Live remote search when online & typing inside the picker (debounced + abortable)
  useEffect(() => {
    if (!remoteSearchKey || !apiClient) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        let nextTasks: TaskResource[] = [];
        let nextContacts: TaskWaitingContactCandidate[] = [];
        let nextEmails: TaskWaitingEmailCandidate[] = [];
        if (effectiveTab === 'all' || effectiveTab === 'task') {
          try {
            const res = await apiClient.GET('/api/v1/tasks/search', {
              signal: controller.signal,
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
              signal: controller.signal,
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
                photoUrl: item.photo_url ?? null,
              }));
            }
          } catch {
            // Keep local candidates
          }
        }
        if (emailWaitingSupported && (effectiveTab === 'all' || effectiveTab === 'email')) {
          try {
            const res = await apiClient.GET('/api/v1/mail/search', {
              signal: controller.signal,
              params: { query: { q: strippedQuery, limit: 10 } },
            });
            if (res.data?.items) {
              nextEmails = res.data.items.map((item) => ({
                id: item.id,
                subject: item.subject_highlight?.text || item.subject || '(No subject)',
                subtitle: item.from?.name || item.from?.address || item.folder_name,
                accountId: item.account_id,
                threadId: item.thread_id,
              }));
            }
          } catch {
            // Keep empty email fallback
          }
        }
        if (!cancelled) {
          setRemoteResult({
            key: remoteSearchKey,
            tasks: nextTasks,
            contacts: nextContacts,
            emails: nextEmails,
          });
        }
      })();
    }, 150);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [apiClient, effectiveTab, emailWaitingSupported, remoteSearchKey, strippedQuery, timezone]);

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
      } else if (rc.photoUrl) {
        const idx = all.findIndex((c) => c.id === rc.id);
        if (idx >= 0 && !all[idx]?.photoUrl) {
          all[idx] = { ...all[idx]!, photoUrl: rc.photoUrl };
        }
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

  const emailCandidates = useMemo(() => {
    if (!emailWaitingSupported || (effectiveTab !== 'all' && effectiveTab !== 'email')) {
      return EMPTY_EMAILS;
    }
    return remoteEmails
      .filter((item) => !existingKeys.has(`email:${item.id}`))
      .slice(0, 10);
  }, [effectiveTab, emailWaitingSupported, existingKeys, remoteEmails]);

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
    [allFlatTasks, onAddWaitingOn, setPickerOpen, task],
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
    [onAddWaitingOn, setPickerOpen],
  );

  const handleSelectEmailBlocker = useCallback(
    async (email: TaskWaitingEmailCandidate) => {
      setErrorMsg(null);
      const err = await onAddWaitingOn(
        { kind: 'email', target_id: email.id },
        {
          label: email.subject,
          status: 'live',
          ...(email.accountId ? { account_id: email.accountId } : {}),
          ...(email.threadId ? { thread_id: email.threadId } : {}),
        },
      );
      if (typeof err === 'string' && err) {
        setErrorMsg(err);
        return;
      }
      setQuery('');
      setPickerOpen(false);
    },
    [onAddWaitingOn, setPickerOpen],
  );

  const handlePressEmailBlocker = useCallback(
    (blocker: TaskWaitingOnResource, safeLabel: string) => {
      if (blocker.status === 'deleted') {
        return;
      }
      if (onPressEmailBlocker) {
        void onPressEmailBlocker(blocker);
        return;
      }
      openInAppLink(`outpost-item://email/${encodeURIComponent(blocker.target_id)}`, {
        label: safeLabel,
      });
    },
    [onPressEmailBlocker],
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
    [onAddWaitingOn, setPickerOpen],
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
    [onAddWaitingOn, setPickerOpen],
  );

  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;

  const blockersListView =
    blockers.length > 0 ? (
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
              ) : blocker.kind === 'email' ? (
                <Mail
                  size={13}
                  color={isDeleted ? colors.textMuted : colors.accentText}
                  strokeWidth={2}
                />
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
              ) : blocker.kind === 'email' && !isDeleted ? (
                <Pressable
                  testID={`task-waiting-open-email-${blocker.target_id}`}
                  onPress={() => handlePressEmailBlocker(blocker, safeLabel)}
                  accessibilityRole="link"
                  accessibilityLabel={`Open email ${safeLabel}`}
                  style={styles.chipTextPress}
                >
                  <Text
                    numberOfLines={1}
                    style={[typography.caption, { color: colors.accentText }]}
                  >
                    {safeLabel}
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
    ) : null;

  const pickerSheet = (
    <SwipeDismissSheet
      visible={pickerOpen}
      onDismiss={() => setPickerOpen(false)}
      backdropAccessibilityLabel="Close Waiting On picker"
      testID="task-waiting-picker"
      sheetTestID="task-waiting-picker-modal"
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

      {!renderInlineSection && blockersListView ? (
        <View style={{ paddingHorizontal: 16, paddingTop: 10 }}>
          {blockersListView}
        </View>
      ) : null}

        {/* Kind tabs */}
        <View style={styles.tabsRow}>
          {visibleTabs.map((t) => {
            const active = activeTab === t.id;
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

        {/* Centered single-line search input */}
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
          <SingleLineSearchInput
            testID="task-waiting-search-input"
            value={query}
            onChangeText={(next) => {
              setQuery(next);
              if (errorMsg) setErrorMsg(null);
            }}
            placeholder={
              emailWaitingSupported
                ? 'Search task, @contact, email, #tag, or text…'
                : 'Search task, @contact, #tag, or type text…'
            }
            placeholderTextColor={colors.textMuted}
            accessibilityLabel="Search Waiting On blocker"
            returnKeyType="search"
            autoFocus
            style={[typography.body, { color: colors.textPrimary }]}
          />
          {query.length > 0 ? (
            <Pressable
              testID="task-waiting-search-clear"
              onPress={() => setQuery('')}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
            >
              <X size={14} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          ) : null}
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

        <SwipeDismissSheetScrollView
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

                {emailCandidates.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      EMAILS
                    </Text>
                    {emailCandidates.map((email) => (
                      <Pressable
                        key={email.id}
                        testID={`task-waiting-option-email-${email.id}`}
                        onPress={() => void handleSelectEmailBlocker(email)}
                        accessibilityRole="button"
                        accessibilityLabel={`Wait on email ${email.subject}`}
                        style={({ pressed }) => [
                          styles.optionRow,
                          {
                            borderRadius: controlRadius,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                          },
                        ]}
                      >
                        <Mail size={15} color={colors.accentText} strokeWidth={2} />
                        <View style={styles.optionCopy}>
                          <Text
                            numberOfLines={1}
                            style={[typography.body, { color: colors.textPrimary }]}
                          >
                            {email.subject}
                          </Text>
                          {email.subtitle ? (
                            <Text
                              numberOfLines={1}
                              style={[typography.micro, { color: colors.textMuted }]}
                            >
                              {email.subtitle}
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
                emailCandidates.length === 0 &&
                tagCandidates.length === 0 &&
                !plainTextCandidate ? (
                  <View style={styles.emptyWrap}>
                    <User size={18} color={colors.textMuted} strokeWidth={1.8} />
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      {effectiveTab === 'email' && !strippedQuery
                        ? 'Type to search emails'
                        : emailWaitingSupported
                          ? 'Type to search tasks, @contacts, emails, #tags, or add a note'
                          : 'Type to search tasks, @contacts, #tags, or add a note'}
                    </Text>
                  </View>
                ) : null}
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>
  );

  if (!renderInlineSection) {
    return pickerSheet;
  }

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

      {blockersListView ?? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          Not waiting on anything
        </Text>
      )}

      {pickerSheet}
    </View>
  );
}

const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_CONTACTS: readonly TaskWaitingContactCandidate[] = [];
const EMPTY_EMAILS: readonly TaskWaitingEmailCandidate[] = [];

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
