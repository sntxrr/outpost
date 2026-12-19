import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ListPlus, ListTodo, Plus, Search, X } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { showToast } from '../components/ui/toast';
import { PHONE_OVERLAY_CLASSES } from '../lib/overlay-history';
import { useRecentItems, type RecentItem } from '../shell/recent-items';
import { requestWorkbenchQuickAdd, useWorkbenchStore } from '../workbench/workbench-store';
import { formatDueDate, formatTaskTime, isTaskEffectivelyDone } from './api/format';
import { toTaskLinkInputs, useLinkedTasks } from './api/links';
import { patchTaskRequest } from './api/mutations';
import {
  getTaskRequest,
  searchTasksRequest,
  useLocalToday,
  useTasksCalendarPrefs,
  useTasksList,
} from './api/queries';
import type { Task, TaskLinkInput, TaskLinkKind, TaskSearchHit } from './api/types';
import { TaskLinkIcon } from './link-picker';
import type { TaskQuickAddPrefill } from './quick-add';
import { usePhoneNativeSheet } from './use-phone-native-sheet';
import './add-to-tasks.css';

export type CrossPillarLinkKind = Exclude<TaskLinkKind, 'task'>;

export interface AddToTasksTarget {
  kind: CrossPillarLinkKind;
  id: string;
  title: string;
  /**
   * True when triggered from a Calendar Birthday entry (ADR-0030): links to the
   * Contact and prefills the birthday title rather than "Waiting on @Name".
   */
  isBirthday?: boolean;
}

/**
 * Extension slot for #602 (event/birthday-following tasks): allows Calendar
 * events and birthdays to supply dueDate, a "Shows" lead-time chip, and follow
 * payload fields without rewriting AddToTasksMenu.
 */
export type AddToTasksQuickAddExtra = Pick<
  TaskQuickAddPrefill,
  'dueDate' | 'dueTime' | 'extraChips' | 'createExtras'
>;

export interface TaskSurfaceNotice {
  message: string;
  detail?: string;
  undo?: () => void;
}

export interface AddToTasksControllerOptions {
  /** Extension slot for #602's "Shows" lead-time chip & follow payload on Calendar events/birthdays. */
  extraQuickAdd?: AddToTasksQuickAddExtra | (() => AddToTasksQuickAddExtra | undefined);
  /** Runs before focusing Workbench quick-add (e.g. closing an open lightbox or popover). */
  onBeforeNewTask?: () => void;
  /** Runs before opening the "Add to a task…" picker (e.g. closing a phone Sheet or Popover). */
  onBeforeExistingPicker?: () => void;
  /** Runs after a link is appended to an existing task. */
  onLinked?: (task: Task) => void;
  /**
   * Optional surface-local notice handler (used inside modal `<dialog>` top-layer
   * surfaces such as DriveLightbox where `ToastHost` sits behind the backdrop).
   */
  onNotice?: (notice: TaskSurfaceNotice) => void;
}

export function isTaskPickerSearchSettled(query: string, debouncedQuery: string): boolean {
  return query.trim() === debouncedQuery;
}

export interface AddToTasksMenuProps extends AddToTasksControllerOptions {
  userID: string;
  target: AddToTasksTarget;
  /**
   * Visual trigger style matched to each Pillar's chrome:
   * - `icon`: IconButton (Mail toolbar, Calendar popover actions, Notes toolbar)
   * - `button`: secondary-button with icon + label (Drive Lightbox, Calendar birthday popover)
   * - `compact`: compact subtle pill button beside section headings
   * - `contact-action`: matches ContactCard's `.contact-quick-action` buttons
   */
  variant?: 'icon' | 'button' | 'compact' | 'contact-action';
  label?: string;
  side?: 'right' | 'bottom' | 'top';
  align?: 'start' | 'center' | 'end';
  disabled?: boolean;
  className?: string;
  testID?: string;
  /** Optional portal container when mounted inside a modal `<dialog>` (e.g. Drive Lightbox). */
  portalContainer?: HTMLElement | null;
}

export interface TaskPickerCandidate {
  id: string;
  ref: string;
  title: string;
  parentTitle?: string;
  columnName?: string;
  dueDate?: string;
  dueTime?: string;
  done: boolean;
  alreadyLinked: boolean;
}

