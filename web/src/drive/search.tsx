import { useInfiniteQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Folder, ListFilter, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { APIError } from '../api/result';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { HighlightedTextView, splitHighlightedSegments } from '../components/ui/highlighted-text';
import { IconButton } from '../components/ui/icon-button';
import { ListEnd } from '../components/ui/list-end';
import { Menu, MenuTrigger } from '../components/ui/menu';
import { TagPillList } from '../components/ui/tag-pill-list';
import {
  hasCanonicalOperator,
  parseQueryOperators,
  removeCanonicalOperator,
  toggleOperatorToken,
} from '../shell/search-operators';
import { DriveEntryContextMenu, DriveRowMenu, type DriveEntrySelection } from './entries';
import { isIndexing } from './listing';
import { useDriveUploads } from './uploads';
import { folderPath, formatSize, listTime } from './views';
import { ItemName } from './item-name';
import { FileIcon } from './file-icon';
import { fileKind, fileKindLabel, isFileKind } from './file-kind';
import {
  isDriveSearchActive,
  searchDriveRequest,
  validateDriveSearch,
  type DriveSearchParams,
  type DriveSearchQuery,
  type DriveSearchScope,
  type DriveSearchSort,
  type SearchHit,
  type SearchResults,
} from './search-query';
import './drive.css';

export {
  isDriveSearchActive,
  searchDriveRequest,
  validateDriveSearch,
  type DriveRouteParams,
  type DriveSearchParams,
  type DriveSearchScope,
  type DriveSearchSort,
  type SearchHit,
  type SearchResults,
} from './search-query';

const typeChips: readonly { value: string; label: string }[] = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'folder', label: 'Folders' },
  { value: 'document', label: 'Documents' },
  { value: 'pdf', label: 'PDF' },
  { value: 'image', label: 'Images' },
  { value: 'audio', label: 'Audio' },
  { value: 'video', label: 'Video' },
  { value: 'code', label: 'Code' },
];

/**
 * A hit's kind as the file list words it. For a name the list cannot place,
 * the search's own category, so the row agrees with the type filter.
 */
function hitKindLabel(hit: SearchHit) {
  const kind = fileKind(hit);
  if (kind !== 'other') return fileKindLabel(kind);
  return isFileKind(hit.media_category) ? fileKindLabel(hit.media_category) : fileKindLabel('other');
}

/**
 * A hit's folder, written as folderPath writes it ("All files › Documents ›
 * Reports"), keeping any match highlighted in the folder names.
 */
function HitFolderPath({ hit }: { hit: SearchHit }) {
  const chars = Array.from(hit.path_highlight.text);
  const cut = chars.lastIndexOf('/');
  if (cut < 0) return <>All files</>;
  const folders = splitHighlightedSegments(hit.path_highlight).reduce<{ at: number; segments: Array<{ text: string; highlighted: boolean }> }>(
    (acc, segment) => {
      const segmentChars = Array.from(segment.text);
      const kept = segmentChars.slice(0, Math.max(0, cut - acc.at)).join('');
      if (kept) acc.segments.push({ ...segment, text: kept });
      acc.at += segmentChars.length;
      return acc;
    }, { at: 0, segments: [] }).segments;
  return (
    <>
      All files ›{' '}
      {folders.map((segment, index) => {
        const text = segment.text.replaceAll('/', ' › ');
        return segment.highlighted
          ? <mark key={index} className="search-highlight-mark">{text}</mark>
          : <Fragment key={index}>{text}</Fragment>;
      })}
    </>
  );
}

const driveQuickChips: readonly {
  operator: string;
  label: string;
  typeValue?: string;
  hiddenFlag?: boolean;
  trashFlag?: boolean;
}[] = [
  { operator: 'type:pdf', typeValue: 'pdf', label: 'PDF' },
  { operator: 'type:image', typeValue: 'image', label: 'Images' },
  { operator: 'type:document', typeValue: 'document', label: 'Documents' },
  { operator: 'type:markdown', typeValue: 'markdown', label: 'Markdown' },
  { operator: 'type:folder', typeValue: 'folder', label: 'Folders' },
  { operator: 'type:code', typeValue: 'code', label: 'Code' },
  { operator: 'is:starred', label: 'Starred' },
  { operator: 'include:hidden', hiddenFlag: true, label: 'Include hidden' },
  { operator: 'in:trash', trashFlag: true, label: 'In Trash' },
];

const quickTypeValues = new Set(driveQuickChips.map((chip) => chip.typeValue).filter(Boolean));

