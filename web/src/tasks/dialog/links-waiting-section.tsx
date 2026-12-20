import { useLocation, useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useId, type RefObject } from 'react';
import { APIError } from '../../api/result';
import { showToast } from '../../components/ui/toast';
import { removeRecentItem } from '../../shell/recent-items';
import { dismissDeletedBlockerRequest, toTaskLinkInputs, useResolveTaskLink } from '../api/links';
import { patchTaskRequest } from '../api/mutations';
import { getTaskRequest } from '../api/queries';
import type { Task, TaskDialogSlots, TaskLink, TaskWaitingOn, TaskWaitingOnInput } from '../api/types';
import { linkKey, TaskLinksSection, type LinkCandidate } from '../link-picker';
import { TaskWaitingOnEditor } from '../waiting-picker';
import type { TaskDialogAutosave } from './use-task-dialog-autosave';
import './dialog.css';

export function TaskDialogLinksSection({
  userID,
  task,
  timezone,
  autosave,
  slots,
  onNavigateTask,
  onClose,
}: {
  userID: string;
  task: Task;
  timezone: string;
  autosave: TaskDialogAutosave;
  slots?: TaskDialogSlots;
  onNavigateTask: (nextRef: string) => void;
  onClose: (overrideTask?: Task | null) => void;
}) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const resolveTaskLink = useResolveTaskLink(userID);

  const {
    linksDraft,
    setLinksDraft,
    linksDraftRef,
    lastAddedLinkRef,
    conflict,
    latestTaskRef,
    latestEtagRef,
    savedTitleRef,
    inFlightRef,
    conflictRef,
    deletedRef,
    updateCaches,
    queuePatch,
    settleTitleAndFlush,
  } = autosave;

  const effectiveLinks = linksDraft ?? (task.links ?? []);

  // Prune any links already known to be deleted from localStorage Recently opened.
  useEffect(() => {
    for (const link of task.links ?? []) {
      if (link.status === 'deleted') {
        removeRecentItem(userID, link.kind, link.target_id);
      }
    }
  }, [task.links, userID]);

  const handleAddLink = useCallback(
    (candidate: LinkCandidate) => {
      const base = linksDraftRef.current ?? (latestTaskRef.current.links ?? []);
      const key = linkKey(candidate.kind, candidate.targetID);
      if (base.some((l) => linkKey(l.kind, l.target_id) === key)) return;
      const optimistic: TaskLink = {
        kind: candidate.kind,
        target_id: candidate.targetID,
        title: candidate.title,
        status: 'live',
        ...(candidate.taskRef ? { task_ref: candidate.taskRef } : {}),
      };
      const nextDraft = [...base, optimistic];
      linksDraftRef.current = nextDraft;
      setLinksDraft(nextDraft);
      lastAddedLinkRef.current = { kind: candidate.kind, targetID: candidate.targetID };
      queuePatch({ links: toTaskLinkInputs(nextDraft) }, true);
    },
    [lastAddedLinkRef, latestTaskRef, linksDraftRef, queuePatch, setLinksDraft],
  );

  const handleRemoveLink = useCallback(
    (target: TaskLink) => {
      const base = linksDraftRef.current ?? (latestTaskRef.current.links ?? []);
      const nextDraft = base.filter(
        (l) => !(l.kind === target.kind && l.target_id === target.target_id),
      );
      linksDraftRef.current = nextDraft;
      setLinksDraft(nextDraft);
      lastAddedLinkRef.current = null;
      queuePatch({ links: toTaskLinkInputs(nextDraft) }, true);
    },
    [lastAddedLinkRef, latestTaskRef, linksDraftRef, queuePatch, setLinksDraft],
  );

  const handleOpenLink = useCallback(
    (link: TaskLink): Promise<void> => {
      if (conflictRef.current || deletedRef.current) return Promise.resolve();
      settleTitleAndFlush();
      const run = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        try {
          const result = await resolveTaskLink.mutateAsync({
            taskID: latestTaskRef.current.id,
            kind: link.kind,
            targetID: link.target_id,
          });
          const resolved = result.link;
          // Healing bumps the task row version server-side; refresh ETag so staying
          // in the dialog (or editing after) never hits a stale-ETag 412 conflict.
          if (result.healed) {
            try {
              const fresh = await getTaskRequest(latestTaskRef.current.id, timezone);
              latestEtagRef.current = fresh.etag;
              savedTitleRef.current = fresh.title;
              updateCaches(fresh);
            } catch {
              // Best-effort ETag refresh; cache invalidation from mutation still runs.
            }
          }
          if (resolved.status === 'deleted') {
            removeRecentItem(userID, resolved.kind, resolved.target_id);
            showToast({ message: 'This linked item was deleted.' });
            return;
          }
          if (resolved.kind === 'task') {
            onNavigateTask(resolved.task_ref || resolved.target_id);
            return;
          }
          const onTasksRoute = pathname === '/tasks' || pathname.startsWith('/tasks/');
          if (!onTasksRoute) {
            onClose(null);
          }
          switch (resolved.kind) {
            case 'email':
              void navigate({ to: '/mail', search: { message: resolved.target_id } });
              break;
            case 'event':
              void navigate({ to: '/calendar', search: { event: resolved.target_id } });
              break;
            case 'note':
              if (resolved.status === 'in_trash') {
                void navigate({ to: '/notes', search: { in: 'deleted' } });
              } else {
                void navigate({ to: '/notes/$noteId', params: { noteId: resolved.target_id }, search: {} });
              }
              break;
            case 'file':
              if (resolved.status === 'in_trash') {
                void navigate({ to: '/drive', search: { view: 'trash' } });
              } else {
                void navigate({ to: '/drive', search: { preview: resolved.target_id } });
              }
              break;
            case 'contact':
              void navigate({ to: '/contacts', search: { contact: resolved.target_id, reveal: '1' } });
              break;
          }
        } catch (err) {
          showToast({
            message: 'Could not open linked item',
            detail: err instanceof Error ? err.message : undefined,
            tone: 'error',
          });
        }
      });
      inFlightRef.current = run;
      return run;
    },
    [
      conflictRef,
      deletedRef,
      inFlightRef,
      latestEtagRef,
      latestTaskRef,
      navigate,
      onClose,
      onNavigateTask,
      pathname,
      resolveTaskLink,
      savedTitleRef,
      settleTitleAndFlush,
      timezone,
      updateCaches,
      userID,
    ],
  );

  return (
    <section className="task-dialog-section" data-testid="task-dialog-links-slot">
      <h3>Links</h3>
      {slots?.links ? (
        slots.links(task)
      ) : (
        <TaskLinksSection
          userID={userID}
          taskID={task.id}
          links={effectiveLinks}
          timezone={timezone}
          disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
          onAddLink={handleAddLink}
          onRemoveLink={handleRemoveLink}
          onOpenLink={handleOpenLink}
        />
      )}
    </section>
  );
}

