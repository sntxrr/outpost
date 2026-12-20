import { Facet } from '@codemirror/state';
import {
  itemLinkAutocompleteAdapter,
  loadItemLinkOptionGroups as coreLoadItemLinkOptionGroups,
  type ItemLinkAutocompleteAdapter,
  type ItemLinkCandidate,
  type ItemLinkKind,
  type ItemLinkOptionGroup,
  type ItemLinkURIParams,
} from '@outpost/notes-editor-core';
import { readRecentItems, type RecentItem } from '../shell/recent-items';
import type { WorkspaceSearchResults } from '../tasks/api/types';
import {
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
  type LinkCandidate,
} from '../tasks/link-candidates';
import type { ItemLinkResolution, WorkspaceCapabilities } from './item-link-api';

export {
  ALL_ITEM_LINK_KINDS,
  completeItemLink,
  enabledItemLinkKinds,
  findItemLinkTrigger,
  findItemLinkTriggerInText,
  formatImmediateItemLink,
  formatItemLinkOptionSubtitle,
  formatNoteWikilink,
  formatVerifiedNoteWikilink,
  guardedCompletionKeymap,
  hasVisibleCompletion,
  insertItemLinkTrigger,
  isValidAtBoundary,
  itemLinkAutocompleteAdapter,
  KIND_BADGE_LABELS,
  notesAutocompletion,
  noteWikilinkStem,
  openItemLinkPicker,
  resolveItemLinkInsertMarkdown,
  type ItemLinkAutocompleteAdapter,
  type ItemLinkCandidate,
  type ItemLinkCandidateGroup,
  type ItemLinkCanonicalResolution,
  type ItemLinkCapabilities,
  type ItemLinkOptionGroup,
  type ItemLinkTriggerMatch,
} from '@outpost/notes-editor-core';

export interface ItemLinkAutocompleteScope {
  userID: string;
  currentItemID?: string;
  supportsNoteWikilinks?: boolean;
  getCapabilities?: () => Pick<WorkspaceCapabilities, 'features'> | undefined;
  getRecentItems?: () => readonly RecentItem[];
  searchItems: (
    params: { q: string; kinds: readonly ItemLinkKind[]; limit: number },
    signal: AbortSignal,
  ) => Promise<WorkspaceSearchResults>;
  resolveCanonicalURI: (
    params: ItemLinkURIParams,
    signal?: AbortSignal,
  ) => Promise<ItemLinkResolution>;
  resolveNoteWikilinkTarget?: (
    candidate: Pick<LinkCandidate, 'targetID' | 'title' | 'subtitle'>,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

/**
 * Adapts web's RecentItem + WorkspaceSearchResults contract into the pure
 * `ItemLinkAutocompleteAdapter` Facet consumed by `@outpost/notes-editor-core`.
 */
export function toItemLinkAutocompleteAdapter(
  scope: ItemLinkAutocompleteScope,
): ItemLinkAutocompleteAdapter {
  return {
    ...(scope.currentItemID ? { currentItemID: scope.currentItemID } : {}),
    ...(scope.supportsNoteWikilinks !== undefined
      ? { supportsNoteWikilinks: scope.supportsNoteWikilinks }
      : {}),
    getCapabilities: scope.getCapabilities,
    getRecentItems: (): readonly ItemLinkCandidate[] => {
      const rawRecent = scope.getRecentItems ? scope.getRecentItems() : readRecentItems(scope.userID);
      return mapRecentItemsToLinkCandidates(rawRecent);
    },
    searchItems: async (params, signal) => {
      const results = await scope.searchItems(params, signal);
      return mapSearchResultsToLinkCandidates(results);
    },
    resolveCanonicalURI: (params, signal) => scope.resolveCanonicalURI(params, signal),
    ...(scope.resolveNoteWikilinkTarget
      ? { resolveNoteWikilinkTarget: scope.resolveNoteWikilinkTarget }
      : {}),
  };
}

/**
 * Web compatibility Facet mapping `ItemLinkAutocompleteScope` onto
 * `@outpost/notes-editor-core`'s pure `itemLinkAutocompleteAdapter` Facet.
 */
export const itemLinkAutocompleteScope = Facet.define<
  ItemLinkAutocompleteScope,
  ItemLinkAutocompleteScope | undefined
>({
  combine: (values) => values[0],
  enables: (self) =>
    itemLinkAutocompleteAdapter.computeN([self], (state) => {
      const scope = state.facet(self);
      return scope ? [toItemLinkAutocompleteAdapter(scope)] : [];
    }),
});

export function loadItemLinkOptionGroups(
  scope: ItemLinkAutocompleteScope | ItemLinkAutocompleteAdapter,
  query: string,
  signal: AbortSignal,
): Promise<ItemLinkOptionGroup[]> {
  const adapter = 'userID' in scope ? toItemLinkAutocompleteAdapter(scope) : scope;
  return coreLoadItemLinkOptionGroups(adapter, query, signal);
}
