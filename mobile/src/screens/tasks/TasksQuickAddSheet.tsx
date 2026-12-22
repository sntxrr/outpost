import type { OutpostApiClient } from '@outpost/api-client';
import {
  applyHashSuggestion,
  applyMentionSuggestion,
  findActiveHashTrigger,
  findActiveMentionTrigger,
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
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import type {
  PendingChangesEngine,
  TaskFollowInputPayload,
  TaskLinkInputPayload,
  TaskLinkKind,
  TaskRecurrenceInputPayload,
  TaskReminderInputPayload,
  TaskWaitingOnInputPayload,
} from '@/queue';
import type { DurableWave2StagingStore } from '@/storage';
import {
  PersonAvatar,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  confirmDiscardChanges,
  useSwipeDismissSheet,
} from '@/surfaces';
import { useSharedTagsQuery } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
} from '@/theme';

import {
  cleanPrefilledWaitingTitle,
  escapeRegExp,
  matchSingleTokenContact,
  sanitizeWaitingOnForApi,
} from './cross-app-helpers';
import {
  executeTaskCreate,
  type TaskMutationOutcome,
} from './tasks-queries';
import {
  formatTaskDueLabel,
  formatTaskShortDate,
  type TaskColumnResource,
  type TaskPriority,
  type TaskResource,
} from './types';

export { cleanPrefilledWaitingTitle };

export interface TasksQuickAddKnownLink {
  readonly kind: TaskLinkKind;
  readonly targetId: string;
  readonly label: string;
  readonly ref?: string;
}

export interface TasksQuickAddExpandDraft {
  readonly rawInput: string;
  readonly title: string;
  readonly description?: string;
  readonly stageId?: string;
  readonly priority?: TaskPriority;
  readonly tags: readonly string[];
  readonly dueDate?: string;
  readonly dueTime?: string;
  readonly startDate?: string;
  readonly recurrence?: TaskRecurrenceInputPayload;
  readonly reminder?: TaskReminderInputPayload;
  readonly contacts: readonly string[];
  readonly links: readonly string[];
  readonly resolvedLinks: readonly TaskLinkInputPayload[];
  readonly waitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly follow?: TaskFollowInputPayload;
  readonly chips: readonly QuickAddParsedChip[];
}

export function buildQuickAddRawInputFromDraft(draft: TasksQuickAddExpandDraft): string {
  const parts: string[] = [];
  const trimmedTitle = draft.title.trim();
  if (trimmedTitle) {
    parts.push(trimmedTitle);
  }
  for (const tag of draft.tags) {
    const clean = normalizeTag(tag);
    if (clean) {
      parts.push(`#${clean}`);
    }
  }
  return parts.join(' ');
}

export interface QuickAddContactCandidate extends QuickAddKnownContact {
  readonly email?: string | null;
  readonly photoUrl?: string | null;
}

export const FOLLOW_QUICK_ADD_LEAD_OPTIONS: readonly {
  readonly days: number | null;
  readonly key: string;
  readonly label: string;
  readonly chipLabel: string;
}[] = [
  { days: null, key: 'now', label: 'Show now', chipLabel: 'Shows now' },
  { days: 1, key: '1', label: '1 day before', chipLabel: 'Shows 1 day before' },
  { days: 3, key: '3', label: '3 days before', chipLabel: 'Shows 3 days before' },
  { days: 7, key: '7', label: '1 week before', chipLabel: 'Shows 1 week before' },
  { days: 14, key: '14', label: '2 weeks before', chipLabel: 'Shows 2 weeks before' },
];

function prefilledWaitingMentionRanges(
  rawValue: string,
  waitingContacts: readonly TaskWaitingOnInputPayload[],
): readonly { readonly start: number; readonly end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  for (const item of waitingContacts) {
    if (item.kind !== 'contact') continue;
    const label = item.label?.trim();
    if (!label) continue;
    const re = new RegExp(`(^|\\s)(@${escapeRegExp(label)})(?=$|\\s|[,.;:!?])`, 'gi');
    for (const m of rawValue.matchAll(re)) {
      const start = (m.index ?? 0) + m[1]!.length;
      const end = start + m[2]!.length;
      ranges.push({ start, end });
    }
  }
  return ranges;
}

export function formatShowsChipLabel(days: number | null | undefined): string {
  if (days === null || days === undefined) {
    return 'Shows now';
  }
  const preset = FOLLOW_QUICK_ADD_LEAD_OPTIONS.find((opt) => opt.days === days);
  if (preset) return preset.chipLabel;
  if (days <= 0) return 'Shows on the day';
  if (days === 1) return 'Shows 1 day before';
  return `Shows ${days} days before`;
}

/**
 * Formats a clear visibility toast when a newly created Task lands in `Upcoming`
 * due to a future `start_date` (e.g. `"Added to Upcoming · Shows 1 day before"`).
 * Returns `null` when the Task appears on the Board immediately.
 */
