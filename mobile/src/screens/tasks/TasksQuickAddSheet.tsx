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
  type ModalProps,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import type {
  PendingChangesEngine,
  TaskFollowInputPayload,
  TaskLinkInputPayload,
  TaskLinkKind,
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

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

export interface TasksQuickAddKnownLink {
  readonly kind: TaskLinkKind;
  readonly targetId: string;
  readonly label: string;
  readonly ref?: string;
}

export interface TasksQuickAddExpandDraft {
  readonly rawInput: string;
  readonly title: string;
  readonly stageId?: string;
  readonly tags: readonly string[];
  readonly dueDate?: string;
  readonly dueTime?: string;
  readonly contacts: readonly string[];
  readonly links: readonly string[];
  readonly resolvedLinks: readonly TaskLinkInputPayload[];
  readonly waitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly follow?: TaskFollowInputPayload;
  readonly chips: readonly QuickAddParsedChip[];
}

export const FOLLOW_QUICK_ADD_LEAD_OPTIONS: readonly {
  readonly days: number;
  readonly label: string;
  readonly chipLabel: string;
}[] = [
  { days: 1, label: '1 day before', chipLabel: 'Shows 1 day before' },
  { days: 3, label: '3 days before', chipLabel: 'Shows 3 days before' },
  { days: 7, label: '1 week before', chipLabel: 'Shows 1 week before' },
  { days: 14, label: '2 weeks before', chipLabel: 'Shows 2 weeks before' },
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanPrefilledWaitingTitle(
  title: string,
  waitingContacts: readonly TaskWaitingOnInputPayload[],
): string {
  let out = title;
  for (const item of waitingContacts) {
    if (item.kind !== 'contact') continue;
    const label = item.label?.trim();
    if (!label) continue;
    const re = new RegExp(`(^|\\s)@(${escapeRegExp(label)})(?=$|\\s|[,.;:!?])`, 'gi');
    out = out.replace(re, '$1$2');
  }
  return out.replace(/\s+/g, ' ').trim();
}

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

function formatShowsChipLabel(days: number): string {
  const preset = FOLLOW_QUICK_ADD_LEAD_OPTIONS.find((opt) => opt.days === days);
  if (preset) return preset.chipLabel;
  if (days <= 0) return 'Shows on the day';
  if (days === 1) return 'Shows 1 day before';
  return `Shows ${days} days before`;
}

function sanitizeWaitingOnForApi(
  items: readonly TaskWaitingOnInputPayload[] | undefined,
): TaskWaitingOnInputPayload[] | undefined {
  if (!items || items.length === 0) {
    return undefined;
  }
  const out: TaskWaitingOnInputPayload[] = [];
  for (const item of items) {
    if (item.kind === 'text') {
      const label = (item.label ?? item.target_id ?? '').trim();
      if (label) {
        out.push({ kind: 'text', target_id: label, label });
      }
    } else {
      const targetId = (item.target_id ?? '').trim();
      if (targetId) {
        out.push({ kind: item.kind, target_id: targetId });
      }
    }
  }
  return out.length > 0 ? out : undefined;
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
  /** Existing Contacts for live `@contact` resolution (matched contacts save as contact links). */
  readonly knownContacts?: readonly QuickAddKnownContact[];
  /** Loaded Tasks for live `[[T-12]]` / `[[Task title]]` resolution. */
  readonly knownTasks?: readonly TaskResource[];
  /** Optional extra workspace link targets (e.g. notes, events, emails) for live `[[...]]` resolution. */
  readonly knownLinks?: readonly TasksQuickAddKnownLink[];
  /** Optional pre-attached links (e.g. from #1126 Add to Tasks). */
  readonly initialLinks?: readonly TaskLinkInputPayload[];
  /** Optional explicit pre-attached Waiting On items (e.g. #1126 Contact "Waiting on @Name"). */
  readonly initialWaitingOn?: readonly TaskWaitingOnInputPayload[];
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

function matchSingleTokenContact(
  rawToken: string,
  contacts: readonly QuickAddKnownContact[],
): { label: string; contactQuery: string; contactId: string } | null {
  const clean = rawToken.replace(/^@+/, '').trim();
  if (!clean || contacts.length === 0) {
    return null;
  }
  const lower = clean.toLowerCase();
  const exactFull = contacts.find((c) => c.label.trim().toLowerCase() === lower);
  if (exactFull) {
    return {
      label: `@${exactFull.label.trim()}`,
      contactQuery: exactFull.label.trim(),
      contactId: exactFull.id,
    };
  }
  const firstMatches = contacts.filter((c) => {
    const first = c.label.trim().split(/\s+/)[0]?.toLowerCase();
    return first === lower;
  });
  if (firstMatches.length === 1 && firstMatches[0]) {
    const chosen = firstMatches[0];
    return {
      label: `@${chosen.label.trim()}`,
      contactQuery: chosen.label.trim(),
      contactId: chosen.id,
    };
  }
  return null;
}

function buildLinkLookup(
  knownTasks: readonly TaskResource[],
  knownLinks: readonly TasksQuickAddKnownLink[],
): Map<string, { readonly kind: TaskLinkKind; readonly targetId: string; readonly label: string }> {
  const map = new Map<
    string,
    { readonly kind: TaskLinkKind; readonly targetId: string; readonly label: string }
  >();
  for (const link of knownLinks) {
    if (!link.targetId || !link.label.trim()) {
      continue;
    }
    const entry = {
      kind: link.kind,
      targetId: link.targetId,
      label: link.label.trim(),
    };
    map.set(link.label.trim().toLowerCase(), entry);
    if (link.ref?.trim()) {
      map.set(link.ref.trim().toLowerCase(), entry);
    }
  }
  for (const task of knownTasks) {
    if (task.deleted_at || task.archived_at) {
      continue;
    }
    const entry = {
      kind: 'task' as const,
      targetId: task.id,
      label: task.ref,
    };
    if (task.ref?.trim()) {
      map.set(task.ref.trim().toLowerCase(), entry);
      // Also allow unpadded T-12 for T-012 / T-12
      const numMatch = /^t-0*(\d+)$/i.exec(task.ref.trim());
      if (numMatch?.[1]) {
        map.set(`t-${numMatch[1]}`, entry);
      }
    }
    if (task.title?.trim()) {
      const titleKey = task.title.trim().toLowerCase();
      if (!map.has(titleKey)) {
        map.set(titleKey, {
          kind: 'task' as const,
          targetId: task.id,
          label: task.title.trim(),
        });
      }
    }
  }
  return map;
}

function buildParserExtensions(
  contacts: readonly QuickAddKnownContact[],
  linkLookup: ReadonlyMap<
    string,
    { readonly kind: TaskLinkKind; readonly targetId: string; readonly label: string }
  >,
): QuickAddParserExtension {
  return {
    knownContacts: contacts,
    parseContact: (rawToken: string) => matchSingleTokenContact(rawToken, contacts),
    parseLink: (rawInner: string) => {
      const parts = rawInner.split('|');
      const targetKey = (parts[0] ?? '').trim().toLowerCase();
      if (!targetKey) {
        return null;
      }
      const match = linkLookup.get(targetKey);
      if (!match) {
        return null;
      }
      const displayLabel = (parts[1] ?? '').trim() || match.label;
      return {
        label: displayLabel,
        linkTarget: `${match.kind}:${match.targetId}`,
        linkKind: match.kind,
        targetId: match.targetId,
      };
    },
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
 * Shared-parser Quick-Add sheet (#1123):
 * - Powered by `@outpost/tasks-quick-add` (`parseQuickAddInput`, `removeQuickAddChip`, `normalizeTag`).
 * - Matches web Quick-Add semantics (`web/src/tasks/quick-add/submit.ts`):
 *   - Matched `@contact` (existing Contacts only) renders as a live chip and saves in `links`
 *     (`kind: 'contact'`); unmatched `@word` stays plain text in the title.
 *   - Resolved `[[link]]` (e.g. `[[T-12]]` or known workspace items) renders as a live chip
 *     and saves in `links`; unresolved `[[unknown]]` stays intact in the title (never discarded).
 *   - Refuses token-only input cleanly (including bare `[[...]]` with no title words).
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
  initialDueDate,
  initialDueTime,
  initialFollow,
  initialAttachmentLabel,
  today,
  timezone,
  dateTimePrefs,
  knownContacts = EMPTY_CONTACTS,
  knownTasks = EMPTY_TASKS,
  knownLinks = EMPTY_LINKS,
  initialLinks = EMPTY_LINK_INPUTS,
  initialWaitingOn,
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
  const [prefilledDue, setPrefilledDue] = useState<{
    readonly dueDate: string;
    readonly dueTime?: string;
  } | null>(() => (initialDueDate ? { dueDate: initialDueDate, dueTime: initialDueTime } : null));
  const [activeFollow, setActiveFollow] = useState<TaskFollowInputPayload | null>(
    () => initialFollow ?? null,
  );
  const [showsPickerOpen, setShowsPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setInputText(initialText);
      setSelectedStageId(defaultStageId);
      setPrefilledDue(
        initialDueDate ? { dueDate: initialDueDate, dueTime: initialDueTime } : null,
      );
      setActiveFollow(initialFollow ?? null);
      setShowsPickerOpen(false);
      setErrorMessage(null);
      setSubmitting(false);
    }
  }, [defaultStageId, initialDueDate, initialDueTime, initialFollow, initialText, visible]);

  const waitingOnList = initialWaitingOn ?? EMPTY_WAITING_ON;

  const linkLookup = useMemo(
    () => buildLinkLookup(knownTasks, knownLinks),
    [knownLinks, knownTasks],
  );

  // Exclude prefilled Waiting On contact names from inline @contact stripping so
  // "Waiting on @Ada Lovelace" keeps the person's name cleanly in the title.
  const parserContacts = useMemo(() => {
    if (waitingOnList.length === 0) {
      return knownContacts;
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
    return knownContacts.filter(
      (c) => !waitingIds.has(c.id) && !waitingLabels.has(c.label.trim().toLowerCase()),
    );
  }, [knownContacts, waitingOnList]);

  const parserExtensions = useMemo<QuickAddParserExtension>(
    () => buildParserExtensions(parserContacts, linkLookup),
    [linkLookup, parserContacts],
  );

  const parsed = useMemo(
    () =>
      parseQuickAddInput(inputText, {
        today,
        extensions: parserExtensions,
      }),
    [inputText, parserExtensions, today],
  );

  // Also reject bare syntax token-only input such as `[[unknown]]` with no title words.
  const bareSyntaxTokenOnly = useMemo(() => {
    if (parsed.tokenOnly) {
      return true;
    }
    if (!inputText.includes('[[')) {
      return false;
    }
    const syntaxCheck = parseQuickAddInput(inputText, {
      today,
      extensions: {
        ...parserExtensions,
        parseLink: (rawInner: string) => {
          const clean = rawInner.trim();
          return clean ? { label: clean, linkTarget: clean } : null;
        },
      },
    });
    return syntaxCheck.tokenOnly;
  }, [inputText, parsed.tokenOnly, parserExtensions, today]);

  const isTokenOnly = parsed.tokenOnly || bareSyntaxTokenOnly;
  const canSubmit = !submitting && !isTokenOnly && parsed.title.trim().length > 0;

  const handleRemoveChip = useCallback((chip: QuickAddParsedChip) => {
    setInputText((prev) => removeQuickAddChip(prev, chip));
    setErrorMessage(null);
  }, []);

  const effectiveDueDate = parsed.dueDate ?? prefilledDue?.dueDate;
  const effectiveDueTime = parsed.dueDate ? parsed.dueTime : prefilledDue?.dueTime;
  const effectiveFollow = parsed.dueDate ? null : activeFollow;

  const handleExpand = useCallback(() => {
    if (!onExpandToFullSheet) {
      return;
    }
    const normalizedTags = parsed.tags
      .map((t) => normalizeTag(t))
      .filter((t): t is string => Boolean(t));
    const cleanedTitle = cleanPrefilledWaitingTitle(parsed.title, waitingOnList);
    onExpandToFullSheet({
      rawInput: inputText,
      title: cleanedTitle,
      stageId: selectedStageId,
      tags: normalizedTags,
      dueDate: effectiveDueDate,
      dueTime: effectiveDueTime,
      contacts: parsed.contacts,
      links: parsed.links,
      resolvedLinks: collectResolvedLinksFromChips(parsed.chips, initialLinks),
      waitingOn: sanitizeWaitingOnForApi(waitingOnList),
      follow: effectiveFollow ?? undefined,
      chips: parsed.chips,
    });
  }, [
    effectiveDueDate,
    effectiveDueTime,
    effectiveFollow,
    initialLinks,
    inputText,
    onExpandToFullSheet,
    parsed,
    selectedStageId,
    waitingOnList,
  ]);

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
      // Best-effort online resolution of unpicked [[...]] / @mention tokens,
      // matching web `resolveTypedTokensOnSubmit` (`web/src/tasks/quick-add/submit.ts`).
      const extraContacts: QuickAddKnownContact[] = [...parserContacts];
      const extraLinkLookup = new Map(linkLookup);
      const waitingRanges = prefilledWaitingMentionRanges(inputText, waitingOnList);

      if (!isOffline && apiClient) {
        const chipRanges = [
          ...parsed.chips.map((c) => ({ start: c.start, end: c.end })),
          ...waitingRanges,
        ];
        const overlaps = (start: number, end: number) =>
          chipRanges.some((r) => start < r.end && end > r.start);

        const unresolvedWikis: string[] = [];
        for (const m of inputText.matchAll(/\[\[([^\][|\r\n]+(?:\|[^\][\r\n]+)?)\]\]/g)) {
          const start = m.index ?? 0;
          const end = start + m[0].length;
          if (overlaps(start, end)) continue;
          const targetKey = (m[1]?.split('|')[0] ?? '').trim();
          if (targetKey && !extraLinkLookup.has(targetKey.toLowerCase())) {
            unresolvedWikis.push(targetKey);
          }
        }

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

        await Promise.all([
          ...unresolvedWikis.map(async (q) => {
            try {
              const res = await apiClient.GET('/api/v1/tasks/search', {
                params: { query: { q, timezone, limit: 5 } },
              });
              const items = res.data?.items ?? [];
              const lower = q.toLowerCase();
              const exact = items.find(
                (item) =>
                  item.ref.toLowerCase() === lower ||
                  item.title.trim().toLowerCase() === lower,
              );
              if (exact) {
                extraLinkLookup.set(lower, {
                  kind: 'task',
                  targetId: exact.id,
                  label: exact.ref,
                });
              }
            } catch {
              // Unresolved [[...]] stays intact in the title.
            }
          }),
          ...unresolvedMentions.map(async (q) => {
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
        ]);
      }

      const finalParsed = parseQuickAddInput(inputText, {
        today,
        extensions: buildParserExtensions(extraContacts, extraLinkLookup),
      });

      const cleanedTitle = cleanPrefilledWaitingTitle(finalParsed.title, waitingOnList);
      if (finalParsed.tokenOnly || !cleanedTitle) {
        setErrorMessage('Add a task title alongside your tags, people, links, or due date.');
        return;
      }

      const normalizedTags = finalParsed.tags
        .map((t) => normalizeTag(t))
        .filter((t): t is string => Boolean(t));

      const resolvedLinks = collectResolvedLinksFromChips(finalParsed.chips, initialLinks);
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
        columnId: selectedStageId,
        dueDate: submitDueDate,
        dueTime: submitDueTime,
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
    initialLinks,
    inputText,
    isOffline,
    isTokenOnly,
    linkLookup,
    onClose,
    onCreated,
    parsed,
    parserContacts,
    prefilledDue,
    queryClient,
    queueEngine,
    selectedStageId,
    stagingStore,
    submitting,
    timezone,
    today,
    waitingOnList,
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
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView behavior="padding" style={styles.keyboardRoot}>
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
                    borderColor: isTokenOnly
                      ? colors.statusErr
                      : colors.borderHairline,
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                  },
                ]}
              />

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
                              : 1,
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
                    const selected = (effectiveFollow.show_days_before ?? 1) === opt.days;
                    return (
                      <Pressable
                        key={opt.days}
                        testID={`tasks-quick-add-shows-option-${opt.days}`}
                        onPress={() => {
                          setActiveFollow({
                            ...effectiveFollow,
                            show_days_before: opt.days,
                          });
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

const EMPTY_CONTACTS: readonly QuickAddKnownContact[] = [];
const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_LINKS: readonly TasksQuickAddKnownLink[] = [];
const EMPTY_LINK_INPUTS: readonly TaskLinkInputPayload[] = [];
const EMPTY_WAITING_ON: readonly TaskWaitingOnInputPayload[] = [];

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