export function TaskDialogWaitingSection({
  userID,
  task,
  timezone,
  autosave,
  waitingInputRef,
  slots,
  onClose,
}: {
  userID: string;
  task: Task;
  timezone: string;
  autosave: TaskDialogAutosave;
  waitingInputRef: RefObject<HTMLInputElement | null>;
  slots?: TaskDialogSlots;
  onClose: (overrideTask?: Task | null) => void;
}) {
  const waitingLabelID = useId();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const {
    conflict,
    latestTaskRef,
    latestEtagRef,
    inFlightRef,
    conflictRef,
    deletedRef,
    markConflict,
    updateCaches,
    settleTitleAndFlush,
  } = autosave;

  const handleSaveWaitingOn = useCallback(
    async (nextWaiting: TaskWaitingOnInput[]) => {
      settleTitleAndFlush();
      const taskID = latestTaskRef.current.id;
      let thrown: unknown = null;
      const run = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        try {
          const updated = await patchTaskRequest(
            taskID,
            latestEtagRef.current,
            { waiting_on: nextWaiting },
            timezone,
          );
          latestEtagRef.current = updated.etag;
          updateCaches(updated);
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            markConflict();
            return;
          }
          thrown = err;
        }
      });
      inFlightRef.current = run;
      await run;
      if (thrown) throw thrown;
    },
    [
      conflictRef,
      deletedRef,
      inFlightRef,
      latestEtagRef,
      latestTaskRef,
      markConflict,
      settleTitleAndFlush,
      timezone,
      updateCaches,
    ],
  );

  const handleDismissDeletedBlocker = useCallback(
    async (targetID: string) => {
      settleTitleAndFlush();
      const taskID = latestTaskRef.current.id;
      let thrown: unknown = null;
      const run = inFlightRef.current.then(async () => {
        if (conflictRef.current || deletedRef.current) return;
        try {
          const updated = await dismissDeletedBlockerRequest(taskID, latestEtagRef.current, targetID);
          latestEtagRef.current = updated.etag;
          updateCaches(updated);
        } catch (err) {
          if (err instanceof APIError && err.status === 412) {
            markConflict();
            return;
          }
          thrown = err;
        }
      });
      inFlightRef.current = run;
      await run;
      if (thrown) throw thrown;
    },
    [
      conflictRef,
      deletedRef,
      inFlightRef,
      latestEtagRef,
      latestTaskRef,
      markConflict,
      settleTitleAndFlush,
      updateCaches,
    ],
  );

  const handleOpenBlocker = useCallback(
    (blocker: TaskWaitingOn): Promise<void> => {
      if (blocker.kind !== 'email' || blocker.status === 'deleted') return Promise.resolve();
      if (conflictRef.current || deletedRef.current) return Promise.resolve();
      settleTitleAndFlush();
      const run = inFlightRef.current.then(() => {
        if (conflictRef.current || deletedRef.current) return;
        const onTasksRoute = pathname === '/tasks' || pathname.startsWith('/tasks/');
        if (!onTasksRoute) {
          onClose(null);
        }
        void navigate({ to: '/mail', search: { message: blocker.target_id } });
      });
      inFlightRef.current = run;
      return run;
    },
    [conflictRef, deletedRef, inFlightRef, navigate, onClose, pathname, settleTitleAndFlush],
  );

  return (
    <div className="task-field" role="group" aria-labelledby={waitingLabelID}>
      <span id={waitingLabelID} className="task-field-label">Waiting on</span>
      <div data-testid="task-dialog-waiting-slot">
        {slots?.waitingOn ? (
          slots.waitingOn(task)
        ) : (
          <TaskWaitingOnEditor
            userID={userID}
            task={task}
            inputRef={waitingInputRef}
            disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
            onSaveWaitingOn={handleSaveWaitingOn}
            onDismissDeletedBlocker={handleDismissDeletedBlocker}
            onOpenBlocker={handleOpenBlocker}
          />
        )}
      </div>
    </div>
  );
}