export function DriveSearchFilterMenu({
  params, inTrash, allowTrash, onChange, onClear,
}: {
  params: DriveSearchParams;
  inTrash: boolean;
  allowTrash: boolean;
  onChange: (next: DriveSearchParams) => void;
  onClear: () => void;
}) {
  const rawQ = params.q ?? '';
  const hasType = (value: string) => params.type === value || hasCanonicalOperator(rawQ, `type:${value}`, 'drive');
  const hasTrash = params.scope === 'trash' || hasCanonicalOperator(rawQ, 'in:trash', 'drive');
  const hasHidden = Boolean(params.hidden) || hasCanonicalOperator(rawQ, 'include:hidden', 'drive');
  const anyActive = Boolean(
    params.type
    || params.scope === 'trash'
    || params.hidden
    || parseQueryOperators(rawQ, ['drive']).operators.length > 0,
  );

  function toggleType(value: string) {
    const active = hasType(value);
    const nextQ = active ? (removeCanonicalOperator(rawQ, `type:${value}`, 'drive').trim() || undefined) : params.q;
    const nextType = active ? (params.type === value ? undefined : params.type) : value;
    const next: DriveSearchParams = { ...params, q: nextQ, type: nextType };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  function toggleScope(scope: DriveSearchScope) {
    const active = scope === 'trash' ? hasTrash : params.scope === scope;
    const nextQ = active && scope === 'trash'
      ? (removeCanonicalOperator(rawQ, 'in:trash', 'drive').trim() || undefined)
      : params.q;
    const nextScope = active ? (params.scope === scope ? undefined : params.scope) : scope;
    const next: DriveSearchParams = { ...params, q: nextQ, scope: nextScope };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  function toggleHidden() {
    const active = hasHidden;
    const nextQ = active
      ? (removeCanonicalOperator(rawQ, 'include:hidden', 'drive').trim() || undefined)
      : params.q;
    const nextHidden = active ? undefined : true;
    const next: DriveSearchParams = { ...params, q: nextQ, hidden: nextHidden };
    if (!isDriveSearchActive(next)) {
      onClear();
      return;
    }
    onChange(next);
  }

  return (
    <Menu side="bottom" trigger={<MenuTrigger render={<IconButton icon={ListFilter} label="Search filters" className="drive-search-filters"
      data-active={anyActive || undefined} />} />}>
      {typeChips.map((chip) => (
        <BaseMenu.CheckboxItem key={chip.value} className="menu-item drive-search-filter" checked={hasType(chip.value)}
          closeOnClick onCheckedChange={() => toggleType(chip.value)}>{chip.label}</BaseMenu.CheckboxItem>
      ))}
      {allowTrash && !inTrash && <BaseMenu.CheckboxItem className="menu-item drive-search-filter"
        checked={hasTrash} closeOnClick onCheckedChange={() => toggleScope('trash')}>In Trash</BaseMenu.CheckboxItem>}
      <BaseMenu.CheckboxItem className="menu-item drive-search-filter" checked={hasHidden}
        closeOnClick onCheckedChange={toggleHidden}>Include hidden</BaseMenu.CheckboxItem>
    </Menu>
  );
}

export function useDriveSearchResults(userID: string, params: DriveSearchParams, folder: string | undefined, inTrash: boolean, enabled: boolean) {
  const sort: DriveSearchSort = params.sort ?? 'relevance';
  const rawQ = params.q?.trim() || undefined;
  const activeTags = useMemo(() => params.tags ?? [], [params.tags]);
  const [settledQ, setSettledQ] = useState(rawQ);
  useEffect(() => {
    if (!enabled || !rawQ || !settledQ) {
      setSettledQ(rawQ);
      return;
    }
    if (rawQ === settledQ) return;
    const timer = window.setTimeout(() => setSettledQ(rawQ), 150);
    return () => window.clearTimeout(timer);
  }, [enabled, rawQ, settledQ]);

  const queryParams: Omit<DriveSearchQuery, 'cursor'> = {
    q: settledQ,
    tag: activeTags.length > 0 ? activeTags : undefined,
    type: params.type || undefined,
    folder_id: params.scope === 'folder' ? folder : undefined,
    in_trash: inTrash || params.scope === 'trash' ? true : undefined,
    include_hidden: params.hidden ? true : undefined,
    sort,
  };

  const query = useInfiniteQuery<SearchResults, Error, InfiniteData<SearchResults>, QueryKey, string | undefined>({
    queryKey: ['drive', userID, 'search', queryParams],
    enabled,
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (q) => isIndexing(q.state.error) ? 1000 : false,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: ({ client, queryKey, signal, pageParam }) => searchDriveRequest(
      { ...queryParams, cursor: pageParam },
      signal,
      { client, queryKey, isNextPage: pageParam !== undefined },
    ),
  });

  const pages = query.data?.pages ?? [];
  return {
    query,
    params,
    inTrash,
    sort,
    hits: pages.flatMap((page) => page.items ?? []),
    totalCount: pages[0]?.total_count ?? 0,
    selectionKey: JSON.stringify(queryParams),
  };
}

export function DriveSearchResults({ results, selection, contextActions, renderName, onSortChange, scope, compact = false, releaseAfterMenu, onTagClick }: {
  results: ReturnType<typeof useDriveSearchResults>;
  /** Phone rows: the name over the folder it is in, and a ⋯ button. */
  compact?: boolean;
  /** Lets a row its ⋯ menu selected go again when the menu closes (see DriveRowMenu). */
  releaseAfterMenu?: (id: string) => void;
  selection?: DriveEntrySelection;
  contextActions: ReactNode;
  renderName: (hit: SearchHit, name: ReactNode) => ReactNode;
  onSortChange: (sort: DriveSearchSort) => void;
  /** Where to search, when there is a current folder to narrow to. All of Drive is the default. */
  scope?: { folderLabel: string; inFolder: boolean; set: (inFolder: boolean) => void };
  /** Optional handler invoked when a user clicks a compact tag pill on a search hit. */
  onTagClick?: (tag: string) => void;
}) {
  const { query, params, inTrash, sort, hits, totalCount } = results;
  const navigate = useNavigate();
  const { canDelete } = useDriveUploads();
  const rawQ = params.q ?? '';
  const activeTags = useMemo(() => params.tags ?? [], [params.tags]);

  const updateDriveSearch = (updater: (current: DriveSearchParams) => DriveSearchParams) => {
    void navigate({
      to: '/drive',
      search: (previous) => {
        const valid = validateDriveSearch(previous as Record<string, unknown>);
        const current: DriveSearchParams = {
          q: valid.q,
          tags: valid.tags,
          type: valid.type,
          scope: valid.scope,
          hidden: valid.preview ? undefined : valid.hidden,
          sort: valid.sort,
        };
        const next = updater(current);
        if (!isDriveSearchActive(next)) {
          return { folder: valid.folder, view: valid.view };
        }
        return { folder: valid.folder, view: valid.view, ...next };
      },
      replace: true,
      resetScroll: false,
    });
  };

  const quickChips = useMemo(
    () => driveQuickChips.filter((chip) => !chip.trashFlag || (canDelete && !inTrash)),
    [canDelete, inTrash],
  );

  const isQuickChipActive = (chip: (typeof driveQuickChips)[number]): boolean => {
    if (chip.typeValue) {
      return params.type === chip.typeValue || hasCanonicalOperator(rawQ, chip.operator, 'drive');
    }
    if (chip.hiddenFlag) {
      return Boolean(params.hidden) || hasCanonicalOperator(rawQ, 'include:hidden', 'drive');
    }
    if (chip.trashFlag) {
      return params.scope === 'trash' || hasCanonicalOperator(rawQ, 'in:trash', 'drive');
    }
    return hasCanonicalOperator(rawQ, chip.operator, 'drive');
  };

  const toggleQuickChip = (chip: (typeof driveQuickChips)[number]) => {
    updateDriveSearch((current) => {
      const currentQ = current.q ?? '';
      const active = chip.typeValue
        ? (current.type === chip.typeValue || hasCanonicalOperator(currentQ, chip.operator, 'drive'))
        : chip.hiddenFlag
          ? (Boolean(current.hidden) || hasCanonicalOperator(currentQ, 'include:hidden', 'drive'))
          : chip.trashFlag
            ? (current.scope === 'trash' || hasCanonicalOperator(currentQ, 'in:trash', 'drive'))
            : hasCanonicalOperator(currentQ, chip.operator, 'drive');
      if (active) {
        const cleanedQ = removeCanonicalOperator(currentQ, chip.operator, 'drive').trim() || undefined;
        return {
          ...current,
          q: cleanedQ,
          type: chip.typeValue && current.type === chip.typeValue ? undefined : current.type,
          hidden: chip.hiddenFlag ? undefined : current.hidden,
          scope: chip.trashFlag && current.scope === 'trash' ? undefined : current.scope,
        };
      }
      const nextQ = toggleOperatorToken(currentQ, chip.operator, 'drive').trim() || undefined;
      return {
        ...current,
        q: nextQ,
        hidden: chip.hiddenFlag ? undefined : current.hidden,
        scope: chip.trashFlag && current.scope === 'trash' ? undefined : current.scope,
      };
    });
  };

  // Extra removable chip only for Filter-menu `params.type` values (like Audio
  // or Video) that aren't in the quick toggle bar and aren't stored in `?q=`.
  // Typed operators in `?q=` live inline as removable pills in the header bar.
  const extraActiveChips = useMemo(() => {
    const items: { key: string; label: string; remove: () => void }[] = [];
    if (params.type && !quickTypeValues.has(params.type)) {
      const label = typeChips.find((c) => c.value === params.type)?.label ?? params.type;
      items.push({
        key: `param-type-${params.type}`,
        label,
        remove: () => updateDriveSearch((current) => ({ ...current, type: undefined })),
      });
    }
    return items;
  }, [params.type]);

  const indexing = isIndexing(query.error);
  const unavailable = query.error instanceof APIError && query.error.code === 'storage_unavailable';
  const missingScope = query.error instanceof APIError && query.error.status === 404;

  let summary: ReactNode = '';
  if (query.data) {
    summary = totalCount === 0
      ? 'No matching items found.'
      : `${totalCount} ${totalCount === 1 ? 'result' : 'results'}`;
  }

  const hitName = (hit: SearchHit) => <ItemName name={hit.name_highlight.text} kind={hit.kind} segments={splitHighlightedSegments(hit.name_highlight)} />;
  const pathLink = (hit: SearchHit) => hit.in_trash
    ? <bdi><HitFolderPath hit={hit} /></bdi>
    : <Link to="/drive" search={{ folder: hit.parent_id || undefined, select: hit.id }} className="drive-row-link" aria-label={'Go to folder ' + folderPath(hit.path)}>
      <bdi><HitFolderPath hit={hit} /></bdi>
    </Link>;
  const nameCell = (hit: SearchHit, name: ReactNode) => (
    <div className="drive-search-hit-name">
      {hit.in_trash ? <Link to="/drive" search={{ view: 'trash' }} className="drive-item-name" aria-label={hit.name}>
        <FileIcon item={hit} size={16} />{name}
      </Link> : renderName(hit, name)}
      {hit.in_trash && <span className="drive-badge">Trash</span>}
      {hit.hidden && <span className="drive-badge">Hidden</span>}
      {!compact && hit.tags && hit.tags.length > 0 && (
        <TagPillList
          tags={hit.tags}
          maxVisible={3}
          onTagClick={onTagClick}
          className="drive-row-tags"
          testID={`drive-item-tags-${hit.id}`}
        />
      )}
    </div>
  );
  const selecting = Boolean(selection?.touchMode);

  const table = compact ? (
    <div className="drive-table-scroll" role="region" aria-label="Drive search results" tabIndex={0}>
      <table className="drive-table drive-search-table" data-compact="" data-selecting={selecting || undefined} data-selectable={!!selection || undefined}>
        <caption className="sr-only">Drive search results</caption>
        <thead className="drive-compact-head">
          <tr>
            <th scope="col">Name</th>
            <th scope="col"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {hits.map((hit) => {
            const interaction = hit.in_trash ? undefined : selection;
            return (
              <tr key={hit.id} {...(interaction ? { 'data-drive-item': hit.id, ...interaction.getItemProps(hit) } : undefined)}>
                <th scope="row" className="drive-compact-cell">
                  {nameCell(hit, hitName(hit))}
                  <span className="drive-row-meta drive-search-path">{pathLink(hit)}</span>
                  {hit.tags && hit.tags.length > 0 && (
                    <TagPillList
                      tags={hit.tags}
                      maxVisible={2}
                      onTagClick={onTagClick}
                      className="drive-compact-tags"
                      testID={`drive-item-tags-${hit.id}`}
                    />
                  )}
                </th>
                <td className="drive-compact-end">
                  {interaction && (
                    <DriveRowMenu
                      item={hit}
                      selectedIds={interaction.selectedIds}
                      setSingle={interaction.setSingle}
                      actions={contextActions}
                      release={releaseAfterMenu}
                    />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  ) : (
    <div className="drive-table-scroll" role="region" aria-label="Drive search results" tabIndex={0}>
      <table className="drive-table drive-search-table" data-selectable={!!selection || undefined}>
        <caption className="sr-only">Drive search results</caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Folder</th>
            <th scope="col">Kind</th>
            <th scope="col">Size</th>
            <th scope="col">{hits[0]?.in_trash ? 'Expires' : 'Modified'}</th>
          </tr>
        </thead>
        <tbody>
          {hits.map((hit) => {
            const interaction = hit.in_trash ? undefined : selection;
            return (
              <tr key={hit.id} {...(interaction ? { 'data-drive-item': hit.id, ...interaction.getItemProps(hit) } : undefined)}>
                <th scope="row">
                  {nameCell(hit, hitName(hit))}
                  {hit.body_snippet && (
                    <p className="drive-search-snippet"><bdi><HighlightedTextView value={hit.body_snippet} /></bdi></p>
                  )}
                </th>
                <td className="drive-search-path">{pathLink(hit)}</td>
                <td>{hitKindLabel(hit)}</td>
                <td>{hit.kind === 'file' || hit.in_trash ? formatSize(hit.size_bytes) : null}</td>
                <td>{listTime(hit.in_trash ? hit.expires_at : hit.modified_at)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="drive-search-results">
      {activeTags.length > 0 && (
        <div
          className="drive-active-tags"
          role="group"
          aria-label="Active tag filters"
          data-testid="drive-active-tags"
        >
          {activeTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className="tag-pill drive-active-tag-chip"
              data-interactive=""
              data-active="true"
              aria-label={`Remove tag #${tag}`}
              data-testid={`drive-active-tag-${tag}`}
              onClick={() => {
                const nextTags = activeTags.filter((item) => item !== tag);
                updateDriveSearch((current) => ({
                  ...current,
                  tags: nextTags.length > 0 ? nextTags : undefined,
                }));
              }}
            >
              <bdi>#{tag}</bdi>
              <X aria-hidden="true" size={13} />
            </button>
          ))}
          <button
            type="button"
            className="drive-clear-tags"
            data-testid="drive-clear-tags"
            onClick={() =>
              updateDriveSearch((current) => ({
                ...current,
                tags: undefined,
              }))
            }
          >
            Clear tags
          </button>
        </div>
      )}
      <div className="drive-search-toolbar">
        <p className="drive-search-summary" role="status">{summary}</p>
        {scope && (
          <div className="drive-search-scope" role="group" aria-label="Search in">
            <button type="button" className="drive-chip" aria-pressed={!scope.inFolder} onClick={() => scope.set(false)}>All of Drive</button>
            <button type="button" className="drive-chip" aria-pressed={scope.inFolder} onClick={() => scope.set(true)}>
              <Folder size={14} aria-hidden="true" /><bdi>{scope.folderLabel}</bdi>
            </button>
          </div>
        )}
        <div className="drive-search-controls">
          <label className="drive-sort">
            Sort results
            <select value={sort} onChange={(event) => onSortChange(event.currentTarget.value as DriveSearchSort)}>
              <option value="relevance">Relevance</option>
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
              <option value="name">Name</option>
              <option value="size">Size</option>
            </select>
          </label>
        </div>
      </div>

      <div className="drive-search-chips" role="group" aria-label="Drive search filters" data-testid="drive-search-chips">
        {quickChips.map((chip) => {
          const active = isQuickChipActive(chip);
          return (
            <button
              key={chip.operator}
              type="button"
              className="drive-chip"
              aria-pressed={active}
              onClick={() => toggleQuickChip(chip)}
            >
              {chip.label}
            </button>
          );
        })}
        {extraActiveChips.map((chip) => (
          <button
            key={chip.key}
            type="button"
            className="drive-chip"
            aria-pressed="true"
            aria-label={`Remove filter: ${chip.label}`}
            onClick={chip.remove}
          >
            <bdi>{chip.label}</bdi>
            <X size={12} strokeWidth={1.75} aria-hidden="true" />
          </button>
        ))}
      </div>

      {query.isPending && <p>Searching Drive…</p>}
      {indexing && <p role="status">Indexing files…</p>}
      {query.isError && !indexing && !query.data && (
        <div className="drive-search-error">
          <p role="alert">
            {missingScope
              ? 'The selected folder is no longer available.'
              : unavailable
                ? 'Drive storage is unavailable.'
                : 'Could not search Drive.'}
          </p>
          {!missingScope && (
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>Try again</button>
          )}
        </div>
      )}

      {hits.length > 0 && (selection
        ? (
          <DriveEntryContextMenu
            selectedIds={selection.selectedIds}
            setSingle={selection.setSingle}
            actions={contextActions}
            suppressTouch={compact}
          >
            {table}
          </DriveEntryContextMenu>
        )
        : table)}

      {query.data && (
        <ListEnd
          list={query}
          loading="Loading more results…"
          error="Could not load more results."
          end={query.data.pages.length > 1 ? 'No more results' : undefined}
          testID="drive-search-list-end"
        />
      )}
    </div>
  );
}