export interface TaskPickerEmptyState {
  today: TaskPickerCandidate[];
  recent: TaskPickerCandidate[];
  fallback: TaskPickerCandidate[];
}

export function buildAddToTasksPrefill(
  target: AddToTasksTarget,
  extra?: AddToTasksQuickAddExtra,
): TaskQuickAddPrefill {
  const cleanTitle = target.title.trim() || defaultTargetTitle(target.kind);
  const base: TaskQuickAddPrefill =
    target.kind === 'contact' && !target.isBirthday
      ? {
          title: `Waiting on @${cleanTitle}`,
          waitingOn: [{ kind: 'contact', targetID: target.id, label: cleanTitle }],
        }
      : {
          title: cleanTitle,
          links: [{ kind: target.kind, targetID: target.id, title: cleanTitle }],
        };

  if (!extra) return base;
  return {
    ...base,
    ...(extra.dueDate ? { dueDate: extra.dueDate } : {}),
    ...(extra.dueTime ? { dueTime: extra.dueTime } : {}),
    ...(extra.extraChips?.length ? { extraChips: extra.extraChips } : {}),
    ...(extra.createExtras ? { createExtras: extra.createExtras } : {}),
  };
}

function defaultTargetTitle(kind: CrossPillarLinkKind): string {
  switch (kind) {
    case 'email':
      return '(No subject)';
    case 'event':
      return 'Untitled event';
    case 'note':
      return 'Untitled note';
    case 'file':
      return 'Untitled file';
    case 'contact':
      return 'Unnamed contact';
  }
}

export function appendTaskLink(
  existing: readonly Pick<TaskLinkInput, 'kind' | 'target_id'>[],
  addition: TaskLinkInput,
): { links: TaskLinkInput[]; alreadyPresent: boolean } {
  const normalized = toTaskLinkInputs(existing);
  const targetID = addition.target_id.trim();
  const alreadyPresent = normalized.some(
    (entry) => entry.kind === addition.kind && entry.target_id === targetID,
  );
  if (alreadyPresent || !targetID) {
    return { links: normalized, alreadyPresent };
  }
  return {
    links: toTaskLinkInputs([...normalized, { kind: addition.kind, target_id: targetID }]),
    alreadyPresent: false,
  };
}

export function removeTaskLink(
  existing: readonly Pick<TaskLinkInput, 'kind' | 'target_id'>[],
  target: TaskLinkInput,
): TaskLinkInput[] {
  const targetID = target.target_id.trim();
  return toTaskLinkInputs(
    existing.filter((entry) => !(entry.kind === target.kind && entry.target_id === targetID)),
  );
}

function taskToCandidate(
  task: Task,
  today: string,
  linkedTaskIDs: ReadonlySet<string>,
  columnNameByID?: ReadonlyMap<string, string>,
): TaskPickerCandidate {
  return {
    id: task.id,
    ref: task.ref,
    title: task.title,
    parentTitle: task.parent_title,
    columnName: columnNameByID?.get(task.column_id),
    dueDate: task.due_date,
    dueTime: task.due_time,
    done: isTaskEffectivelyDone(task, today),
    alreadyLinked: linkedTaskIDs.has(task.id),
  };
}

function hitToCandidate(
  hit: TaskSearchHit,
  linkedTaskIDs: ReadonlySet<string>,
): TaskPickerCandidate {
  return {
    id: hit.id,
    ref: hit.ref,
    title: hit.title,
    parentTitle: hit.parent_title,
    columnName: hit.column_name,
    dueDate: hit.due_date,
    dueTime: hit.due_time,
    done: hit.is_done,
    alreadyLinked: linkedTaskIDs.has(hit.id),
  };
}

function isActiveNonArchived(task: Pick<Task, 'archived_at' | 'deleted_at'>): boolean {
  return !task.archived_at && !task.deleted_at;
}

