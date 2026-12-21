import { useContext, useEffect, useMemo } from 'react';
import { ShellShortcuts } from '../../shell/shortcut-actions';
import { keyboardLayout } from '../../shortcuts/keyboard-layout';
import { createShortcutMatcher, keyboardStrokes } from '../../shortcuts/registry';
import type { Task, TaskActionExtensions } from '../api/types';
import { isOverlayPopupTarget, isTypingTarget } from './helpers';
import type { TaskDialogAutosave } from './use-task-dialog-autosave';

export function useTaskDialogKeyboard({
  paused,
  menuOpen,
  hasPendingDetach,
  dialogEl,
  prev,
  next,
  autosave,
  actionExtensions,
  onNavigateTask,
  onToggleCurrentDone,
  onFocusWaitingInput,
  onArchive,
  onDelete,
}: {
  paused: boolean;
  menuOpen: boolean;
  hasPendingDetach: boolean;
  dialogEl: HTMLDialogElement | null;
  prev: Task | undefined;
  next: Task | undefined;
  autosave: TaskDialogAutosave;
  actionExtensions?: TaskActionExtensions;
  onNavigateTask: (nextRef: string) => void;
  onToggleCurrentDone: (task: Task, nextDone: boolean) => void;
  onFocusWaitingInput: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const allShortcuts = useContext(ShellShortcuts);
  const dialogShortcutMatcher = useMemo(() => {
    const taskDefs = allShortcuts
      .filter((s) => s.scope === 'Tasks')
      .map((s) =>
        s.id === 'tasks.trash' && s.fallbackBindings
          ? { ...s, fallbackBindings: s.fallbackBindings.filter((b) => b !== 'backspace') }
          : s,
      );
    return createShortcutMatcher(taskDefs, 'Tasks');
  }, [allShortcuts]);

  const { latestTaskRef, latestEtagRef, settleTitleAndFlush, queueSerializedAction } = autosave;

  // Keyboard stepping (ArrowUp/ArrowDown + customized tasks.next/tasks.previous) and task actions while not typing.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        paused ||
        menuOpen ||
        hasPendingDetach ||
        event.defaultPrevented ||
        event.isComposing ||
        isTypingTarget(event.target) ||
        isOverlayPopupTarget(event.target)
      ) return;
      const openDialogs = document.querySelectorAll('dialog[open]');
      if (openDialogs.length > 0 && dialogEl && openDialogs[openDialogs.length - 1] !== dialogEl) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!event.shiftKey && event.key === 'ArrowDown' && next) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(next.ref);
        return;
      }
      if (!event.shiftKey && event.key === 'ArrowUp' && prev) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(prev.ref);
        return;
      }
      const strokes = keyboardStrokes(event, keyboardLayout());
      const match = dialogShortcutMatcher.press(strokes, performance.now());
      if (!match || !('action' in match)) return;
      if (match.action === 'tasks.next' && next) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(next.ref);
      } else if (match.action === 'tasks.previous' && prev) {
        event.preventDefault();
        settleTitleAndFlush();
        onNavigateTask(prev.ref);
      } else if (match.action === 'tasks.complete') {
        if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        onToggleCurrentDone(latestTaskRef.current, !Boolean(latestTaskRef.current.completed_at));
      } else if (match.action === 'tasks.waitingOn') {
        if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        onFocusWaitingInput();
      } else if (match.action === 'tasks.snooze' && actionExtensions?.onSnooze) {
        event.preventDefault();
        queueSerializedAction(() => {
          actionExtensions.onSnooze?.({ ...latestTaskRef.current, etag: latestEtagRef.current });
        });
      } else if (match.action === 'tasks.archive' && actionExtensions?.onArchive) {
        if (latestTaskRef.current.archived_at || latestTaskRef.current.deleted_at) return;
        event.preventDefault();
        onArchive();
      } else if (match.action === 'tasks.trash') {
        if (latestTaskRef.current.deleted_at || event.repeat) return;
        // Keep plain Backspace out of the Task dialog so pressing Enter in the title followed by Backspace never deletes the Task.
        if (event.key.toLowerCase() === 'backspace' && !event.shiftKey) return;
        event.preventDefault();
        onDelete();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    actionExtensions,
    dialogEl,
    dialogShortcutMatcher,
    hasPendingDetach,
    latestEtagRef,
    latestTaskRef,
    menuOpen,
    next,
    onArchive,
    onDelete,
    onFocusWaitingInput,
    onNavigateTask,
    onToggleCurrentDone,
    paused,
    prev,
    queueSerializedAction,
    settleTitleAndFlush,
  ]);
}
