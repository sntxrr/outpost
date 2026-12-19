import { Hash, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useSharedTags, type SharedTag } from '../api/tags';
import { Dialog } from '../components/ui/dialog';
import type { Task } from './api/types';
import { normalizeTag } from './quick-add-parser';
import './dialog/dialog.css';
import './tasks.css';

interface TagOption {
  key: string;
  path: string;
  count?: number;
  isCreate?: boolean;
}

function buildPickerOptions(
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
  const normalized = normalizeTag(query);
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

/**
 * Inline Tags editor for the Task dialog right column (`task-dialog.tsx`).
 * Backed by `GET /api/v1/tags` (shared across Notes & Tasks), autosaving every
 * add/remove immediately via `onChange`.
 */
export function TaskTagEditor({
  userID,
  tags,
  disabled,
  onChange,
}: {
  userID: string;
  tags: readonly string[];
  disabled?: boolean;
  onChange: (nextTags: string[]) => void;
}) {
  const listboxID = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [userNavigated, setUserNavigated] = useState(false);
  const [invalidHint, setInvalidHint] = useState<string | null>(null);

  const normalizedQuery = query.trim().replace(/^#/, '');
  const sharedTags = useSharedTags(userID, normalizedQuery, {
    enabled: open && !disabled,
    limit: 8,
  });

  const existingSet = useMemo(() => new Set(tags), [tags]);
  const options = useMemo(
    () => (open ? buildPickerOptions(query, sharedTags.data ?? [], existingSet) : []),
    [existingSet, open, query, sharedTags.data],
  );

  useEffect(() => {
    setActiveIndex(0);
    setUserNavigated(false);
  }, [query, options.length, open]);

  const addTag = (raw: string) => {
    const norm = normalizeTag(raw);
    if (!norm) {
      if (raw.trim()) {
        setInvalidHint('Use letters, numbers, -, _, or / for nested tags.');
      }
      return;
    }
    setInvalidHint(null);
    if (!existingSet.has(norm)) {
      const next = [...tags, norm].sort();
      onChange(next);
    }
    setQuery('');
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const removeTag = (tag: string) => {
    onChange(tags.filter((t) => t !== tag));
  };

  const popupVisible = open && !disabled && options.length > 0;
  const activeOption = popupVisible ? options[Math.min(activeIndex, options.length - 1)] : undefined;

  return (
    <div className="task-tag-editor" data-testid="task-dialog-tag-editor">
      {tags.length > 0 && (
        <div className="task-dialog-chips" data-testid="task-dialog-tags">
          {tags.map((tag) => (
            <span key={tag} className="tag-pill task-chip" data-testid={`task-dialog-tag-${tag}`}>
              <span>#{tag}</span>
              {!disabled && (
                <button
                  type="button"
                  className="task-chip-remove"
                  aria-label={`Remove tag #${tag}`}
                  data-testid={`task-dialog-tag-remove-${tag}`}
                  onClick={() => removeTag(tag)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {!disabled ? (
        <div className="task-tag-input-wrap">
          <input
            ref={inputRef}
            type="text"
            className="task-tag-input"
            value={query}
            placeholder={tags.length > 0 ? 'Add tag…' : 'Add #tag…'}
            aria-label="Add tag"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={popupVisible}
            aria-controls={popupVisible ? listboxID : undefined}
            aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
            data-testid="task-dialog-tag-input"
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onChange={(event) => {
              setQuery(event.target.value);
              setInvalidHint(null);
              setOpen(true);
            }}
            onKeyDown={(event) => {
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
              } else if (event.key === 'Backspace' && !query && tags.length > 0) {
                removeTag(tags[tags.length - 1]!);
              }
            }}
          />
          {popupVisible && (
            <ul
              id={listboxID}
              role="listbox"
              aria-label="Tag suggestions"
              className="tasks-tag-suggest-list"
              data-testid="task-dialog-tag-suggestions"
            >
              {options.map((option, idx) => {
                const selected = idx === Math.min(activeIndex, options.length - 1);
                return (
                  <li
                    key={option.key}
                    id={`${listboxID}-${option.key}`}
                    role="option"
                    aria-selected={selected}
                    className="tasks-tag-suggest-option"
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
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        tags.length === 0 && <span className="task-dialog-none">No tags</span>
      )}

      {invalidHint && (
        <p className="tasks-quick-add-hint" role="alert">
          {invalidHint}
        </p>
      )}
    </div>
  );
}

/**
 * Modal tag picker opened from Card/List right-click menu ("Add tag…"),
 * Task dialog menu ("Add tag…"), and the multi-selection bulk bar ("Tag").
 */
export function TaskTagActionDialog({
  userID,
  targets,
  pending,
  onApply,
  onClose,
}: {
  userID: string;
  targets: readonly Task[];
  pending: boolean;
  onApply: (addTags: string[], removeTags: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const listboxID = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(true);
  const [activeIndex, setActiveIndex] = useState(0);
  const [addTags, setAddTags] = useState<string[]>([]);
  const [removeTags, setRemoveTags] = useState<string[]>([]);
  const [error, setError] = useState<string>();

  const existingAcrossTargets = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of targets) {
      for (const tag of task.tags ?? []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [targets]);

  const normalizedQuery = query.trim().replace(/^#/, '');
  const sharedTags = useSharedTags(userID, normalizedQuery, {
    enabled: open,
    limit: 8,
  });

  const excluded = useMemo(() => new Set(addTags), [addTags]);
  const options = useMemo(
    () => (open ? buildPickerOptions(query, sharedTags.data ?? [], excluded) : []),
    [excluded, open, query, sharedTags.data],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, options.length]);

  const queueAddTag = (raw: string): boolean => {
    const norm = normalizeTag(raw);
    if (!norm) {
      setError('Enter a valid tag (letters, numbers, -, _, or /).');
      return false;
    }
    setError(undefined);
    setRemoveTags((prev) => prev.filter((t) => t !== norm));
    setAddTags((prev) => (prev.includes(norm) ? prev : [...prev, norm].sort()));
    setQuery('');
    requestAnimationFrame(() => inputRef.current?.focus());
    return true;
  };

  const toggleRemoveExisting = (tag: string) => {
    setAddTags((prev) => prev.filter((t) => t !== tag));
    setRemoveTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag].sort(),
    );
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;

    let finalAdd = [...addTags];
    let finalRemove = [...removeTags];
    if (query.trim()) {
      const norm = normalizeTag(query);
      if (!norm) {
        setError('Enter a valid tag (letters, numbers, -, _, or /).');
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
      await onApply(finalAdd, finalRemove);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update tags.');
    }
  };

  const title =
    targets.length === 1
      ? `Add tag to ${targets[0]!.ref}`
      : `Tag ${targets.length} selected tasks`;

  const popupVisible = open && options.length > 0;
  const activeOption = popupVisible ? options[Math.min(activeIndex, options.length - 1)] : undefined;

  const isDirty = pending || addTags.length > 0 || removeTags.length > 0 || query.trim().length > 0;

  return (
    <Dialog
      title={title}
      testID="tasks-tag-action-dialog"
      dirty={isDirty}
      close={() => {
        if (!pending) onClose();
      }}
      initialFocus={inputRef}
    >
      <form className="tasks-tag-dialog-form" onSubmit={(event) => void handleSubmit(event)}>
        <div className="task-tag-input-wrap">
          <input
            ref={inputRef}
            type="text"
            className="task-tag-input"
            value={query}
            disabled={pending}
            placeholder="Search or create #tag…"
            aria-label="Tag name"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={popupVisible}
            aria-controls={popupVisible ? listboxID : undefined}
            aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
            data-testid="tasks-tag-dialog-input"
            onFocus={() => setOpen(true)}
            onChange={(event) => {
              setQuery(event.target.value);
              setError(undefined);
              setOpen(true);
            }}
            onKeyDown={(event) => {
              if (popupVisible) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setActiveIndex((idx) => (idx + 1) % options.length);
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActiveIndex((idx) => (idx - 1 + options.length) % options.length);
                  return;
                }
                if (event.key === 'Tab' && activeOption) {
                  event.preventDefault();
                  queueAddTag(activeOption.path);
                  return;
                }
                if (event.key === 'Enter' && query.trim() && activeOption) {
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
              className="tasks-tag-suggest-list tasks-tag-suggest-list-inline"
              data-testid="tasks-tag-dialog-suggestions"
            >
              {options.map((option, idx) => {
                const selected = idx === Math.min(activeIndex, options.length - 1);
                return (
                  <li
                    key={option.key}
                    id={`${listboxID}-${option.key}`}
                    role="option"
                    aria-selected={selected}
                    className="tasks-tag-suggest-option"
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
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {addTags.length > 0 && (
          <div className="tasks-tag-dialog-section">
            <span className="task-field-label">Adding</span>
            <div className="task-dialog-chips" data-testid="tasks-tag-dialog-adding">
              {addTags.map((tag) => (
                <span key={tag} className="tag-pill task-chip">
                  <span>#{tag}</span>
                  <button
                    type="button"
                    className="task-chip-remove"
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
          <div className="tasks-tag-dialog-section">
            <span className="task-field-label">Current tags (click × to remove)</span>
            <div className="task-dialog-chips" data-testid="tasks-tag-dialog-existing">
              {existingAcrossTargets.map(([tag]) => {
                const removing = removeTags.includes(tag);
                return (
                  <span
                    key={tag}
                    className="tag-pill task-chip"
                    data-removing={removing || undefined}
                  >
                    <span>#{tag}</span>
                    <button
                      type="button"
                      className="task-chip-remove"
                      aria-label={removing ? `Keep tag #${tag}` : `Remove tag #${tag}`}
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

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="confirm-dialog-actions">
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
            data-testid="tasks-tag-dialog-apply"
          >
            Apply
          </button>
        </div>
      </form>
    </Dialog>
  );
}
