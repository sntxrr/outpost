import { useQuery } from '@tanstack/react-query';
import {
  BookOpen,
  Calendar,
  ContactRound,
  File as FileIcon,
  FolderOpen,
  Link2,
  Mail,
  Search,
  SquareCheckBig,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import type { Item as DriveItem } from '../drive/listing';
import {
  formatShortDate,
  getDateTimePreferences,
  subscribeDateTimePreferences,
  type DateTimePrefsInput,
} from '../lib/date-time';
import { PHONE_OVERLAY_CLASSES } from '../lib/overlay-history';
import { useRecentItems } from '../shell/recent-items';
import { searchWorkspaceLinks } from './api/links';
import type { TaskLink, TaskLinkKind } from './api/types';
import {
  ALL_LINK_KINDS,
  KIND_GROUP_LABELS,
  LINK_KIND_FILTERS,
  linkKey,
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
  type LinkCandidate,
  type LinkCandidateGroup,
  type LinkKindFilter,
} from './link-candidates';
import { usePhoneNativeSheet } from './use-phone-native-sheet';
import './link-picker.css';

export {
  LINK_KIND_FILTERS,
  linkKey,
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
  type LinkCandidate,
  type LinkCandidateGroup,
  type LinkKindFilter,
};

const LazyDriveItemPicker = lazyComponent(() =>
  import('../drive/item-picker').then((m) => ({ default: m.DriveItemPicker })),
);

export function TaskLinkIcon({ kind, size = 14 }: { kind: TaskLinkKind; size?: number }) {
  switch (kind) {
    case 'email':
      return <Mail size={size} aria-hidden="true" />;
    case 'event':
      return <Calendar size={size} aria-hidden="true" />;
    case 'note':
      return <BookOpen size={size} aria-hidden="true" />;
    case 'file':
      return <FileIcon size={size} aria-hidden="true" />;
    case 'contact':
      return <ContactRound size={size} aria-hidden="true" />;
    case 'task':
      return <SquareCheckBig size={size} aria-hidden="true" />;
  }
}

export function formatDeletedEmailSnapshot(link: TaskLink, timeZone?: string, prefs?: DateTimePrefsInput): string {
  const subject = link.title.trim() || '(No subject)';
  const parts = [subject];
  if (link.sender?.trim()) parts.push(link.sender.trim());
  if (link.date?.trim()) {
    const raw = link.date.trim();
    const formatted = formatShortDate(raw, timeZone ? { ...prefs, timezone: timeZone } : prefs);
    parts.push(formatted || raw);
  }
  return parts.join(', ');
}

export interface TaskLinksSectionProps {
  userID: string;
  taskID?: string;
  links: readonly TaskLink[];
  timezone?: string;
  disabled?: boolean;
  onAddLink: (candidate: LinkCandidate) => void;
  onRemoveLink: (link: TaskLink) => void;
  onOpenLink?: (link: TaskLink) => Promise<void> | void;
}

export function TaskLinksSection({
  userID,
  taskID,
  links,
  timezone,
  disabled = false,
  onAddLink,
  onRemoveLink,
  onOpenLink,
}: TaskLinksSectionProps) {
  const dateTimePrefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);

  const linkedKeys = useMemo(
    () => new Set(links.map((l) => linkKey(l.kind, l.target_id))),
    [links],
  );

  const handleOpen = async (link: TaskLink) => {
    if (!onOpenLink || link.status === 'deleted') return;
    const key = linkKey(link.kind, link.target_id);
    if (resolvingKey) return;
    setResolvingKey(key);
    try {
      await onOpenLink(link);
    } finally {
      setResolvingKey(null);
    }
  };

  return (
    <div className="task-links-section" data-testid="task-links-section">
      {links.length > 0 && (
        <ul className="task-dialog-links" data-testid="task-dialog-links">
          {links.map((link) => {
            const key = linkKey(link.kind, link.target_id);
            const isDeleted = link.status === 'deleted';
            const isInTrash = link.status === 'in_trash';
            const isResolving = resolvingKey === key;
            const label =
              isDeleted && link.kind === 'email'
                ? formatDeletedEmailSnapshot(link, timezone, dateTimePrefs)
                : link.title || (link.kind === 'email' ? '(No subject)' : link.target_id);
            const removeLabel = `Remove link to ${link.title || link.target_id}`;

            return (
              <li
                key={key}
                data-kind={link.kind}
                data-status={link.status}
                data-testid={`task-link-${link.kind}-${link.target_id}`}
              >
                {isDeleted ? (
                  <span className="task-link-deleted">
                    <TaskLinkIcon kind={link.kind} size={link.kind === 'contact' ? 13 : 14} />
                    {link.kind === 'email' ? (
                      <>
                        <span className="task-link-state" data-status="deleted">
                          Deleted
                        </span>
                        <span className="task-link-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="task-link-title" title={label}>
                          {label}
                        </span>
                      </>
                    ) : (
                      <>
                        {link.kind === 'task' && link.task_ref && (
                          <span className="task-link-ref">{link.task_ref}</span>
                        )}
                        <span className="task-link-title" title={label}>
                          {label}
                        </span>
                        <span className="task-link-state" data-status="deleted">
                          Deleted
                        </span>
                      </>
                    )}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="task-link-open"
                    disabled={!onOpenLink || isResolving}
                    data-testid={`task-link-open-${link.kind}-${link.target_id}`}
                    onClick={() => void handleOpen(link)}
                  >
                    <TaskLinkIcon kind={link.kind} size={14} />
                    {link.kind === 'task' && link.task_ref && (
                      <span className="task-link-ref">{link.task_ref}</span>
                    )}
                    <span className="task-link-title" title={label}>
                      {label}
                    </span>
                    {isInTrash && (
                      <span className="task-link-state" data-status="in_trash">
                        In Trash
                      </span>
                    )}
                  </button>
                )}
                {!disabled && (
                  <button
                    type="button"
                    className="task-link-remove"
                    aria-label={removeLabel}
                    data-testid={`task-link-remove-${link.kind}-${link.target_id}`}
                    onClick={() => onRemoveLink(link)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!disabled && !pickerOpen && (
        <button
          ref={addButtonRef}
          type="button"
          className="task-dialog-add-link"
          data-testid="task-add-link-button"
          onClick={() => setPickerOpen(true)}
        >
          <Link2 size={14} aria-hidden="true" />
          <span>Add link</span>
        </button>
      )}

      {!disabled && pickerOpen && (
        <TaskLinkPicker
          userID={userID}
          taskID={taskID}
          timezone={timezone}
          linkedKeys={linkedKeys}
          onPick={(candidate) => {
            onAddLink(candidate);
            setPickerOpen(false);
            requestAnimationFrame(() => addButtonRef.current?.focus());
          }}
          onClose={() => {
            setPickerOpen(false);
            requestAnimationFrame(() => addButtonRef.current?.focus());
          }}
        />
      )}
    </div>
  );
}

interface TaskLinkPickerProps {
  userID: string;
  taskID?: string;
  timezone?: string;
  linkedKeys: ReadonlySet<string>;
  onPick: (candidate: LinkCandidate) => void;
  onClose: () => void;
}

function TaskLinkPicker({
  userID,
  taskID,
  timezone,
  linkedKeys,
  onPick,
  onClose,
}: TaskLinkPickerProps) {
  const listboxID = useId();
  const driveHeadingID = useId();
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeKind, setActiveKind] = useState<LinkKindFilter>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const [driveOpen, setDriveOpen] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const driveDialogRef = useRef<HTMLDialogElement | null>(null);
  const [driveDialogEl, setDriveDialogEl] = useState<HTMLDialogElement | null>(null);
  const pressedOutsideDriveRef = useRef(false);

  const setDriveDialogNode = useCallback((node: HTMLDialogElement | null) => {
    driveDialogRef.current = node;
    setDriveDialogEl(node);
  }, []);

  const { isPhone, canBackdropDismiss: canDriveBackdropDismiss } = usePhoneNativeSheet({
    open: driveOpen,
    dialogEl: driveDialogEl,
    onClose: () => setDriveOpen(false),
  });

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 150);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const dialog = driveDialogRef.current;
    if (!dialog) return;
    if (driveOpen && !dialog.open) {
      dialog.showModal();
    } else if (!driveOpen && dialog.open) {
      dialog.close();
    }
  }, [driveOpen]);

  const recentItems = useRecentItems(userID);
  const searchKinds = useMemo<readonly TaskLinkKind[]>(
    () => (activeKind === 'all' ? ALL_LINK_KINDS : [activeKind]),
    [activeKind],
  );
  const searchLimit = activeKind === 'all' ? 8 : 15;

  const searchQuery = useQuery({
    queryKey: ['tasks', userID, 'link-search', debouncedQuery, searchKinds.join(','), searchLimit, timezone ?? ''],
    enabled: debouncedQuery.length > 0,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      searchWorkspaceLinks(
        {
          q: debouncedQuery,
          kinds: searchKinds,
          limit: searchLimit,
          timezone,
        },
        signal,
      ),
  });

  const isEmptyQuery = query.trim().length === 0;

  const recentCandidates = useMemo(
    () =>
      isEmptyQuery
        ? mapRecentItemsToLinkCandidates(recentItems, {
            excludeTaskID: taskID,
            linkedKeys,
            filterKind: activeKind,
          })
        : [],
    [activeKind, isEmptyQuery, linkedKeys, recentItems, taskID],
  );

  const dateTimePrefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const searchGroups = useMemo(
    () =>
      !isEmptyQuery && searchQuery.data
        ? mapSearchResultsToLinkCandidates(searchQuery.data, {
            excludeTaskID: taskID,
            linkedKeys,
            filterKind: activeKind,
            timezone,
            dateTimePrefs,
          })
        : [],
    [activeKind, dateTimePrefs, isEmptyQuery, linkedKeys, searchQuery.data, taskID, timezone],
  );

  const flatOptions = useMemo<LinkCandidate[]>(
    () => (isEmptyQuery ? recentCandidates : searchGroups.flatMap((g) => g.items)),
    [isEmptyQuery, recentCandidates, searchGroups],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [debouncedQuery, activeKind, flatOptions.length]);

  const clampedIndex = flatOptions.length > 0 ? Math.min(activeIndex, flatOptions.length - 1) : -1;
  const activeOption = clampedIndex >= 0 ? flatOptions[clampedIndex] : undefined;

  const handleDrivePick = (item: DriveItem) => {
    setDriveOpen(false);
    if (linkedKeys.has(linkKey('file', item.id))) {
      onClose();
      return;
    }
    onPick({
      kind: 'file',
      targetID: item.id,
      title: item.name,
      subtitle: item.path || undefined,
    });
  };

  return (
    <div className="task-link-picker" data-testid="task-link-picker">
      <div className="task-link-picker-input-row">
        <div className="task-link-picker-input-wrap">
          <Search size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            className="task-link-picker-input"
            placeholder="Search emails, events, notes, files, contacts, tasks…"
            aria-label="Search items to link"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={flatOptions.length > 0}
            aria-controls={flatOptions.length > 0 ? listboxID : undefined}
            aria-activedescendant={
              activeOption ? `${listboxID}-${activeOption.kind}-${activeOption.targetID}` : undefined
            }
            data-testid="task-link-picker-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                if (flatOptions.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  setActiveIndex((idx) => (idx + 1) % flatOptions.length);
                }
                return;
              }
              if (event.key === 'ArrowUp') {
                if (flatOptions.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  setActiveIndex((idx) => (idx - 1 + flatOptions.length) % flatOptions.length);
                }
                return;
              }
              if (event.key === 'Enter') {
                if (activeOption) {
                  event.preventDefault();
                  event.stopPropagation();
                  onPick(activeOption);
                }
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            }}
          />
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Close link picker"
          data-testid="task-link-picker-close"
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <div
        className="task-link-kind-filters"
        role="group"
        aria-label="Filter by kind"
        data-testid="task-link-kind-filters"
      >
        {LINK_KIND_FILTERS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className="task-link-kind-pill"
            aria-pressed={activeKind === opt.value}
            data-testid={`task-link-kind-${opt.value}`}
            onClick={() => {
              setActiveKind(opt.value);
              inputRef.current?.focus();
            }}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {isEmptyQuery ? (
        recentCandidates.length > 0 ? (
          <div
            id={listboxID}
            role="listbox"
            aria-label="Link matches"
            className="task-link-picker-results"
            data-testid="task-link-picker-results"
          >
            <div
              role="group"
              aria-labelledby={`${listboxID}-recent-heading`}
              data-testid="task-link-recent-list"
            >
              <div id={`${listboxID}-recent-heading`} className="task-link-picker-group-title">
                Recently opened
              </div>
              <ul role="presentation" className="task-link-picker-list">
                {recentCandidates.map((item, idx) => {
                  const selected = idx === clampedIndex;
                  const optionID = `${listboxID}-${item.kind}-${item.targetID}`;
                  return (
                    <li
                      key={linkKey(item.kind, item.targetID)}
                      id={optionID}
                      role="option"
                      aria-selected={selected}
                      className="task-link-picker-option"
                      data-active={selected || undefined}
                      data-kind={item.kind}
                      data-testid={`task-link-option-${item.kind}-${item.targetID}`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        onPick(item);
                      }}
                      onMouseEnter={() => setActiveIndex(idx)}
                    >
                      <TaskLinkIcon kind={item.kind} size={14} />
                      <span className="task-link-picker-option-main">
                        <span className="task-link-picker-option-title">
                          {item.taskRef ? `${item.taskRef} ${item.title}` : item.title}
                        </span>
                        {item.subtitle && (
                          <span className="task-link-picker-option-sub">{item.subtitle}</span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        ) : (
          <p className="task-link-picker-empty" role="status" data-testid="task-link-picker-empty">
            {activeKind === 'all'
              ? 'Type to search across your Workspace.'
              : `No recent ${KIND_GROUP_LABELS[activeKind].toLowerCase()} items. Type to search.`}
          </p>
        )
      ) : searchQuery.isPending || query.trim() !== debouncedQuery ? (
        <p className="task-link-picker-empty" role="status">
          Searching…
        </p>
      ) : searchQuery.isError ? (
        <p className="task-link-picker-empty" role="alert">
          Could not search items.
        </p>
      ) : searchGroups.length === 0 ? (
        <p className="task-link-picker-empty" role="status" data-testid="task-link-picker-empty">
          No matching items.
        </p>
      ) : (
        <div
          id={listboxID}
          role="listbox"
          aria-label="Link matches"
          className="task-link-picker-results"
          data-testid="task-link-picker-results"
        >
          {(() => {
            let flatIdx = 0;
            return searchGroups.map((group) => {
              const groupHeadingID = `${listboxID}-group-${group.kind}`;
              return (
                <div
                  key={group.kind}
                  role="group"
                  aria-labelledby={groupHeadingID}
                  data-testid={`task-link-group-${group.kind}`}
                >
                  <div id={groupHeadingID} className="task-link-picker-group-title">
                    {group.label}
                  </div>
                  <ul role="presentation" className="task-link-picker-list">
                    {group.items.map((item) => {
                      const idx = flatIdx++;
                      const selected = idx === clampedIndex;
                      const optionID = `${listboxID}-${item.kind}-${item.targetID}`;
                      return (
                        <li
                          key={linkKey(item.kind, item.targetID)}
                          id={optionID}
                          role="option"
                          aria-selected={selected}
                          className="task-link-picker-option"
                          data-active={selected || undefined}
                          data-kind={item.kind}
                          data-testid={`task-link-option-${item.kind}-${item.targetID}`}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            onPick(item);
                          }}
                          onMouseEnter={() => setActiveIndex(idx)}
                        >
                          <TaskLinkIcon kind={item.kind} size={14} />
                          <span className="task-link-picker-option-main">
                            <span className="task-link-picker-option-title">
                              {item.taskRef ? `${item.taskRef} ${item.title}` : item.title}
                            </span>
                            {item.subtitle && (
                              <span className="task-link-picker-option-sub">{item.subtitle}</span>
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            });
          })()}
        </div>
      )}

      <div className="task-link-picker-footer">
        <button
          type="button"
          className="task-link-browse-drive"
          data-testid="task-link-browse-drive"
          onClick={() => setDriveOpen(true)}
        >
          <FolderOpen size={14} aria-hidden="true" />
          <span>Browse Drive…</span>
        </button>
      </div>

      <dialog
        ref={setDriveDialogNode}
        className={`task-link-drive-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
        data-phone-form={isPhone ? 'sheet' : undefined}
        data-testid="task-link-drive-dialog"
        aria-labelledby={driveHeadingID}
        onKeyDown={(event) => event.stopPropagation()}
        onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setDriveOpen(false);
        }}
        onClose={(event) => {
          event.stopPropagation();
          if (driveOpen) setDriveOpen(false);
        }}
        onPointerDown={(event) => {
          if (!canDriveBackdropDismiss || event.target !== event.currentTarget) {
            pressedOutsideDriveRef.current = false;
            return;
          }
          const r = event.currentTarget.getBoundingClientRect();
          pressedOutsideDriveRef.current =
            event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
        }}
        onPointerUp={(event) => {
          const wasOutside = pressedOutsideDriveRef.current;
          pressedOutsideDriveRef.current = false;
          if (!canDriveBackdropDismiss || !wasOutside || event.target !== event.currentTarget) return;
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
            setDriveOpen(false);
          }
        }}
      >
        {driveOpen && (
          <>
            <div
              className={PHONE_OVERLAY_CLASSES.handle}
              aria-hidden="true"
              data-testid="task-link-drive-dialog-handle"
            />
            <div className="task-link-drive-dialog-head">
              <h2 id={driveHeadingID}>Browse Drive</h2>
              <button
                type="button"
                className="icon-button"
                aria-label="Close Browse Drive"
                onClick={() => setDriveOpen(false)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="task-link-drive-dialog-body">
              <LazyBoundary
                label="Drive picker"
                fallback={<p className="muted" role="status">Loading Drive…</p>}
                resetKey={driveOpen}
                onError={() => setDriveOpen(false)}
              >
                <LazyDriveItemPicker
                  userID={userID}
                  selection="file"
                  confirmLabel="Link file"
                  rememberAs="tasks-link-drive"
                  itemHint={(item) => (linkedKeys.has(linkKey('file', item.id)) ? 'Linked' : undefined)}
                  close={() => setDriveOpen(false)}
                  submit={handleDrivePick}
                />
              </LazyBoundary>
            </div>
          </>
        )}
      </dialog>
    </div>
  );
}
