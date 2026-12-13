import { useQuery } from '@tanstack/react-query';
import { ContactRound, Hash, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useSharedTags, type SharedTag } from '../../api/tags';
import { searchContactsRequest } from '../../contacts/search';
import { useRecentItems } from '../../shell/recent-items';
import { searchWorkspaceLinks } from '../api/links';
import type { TaskLinkKind } from '../api/types';
import {
  linkKey,
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
  TaskLinkIcon,
  type LinkCandidate,
} from '../link-picker';
import {
  findActiveHashTrigger,
  findActiveMentionTrigger,
  findActiveWikiLinkTrigger,
  normalizeTag,
} from '../quick-add-parser';
import '../link-picker.css';
import '../tasks.css';

export interface TagSuggestionOption {
  kind: 'tag';
  key: string;
  path: string;
  count?: number;
  isCreate?: boolean;
}

export interface ContactSuggestionOption {
  kind: 'contact';
  key: string;
  id: string;
  name: string;
  subtitle?: string;
}

export interface LinkSuggestionOption {
  kind: 'link';
  key: string;
  candidate: LinkCandidate;
  displayTitle: string;
}

export type QuickAddSuggestion = TagSuggestionOption | ContactSuggestionOption | LinkSuggestionOption;

export type ActiveQuickAddTrigger =
  | { mode: 'link'; trigger: NonNullable<ReturnType<typeof findActiveWikiLinkTrigger>> }
  | { mode: 'tag'; trigger: NonNullable<ReturnType<typeof findActiveHashTrigger>> }
  | { mode: 'contact'; trigger: NonNullable<ReturnType<typeof findActiveMentionTrigger>> };

export const WIKI_LINK_KINDS: readonly TaskLinkKind[] = ['note', 'task', 'file', 'event', 'email', 'contact'];
export const WIKI_LINK_ORDER: Record<TaskLinkKind, number> = {
  note: 0,
  task: 1,
  file: 2,
  event: 3,
  email: 4,
  contact: 5,
};

export function buildTagSuggestions(
  prefix: string,
  items: readonly SharedTag[],
): TagSuggestionOption[] {
  const options: TagSuggestionOption[] = items.map((item) => ({
    kind: 'tag',
    key: `tag:${item.path}`,
    path: item.path,
    count: item.count,
  }));
  const normalized = normalizeTag(prefix);
  if (normalized && !items.some((item) => item.path === normalized)) {
    options.push({
      kind: 'tag',
      key: `create:${normalized}`,
      path: normalized,
      isCreate: true,
    });
  }
  return options;
}

export function formatLinkDisplayTitle(candidate: LinkCandidate): string {
  if (candidate.kind === 'task' && candidate.taskRef) {
    return `${candidate.taskRef} ${candidate.title}`;
  }
  return candidate.title;
}

export interface UseQuickAddSuggestionsParams {
  userID: string;
  value: string;
  caret: number;
  focused: boolean;
  hasTyped: boolean;
  dismissedKey: string | null;
}

