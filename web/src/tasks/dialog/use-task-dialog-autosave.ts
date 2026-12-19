import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { APIError } from '../../api/result';
import { showToast } from '../../components/ui/toast';
import { removeRecentItem } from '../../shell/recent-items';
import { patchTaskRequest } from '../api/mutations';
import { getTaskRequest } from '../api/queries';
import type { Task, TaskLink, TaskPatch, TaskReminder } from '../api/types';
import { AUTOSAVE_DELAY_MS, resolveTitleForSave } from './helpers';

export interface ScheduleDraft {
  dueDate?: string;
  dueTime?: string;
  reminder?: TaskReminder | null;
}

export interface TaskDialogAutosave {
  title: string;
  scheduleDraft: ScheduleDraft | null;
  setScheduleDraft: React.Dispatch<React.SetStateAction<ScheduleDraft | null>>;
  linksDraft: TaskLink[] | null;
  setLinksDraft: React.Dispatch<React.SetStateAction<TaskLink[] | null>>;
  linksDraftRef: MutableRefObject<TaskLink[] | null>;
  lastAddedLinkRef: MutableRefObject<{ kind: TaskLink['kind']; targetID: string } | null>;
  conflict: boolean;
  reloading: boolean;
  reloadSeq: number;
  latestTaskRef: MutableRefObject<Task>;
  latestEtagRef: MutableRefObject<string>;
  savedTitleRef: MutableRefObject<string>;
  pendingPatchRef: MutableRefObject<TaskPatch>;
  inFlightRef: MutableRefObject<Promise<void>>;
  conflictRef: MutableRefObject<boolean>;
  deletedRef: MutableRefObject<boolean>;
  markConflict: () => void;
  updateCaches: (updated: Task) => void;
  flushPending: () => void;
  queuePatch: (patch: TaskPatch, immediate?: boolean) => void;
  settleTitleAndFlush: () => void;
  handleTitleChange: (val: string) => void;
  handleReloadLatest: () => Promise<void>;
  queueSerializedAction: (action: () => Promise<void> | void) => void;
}

