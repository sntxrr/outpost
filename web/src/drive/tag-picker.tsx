import { FileText, Hash, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { APIError } from '../api/result';
import { useSharedTags, type SharedTag } from '../api/tags';
import { Dialog } from '../components/ui/dialog';
import { Tip } from '../components/ui/icon-button';
import { normalizeCanonicalTag } from '../lib/tags';
import type { NoteFolder } from '../notes/api';
import type { Item } from './listing';
import {
  MAX_DRIVE_EXPLICIT_TAGS,
  collectContentOnlyTags,
  collectExistingExplicitTags,
  isNoteFolderMarkdown,
  partitionDriveItemTags,
  useBulkUpdateDriveItemTags,
  useDriveItem,
  useSetDriveItemTags,
  type BulkDriveTagResult,
} from './tags';

export const CONTENT_TAG_TOOLTIP = 'From document text — edit Markdown to remove';

interface TagOption {
  key: string;
  path: string;
  count?: number;
  isCreate?: boolean;
}

export function buildDriveTagPickerOptions(
  query: string,
  items: readonly SharedTag[],
  excluded: ReadonlySet<string>,
): TagOption[] {
  const options: TagOption[] = [];
  for (const item of items) {
    if (excluded.has(item.path)) continue;
    options.push({
      key: `tag:${item.path}`,
      path: item.path,
      count: item.count,
    });
  }
  const normalized = normalizeCanonicalTag(query);
  if (
    normalized &&
    !excluded.has(normalized) &&
    !items.some((item) => item.path === normalized)
  ) {
    options.push({
      key: `create:${normalized}`,
      path: normalized,
      isCreate: true,
    });
  }
  return options;
}

function isIMEComposing(event: React.KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/**
 * Inline Tags editor for Drive's Details inspector (`views.tsx`).
 * Reads `tags`, `explicit_tags`, and `content_tags` from `drive.Item` (working
 * for both files and folders), autocompletes from `GET /api/v1/tags`, and
 * immediately persists explicit DB tags via `PUT /api/v1/drive/items/{id}/tags`.
 */
export function DriveItemTagEditor({
  userID,
  item,
  noteFolders,
  disabled = false,
}: {
  userID: string;
  item: Item;
  noteFolders: readonly NoteFolder[];
  disabled?: boolean;
}) {
  const listboxID = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const itemQuery = useDriveItem(userID, item.id, Boolean(item.hidden), true);
  const resolvedItem = itemQuery.data?.id === item.id ? itemQuery.data : item;
  const noteOwned = isNoteFolderMarkdown(resolvedItem, noteFolders);

  const serverPartition = useMemo(
    () => partitionDriveItemTags(resolvedItem),
    [resolvedItem],
  );
  const serverExplicitKey = serverPartition.explicitTags.join('\0');

  const [localExplicit, setLocalExplicit] = useState<string[]>(serverPartition.explicitTags);
  const explicitRef = useRef<string[]>(serverPartition.explicitTags);
  const lastCommittedRef = useRef<string[]>(serverPartition.explicitTags);
  const itemIDRef = useRef(item.id);
  const inFlightRef = useRef(0);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());

  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [userNavigated, setUserNavigated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const setItemTags = useSetDriveItemTags(userID);

  // Reset local state when switching to a different selected item.
  useEffect(() => {
    itemIDRef.current = item.id;
    inFlightRef.current = 0;
    explicitRef.current = serverPartition.explicitTags;
    lastCommittedRef.current = serverPartition.explicitTags;
    setLocalExplicit(serverPartition.explicitTags);
    setQuery('');
    setOpen(false);
    setActiveIndex(0);
    setUserNavigated(false);
    setError(null);
    // Only reset on item identity change; server refreshes are synced below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);

  // Sync with live server/SSE refreshes when no local tag save is in flight.
  useEffect(() => {
    if (inFlightRef.current > 0) return;
    explicitRef.current = serverPartition.explicitTags;
    lastCommittedRef.current = serverPartition.explicitTags;
    setLocalExplicit(serverPartition.explicitTags);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, serverExplicitKey]);

  const contentTags = serverPartition.contentTags;
  const contentSet = useMemo(() => new Set(contentTags), [contentTags]);
  const explicitSet = useMemo(() => new Set(localExplicit), [localExplicit]);
  const contentOnlyTags = useMemo(
    () => contentTags.filter((tag) => !explicitSet.has(tag)),
    [contentTags, explicitSet],
  );
  const excludedSuggestions = useMemo(
    () => new Set([...localExplicit, ...contentTags]),
    [localExplicit, contentTags],
  );

  const normalizedQuery = query.trim().replace(/^#/, '');
  const sharedTags = useSharedTags(userID, normalizedQuery, {
    enabled: open && !disabled && !noteOwned,
    limit: 8,
  });

  const options = useMemo(
    () => (open && !disabled && !noteOwned ? buildDriveTagPickerOptions(query, sharedTags.data ?? [], excludedSuggestions) : []),
    [disabled, excludedSuggestions, noteOwned, open, query, sharedTags.data],
  );

  useEffect(() => {
    setActiveIndex(0);
    setUserNavigated(false);
  }, [query, options.length, open]);

  if (noteOwned) {
    return (
      <section className="drive-details-tags" aria-label="Tags" data-testid="drive-details-tags">
        <h4>Tags</h4>
        <p className="drive-tags-note" data-testid="drive-details-tags-notes-owned">
          Tagged in Notes. Open this file in Notes to edit its tags.
        </p>
      </section>
    );
  }

  function persistTagDelta(delta: { kind: 'add' | 'remove'; tag: string }) {
    const targetID = item.id;
    const showHidden = Boolean(item.hidden);
    const applyDelta = (base: readonly string[]) =>
      delta.kind === 'add'
        ? base.includes(delta.tag)
          ? [...base]
          : [...base, delta.tag].sort()
        : base.filter((existing) => existing !== delta.tag);

    const optimisticNext = applyDelta(explicitRef.current);
    explicitRef.current = optimisticNext;
    setLocalExplicit(optimisticNext);
    setError(null);
    inFlightRef.current += 1;

    saveChainRef.current = saveChainRef.current
      .catch(() => undefined)
      .then(async () => {
        if (itemIDRef.current !== targetID) return;
        const nextTags = applyDelta(lastCommittedRef.current);
        try {
          const updated = await setItemTags.mutateAsync({
            itemID: targetID,
            tags: nextTags,
            showHidden,
          });
          if (itemIDRef.current === targetID) {
            lastCommittedRef.current = updated.explicit_tags;
            if (inFlightRef.current === 1) {
              explicitRef.current = updated.explicit_tags;
              setLocalExplicit(updated.explicit_tags);
            }
          }
        } catch (err) {
          if (itemIDRef.current === targetID) {
            const fallback = lastCommittedRef.current;
            explicitRef.current = fallback;
            setLocalExplicit(fallback);
            setError(
              err instanceof APIError
                ? err.message
                : err instanceof Error
                  ? err.message
                  : 'Could not update tags.',
            );
          }
        } finally {
          if (itemIDRef.current === targetID) {
            inFlightRef.current = Math.max(0, inFlightRef.current - 1);
          }
        }
      });
  }

  function addTag(raw: string) {
    const norm = normalizeCanonicalTag(raw);
    if (!norm) {
      if (raw.trim()) {
        setError('Use letters, numbers, -, _, or / for nested tags (numeric-only tags are not allowed).');
      }
      return;
    }
    if (explicitRef.current.includes(norm)) {
      setError(null);
      setQuery('');
      setActiveIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }
    if (explicitRef.current.length >= MAX_DRIVE_EXPLICIT_TAGS) {
      setError(`Items can have at most ${MAX_DRIVE_EXPLICIT_TAGS} explicit tags.`);
      return;
    }
    setQuery('');
    setActiveIndex(0);
    persistTagDelta({ kind: 'add', tag: norm });
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function removeTag(tag: string) {
    persistTagDelta({ kind: 'remove', tag });
  }

  const popupVisible = open && !disabled && options.length > 0;
  const activeOption = popupVisible ? options[Math.min(activeIndex, options.length - 1)] : undefined;
  const hasAnyTags = localExplicit.length > 0 || contentOnlyTags.length > 0;

  return (
    <section className="drive-details-tags" aria-label="Tags" data-testid="drive-details-tags">
      <h4>Tags</h4>
      {hasAnyTags && (
        <div className="drive-tag-chips" data-testid="drive-details-tag-list">
          {localExplicit.map((tag) => {
            const alsoInContent = contentSet.has(tag);
            return (
              <span
                key={`explicit:${tag}`}
                className="tag-pill drive-tag-chip"
                data-source={alsoInContent ? 'both' : 'explicit'}
                data-testid={`drive-details-tag-${tag}`}
              >
                {alsoInContent && (
                  <Tip label={CONTENT_TAG_TOOLTIP}>
                    <span
                      className="drive-tag-source-icon"
                      role="img"
                      tabIndex={0}
                      title={CONTENT_TAG_TOOLTIP}
                      aria-label={CONTENT_TAG_TOOLTIP}
                    >
                      <FileText size={11} aria-hidden="true" />
                    </span>
                  </Tip>
                )}
                <bdi className="drive-tag-chip-label">#{tag}</bdi>
                {!disabled && (
                  <button
                    type="button"
                    className="drive-tag-chip-remove"
                    aria-label={`Remove tag #${tag}`}
                    data-testid={`drive-details-tag-remove-${tag}`}
                    onClick={() => removeTag(tag)}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </span>
            );
          })}
          {contentOnlyTags.map((tag) => (
            <Tip key={`content:${tag}`} label={CONTENT_TAG_TOOLTIP}>
              <span
                className="tag-pill drive-tag-chip drive-tag-chip-readonly"
                role="note"
                data-source="content"
                data-testid={`drive-details-content-tag-${tag}`}
                tabIndex={0}
                title={CONTENT_TAG_TOOLTIP}
                aria-label={`#${tag} — ${CONTENT_TAG_TOOLTIP}`}
              >
                <FileText size={11} className="drive-tag-source-icon" aria-hidden="true" />
                <bdi className="drive-tag-chip-label">#{tag}</bdi>
              </span>
            </Tip>
          ))}
        </div>
      )}

      {!disabled ? (
        <div className="drive-tag-input-wrap">
          <input
            ref={inputRef}
            type="text"
            className="drive-tag-input"
            value={query}
            placeholder={hasAnyTags ? 'Add tag…' : 'Add #tag…'}
            aria-label="Add tag"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={popupVisible}
            aria-controls={popupVisible ? listboxID : undefined}
            aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
            data-testid="drive-details-tag-input"
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onChange={(event) => {
              setQuery(event.target.value);
              setError(null);
              setOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isIMEComposing(event)) {
                return;
              }
              if (popupVisible) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  event.stopPropagation();
                  setUserNavigated(true);
                  setActiveIndex((idx) => (idx + 1) % options.length);
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  event.stopPropagation();
                  setUserNavigated(true);
                  setActiveIndex((idx) => (idx - 1 + options.length) % options.length);
                  return;
                }
                if (event.key === 'Enter' && activeOption && (query.trim().length > 0 || userNavigated)) {
                  event.preventDefault();
                  event.stopPropagation();
                  addTag(activeOption.path);
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpen(false);
                  return;
                }
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                if (query.trim().length > 0) {
                  addTag(query);
                }
              } else if (event.key === 'Backspace' && !event.repeat && !query && localExplicit.length > 0) {
                removeTag(localExplicit[localExplicit.length - 1]!);
              }
            }}
          />
          {popupVisible && (
            <ul
              id={listboxID}
              role="listbox"
              aria-label="Tag suggestions"
              className="drive-tag-suggest-list"
              data-testid="drive-details-tag-suggestions"
            >
              {options.map((option, idx) => {
                const selected = idx === Math.min(activeIndex, options.length - 1);
                return (
                  <li
                    key={option.key}
                    id={`${listboxID}-${option.key}`}
                    role="option"
                    aria-selected={selected}
                    className="drive-tag-suggest-option"
                    data-active={selected || undefined}
                    data-create={option.isCreate || undefined}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      addTag(option.path);
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                  >
                    {option.isCreate ? (
                      <>
                        <Plus size={12} aria-hidden="true" />
                        <span className="drive-tag-suggest-label">Create #{option.path}</span>
                      </>
                    ) : (
                      <>
                        <Hash size={12} aria-hidden="true" />
                        <span className="drive-tag-suggest-label">{option.path}</span>
                        {option.count !== undefined && (
                          <span className="drive-tag-suggest-count">{option.count}</span>
                        )}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        !hasAnyTags && <p className="drive-tags-note">No tags.</p>
      )}

      {contentTags.length > 0 && (
        <p className="drive-tags-hint" data-testid="drive-details-content-tag-hint">
          {CONTENT_TAG_TOOLTIP}.
        </p>
      )}

      {error && (
        <p className="drive-error drive-tags-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * Modal Drive Tag dialog opened from Drive's right-click menu, row `⋯` menu,
 * sidebar folder context menu, and multi-select bulk toolbar (1–100 items).
 * Modeled on Tasks' `TaskTagActionDialog` and backed by `GET /api/v1/tags` and
 * `POST /api/v1/drive/items/tags`.
 */
export function DriveTagActionDialog({
  userID,
  targets,
  noteFolders,
  showHidden = false,
  onComplete,
  onClose,
}: {
  userID: string;
  targets: readonly Item[];
  noteFolders: readonly NoteFolder[];
  showHidden?: boolean;
  onComplete?: (result: BulkDriveTagResult) => void;
  onClose: () => void;
}) {
  const listboxID = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(true);
  const [activeIndex, setActiveIndex] = useState(0);
  const [userNavigated, setUserNavigated] = useState(false);
  const [addTags, setAddTags] = useState<string[]>([]);
  const [removeTags, setRemoveTags] = useState<string[]>([]);
  const [error, setError] = useState<string>();

  const bulkUpdate = useBulkUpdateDriveItemTags(userID);
  const pending = bulkUpdate.isPending;

  // When opened for a single item without explicit_tags populated (e.g. a search hit),
  // load the authoritative item record so current explicit tags are shown accurately.
  const singleTarget = targets.length === 1 ? targets[0] : undefined;
  const needsSingleFetch = Boolean(singleTarget && singleTarget.explicit_tags === undefined);
  const singleItemQuery = useDriveItem(
    userID,
    singleTarget?.id,
    Boolean(showHidden || singleTarget?.hidden),
    needsSingleFetch,
  );

  const resolvedTargets = useMemo(() => {
    if (singleTarget && singleItemQuery.data?.id === singleTarget.id) {
      return [singleItemQuery.data];
    }
    return targets;
  }, [singleItemQuery.data, singleTarget, targets]);

  const skippedCount = useMemo(
    () => resolvedTargets.filter((item) => isNoteFolderMarkdown(item, noteFolders)).length,
    [noteFolders, resolvedTargets],
  );
  const eligibleTargets = useMemo(
    () => resolvedTargets.filter((item) => !isNoteFolderMarkdown(item, noteFolders)),
    [noteFolders, resolvedTargets],
  );

  const missingExplicitBreakdown = useMemo(
    () => eligibleTargets.length > 1 && eligibleTargets.some((item) => item.explicit_tags === undefined),
    [eligibleTargets],
  );

  const existingAcrossTargets = useMemo(
    () => collectExistingExplicitTags(eligibleTargets),
    [eligibleTargets],
  );
  const contentOnlyTags = useMemo(
    () => collectContentOnlyTags(eligibleTargets),
    [eligibleTargets],
  );

  const normalizedQuery = query.trim().replace(/^#/, '');
  const sharedTags = useSharedTags(userID, normalizedQuery, {
    enabled: open,
    limit: 8,
  });

  const excluded = useMemo(() => new Set(addTags), [addTags]);
  const options = useMemo(
    () => (open ? buildDriveTagPickerOptions(query, sharedTags.data ?? [], excluded) : []),
    [excluded, open, query, sharedTags.data],
  );

  useEffect(() => {
    setActiveIndex(0);
    setUserNavigated(false);
  }, [query, options.length]);

  function queueAddTag(raw: string): boolean {
    const norm = normalizeCanonicalTag(raw);
    if (!norm) {
      setError('Enter a valid tag (letters, numbers, -, _, or /; numeric-only tags are not allowed).');
      return false;
    }
    setError(undefined);
    setRemoveTags((prev) => prev.filter((t) => t !== norm));
    setAddTags((prev) => (prev.includes(norm) ? prev : [...prev, norm].sort()));
    setQuery('');
    requestAnimationFrame(() => inputRef.current?.focus());
    return true;
  }

  function toggleRemoveExisting(tag: string) {
    setAddTags((prev) => prev.filter((t) => t !== tag));
    setRemoveTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag].sort(),
    );
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;

    let finalAdd = [...addTags];
    let finalRemove = [...removeTags];
    if (query.trim()) {
      const norm = normalizeCanonicalTag(query);
      if (!norm) {
        setError('Enter a valid tag (letters, numbers, -, _, or /; numeric-only tags are not allowed).');
        return;
      }
      finalRemove = finalRemove.filter((t) => t !== norm);
      if (!finalAdd.includes(norm)) finalAdd = [...finalAdd, norm].sort();
    }
    if (finalAdd.length === 0 && finalRemove.length === 0) {
      setError('Choose or enter a tag to apply.');
      return;
    }
    setError(undefined);
    try {
      const result = await bulkUpdate.mutateAsync({
        itemIDs: targets.map((item) => item.id),
        add: finalAdd,
        remove: finalRemove,
        showHidden: showHidden || targets.some((item) => item.hidden),
      });
      onComplete?.(result);
      onClose();
    } catch (err) {
      setError(
        err instanceof APIError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Could not update tags.',
      );
    }
  }

  const title =
    targets.length === 1
      ? `Tag “${targets[0]!.name}”`
      : `Tag ${targets.length} selected items`;

  const popupVisible = open && options.length > 0;
  const activeOption = popupVisible ? options[Math.min(activeIndex, options.length - 1)] : undefined;
  const isDirty = pending || addTags.length > 0 || removeTags.length > 0 || query.trim().length > 0;

  return (
    <Dialog
      title={title}
      testID="drive-tag-action-dialog"
      dirty={isDirty}
      close={() => {
        if (pending) return false;
        onClose();
      }}
      initialFocus={inputRef}
    >
      <form className="drive-tag-dialog-form" onSubmit={(event) => void handleSubmit(event)}>
        {skippedCount > 0 && (
          <p className="drive-tags-note" role="status" data-testid="drive-tag-dialog-skipped-note">
            {skippedCount === 1
              ? '1 Markdown file in Notes will be skipped (managed in Notes).'
              : `${skippedCount} Markdown files in Notes will be skipped (managed in Notes).`}
          </p>
        )}

        <div className="drive-tag-input-wrap">
          <input
            ref={inputRef}
            type="text"
            className="drive-tag-input"
            value={query}
            disabled={pending}
            placeholder="Search or create #tag…"
            aria-label="Tag name"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={popupVisible}
            aria-controls={popupVisible ? listboxID : undefined}
            aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
            data-testid="drive-tag-dialog-input"
            onFocus={() => setOpen(true)}
            onChange={(event) => {
              setQuery(event.target.value);
              setError(undefined);
              setOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isIMEComposing(event)) {
                return;
              }
              if (popupVisible) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setUserNavigated(true);
                  setActiveIndex((idx) => (idx + 1) % options.length);
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setUserNavigated(true);
                  setActiveIndex((idx) => (idx - 1 + options.length) % options.length);
                  return;
                }
                if (event.key === 'Enter' && activeOption && (query.trim().length > 0 || userNavigated)) {
                  event.preventDefault();
                  queueAddTag(activeOption.path);
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpen(false);
                  return;
                }
              }
            }}
          />
          {popupVisible && (
            <ul
              id={listboxID}
              role="listbox"
              aria-label="Tag suggestions"
              className="drive-tag-suggest-list drive-tag-suggest-list-inline"
              data-testid="drive-tag-dialog-suggestions"
            >
              {options.map((option, idx) => {
                const selected = idx === Math.min(activeIndex, options.length - 1);
                return (
                  <li
                    key={option.key}
                    id={`${listboxID}-${option.key}`}
                    role="option"
                    aria-selected={selected}
                    className="drive-tag-suggest-option"
                    data-active={selected || undefined}
                    data-create={option.isCreate || undefined}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      queueAddTag(option.path);
                    }}
                    onMouseEnter={() => setActiveIndex(idx)}
                  >
                    {option.isCreate ? (
                      <>
                        <Plus size={12} aria-hidden="true" />
                        <span className="drive-tag-suggest-label">Create #{option.path}</span>
                      </>
                    ) : (
                      <>
                        <Hash size={12} aria-hidden="true" />
                        <span className="drive-tag-suggest-label">{option.path}</span>
                        {option.count !== undefined && (
                          <span className="drive-tag-suggest-count">{option.count}</span>
                        )}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {addTags.length > 0 && (
          <div className="drive-tag-dialog-section">
            <span className="drive-tag-dialog-label">Adding</span>
            <div className="drive-tag-chips" data-testid="drive-tag-dialog-adding">
              {addTags.map((tag) => (
                <span key={tag} className="tag-pill drive-tag-chip">
                  <bdi className="drive-tag-chip-label">#{tag}</bdi>
                  <button
                    type="button"
                    className="drive-tag-chip-remove"
                    aria-label={`Cancel adding #${tag}`}
                    onClick={() => setAddTags((prev) => prev.filter((t) => t !== tag))}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        {existingAcrossTargets.length > 0 && (
          <div className="drive-tag-dialog-section">
            <span className="drive-tag-dialog-label">Current tags (click × to remove)</span>
            <div className="drive-tag-chips" data-testid="drive-tag-dialog-existing">
              {existingAcrossTargets.map(([tag, count]) => {
                const removing = removeTags.includes(tag);
                return (
                  <span
                    key={tag}
                    className="tag-pill drive-tag-chip"
                    data-removing={removing || undefined}
                    data-testid={`drive-tag-dialog-existing-${tag}`}
                  >
                    <bdi className="drive-tag-chip-label">#{tag}</bdi>
                    {eligibleTargets.length > 1 && count < eligibleTargets.length && (
                      <span className="drive-tag-chip-partial">
                        {count}/{eligibleTargets.length}
                      </span>
                    )}
                    <button
                      type="button"
                      className="drive-tag-chip-remove"
                      aria-label={removing ? `Keep tag #${tag}` : `Remove tag #${tag}`}
                      data-testid={`drive-tag-dialog-remove-${tag}`}
                      onClick={() => toggleRemoveExisting(tag)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {missingExplicitBreakdown && existingAcrossTargets.length === 0 && (
          <p className="drive-tags-note" data-testid="drive-tag-dialog-search-note">
            Existing tags are not shown for multi-select search results; enter tags to add.
          </p>
        )}

        {contentOnlyTags.length > 0 && (
          <div className="drive-tag-dialog-section">
            <span className="drive-tag-dialog-label">From document text (read-only)</span>
            <div className="drive-tag-chips" data-testid="drive-tag-dialog-content">
              {contentOnlyTags.map((tag) => (
                <Tip key={tag} label={CONTENT_TAG_TOOLTIP}>
                  <span
                    className="tag-pill drive-tag-chip drive-tag-chip-readonly"
                    role="note"
                    data-source="content"
                    tabIndex={0}
                    title={CONTENT_TAG_TOOLTIP}
                    aria-label={`#${tag} — ${CONTENT_TAG_TOOLTIP}`}
                  >
                    <FileText size={11} className="drive-tag-source-icon" aria-hidden="true" />
                    <bdi className="drive-tag-chip-label">#{tag}</bdi>
                  </span>
                </Tip>
              ))}
            </div>
          </div>
        )}

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="drive-tag-dialog-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={pending}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            disabled={pending || (addTags.length === 0 && removeTags.length === 0 && !query.trim())}
            aria-busy={pending || undefined}
            data-testid="drive-tag-dialog-apply"
          >
            Apply
          </button>
        </div>
      </form>
    </Dialog>
  );
}
