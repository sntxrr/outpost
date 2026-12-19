import { useNavigate, useRouter } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSelectionController } from '../components/selection';
import { readOverlayHistoryStack } from '../lib/overlay-history';
import { toggleTagSelection } from '../lib/tags';
import { isTaskEffectivelyDone } from './api/format';
import type { Task, TaskColumn } from './api/types';
import { focusTaskElement } from './keys';
import {
  buildListGroups,
  loadListPrefs,
  saveListPrefs,
  visibleListTasks,
  type ListPrefs,
} from './list-view';
import type { TasksSearch, TasksView } from './search-params';
import { orderedBoardTasks } from './task-dialog';

export function useTasksSelection({
  userID,
  search,
  view,
  effectiveView,
  isPhone,
  isArchiveOrTrash,
  routeTaskRef,
  today,
  columns,
  tasks,
  onClearDraftColumn,
}: {
  userID: string;
  search: TasksSearch;
  view: TasksView;
  effectiveView: TasksView;
  isPhone: boolean;
  isArchiveOrTrash: boolean;
  routeTaskRef: string | undefined;
  today: string;
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  onClearDraftColumn: () => void;
}) {
  const navigate = useNavigate();
  const router = useRouter();
  const openedFromListRef = useRef(false);
  const closingRouteRef = useRef(false);
  const [listDoneOpen, setListDoneOpen] = useState(false);
  const [listPrefs, setListPrefs] = useState<ListPrefs>(() => loadListPrefs(userID));

  useEffect(() => {
    closingRouteRef.current = false;
    if (!routeTaskRef) {
      openedFromListRef.current = false;
    }
  }, [routeTaskRef]);

  useEffect(() => {
    setListPrefs(loadListPrefs(userID));
  }, [userID]);

  const handleChangeListPrefs = useCallback(
    (next: ListPrefs) => {
      setListPrefs(next);
      saveListPrefs(userID, next);
    },
    [userID],
  );

  const inboxColumn = useMemo(
    () => columns.find((c) => c.role === 'inbox') ?? columns[0],
    [columns],
  );

  const listGroups = useMemo(
    () => buildListGroups(tasks, columns, { groupBy: listPrefs.groupBy, sortBy: listPrefs.sortBy, today }),
    [columns, listPrefs.groupBy, listPrefs.sortBy, tasks, today],
  );

  const visibleTasks = useMemo(() => {
    if (effectiveView === 'board') {
      return orderedBoardTasks(tasks, columns);
    }
    if (effectiveView === 'list') {
      return visibleListTasks(listGroups, listDoneOpen);
    }
    if (effectiveView === 'today') {
      const overdue = tasks.filter((t) => !isTaskEffectivelyDone(t, today) && t.due_date && t.due_date < today);
      const dueToday = tasks.filter((t) => isTaskEffectivelyDone(t, today) || t.due_date === today);
      return [...overdue, ...dueToday];
    }
    if (effectiveView === 'upcoming') {
      return [...tasks];
    }
    return tasks.filter((t) => !t.parent_id);
  }, [columns, effectiveView, listDoneOpen, listGroups, tasks, today]);

  const keyGroups = useMemo<Task[][]>(() => {
    if (effectiveView === 'board') {
      return columns.map((col) =>
        tasks.filter((t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === col.id),
      );
    }
    return [visibleTasks];
  }, [columns, effectiveView, tasks, visibleTasks]);

  const go = useCallback(
    (patch: TasksSearch) => {
      const nextView = patch.view ?? view;
      const keepTags = nextView === 'board' || nextView === 'list';
      const nextTags = 'tags' in patch ? patch.tags : keepTags ? search.tags : undefined;
      void navigate({
        to: '/tasks',
        search: {
          view: nextView,
          ...(nextTags && nextTags.length > 0 ? { tags: nextTags } : {}),
        },
        replace: true,
      });
    },
    [navigate, search.tags, view],
  );

  const handleToggleSidebarTag = useCallback(
    (tagPath: string) => {
      const next = toggleTagSelection(search.tags, tagPath);
      const nextView = view === 'board' || view === 'list' ? view : 'board';
      go({ view: nextView, tags: next });
    },
    [go, search.tags, view],
  );

  const handleRemoveTagFilter = useCallback(
    (tagPath: string) => {
      const next = (search.tags ?? []).filter((t) => t !== tagPath);
      go({ tags: next.length > 0 ? next : undefined });
    },
    [go, search.tags],
  );

  const openTask = useCallback(
    (taskOrRef: Task | string) => {
      const ref = typeof taskOrRef === 'string' ? taskOrRef : taskOrRef.ref;
      if (!routeTaskRef) {
        openedFromListRef.current = true;
      }
      onClearDraftColumn();
      void navigate({
        to: '/tasks/$taskRef',
        params: { taskRef: ref },
        search: {
          ...(search.view ? { view: search.view } : {}),
          ...(search.tags && search.tags.length > 0 ? { tags: search.tags } : {}),
        },
        // Replace history when stepping or following links inside an already-open dialog.
        replace: Boolean(routeTaskRef),
      });
    },
    [navigate, onClearDraftColumn, routeTaskRef, search.tags, search.view],
  );

  const selection = useSelectionController<Task>({
    items: visibleTasks,
    getKey: (task) => task.id,
    resetKey: effectiveView,
    enabled: !isPhone && !isArchiveOrTrash,
    longPress: false,
    ignoreSelector: '.task-check, .task-subtasks, .task-more, [data-selection-ignore]',
    onPlainSelect: (item) => focusTaskElement(item.id),
    onOpen: openTask,
  });

  const activeID = useMemo(() => {
    if (selection.anchor && selection.selectedIds.has(selection.anchor)) return selection.anchor;
    if (selection.selectedItems.length > 0) return selection.selectedItems[0]!.id;
    const firstSelected = selection.selectedIds.values().next().value;
    return firstSelected ?? null;
  }, [selection.anchor, selection.selectedIds, selection.selectedItems]);

  const activeTask = useMemo(
    () => (activeID ? visibleTasks.find((t) => t.id === activeID) : undefined),
    [activeID, visibleTasks],
  );

  const closeDialog = useCallback(
    (closedTask: Task | null) => {
      onClearDraftColumn();
      let selectTarget: string | null = null;
      if (closedTask) {
        selectTarget = closedTask.parent_id ?? closedTask.id;
      } else if (activeID) {
        const idx = visibleTasks.findIndex((t) => t.id === activeID);
        if (idx >= 0) {
          selectTarget = visibleTasks[idx + 1]?.id ?? visibleTasks[idx - 1]?.id ?? null;
        }
      }
      if (selectTarget) {
        selection.setSingle(selectTarget);
      } else {
        selection.clear();
      }
      if (routeTaskRef) {
        if (closingRouteRef.current) return;
        const shouldStepBack =
          isPhone &&
          openedFromListRef.current &&
          readOverlayHistoryStack(router.history.location.state).length === 0;
        openedFromListRef.current = false;
        if (shouldStepBack) {
          closingRouteRef.current = true;
          router.history.back();
        } else {
          void navigate({
            to: '/tasks',
            search: {
              ...(search.view ? { view: search.view } : {}),
              ...(search.tags && search.tags.length > 0 ? { tags: search.tags } : {}),
            },
            replace: true,
          });
        }
      }
      if (selectTarget) {
        focusTaskElement(selectTarget);
      }
    },
    [activeID, isPhone, navigate, onClearDraftColumn, routeTaskRef, router, search.tags, search.view, selection, visibleTasks],
  );

  return {
    listDoneOpen,
    setListDoneOpen,
    listPrefs,
    handleChangeListPrefs,
    inboxColumn,
    listGroups,
    visibleTasks,
    keyGroups,
    go,
    handleToggleSidebarTag,
    handleRemoveTagFilter,
    openTask,
    selection,
    activeID,
    activeTask,
    closeDialog,
  };
}