export function buildTaskPickerEmptyState(params: {
  todayTasks: readonly Task[];
  boardTasks: readonly Task[];
  recentItems: readonly RecentItem[];
  linkedTaskIDs: ReadonlySet<string>;
  today?: string;
  columnNameByID?: ReadonlyMap<string, string>;
}): TaskPickerEmptyState {
  const todayStr = params.today ?? '';
  const activeBoardByID = new Map<string, Task>();
  for (const task of params.boardTasks) {
    if (!isActiveNonArchived(task)) continue;
    activeBoardByID.set(task.id, task);
    for (const sub of task.subtasks ?? []) {
      if (isActiveNonArchived(sub)) {
        activeBoardByID.set(sub.id, sub);
      }
    }
  }

  const seen = new Set<string>();
  const todayList: TaskPickerCandidate[] = [];
  for (const task of params.todayTasks) {
    if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
    seen.add(task.id);
    todayList.push(taskToCandidate(task, todayStr, params.linkedTaskIDs, params.columnNameByID));
  }

  const recentList: TaskPickerCandidate[] = [];
  for (const item of params.recentItems) {
    if (item.kind !== 'task' || seen.has(item.id)) continue;
    const live = activeBoardByID.get(item.id);
    if (!live) continue;
    seen.add(live.id);
    recentList.push(taskToCandidate(live, todayStr, params.linkedTaskIDs, params.columnNameByID));
    if (recentList.length >= 8) break;
  }

  const fallback: TaskPickerCandidate[] = [];
  if (todayList.length === 0 && recentList.length === 0) {
    for (const task of params.boardTasks) {
      if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
      seen.add(task.id);
      fallback.push(taskToCandidate(task, todayStr, params.linkedTaskIDs, params.columnNameByID));
      if (fallback.length >= 8) break;
    }
  }

  return { today: todayList, recent: recentList, fallback };
}

export interface AddToExistingTaskDialogProps {
  userID: string;
  target: AddToTasksTarget | null;
  open: boolean;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onLinked?: (task: Task) => void;
  onNotice?: (notice: TaskSurfaceNotice) => void;
}