export function formatTaskCreatedUpcomingToast(
  task: Pick<TaskResource, 'start_date' | 'follow'> | null | undefined,
  today: string,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): string | null {
  if (!task?.start_date || !today || task.start_date <= today) {
    return null;
  }
  const followDays = task.follow?.show_days_before;
  if (typeof followDays === 'number' && followDays > 0) {
    return `Added to Upcoming · ${formatShowsChipLabel(followDays)}`;
  }
  return `Added to Upcoming · Shows ${formatTaskShortDate(task.start_date, today, dateTimePrefs)}`;
}

export interface TasksQuickAddSheetProps {
  readonly visible: boolean;
  readonly stages: readonly TaskColumnResource[];
  readonly initialStageId?: string;
  readonly initialText?: string;
  /** Optional pre-attached due date (`YYYY-MM-DD`, e.g. from Calendar event or Birthday). */
  readonly initialDueDate?: string;
  /** Optional pre-attached due time (`HH:MM`, e.g. from timed Calendar event). */
  readonly initialDueTime?: string;
  /** Optional pre-attached one-way schedule following (Calendar event or Birthday). */
  readonly initialFollow?: TaskFollowInputPayload;
  /** Optional human-readable badge label for pre-attached source item. */
  readonly initialAttachmentLabel?: string;
  readonly today: string;
  readonly timezone: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  /** Existing Contacts for live `@contact` resolution & autocomplete (with photos). */
  readonly knownContacts?: readonly QuickAddContactCandidate[];
  /** Loaded Tasks for `#tag` autocomplete suggestions. */
  readonly knownTasks?: readonly TaskResource[];
  /** Deprecated on mobile (kept optional for type compatibility; `[[` shorthand is disabled on mobile Quick Add). */
  readonly knownLinks?: readonly TasksQuickAddKnownLink[];
  /** Optional pre-attached links (e.g. from #1126 Add to Tasks). */
  readonly initialLinks?: readonly TaskLinkInputPayload[];
  /** Optional explicit pre-attached Waiting On items (e.g. #1126 Contact "Waiting on @Name"). */
  readonly initialWaitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  /** When `true`, renders content directly inside a parent `SwipeDismissSheet` host. */
  readonly embeddedInSheet?: boolean;
  /** Optional seed passed back when collapsing from Full View -> Quick Add. */
  readonly draftSeed?: TasksQuickAddExpandDraft | null;
  /** Optional Full-View-only draft fields preserved across collapse/expand and submit. */
  readonly extraDraftFields?: Partial<
    Pick<
      TasksQuickAddExpandDraft,
      'description' | 'priority' | 'startDate' | 'recurrence' | 'reminder'
    >
  > | null;
  /** Notifies an enclosing multi-detent sheet host whenever the live draft or dirty state changes. */
  readonly onDraftChange?: (draft: TasksQuickAddExpandDraft, dirty: boolean) => void;
  /** Notifies an enclosing sheet host while submission is in flight. */
  readonly onSubmittingChange?: (submitting: boolean) => void;
  readonly onCreated?: (outcome: TaskMutationOutcome<TaskResource>) => void;
  /** Expand button hook wired to the full Task sheet in #1124 / #1213. */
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
  const slug = (chip.targetId ?? chip.linkTarget ?? String(index))
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  return `link-${slug}`;
}