export function useQuickAddSuggestions({
  userID,
  value,
  caret,
  focused,
  hasTyped,
  dismissedKey,
}: UseQuickAddSuggestionsParams) {
  // Detect active autocomplete trigger at caret (at most one active; [[ takes priority over # and @).
  const activeTrigger = useMemo<ActiveQuickAddTrigger | null>(() => {
    if (!focused || !hasTyped) return null;
    const wiki = findActiveWikiLinkTrigger(value, caret);
    if (wiki) return { mode: 'link', trigger: wiki };
    const hash = findActiveHashTrigger(value, caret);
    if (hash) return { mode: 'tag', trigger: hash };
    const mention = findActiveMentionTrigger(value, caret);
    if (mention) return { mode: 'contact', trigger: mention };
    return null;
  }, [caret, focused, hasTyped, value]);

  const triggerKey = activeTrigger
    ? `${activeTrigger.mode}:${activeTrigger.trigger.start}:${activeTrigger.trigger.prefix}`
    : null;
  const autocompleteActive = Boolean(activeTrigger && dismissedKey !== triggerKey);

  // Debounce contact & link search queries lightly to keep typing crisp.
  const rawSearchPrefix =
    autocompleteActive && activeTrigger && activeTrigger.mode !== 'tag'
      ? activeTrigger.trigger.prefix.trim()
      : '';
  const [debouncedPrefix, setDebouncedPrefix] = useState(rawSearchPrefix);
  useEffect(() => {
    if (!rawSearchPrefix) {
      setDebouncedPrefix('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedPrefix(rawSearchPrefix), 120);
    return () => window.clearTimeout(timer);
  }, [rawSearchPrefix]);

  const recentItems = useRecentItems(userID);

  const sharedTagsQuery = useSharedTags(
    userID,
    activeTrigger?.mode === 'tag' ? activeTrigger.trigger.prefix : '',
    {
      enabled: autocompleteActive && activeTrigger?.mode === 'tag',
      limit: 8,
    },
  );

  const contactsQuery = useQuery({
    queryKey: ['tasks', userID, 'quick-add-contacts', debouncedPrefix],
    enabled: autocompleteActive && activeTrigger?.mode === 'contact' && debouncedPrefix.length > 0,
    staleTime: 10_000,
    queryFn: ({ signal }) => searchContactsRequest({ q: debouncedPrefix, limit: 8 }, signal),
  });

  const linksQuery = useQuery({
    queryKey: ['tasks', userID, 'quick-add-links', debouncedPrefix],
    enabled: autocompleteActive && activeTrigger?.mode === 'link' && debouncedPrefix.length > 0,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      searchWorkspaceLinks({ q: debouncedPrefix, kinds: WIKI_LINK_KINDS, limit: 6 }, signal),
  });

  const suggestions = useMemo<QuickAddSuggestion[]>(() => {
    if (!autocompleteActive || !activeTrigger) return [];

    if (activeTrigger.mode === 'tag') {
      return buildTagSuggestions(activeTrigger.trigger.prefix, sharedTagsQuery.data ?? []);
    }

    if (activeTrigger.mode === 'contact') {
      if (activeTrigger.trigger.prefix.trim().length === 0) {
        return mapRecentItemsToLinkCandidates(recentItems, { filterKind: 'contact' })
          .slice(0, 8)
          .map((item) => ({
            kind: 'contact' as const,
            key: `contact:${item.targetID}`,
            id: item.targetID,
            name: item.title,
            subtitle: item.subtitle,
          }));
      }
      return (contactsQuery.data?.items ?? []).map((hit) => ({
        kind: 'contact' as const,
        key: `contact:${hit.id}`,
        id: hit.id,
        name: hit.name_highlight?.text || hit.emails?.[0] || 'Unnamed contact',
        subtitle: [hit.emails?.[0], hit.organization].filter(Boolean).join(' · ') || undefined,
      }));
    }

    // activeTrigger.mode === 'link'
    if (activeTrigger.trigger.prefix.trim().length === 0) {
      return mapRecentItemsToLinkCandidates(recentItems, { filterKind: 'all' })
        .slice(0, 8)
        .map((candidate) => ({
          kind: 'link' as const,
          key: `link:${linkKey(candidate.kind, candidate.targetID)}`,
          candidate,
          displayTitle: formatLinkDisplayTitle(candidate),
        }));
    }
    if (!linksQuery.data) return [];
    const groups = mapSearchResultsToLinkCandidates(linksQuery.data, { filterKind: 'all' });
    groups.sort((a, b) => WIKI_LINK_ORDER[a.kind] - WIKI_LINK_ORDER[b.kind]);
    return groups
      .flatMap((g) => g.items)
      .slice(0, 8)
      .map((candidate) => ({
        kind: 'link' as const,
        key: `link:${linkKey(candidate.kind, candidate.targetID)}`,
        candidate,
        displayTitle: formatLinkDisplayTitle(candidate),
      }));
  }, [
    activeTrigger,
    autocompleteActive,
    contactsQuery.data,
    linksQuery.data,
    recentItems,
    sharedTagsQuery.data,
  ]);

  const popupOpen = autocompleteActive && suggestions.length > 0;

  return {
    activeTrigger,
    triggerKey,
    suggestions,
    popupOpen,
  };
}

export interface QuickAddSuggestionsPopoverProps {
  listboxID: string;
  mode: ActiveQuickAddTrigger['mode'] | undefined;
  suggestions: readonly QuickAddSuggestion[];
  activeIndex: number;
  onSelect: (option: QuickAddSuggestion) => void;
  onHoverIndex: (index: number) => void;
}

export function QuickAddSuggestionsPopover({
  listboxID,
  mode,
  suggestions,
  activeIndex,
  onSelect,
  onHoverIndex,
}: QuickAddSuggestionsPopoverProps) {
  const popupTestID =
    mode === 'contact'
      ? 'tasks-quick-add-contact-suggestions'
      : mode === 'link'
        ? 'tasks-quick-add-link-suggestions'
        : 'tasks-quick-add-tag-suggestions';
  const popupAriaLabel =
    mode === 'contact'
      ? 'Contact suggestions'
      : mode === 'link'
        ? 'Link suggestions'
        : 'Tag suggestions';

  return (
    <ul
      id={listboxID}
      role="listbox"
      aria-label={popupAriaLabel}
      className="tasks-tag-suggest-list"
      data-testid={popupTestID}
    >
      {suggestions.map((option, idx) => {
        const selected = idx === Math.min(activeIndex, suggestions.length - 1);
        return (
          <li
            key={option.key}
            id={`${listboxID}-${option.key}`}
            role="option"
            aria-selected={selected}
            className="tasks-tag-suggest-option"
            data-active={selected || undefined}
            data-create={option.kind === 'tag' && option.isCreate ? true : undefined}
            onMouseDown={(event) => {
              event.preventDefault();
              onSelect(option);
            }}
            onMouseEnter={() => onHoverIndex(idx)}
          >
            {option.kind === 'tag' ? (
              option.isCreate ? (
                <>
                  <Plus size={12} aria-hidden="true" />
                  <span className="tasks-tag-suggest-label">Create #{option.path}</span>
                </>
              ) : (
                <>
                  <Hash size={12} aria-hidden="true" />
                  <span className="tasks-tag-suggest-label">{option.path}</span>
                  {option.count !== undefined && (
                    <span className="tasks-tag-suggest-count">{option.count}</span>
                  )}
                </>
              )
            ) : option.kind === 'contact' ? (
              <>
                <ContactRound size={12} aria-hidden="true" />
                <span className="tasks-tag-suggest-label">{option.name}</span>
                {option.subtitle && (
                  <span className="tasks-quick-add-suggest-sub">{option.subtitle}</span>
                )}
              </>
            ) : (
              <>
                <TaskLinkIcon kind={option.candidate.kind} size={12} />
                <span className="tasks-tag-suggest-label">{option.displayTitle}</span>
                {option.candidate.subtitle && (
                  <span className="tasks-quick-add-suggest-sub">{option.candidate.subtitle}</span>
                )}
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