export function AddToExistingTaskDialog({
  userID,
  target,
  open,
  returnFocusTo,
  onClose,
  onLinked,
  onNotice,
}: AddToExistingTaskDialogProps) {
  const queryClient = useQueryClient();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pressedOutsideRef = useRef(false);
  const wasOpenRef = useRef(false);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const headingID = useId();
  const listboxID = useId();

  const setDialogNode = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setDialogEl(node);
  }, []);

  const { timezone, timeFormat } = useTasksCalendarPrefs(userID);
  const today = useLocalToday(userID, timezone);
  const recentItems = useRecentItems(userID);

  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [linkingID, setLinkingID] = useState<string | null>(null);

  const { isPhone, canBackdropDismiss } = usePhoneNativeSheet({
    open,
    dialogEl,
    dirty: Boolean(linkingID) ? true : undefined,
    onClose,
  });

  useEffect(() => {
    if (open) {
      returnFocusRef.current =
        returnFocusTo ??
        (document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement
          : null);
    } else {
      setQuery('');
      setDebouncedQuery('');
      setActiveIndex(0);
      setLinkingID(null);
    }
  }, [open, returnFocusTo]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 120);
    return () => window.clearTimeout(timer);
  }, [query]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      wasOpenRef.current = true;
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open) {
      if (dialog.open) {
        dialog.close();
      }
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const restoreTarget = returnFocusRef.current;
        returnFocusRef.current = null;
        if (restoreTarget && restoreTarget.isConnected) {
          requestAnimationFrame(() => {
            if (restoreTarget.isConnected && (!document.activeElement || document.activeElement === document.body)) {
              restoreTarget.focus();
            }
          });
        }
      }
    }
  }, [open]);

  const effectiveTarget = target;
  const linkedQuery = useLinkedTasks(userID, effectiveTarget?.kind ?? 'note', effectiveTarget?.id, {
    enabled: open && Boolean(effectiveTarget),
  });
  const todayQuery = useTasksList(userID, 'today', { enabled: open && Boolean(effectiveTarget) });
  const boardQuery = useTasksList(userID, 'board', { enabled: open && Boolean(effectiveTarget) });

  const trimmedQuery = query.trim();
  const searchSettled = isTaskPickerSearchSettled(query, debouncedQuery);

  const searchQuery = useQuery({
    queryKey: ['tasks', userID, 'add-to-task-search', debouncedQuery, timezone],
    enabled: open && Boolean(effectiveTarget) && debouncedQuery.length > 0,
    staleTime: 5_000,
    queryFn: ({ signal }) => searchTasksRequest({ q: debouncedQuery, timezone, limit: 20 }, signal),
  });

  const linkedTaskIDs = useMemo(() => {
    const set = new Set<string>();
    if (!effectiveTarget) return set;
    for (const task of linkedQuery.data ?? []) {
      const hasDirectLink = (task.links ?? []).some(
        (l) => l.kind === effectiveTarget.kind && l.target_id === effectiveTarget.id,
      );
      if (hasDirectLink || effectiveTarget.kind !== 'contact') {
        set.add(task.id);
      }
    }
    return set;
  }, [effectiveTarget, linkedQuery.data]);

  const emptyState = useMemo(
    () =>
      buildTaskPickerEmptyState({
        todayTasks: todayQuery.data ?? [],
        boardTasks: boardQuery.data ?? [],
        recentItems,
        linkedTaskIDs,
        today,
      }),
    [boardQuery.data, linkedTaskIDs, recentItems, today, todayQuery.data],
  );

  const searchCandidates = useMemo<TaskPickerCandidate[]>(() => {
    if (!debouncedQuery || !searchSettled) return [];
    const hits = searchQuery.data?.items ?? [];
    return hits
      .filter((hit) => !hit.archived_at && !hit.deleted_at)
      .map((hit) => hitToCandidate(hit, linkedTaskIDs));
  }, [debouncedQuery, linkedTaskIDs, searchQuery.data?.items, searchSettled]);

  const isLoading =
    !searchSettled ||
    (trimmedQuery.length > 0 ? searchQuery.isPending : todayQuery.isPending && boardQuery.isPending);

  const sections = useMemo(() => {
    if (!searchSettled) return [];
    if (debouncedQuery) {
      return searchCandidates.length > 0
        ? [{ id: 'results', label: 'Matching tasks', items: searchCandidates }]
        : [];
    }
    const groups: { id: string; label: string; items: TaskPickerCandidate[] }[] = [];
    if (emptyState.today.length > 0) {
      groups.push({ id: 'today', label: 'Today', items: emptyState.today });
    }
    if (emptyState.recent.length > 0) {
      groups.push({ id: 'recent', label: 'Recently opened', items: emptyState.recent });
    }
    if (emptyState.fallback.length > 0) {
      groups.push({ id: 'active', label: 'Active tasks', items: emptyState.fallback });
    }
    return groups;
  }, [debouncedQuery, emptyState, searchCandidates, searchSettled]);

  const flatOptions = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [debouncedQuery, flatOptions.length]);

  const handleSelect = useCallback(
    async (candidate: TaskPickerCandidate) => {
      if (!effectiveTarget || linkingID || candidate.alreadyLinked) return;
      setLinkingID(candidate.id);
      try {
        const fresh = await getTaskRequest(candidate.id, timezone);
        const { links: nextLinks, alreadyPresent } = appendTaskLink(fresh.links ?? [], {
          kind: effectiveTarget.kind,
          target_id: effectiveTarget.id,
        });
        if (alreadyPresent) {
          onClose();
          if (onNotice) {
            onNotice({ message: `Already linked to ${fresh.ref}`, detail: fresh.title });
          } else {
            showToast({
              id: 'tasks-add-link',
              message: `Already linked to ${fresh.ref}`,
              detail: fresh.title,
            });
          }
          return;
        }
        const updated = await patchTaskRequest(fresh.id, fresh.etag, { links: nextLinks }, timezone);
        void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
        onLinked?.(updated);
        onClose();
        const addedLink =
          (updated.links ?? []).find(
            (l) => l.kind === effectiveTarget.kind && l.target_id === effectiveTarget.id,
          ) ?? { kind: effectiveTarget.kind, target_id: effectiveTarget.id };
        const undoLink = () => {
          void (async () => {
            try {
              const latest = await getTaskRequest(updated.id, timezone);
              const revertedLinks = removeTaskLink(latest.links ?? [], {
                kind: addedLink.kind,
                target_id: addedLink.target_id,
              });
              await patchTaskRequest(latest.id, latest.etag, { links: revertedLinks }, timezone);
              void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
            } catch (err) {
              showToast({
                message: 'Could not undo link',
                detail: err instanceof Error ? err.message : undefined,
                tone: 'error',
              });
            }
          })();
        };
        if (onNotice) {
          onNotice({
            message: `Linked to ${updated.ref}`,
            detail: updated.title,
            undo: undoLink,
          });
        } else {
          showToast({
            id: 'tasks-add-link',
            message: `Linked to ${updated.ref}`,
            detail: updated.title,
            action: {
              label: 'Undo',
              run: undoLink,
            },
          });
        }
      } catch (err) {
        showToast({
          message: 'Could not link to task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
      } finally {
        setLinkingID(null);
      }
    },
    [effectiveTarget, linkingID, onClose, onLinked, onNotice, queryClient, timezone, userID],
  );

  const activeCandidate = flatOptions[Math.min(activeIndex, Math.max(0, flatOptions.length - 1))];

  const isOutside = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };

  let optionCursor = 0;

  return (
    <dialog
      ref={setDialogNode}
      className={`add-to-task-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      data-phone-form={isPhone ? 'sheet' : undefined}
      data-testid="add-to-task-dialog"
      aria-labelledby={headingID}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        if (open) onClose();
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current =
          canBackdropDismiss &&
          event.target === event.currentTarget &&
          isOutside(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        if (
          canBackdropDismiss &&
          pressedOutsideRef.current &&
          event.target === event.currentTarget &&
          isOutside(event, event.currentTarget)
        ) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      {open && effectiveTarget && (
        <>
          <div
            className={PHONE_OVERLAY_CLASSES.handle}
            aria-hidden="true"
            data-testid="add-to-task-dialog-handle"
          />
          <header className="add-to-task-dialog-head">
            <div className="add-to-task-dialog-title-wrap">
              <h2 id={headingID}>Add to a task</h2>
              <div className="add-to-task-dialog-target">
                <TaskLinkIcon kind={effectiveTarget.kind} size={12} />
                <span title={effectiveTarget.title}>
                  {effectiveTarget.title || defaultTargetTitle(effectiveTarget.kind)}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="Close"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </header>

          <div className="add-to-task-dialog-body">
            <div className="add-to-task-search-wrap">
              <Search size={14} aria-hidden="true" />
              <input
                ref={inputRef}
                type="search"
                className="add-to-task-search-input"
                data-testid="add-to-task-search-input"
                placeholder="Search tasks by title or T- number…"
                aria-label="Search tasks"
                role="combobox"
                aria-expanded={flatOptions.length > 0}
                aria-controls={listboxID}
                aria-activedescendant={activeCandidate ? `${listboxID}-${activeCandidate.id}` : undefined}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown' && flatOptions.length > 0) {
                    event.preventDefault();
                    setActiveIndex((idx) => (idx + 1) % flatOptions.length);
                  } else if (event.key === 'ArrowUp' && flatOptions.length > 0) {
                    event.preventDefault();
                    setActiveIndex((idx) => (idx - 1 + flatOptions.length) % flatOptions.length);
                  } else if (event.key === 'Enter' && searchSettled && activeCandidate) {
                    event.preventDefault();
                    void handleSelect(activeCandidate);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    onClose();
                  }
                }}
              />
            </div>

            <div
              id={listboxID}
              role="listbox"
              aria-label="Tasks"
              className="add-to-task-results"
              data-testid="add-to-task-results"
            >
              {isLoading ? (
                <p className="add-to-task-empty" role="status">
                  {trimmedQuery.length > 0 ? 'Searching tasks…' : 'Loading tasks…'}
                </p>
              ) : sections.length === 0 ? (
                <p className="add-to-task-empty" role="status">
                  {debouncedQuery
                    ? 'No matching active tasks.'
                    : 'No active tasks yet.'}
                </p>
              ) : (
                sections.map((section) => {
                  const groupHeadingID = `${listboxID}-group-${section.id}`;
                  return (
                    <div
                      key={section.id}
                      role="group"
                      aria-labelledby={groupHeadingID}
                      className="add-to-task-list"
                      data-testid={`add-to-task-group-${section.id}`}
                    >
                      <div id={groupHeadingID} className="add-to-task-group-title" role="presentation">
                        {section.label}
                      </div>
                      {section.items.map((candidate) => {
                        const idx = optionCursor++;
                        const isActive = idx === Math.min(activeIndex, flatOptions.length - 1);
                        const isBusy = linkingID === candidate.id;
                        const subParts = [
                          candidate.parentTitle ? `Subtask of ${candidate.parentTitle}` : undefined,
                          candidate.columnName,
                          candidate.dueDate
                            ? `${formatDueDate(candidate.dueDate, today)}${candidate.dueTime ? ` ${formatTaskTime(candidate.dueTime, timeFormat)}` : ''}`
                            : undefined,
                        ].filter(Boolean);

                        return (
                          <button
                            key={candidate.id}
                            type="button"
                            id={`${listboxID}-${candidate.id}`}
                            role="option"
                            tabIndex={-1}
                            aria-selected={isActive}
                            aria-disabled={candidate.alreadyLinked || Boolean(linkingID) || undefined}
                            className="add-to-task-option"
                            data-active={isActive ? 'true' : undefined}
                            data-done={candidate.done ? 'true' : undefined}
                            data-testid={`add-to-task-option-${candidate.ref}`}
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => void handleSelect(candidate)}
                          >
                            <span className="add-to-task-option-ref">{candidate.ref}</span>
                            <span className="add-to-task-option-main">
                              <span className="add-to-task-option-title">{candidate.title}</span>
                              {subParts.length > 0 && (
                                <span className="add-to-task-option-sub">{subParts.join(' · ')}</span>
                              )}
                            </span>
                            {candidate.alreadyLinked ? (
                              <span className="add-to-task-option-badge">Linked</span>
                            ) : isBusy ? (
                              <span className="add-to-task-option-badge">Linking…</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}

interface AddToTaskPickerStoreState {
  target: AddToTasksTarget | null;
  onLinked?: (task: Task) => void;
  onNotice?: (notice: TaskSurfaceNotice) => void;
  returnFocusTo?: HTMLElement | null;
  open: (
    target: AddToTasksTarget,
    options?: {
      onLinked?: (task: Task) => void;
      onNotice?: (notice: TaskSurfaceNotice) => void;
      returnFocusTo?: HTMLElement | null;
    },
  ) => void;
  close: () => void;
}

const useAddToTaskPickerStore = create<AddToTaskPickerStoreState>((set) => ({
  target: null,
  onLinked: undefined,
  onNotice: undefined,
  returnFocusTo: null,
  open: (target, options) => {
    useWorkbenchStore.getState().setAddToTaskPickerOpen(true);
    set({
      target,
      onLinked: options?.onLinked,
      onNotice: options?.onNotice,
      returnFocusTo: options?.returnFocusTo ?? null,
    });
  },
  close: () => {
    useWorkbenchStore.getState().setAddToTaskPickerOpen(false);
    set({
      target: null,
      onLinked: undefined,
      onNotice: undefined,
      returnFocusTo: null,
    });
  },
}));

// Keep picker state cleared when WorkbenchStub dismisses it on route change
// before WorkbenchDrawer finishes lazy-loading.
useWorkbenchStore.subscribe((state, prev) => {
  if (!state.addToTaskPickerOpen && prev.addToTaskPickerOpen && useAddToTaskPickerStore.getState().target !== null) {
    useAddToTaskPickerStore.getState().close();
  }
});

export function openAddToExistingTaskPicker(
  target: AddToTasksTarget,
  options?: {
    onLinked?: (task: Task) => void;
    onNotice?: (notice: TaskSurfaceNotice) => void;
    returnFocusTo?: HTMLElement | null;
  },
): void {
  useAddToTaskPickerStore.getState().open(target, options);
}

export function closeAddToExistingTaskPicker(): void {
  useAddToTaskPickerStore.getState().close();
}

/**
 * Shell-level host for the "Add to a task…" modal picker so it stays mounted in
 * the top layer even when triggered from inside a Popover or context menu that
 * dismisses on outside clicks. Keeping the dialog element mounted lets
 * `dialog.close()` run cleanly and restore focus on dismissal.
 */
export function AddToTaskPickerHost({ userID }: { userID: string }) {
  const target = useAddToTaskPickerStore((s) => s.target);
  const onLinked = useAddToTaskPickerStore((s) => s.onLinked);
  const onNotice = useAddToTaskPickerStore((s) => s.onNotice);
  const returnFocusTo = useAddToTaskPickerStore((s) => s.returnFocusTo);
  const close = useAddToTaskPickerStore((s) => s.close);

  return (
    <AddToExistingTaskDialog
      userID={userID}
      target={target}
      open={Boolean(target)}
      returnFocusTo={returnFocusTo}
      onClose={close}
      onLinked={onLinked}
      onNotice={onNotice}
    />
  );
}

/**
 * Imperative controller for Pillars that trigger "Add to Tasks" from an existing
 * context/overflow menu (such as Drive's row menu or Mail's phone More menu).
 */
export function useAddToTasksController(
  _userID: string,
  target: AddToTasksTarget | null,
  options: AddToTasksControllerOptions = {},
) {
  const { extraQuickAdd, onBeforeNewTask, onBeforeExistingPicker, onLinked, onNotice } = options;

  const startNewTask = useCallback(
    (overrideTarget?: AddToTasksTarget) => {
      const effective = overrideTarget ?? target;
      if (!effective) return;
      onBeforeNewTask?.();
      const extra = typeof extraQuickAdd === 'function' ? extraQuickAdd() : extraQuickAdd;
      requestWorkbenchQuickAdd(buildAddToTasksPrefill(effective, extra));
    },
    [extraQuickAdd, onBeforeNewTask, target],
  );

  const openExistingPicker = useCallback(
    (overrideTarget?: AddToTasksTarget, returnFocusTo?: HTMLElement | null) => {
      const effective = overrideTarget ?? target;
      if (!effective) return;
      onBeforeExistingPicker?.();
      openAddToExistingTaskPicker(effective, {
        onLinked,
        onNotice,
        returnFocusTo,
      });
    },
    [onBeforeExistingPicker, onLinked, onNotice, target],
  );

  return {
    startNewTask,
    openExistingPicker,
    pickerDialog: null,
  };
}

export function AddToTasksMenu({
  userID,
  target,
  variant = 'icon',
  label = 'Add to Tasks',
  side = 'bottom',
  align = 'end',
  disabled = false,
  className,
  testID = 'add-to-tasks-trigger',
  portalContainer: _portalContainer,
  extraQuickAdd,
  onBeforeNewTask,
  onBeforeExistingPicker,
  onLinked,
  onNotice,
}: AddToTasksMenuProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { startNewTask, openExistingPicker, pickerDialog } = useAddToTasksController(userID, target, {
    extraQuickAdd,
    onBeforeNewTask,
    onBeforeExistingPicker,
    onLinked,
    onNotice,
  });

  const triggerElement =
    variant === 'icon' ? (
      <IconButton
        ref={triggerRef}
        icon={ListTodo}
        label={label}
        disabled={disabled}
        className={className}
        data-testid={testID}
      />
    ) : variant === 'compact' ? (
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={className ? `add-to-tasks-trigger-compact ${className}` : 'add-to-tasks-trigger-compact'}
        data-testid={testID}
      >
        <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>{label}</span>
      </button>
    ) : variant === 'contact-action' ? (
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={className ? `contact-quick-action ${className}` : 'contact-quick-action'}
        data-testid={testID}
      >
        <ListTodo size={16} strokeWidth={1.5} aria-hidden="true" />
        <span>{label}</span>
      </button>
    ) : (
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={className ? `secondary-button add-to-tasks-trigger-button ${className}` : 'secondary-button add-to-tasks-trigger-button'}
        data-testid={testID}
      >
        <ListTodo size={15} strokeWidth={1.6} aria-hidden="true" />
        <span>{label}</span>
      </button>
    );

  return (
    <>
      <Menu
        side={side}
        sideOffset={8}
        align={align}
        label={label}
        popupProps={{ 'data-testid': 'add-to-tasks-menu' }}
        trigger={<MenuTrigger render={triggerElement} />}
      >
        <MenuItem
          className="menu-item"
          data-testid="add-to-tasks-new"
          onClick={() => startNewTask()}
        >
          <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
          New task
        </MenuItem>
        <MenuItem
          className="menu-item"
          data-testid="add-to-tasks-existing"
          onClick={() => openExistingPicker(undefined, triggerRef.current)}
        >
          <ListPlus size={15} strokeWidth={1.75} aria-hidden="true" />
          Add to a task…
        </MenuItem>
      </Menu>
      {pickerDialog}
    </>
  );
}