function dedupeTaskLinks(
  items: readonly TaskLinkInputPayload[],
): TaskLinkInputPayload[] {
  const seen = new Set<string>();
  const out: TaskLinkInputPayload[] = [];
  for (const item of items) {
    const key = `${item.kind}:${item.target_id}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function buildParserExtensions(
  contacts: readonly QuickAddKnownContact[],
): QuickAddParserExtension {
  return {
    knownContacts: contacts,
    parseContact: (rawToken: string) => matchSingleTokenContact(rawToken, contacts),
  };
}

function collectResolvedLinksFromChips(
  chips: readonly QuickAddParsedChip[],
  initialLinks: readonly TaskLinkInputPayload[],
): TaskLinkInputPayload[] {
  const links: TaskLinkInputPayload[] = [...initialLinks];
  for (const chip of chips) {
    if (chip.kind === 'contact' && chip.contactId) {
      links.push({ kind: 'contact', target_id: chip.contactId });
    } else if (chip.kind === 'link' && chip.linkKind && chip.targetId) {
      links.push({ kind: chip.linkKind, target_id: chip.targetId });
    }
  }
  return dedupeTaskLinks(links);
}

/**
 * Shared-parser Quick-Add sheet (#1123 / #1149):
 * - Powered by `@outpost/tasks-quick-add` (`parseQuickAddInput`, `removeQuickAddChip`, `normalizeTag`).
 * - Live `@` Contact autocomplete popup (with real photos via `GET /api/v1/contacts/search`)
 *   and `#` Tag autocomplete popup; matched `@contact` renders as a live chip and saves in `links`
 *   (`kind: 'contact'`); unmatched `@word` stays plain text in the title.
 * - Mobile Quick Add omits `[[...]]` double-bracket shorthand (reserved for desktop/editor).
 * - Supports pre-selected `Stage` (using `"Stage"` wording everywhere) and event-follow lead options
 *   (`"Show now"` alongside 1/3/7/14 days before).
 * - Submits online (`POST /api/v1/tasks` with `Idempotency-Key`) or offline (`enqueueTaskCreate`).
 * - Exposes expand button (`onExpandToFullSheet(draft)`) for the full `Task` sheet.
 * - Presented inside `SwipeDismissSheet` (swipe-down dismiss + keyboard avoidance).
 */
export const TasksQuickAddSheet = memo(function TasksQuickAddSheet({
  visible,
  stages,
  initialStageId,
  initialText = '',
  initialDueDate,
  initialDueTime,
  initialFollow,
  initialAttachmentLabel,
  today,
  timezone,
  dateTimePrefs,
  knownContacts = EMPTY_CONTACTS,
  knownTasks = EMPTY_TASKS,
  initialLinks = EMPTY_LINK_INPUTS,
  initialWaitingOn,
  apiClient = null,
  queueEngine = null,
  stagingStore = null,
  isOffline = false,
  embeddedInSheet = false,
  draftSeed = null,
  extraDraftFields = null,
  onDraftChange,
  onSubmittingChange,
  onCreated,
  onExpandToFullSheet,
  onClose,
  testID = 'tasks-quick-add-sheet',
}: TasksQuickAddSheetProps) {
  const queryClient = useQueryClient();
  const swipeSheet = useSwipeDismissSheet();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;

  const defaultStageId = useMemo(() => {
    if (initialStageId && stages.some((s) => s.id === initialStageId)) {
      return initialStageId;
    }
    return stages.find((s) => s.role === 'inbox')?.id ?? stages[0]?.id;
  }, [initialStageId, stages]);

  const seededRawInput = useMemo(() => {
    if (!draftSeed) return initialText;
    return buildQuickAddRawInputFromDraft(draftSeed);
  }, [draftSeed, initialText]);

  const seededStageId = useMemo(() => {
    if (draftSeed?.stageId && stages.some((s) => s.id === draftSeed.stageId)) {
      return draftSeed.stageId;
    }
    return defaultStageId;
  }, [defaultStageId, draftSeed?.stageId, stages]);

  const seededDue = useMemo(() => {
    if (draftSeed) {
      return draftSeed.dueDate
        ? { dueDate: draftSeed.dueDate, dueTime: draftSeed.dueTime }
        : null;
    }
    return initialDueDate ? { dueDate: initialDueDate, dueTime: initialDueTime } : null;
  }, [draftSeed, initialDueDate, initialDueTime]);

  const seededFollow = useMemo(
    () => (draftSeed ? (draftSeed.follow ?? null) : (initialFollow ?? null)),
    [draftSeed, initialFollow],
  );

  const seededLinks = useMemo(
    () =>
      draftSeed && draftSeed.resolvedLinks.length > 0
        ? dedupeTaskLinks([...initialLinks, ...draftSeed.resolvedLinks])
        : initialLinks,
    [draftSeed, initialLinks],
  );

  const [inputText, setInputText] = useState(seededRawInput);
  const [caret, setCaret] = useState(seededRawInput.length);
  const [pickedContacts, setPickedContacts] = useState<readonly QuickAddContactCandidate[]>([]);
  const [remoteContactState, setRemoteContactState] = useState<{
    readonly query: string;
    readonly items: readonly QuickAddContactCandidate[];
  }>({ query: '', items: [] });
  const [selectedStageId, setSelectedStageId] = useState<string | undefined>(seededStageId);
  const [prefilledDue, setPrefilledDue] = useState<{
    readonly dueDate: string;
    readonly dueTime?: string;
  } | null>(seededDue);
  const [activeFollow, setActiveFollow] = useState<TaskFollowInputPayload | null>(seededFollow);
  const [showsPickerOpen, setShowsPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setInputText(seededRawInput);
      setCaret(seededRawInput.length);
      setPickedContacts([]);
      setRemoteContactState({ query: '', items: [] });
      setSelectedStageId(seededStageId);
      setPrefilledDue(seededDue);
      setActiveFollow(seededFollow);
      setShowsPickerOpen(false);
      setErrorMessage(null);
      setSubmitting(false);
    }
  }, [seededDue, seededFollow, seededRawInput, seededStageId, visible]);

  useEffect(() => {
    onSubmittingChange?.(submitting);
  }, [onSubmittingChange, submitting]);

  const waitingOnList =
    draftSeed?.waitingOn && draftSeed.waitingOn.length > 0
      ? draftSeed.waitingOn
      : (initialWaitingOn ?? EMPTY_WAITING_ON);

  const allKnownContacts = useMemo<readonly QuickAddContactCandidate[]>(() => {
    if (pickedContacts.length === 0) {
      return knownContacts;
    }
    const merged = [...knownContacts];
    const seen = new Set(merged.map((c) => c.id));
    for (const picked of pickedContacts) {
      if (!seen.has(picked.id)) {
        seen.add(picked.id);
        merged.push(picked);
      }
    }
    return merged;
  }, [knownContacts, pickedContacts]);

  // Exclude prefilled Waiting On contact names from inline @contact stripping so
  // "Waiting on @Ada Lovelace" keeps the person's name cleanly in the title.
  const parserContacts = useMemo(() => {
    if (waitingOnList.length === 0) {
      return allKnownContacts;
    }
    const waitingIds = new Set(
      waitingOnList
        .filter((w) => w.kind === 'contact' && w.target_id)
        .map((w) => w.target_id!),
    );
    const waitingLabels = new Set(
      waitingOnList
        .filter((w) => w.kind === 'contact' && w.label)
        .map((w) => w.label!.trim().toLowerCase()),
    );
    return allKnownContacts.filter(
      (c) => !waitingIds.has(c.id) && !waitingLabels.has(c.label.trim().toLowerCase()),
    );
  }, [allKnownContacts, waitingOnList]);

  const parserExtensions = useMemo<QuickAddParserExtension>(
    () => buildParserExtensions(parserContacts),
    [parserContacts],
  );

  const parsed = useMemo(
    () =>
      parseQuickAddInput(inputText, {
        today,
        extensions: parserExtensions,
      }),
    [inputText, parserExtensions, today],
  );

  const activeMentionTrigger = useMemo(
    () => findActiveMentionTrigger(inputText, caret),
    [caret, inputText],
  );
  const activeHashTrigger = useMemo(
    () => (activeMentionTrigger ? null : findActiveHashTrigger(inputText, caret)),
    [activeMentionTrigger, caret, inputText],
  );

  const sharedTagsQuery = useSharedTagsQuery({
    apiClient,
    enabled: visible && !isOffline && Boolean(apiClient),
  });

  // Live @contact search reusing Waiting On's Contact search (including photo_url),
  // debounced with request cancellation so rapid typing doesn't spam the network.
  const mentionPrefix = activeMentionTrigger?.prefix.trim() ?? '';
  useEffect(() => {
    if (!visible || !activeMentionTrigger || isOffline || !apiClient || !mentionPrefix) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await apiClient.GET('/api/v1/contacts/search', {
            signal: controller.signal,
            params: { query: { q: mentionPrefix, limit: 8 } },
          });
          const items: QuickAddContactCandidate[] = (res.data?.items ?? []).map((item) => ({
            id: item.id,
            label:
              item.name_highlight?.text?.trim() ||
              item.emails?.[0] ||
              'Unnamed contact',
            email: item.emails?.[0] ?? null,
            photoUrl: item.photo_url ?? null,
          }));
          if (!cancelled) {
            setRemoteContactState({ query: mentionPrefix, items });
          }
        } catch {
          // Keep local knownContacts fallback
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
  }, [activeMentionTrigger, apiClient, isOffline, mentionPrefix, visible]);

  const mentionCandidates = useMemo<readonly QuickAddContactCandidate[]>(() => {
    if (!activeMentionTrigger) {
      return EMPTY_CONTACTS;
    }
    const q = mentionPrefix.toLowerCase();
    const merged: QuickAddContactCandidate[] = [...allKnownContacts];
    const seen = new Set(merged.map((c) => c.id));
    if (remoteContactState.query === mentionPrefix) {
      for (const rc of remoteContactState.items) {
        if (!seen.has(rc.id)) {
          seen.add(rc.id);
          merged.push(rc);
        }
      }
    }
    return merged
      .filter((c) => {
        if (!q) return true;
        return (
          c.label.toLowerCase().includes(q) ||
          (c.email?.toLowerCase().includes(q) ?? false)
        );
      })
      .slice(0, 6);
  }, [activeMentionTrigger, allKnownContacts, mentionPrefix, remoteContactState]);

  const hashCandidates = useMemo<readonly string[]>(() => {
    if (!activeHashTrigger) {
      return EMPTY_STRINGS;
    }
    const q = activeHashTrigger.prefix.trim().toLowerCase();
    const out: string[] = [];
    const seen = new Set<string>();
    const pushTag = (raw: string) => {
      const norm = normalizeTag(raw);
      if (!norm || seen.has(norm)) return;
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
      if (normalizedQuery && !seen.has(normalizedQuery)) {
        out.unshift(normalizedQuery);
      }
    }
    return out.slice(0, 8);
  }, [activeHashTrigger, knownTasks, sharedTagsQuery.data]);

  const handlePickMention = useCallback(
    (contact: QuickAddContactCandidate) => {
      if (!activeMentionTrigger) return;
      setPickedContacts((prev) =>
        prev.some((c) => c.id === contact.id) ? prev : [...prev, contact],
      );
      const next = applyMentionSuggestion(inputText, activeMentionTrigger, contact.label);
      setInputText(next.value);
      setCaret(next.caret);
      setErrorMessage(null);
    },
    [activeMentionTrigger, inputText],
  );

  const handlePickHashTag = useCallback(
    (tagPath: string) => {
      if (!activeHashTrigger) return;
      const next = applyHashSuggestion(inputText, activeHashTrigger, tagPath);
      setInputText(next.value);
      setCaret(next.caret);
      setErrorMessage(null);
    },
    [activeHashTrigger, inputText],
  );

  const isTokenOnly = parsed.tokenOnly;
  const canSubmit = !submitting && !isTokenOnly && parsed.title.trim().length > 0;

  const handleRemoveChip = useCallback((chip: QuickAddParsedChip) => {
    setInputText((prev) => removeQuickAddChip(prev, chip));
    setErrorMessage(null);
  }, []);

  const effectiveDueDate = parsed.dueDate ?? prefilledDue?.dueDate;
  const effectiveDueTime = parsed.dueDate ? parsed.dueTime : prefilledDue?.dueTime;
  const effectiveFollow = parsed.dueDate ? null : activeFollow;

  const currentDraft = useMemo<TasksQuickAddExpandDraft>(() => {
    const normalizedTags = parsed.tags
      .map((t) => normalizeTag(t))
      .filter((t): t is string => Boolean(t));
    const cleanedTitle = cleanPrefilledWaitingTitle(parsed.title, waitingOnList);
    return {
      rawInput: inputText,
      title: cleanedTitle,
      ...(extraDraftFields?.description !== undefined
        ? { description: extraDraftFields.description }
        : {}),
      stageId: selectedStageId,
      ...(extraDraftFields?.priority !== undefined
        ? { priority: extraDraftFields.priority }
        : {}),
      tags: normalizedTags,
      dueDate: effectiveDueDate,
      dueTime: effectiveDueTime,
      ...(extraDraftFields?.startDate !== undefined
        ? { startDate: extraDraftFields.startDate }
        : {}),
      ...(extraDraftFields?.recurrence !== undefined
        ? { recurrence: extraDraftFields.recurrence }
        : {}),
      ...(extraDraftFields?.reminder !== undefined
        ? { reminder: extraDraftFields.reminder }
        : {}),
      contacts: parsed.contacts,
      links: parsed.links,
      resolvedLinks: collectResolvedLinksFromChips(parsed.chips, seededLinks),
      waitingOn: sanitizeWaitingOnForApi(waitingOnList),
      follow: effectiveFollow ?? undefined,
      chips: parsed.chips,
    };
  }, [
    effectiveDueDate,
    effectiveDueTime,
    effectiveFollow,
    extraDraftFields?.description,
    extraDraftFields?.priority,
    extraDraftFields?.recurrence,
    extraDraftFields?.reminder,
    extraDraftFields?.startDate,
    inputText,
    parsed,
    seededLinks,
    selectedStageId,
    waitingOnList,
  ]);

  const hasExtraDraftFields = Boolean(
    extraDraftFields?.description?.trim() ||
      (extraDraftFields?.priority && extraDraftFields.priority !== 'none') ||
      extraDraftFields?.startDate ||
      extraDraftFields?.recurrence ||
      extraDraftFields?.reminder,
  );
  const hasSeededOnlyLinks =
    Boolean(draftSeed?.resolvedLinks.length) &&
    seededLinks.length > initialLinks.length;
  const isDirty =
    inputText !== initialText ||
    selectedStageId !== defaultStageId ||
    (prefilledDue?.dueDate ?? undefined) !== initialDueDate ||
    (prefilledDue?.dueTime ?? undefined) !== initialDueTime ||
    (activeFollow?.show_days_before ?? null) !== (initialFollow?.show_days_before ?? null) ||
    Boolean(activeFollow) !== Boolean(initialFollow) ||
    hasSeededOnlyLinks ||
    hasExtraDraftFields;

  const lastReportedRef = useRef<{
    readonly draft: TasksQuickAddExpandDraft;
    readonly isDirty: boolean;
  } | null>(null);
  useEffect(() => {
    if (!visible || !onDraftChange) {
      lastReportedRef.current = null;
      return;
    }
    const prev = lastReportedRef.current;
    if (prev && isSameQuickAddDraftReport(prev.draft, prev.isDirty, currentDraft, isDirty)) {
      return;
    }
    lastReportedRef.current = { draft: currentDraft, isDirty };
    onDraftChange(currentDraft, isDirty);
  }, [currentDraft, isDirty, onDraftChange, visible]);

  const handleExpand = useCallback(() => {
    if (!onExpandToFullSheet) {
      return;
    }
    onExpandToFullSheet(currentDraft);
  }, [currentDraft, onExpandToFullSheet]);

  const handleSubmit = useCallback(async () => {
    if (submitting) {
      return;
    }
    if (isTokenOnly) {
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
      // Best-effort online resolution of unpicked @mention tokens.
      const extraContacts: QuickAddKnownContact[] = [...parserContacts];
      const waitingRanges = prefilledWaitingMentionRanges(inputText, waitingOnList);

      if (!isOffline && apiClient) {
        const chipRanges = [
          ...parsed.chips.map((c) => ({ start: c.start, end: c.end })),
          ...waitingRanges,
        ];
        const overlaps = (start: number, end: number) =>
          chipRanges.some((r) => start < r.end && end > r.start);

        const unresolvedMentions: string[] = [];
        for (const m of inputText.matchAll(/(^|\s)(@[\p{L}\p{M}\p{N}._+-]+)/gu)) {
          const start = (m.index ?? 0) + m[1]!.length;
          const rawTok = m[2]!;
          const end = start + rawTok.length;
          if (overlaps(start, end)) continue;
          const q = rawTok.slice(1).trim();
          if (q) {
            unresolvedMentions.push(q);
          }
        }

        await Promise.all(
          unresolvedMentions.map(async (q) => {
            try {
              const res = await apiClient.GET('/api/v1/contacts/search', {
                params: { query: { q, limit: 5 } },
              });
              const items = res.data?.items ?? [];
              const lower = q.toLowerCase();
              const exactFull = items.find((c) => {
                const name = (c.name_highlight?.text ?? '').trim().toLowerCase();
                return (
                  name === lower ||
                  (c.emails ?? []).some((e) => e.trim().toLowerCase() === lower)
                );
              });
              const firstMatches = items.filter((c) => {
                const first = (c.name_highlight?.text ?? '')
                  .trim()
                  .split(/\s+/)[0]
                  ?.toLowerCase();
                return first === lower;
              });
              const chosen =
                exactFull ?? (firstMatches.length === 1 ? firstMatches[0] : undefined);
              if (chosen && !extraContacts.some((c) => c.id === chosen.id && c.label.toLowerCase() === lower)) {
                extraContacts.push({ id: chosen.id, label: q });
              }
            } catch {
              // Unknown @text stays plain text in the title.
            }
          }),
        );
      }

      const finalParsed = parseQuickAddInput(inputText, {
        today,
        extensions: buildParserExtensions(extraContacts),
      });

      const cleanedTitle = cleanPrefilledWaitingTitle(finalParsed.title, waitingOnList);
      if (finalParsed.tokenOnly || !cleanedTitle) {
        setErrorMessage('Add a task title alongside your tags, people, or due date.');
        return;
      }

      const normalizedTags = finalParsed.tags
        .map((t) => normalizeTag(t))
        .filter((t): t is string => Boolean(t));

      const resolvedLinks = collectResolvedLinksFromChips(finalParsed.chips, seededLinks);
      const submitDueDate = finalParsed.dueDate ?? prefilledDue?.dueDate;
      const submitDueTime = finalParsed.dueDate ? finalParsed.dueTime : prefilledDue?.dueTime;
      const submitFollow = finalParsed.dueDate ? undefined : (activeFollow ?? undefined);
      const sanitizedWaitingOn = sanitizeWaitingOnForApi(waitingOnList);

      const outcome = await executeTaskCreate({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        title: cleanedTitle,
        description: extraDraftFields?.description,
        columnId: selectedStageId,
        priority: extraDraftFields?.priority,
        dueDate: submitDueDate,
        dueTime: submitDueTime,
        startDate: extraDraftFields?.startDate,
        recurrence: extraDraftFields?.recurrence,
        reminder: extraDraftFields?.reminder,
        follow: submitFollow,
        tags: normalizedTags,
        links: resolvedLinks.length > 0 ? resolvedLinks : undefined,
        waitingOn: sanitizedWaitingOn,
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
    activeFollow,
    apiClient,
    extraDraftFields?.description,
    extraDraftFields?.priority,
    extraDraftFields?.recurrence,
    extraDraftFields?.reminder,
    extraDraftFields?.startDate,
    inputText,
    isOffline,
    isTokenOnly,
    onClose,
    onCreated,
    parsed,
    parserContacts,
    prefilledDue,
    queryClient,
    queueEngine,
    seededLinks,
    selectedStageId,
    stagingStore,
    submitting,
    timezone,
    today,
    waitingOnList,
  ]);

  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;

  const handleCloseButton = useCallback(() => {
    if (embeddedInSheet && swipeSheet) {
      swipeSheet.dismiss();
      return;
    }
    onClose();
  }, [embeddedInSheet, onClose, swipeSheet]);

  const sheetContent = (
    <>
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
          onPress={handleCloseButton}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Close quick add"
          style={styles.closeBtn}
        >
          <X size={18} color={colors.textMuted} strokeWidth={2} />
        </Pressable>
      </View>

      {/* One-line shorthand input */}
      <SwipeDismissSheetScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.body}
      >
        <TextInput
          testID="tasks-quick-add-input"
          value={inputText}
          onChangeText={(next) => {
            const delta = next.length - inputText.length;
            const nextCaret =
              caret >= inputText.length
                ? next.length
                : Math.max(0, Math.min(next.length, caret + delta));
            setInputText(next);
            setCaret(nextCaret);
            if (errorMessage) {
              setErrorMessage(null);
            }
          }}
          onSelectionChange={(event) => {
            setCaret(event.nativeEvent.selection.end);
          }}
          onSubmitEditing={() => void handleSubmit()}
          placeholder="Task title  #tag  @contact  tomorrow 5pm"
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
              backgroundColor: colors.bgElevated,
              borderColor: isTokenOnly
                ? colors.statusErr
                : colors.borderHairline,
              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
            },
          ]}
        />

        {/* Live @ Contact autocomplete popup (with photos) */}
        {activeMentionTrigger && mentionCandidates.length > 0 ? (
          <View
            testID="tasks-quick-add-mention-popup"
            style={[
              styles.autocompletePopup,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
              },
            ]}
          >
            {mentionCandidates.map((contact) => (
              <Pressable
                key={contact.id}
                testID={`tasks-quick-add-mention-option-${contact.id}`}
                onPress={() => handlePickMention(contact)}
                accessibilityRole="button"
                accessibilityLabel={`Mention ${contact.label}`}
                style={({ pressed }) => [
                  styles.autocompleteRow,
                  { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                ]}
              >
                <PersonAvatar
                  testID={`tasks-quick-add-mention-avatar-${contact.id}`}
                  name={contact.label}
                  email={contact.email ?? null}
                  photoUrl={contact.photoUrl ?? null}
                  size={24}
                />
                <View style={styles.autocompleteCopy}>
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, { color: colors.textPrimary }]}
                  >
                    {contact.label}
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

        {/* Live # Tag autocomplete popup */}
        {activeHashTrigger && hashCandidates.length > 0 ? (
          <View
            testID="tasks-quick-add-tag-popup"
            style={[
              styles.autocompletePopup,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
              },
            ]}
          >
            {hashCandidates.map((tagPath) => (
              <Pressable
                key={tagPath}
                testID={`tasks-quick-add-tag-option-${tagPath}`}
                onPress={() => handlePickHashTag(tagPath)}
                accessibilityRole="button"
                accessibilityLabel={`Add tag ${tagPath}`}
                style={({ pressed }) => [
                  styles.autocompleteRow,
                  { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                ]}
              >
                <Hash size={14} color={colors.accentText} strokeWidth={2} />
                <Text
                  numberOfLines={1}
                  style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}
                >
                  {`#${tagPath}`}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

              {/* Live removable token chips + pre-attached source / Shows follow chips */}
              {parsed.chips.length > 0 ||
              effectiveFollow ||
              prefilledDue ||
              initialAttachmentLabel ? (
                <View testID="tasks-quick-add-chips" style={styles.chipsWrap}>
                  {initialAttachmentLabel ? (
                    <View
                      testID="tasks-quick-add-chip-attachment"
                      style={[
                        styles.chip,
                        {
                          borderRadius: chipRadius,
                          borderColor: colors.borderHairline,
                          backgroundColor: colors.bgSubtle,
                        },
                      ]}
                    >
                      <Link2 size={11} color={colors.accentText} strokeWidth={2} />
                      <Text
                        numberOfLines={1}
                        style={[typography.caption, { color: colors.textSecondary }]}
                      >
                        {initialAttachmentLabel}
                      </Text>
                    </View>
                  ) : null}

                  {!parsed.dueDate && prefilledDue ? (
                    <View
                      testID="tasks-quick-add-chip-prefilled-due"
                      style={[
                        styles.chip,
                        {
                          borderRadius: chipRadius,
                          borderColor: colors.selectionBorder,
                          backgroundColor: colors.selectionBg,
                        },
                      ]}
                    >
                      <Calendar size={11} color={colors.accentText} strokeWidth={2} />
                      <Text
                        numberOfLines={1}
                        style={[typography.caption, { color: colors.accentText }]}
                      >
                        {formatTaskDueLabel(
                          prefilledDue.dueDate,
                          prefilledDue.dueTime,
                          today,
                          dateTimePrefs,
                        ) ?? prefilledDue.dueDate}
                      </Text>
                      <Pressable
                        testID="tasks-quick-add-chip-remove-prefilled-due"
                        onPress={() => {
                          setPrefilledDue(null);
                          setActiveFollow(null);
                          setShowsPickerOpen(false);
                        }}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel="Remove due date"
                      >
                        <X size={12} color={colors.textMuted} strokeWidth={2.2} />
                      </Pressable>
                    </View>
                  ) : null}

                  {effectiveFollow ? (
                    <View
                      style={[
                        styles.chip,
                        {
                          borderRadius: chipRadius,
                          borderColor: colors.selectionBorder,
                          backgroundColor: colors.selectionBg,
                        },
                      ]}
                    >
                      <Pressable
                        testID="tasks-quick-add-chip-shows"
                        onPress={() => setShowsPickerOpen((prev) => !prev)}
                        accessibilityRole="button"
                        accessibilityLabel="Change when task appears before event"
                        style={styles.showsChipBtn}
                      >
                        <Calendar size={11} color={colors.accentText} strokeWidth={2} />
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, { color: colors.accentText }]}
                        >
                          {formatShowsChipLabel(
                            typeof effectiveFollow.show_days_before === 'number'
                              ? effectiveFollow.show_days_before
                              : null,
                          )}
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="tasks-quick-add-chip-remove-shows"
                        onPress={() => {
                          setActiveFollow(null);
                          setShowsPickerOpen(false);
                        }}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel="Stop following schedule"
                      >
                        <X size={12} color={colors.textMuted} strokeWidth={2.2} />
                      </Pressable>
                    </View>
                  ) : null}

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
                          <User size={11} color={colors.accentText} strokeWidth={2} />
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

              {/* Inline "Shows" lead-time picker for event/birthday following */}
              {showsPickerOpen && effectiveFollow ? (
                <View
                  testID="tasks-quick-add-shows-picker"
                  style={[
                    styles.showsPickerRow,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm,
                    },
                  ]}
                >
                  {FOLLOW_QUICK_ADD_LEAD_OPTIONS.map((opt) => {
                    const currentDays =
                      typeof effectiveFollow.show_days_before === 'number'
                        ? effectiveFollow.show_days_before
                        : null;
                    const selected = currentDays === opt.days;
                    return (
                      <Pressable
                        key={opt.key}
                        testID={`tasks-quick-add-shows-option-${opt.key}`}
                        onPress={() => {
                          const { show_days_before: _prev, ...restFollow } = effectiveFollow;
                          setActiveFollow(
                            opt.days === null
                              ? restFollow
                              : { ...restFollow, show_days_before: opt.days },
                          );
                          setShowsPickerOpen(false);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={opt.chipLabel}
                        accessibilityState={{ selected }}
                        style={[
                          styles.showsOptionPill,
                          {
                            borderRadius: chipRadius,
                            borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                            backgroundColor: selected ? colors.selectionBg : colors.bgElevated,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            typography.caption,
                            { color: selected ? colors.accentText : colors.textPrimary },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {/* Token-only refusal or submit error */}
              {isTokenOnly ? (
                <Text
                  testID="tasks-quick-add-token-only-error"
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.statusErr }]}
                >
                  Add a task title alongside your tags, people, or due date.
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
      </SwipeDismissSheetScrollView>
    </>
  );

  if (embeddedInSheet) {
    if (!visible) return null;
    return (
      <View testID={testID} style={styles.embeddedRoot}>
        {sheetContent}
      </View>
    );
  }

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onClose}
      confirmDismiss={isDirty ? () => confirmDiscardChanges() : undefined}
      onSwipeUp={onExpandToFullSheet ? handleExpand : undefined}
      swipeEnabled={!submitting}
      dismissOnBackdropPress={!submitting}
      backdropAccessibilityLabel="Close quick add"
      testID={testID}
      sheetTestID={`${testID}-surface`}
    >
      {sheetContent}
    </SwipeDismissSheet>
  );
});

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameResolvedLinks(
  a: readonly TaskLinkInputPayload[],
  b: readonly TaskLinkInputPayload[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.kind !== b[i]?.kind || a[i]?.target_id !== b[i]?.target_id) return false;
  }
  return true;
}

function isSameQuickAddDraftReport(
  a: TasksQuickAddExpandDraft,
  aDirty: boolean,
  b: TasksQuickAddExpandDraft,
  bDirty: boolean,
): boolean {
  return (
    aDirty === bDirty &&
    a.rawInput === b.rawInput &&
    a.title === b.title &&
    a.description === b.description &&
    a.stageId === b.stageId &&
    a.priority === b.priority &&
    a.dueDate === b.dueDate &&
    a.dueTime === b.dueTime &&
    a.startDate === b.startDate &&
    a.recurrence === b.recurrence &&
    a.reminder === b.reminder &&
    a.follow?.kind === b.follow?.kind &&
    a.follow?.show_days_before === b.follow?.show_days_before &&
    sameStringArray(a.tags, b.tags) &&
    sameResolvedLinks(a.resolvedLinks, b.resolvedLinks) &&
    (a.waitingOn?.length ?? 0) === (b.waitingOn?.length ?? 0)
  );
}

const EMPTY_CONTACTS: readonly QuickAddContactCandidate[] = [];
const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_LINK_INPUTS: readonly TaskLinkInputPayload[] = [];
const EMPTY_WAITING_ON: readonly TaskWaitingOnInputPayload[] = [];

const styles = StyleSheet.create({
  embeddedRoot: {
    flexShrink: 1,
    flexGrow: 1,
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
  autocompletePopup: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  autocompleteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 40,
  },
  autocompleteCopy: {
    flex: 1,
    minWidth: 0,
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
  showsChipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  showsPickerRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    borderWidth: 1,
    padding: 8,
  },
  showsOptionPill: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderWidth: 1,
    justifyContent: 'center',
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