export function useTaskDialogAutosave({
  userID,
  task,
  timezone,
  flushRef,
}: {
  userID: string;
  task: Task;
  timezone: string;
  flushRef: MutableRefObject<() => void>;
}): TaskDialogAutosave {
  const queryClient = useQueryClient();

  const [title, setTitle] = useState(task.title);
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft | null>(null);
  const [linksDraft, setLinksDraft] = useState<TaskLink[] | null>(null);
  const linksDraftRef = useRef<TaskLink[] | null>(null);
  const lastAddedLinkRef = useRef<{ kind: TaskLink['kind']; targetID: string } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);

  // Keep refs synchronized for serialized ETag-safe autosave and mutations.
  const latestTaskRef = useRef(task);
  const latestEtagRef = useRef(task.etag);
  const titleRef = useRef(title);
  const savedTitleRef = useRef(task.title);
  const inFlightTitleRef = useRef<string | null>(null);
  const pendingPatchRef = useRef<TaskPatch>({});
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void>>(Promise.resolve());
  const conflictRef = useRef(false);
  const deletedRef = useRef(false);

  titleRef.current = title;
  if (task.etag !== latestTaskRef.current.etag && !conflictRef.current) {
    latestEtagRef.current = task.etag;
    if (task.title !== latestTaskRef.current.title && title === latestTaskRef.current.title) {
      setTitle(task.title);
    }
    savedTitleRef.current = task.title;
  }
  latestTaskRef.current = task;

  const markConflict = useCallback(() => {
    conflictRef.current = true;
    setConflict(true);
  }, []);

  const updateCaches = useCallback(
    (updated: Task) => {
      queryClient.setQueriesData<Task>(
        { queryKey: ['tasks', userID, 'detail'] },
        (existing) => {
          if (!existing) return existing;
          if (existing.id === updated.id) {
            return { ...updated, subtasks: updated.subtasks ?? existing.subtasks };
          }
          if (updated.parent_id && existing.id === updated.parent_id && existing.subtasks?.length) {
            return {
              ...existing,
              subtasks: existing.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
            };
          }
          return existing;
        },
      );
      queryClient.setQueriesData<Task[]>(
        { queryKey: ['tasks', userID, 'list'] },
        (list) =>
          list?.map((item) => {
            if (item.id === updated.id) {
              return { ...updated, subtasks: updated.subtasks ?? item.subtasks };
            }
            if (updated.parent_id && item.id === updated.parent_id && item.subtasks?.length) {
              return {
                ...item,
                subtasks: item.subtasks.map((sub) => (sub.id === updated.id ? updated : sub)),
              };
            }
            return item;
          }),
      );
      // Narrow invalidation avoids refetching wikilink-ref widgets on every edit pause.
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'paged'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'counts'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'columns'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'detail'] });
      void queryClient.invalidateQueries({ queryKey: ['tasks', userID, 'tags'] });
      void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
    },
    [queryClient, userID],
  );

  const flushPending = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (conflictRef.current || deletedRef.current) {
      pendingPatchRef.current = {};
      return;
    }
    const batch = pendingPatchRef.current;
    if (Object.keys(batch).length === 0) return;
    pendingPatchRef.current = {};

    const taskID = latestTaskRef.current.id;
    inFlightRef.current = inFlightRef.current.then(async () => {
      if (conflictRef.current || deletedRef.current) return;
      let currentBatch = batch;
      for (;;) {
        if (currentBatch.title !== undefined) {
          inFlightTitleRef.current = currentBatch.title;
        }
        try {
          const updated = await patchTaskRequest(taskID, latestEtagRef.current, currentBatch, timezone);
          latestEtagRef.current = updated.etag;
          savedTitleRef.current = updated.title;
          if (inFlightTitleRef.current === currentBatch.title) {
            inFlightTitleRef.current = null;
          }
          if (currentBatch.links !== undefined) {
            lastAddedLinkRef.current = null;
          }
          updateCaches(updated);
        } catch (err) {
          inFlightTitleRef.current = null;
          if (err instanceof APIError && err.status === 412) {
            // Stop autosave on version conflict instead of overwriting another device's edit.
            conflictRef.current = true;
            pendingPatchRef.current = {};
            setScheduleDraft(null);
            linksDraftRef.current = null;
            setLinksDraft(null);
            lastAddedLinkRef.current = null;
            setConflict(true);
            return;
          }
          if (
            currentBatch.links !== undefined &&
            err instanceof APIError &&
            (err.status === 404 || err.status === 422) &&
            lastAddedLinkRef.current
          ) {
            removeRecentItem(userID, lastAddedLinkRef.current.kind, lastAddedLinkRef.current.targetID);
          }
          setScheduleDraft(null);
          linksDraftRef.current = null;
          setLinksDraft(null);
          lastAddedLinkRef.current = null;
          showToast({
            message: 'Could not save task changes',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        }
        if (conflictRef.current || deletedRef.current) return;
        const followUp = pendingPatchRef.current;
        if (Object.keys(followUp).length === 0) {
          setScheduleDraft(null);
          linksDraftRef.current = null;
          setLinksDraft(null);
          lastAddedLinkRef.current = null;
          break;
        }
        pendingPatchRef.current = {};
        currentBatch = followUp;
      }
    });
  }, [timezone, updateCaches, userID]);

  const queuePatch = useCallback(
    (patch: TaskPatch, immediate = false) => {
      if (conflictRef.current || deletedRef.current) return;
      pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
      if (immediate) {
        flushPending();
        return;
      }
      if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        flushPending();
      }, AUTOSAVE_DELAY_MS);
    },
    [flushPending],
  );

  const settleTitleAndFlush = useCallback(() => {
    if (conflictRef.current || deletedRef.current) {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      pendingPatchRef.current = {};
      return;
    }
    const decision = resolveTitleForSave(titleRef.current, savedTitleRef.current);
    if (decision.action === 'restore') {
      setTitle(decision.title);
      delete pendingPatchRef.current.title;
    } else if (decision.action === 'save' && inFlightTitleRef.current !== decision.title) {
      pendingPatchRef.current = { ...pendingPatchRef.current, title: decision.title };
    }
    flushPending();
  }, [flushPending]);

  const handleTitleChange = useCallback(
    (val: string) => {
      setTitle(val);
      if (val.trim()) {
        queuePatch({ title: val.trim() });
      } else {
        delete pendingPatchRef.current.title;
      }
    },
    [queuePatch],
  );

  const handleReloadLatest = useCallback(async () => {
    setReloading(true);
    try {
      const fresh = await getTaskRequest(latestTaskRef.current.id, timezone);
      conflictRef.current = false;
      pendingPatchRef.current = {};
      latestEtagRef.current = fresh.etag;
      savedTitleRef.current = fresh.title;
      setTitle(fresh.title);
      setScheduleDraft(null);
      linksDraftRef.current = null;
      setLinksDraft(null);
      lastAddedLinkRef.current = null;
      setConflict(false);
      updateCaches(fresh);
      setReloadSeq((n) => n + 1);
    } catch (err) {
      showToast({
        message: 'Could not reload task',
        detail: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    } finally {
      setReloading(false);
    }
  }, [timezone, updateCaches]);

  // Serialize Check off / Move / Make task behind any in-flight PATCH so they share the latest ETag.
  const queueSerializedAction = useCallback(
    (action: () => Promise<void> | void) => {
      settleTitleAndFlush();
      inFlightRef.current = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        await action();
      });
    },
    [settleTitleAndFlush],
  );

  useEffect(() => {
    flushRef.current = settleTitleAndFlush;
    return () => {
      settleTitleAndFlush();
    };
  }, [flushRef, settleTitleAndFlush]);

  return {
    title,
    scheduleDraft,
    setScheduleDraft,
    linksDraft,
    setLinksDraft,
    linksDraftRef,
    lastAddedLinkRef,
    conflict,
    reloading,
    reloadSeq,
    latestTaskRef,
    latestEtagRef,
    savedTitleRef,
    pendingPatchRef,
    inFlightRef,
    conflictRef,
    deletedRef,
    markConflict,
    updateCaches,
    flushPending,
    queuePatch,
    settleTitleAndFlush,
    handleTitleChange,
    handleReloadLatest,
    queueSerializedAction,
  };
}
