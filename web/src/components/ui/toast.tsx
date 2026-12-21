/*
 * Toasts: short notices at the bottom of the screen, with an optional action.
 *
 *   showToast({ message: 'Archived 3 conversations', action: { label: 'Undo', run: undoArchive } });
 *   showToast({ message: 'Link copied' });
 *   const id = showToast({ message: 'Uploading…', duration: 0 });  // stays until closed
 *   closeToast(id);
 *
 * `showToast` works from anywhere (event handlers, mutation callbacks), not
 * only inside components. It returns the toast's id; pass `id` to replace a
 * toast in place instead of stacking another one.
 *
 * - An action closes its toast and then runs. An action labelled "Undo" (or
 *   any action with `undo: true`) is also what the global Undo shortcut (Z by
 *   default, `shell.undo` in the registry, and Ctrl+Z or Cmd+Z) runs, for the
 *   newest such toast.
 *   Only offer actions that the screen also offers some other way.
 * - `duration` is in milliseconds: 5 s by default, 8 s when there is an
 *   action, 0 to stay until closed. Hovering or focusing the stack pauses it.
 * - `onClose` runs once the toast closes, however it closed; `acted` says
 *   whether its action ran. A held change can be sent from it.
 * - Toasts are announced politely to screen readers (`priority: 'high'` for
 *   errors announces at once). F6 moves focus into the stack.
 * - The stack sits bottom-centre on desktop, clear of the Activity pill and the
 *   docked compose window, and above the bottom tab bar on phone.
 *
 * `<ToastHost shortcuts={...} />` is mounted once by the workspace shell.
 */
import { Toast } from '@base-ui/react/toast';
import { CircleAlert, X } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import type { ShortcutDefinition } from '../../shortcuts/registry';
import { isEditingTarget, useShortcuts } from '../../shortcuts/use-shortcuts';
import './toast.css';

export {
  formatBulkTrashToast,
  formatSeriesTrashToast,
  formatSingleTrashToast,
  type TrashToastCopy,
} from './trash-toast';

export const TOAST_INFO_DURATION_MS = 5000;
export const TOAST_ACTION_DURATION_MS = 8000;

export interface ToastAction {
  label: string;
  run: () => void;
  /** Whether the Undo shortcut runs this action. Defaults to `label === 'Undo'`. */
  undo?: boolean;
}

export interface ToastTitleParts {
  prefix: string;
  /** Segment that truncates with CSS ellipsis while prefix, suffix, and actions stay on one line. */
  truncate: string;
  suffix: string;
}

export interface ToastOptions {
  message: string;
  /** Optional single-line structured title that truncates only its middle segment. */
  titleParts?: ToastTitleParts;
  /** A second, quieter line. */
  detail?: string;
  action?: ToastAction;
  /** Milliseconds before it closes; 0 keeps it until closed. */
  duration?: number;
  tone?: 'neutral' | 'error';
  /** Announce at once rather than politely. Errors default to this. */
  priority?: 'low' | 'high';
  /** Reuse an id to update that toast in place. */
  id?: string;
  onClose?: (result: { acted: boolean }) => void;
}

interface ToastData {
  tone: 'neutral' | 'error';
  titleParts?: ToastTitleParts;
  undo?: () => void;
  /** Order of creation, so the Undo key picks the newest. */
  sequence: number;
}

const manager = Toast.createToastManager<ToastData>();
let sequence = 0;

export function showToast({ message, titleParts, detail, action, duration, tone = 'neutral', priority, id, onClose }: ToastOptions): string {
  const toastID = id ?? 'toast-' + (sequence + 1);
  let acted = false;
  const run = action ? () => {
    acted = true;
    manager.close(toastID);
    action.run();
  } : undefined;
  const undo = action && (action.undo ?? action.label === 'Undo') ? run : undefined;
  return manager.add({
    id: toastID,
    title: message,
    description: detail,
    timeout: duration ?? (action ? TOAST_ACTION_DURATION_MS : TOAST_INFO_DURATION_MS),
    priority: priority ?? (tone === 'error' ? 'high' : 'low'),
    actionProps: action && run ? { children: action.label, onClick: run } : undefined,
    data: { tone, titleParts, undo, sequence: ++sequence },
    onClose: onClose && (() => onClose({ acted })),
  });
}

export function closeToast(id?: string) {
  manager.close(id);
}

export function ToastHost({ shortcuts }: { shortcuts: readonly ShortcutDefinition[] }) {
  return (
    <Toast.Provider toastManager={manager} limit={4}>
      <Toast.Portal>
        <Toast.Viewport className="toast-viewport" data-testid="toast-viewport">
          <ToastList shortcuts={shortcuts} />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList({ shortcuts }: { shortcuts: readonly ShortcutDefinition[] }) {
  const { toasts } = Toast.useToastManager<ToastData>();
  const latestUndo = toasts
    .filter((toast) => toast.data?.undo && toast.transitionStatus !== 'ending')
    .sort((a, b) => (b.data?.sequence ?? 0) - (a.data?.sequence ?? 0))[0]?.data?.undo;
  const definitions = useMemo(() => shortcuts.filter(({ id }) => id === 'shell.undo'), [shortcuts]);
  useShortcuts(() => latestUndo?.(), !latestUndo, definitions, undefined, { priority: true });
  useCtrlZ(latestUndo);
  return toasts.map((toast) => {
    const titleParts = toast.data?.titleParts;
    return (
      <Toast.Root
        key={toast.id}
        toast={toast}
        className="toast"
        data-tone={toast.data?.tone}
        data-structured-title={titleParts ? 'true' : undefined}
        data-testid="toast"
      >
        <Toast.Content className="toast-content">
          {toast.data?.tone === 'error' && <CircleAlert className="toast-icon" size={17} aria-hidden="true" />}
          <div className="toast-text">
            <Toast.Title
              className="toast-title"
              data-truncated={titleParts ? 'true' : undefined}
              aria-label={titleParts && typeof toast.title === 'string' ? toast.title : undefined}
            >
              {titleParts ? (
                <>
                  <span className="toast-title-affix">{titleParts.prefix}</span>
                  <span className="toast-title-truncate">{titleParts.truncate}</span>
                  <span className="toast-title-affix">{titleParts.suffix}</span>
                </>
              ) : undefined}
            </Toast.Title>
            {toast.description && <Toast.Description className="toast-detail" />}
          </div>
          {toast.actionProps && <Toast.Action className="toast-action" />}
          {/* A plain button: Base UI's Close hides itself from assistive tech. */}
          <button type="button" className="icon-button toast-close" aria-label="Dismiss notice" onClick={() => manager.close(toast.id)}>
            <X size={15} aria-hidden="true" />
          </button>
        </Toast.Content>
      </Toast.Root>
    );
  });
}

/**
 * Ctrl+Z (Cmd+Z on a Mac) undoes too, besides the User's own Undo key. It
 * listens only while a notice offers Undo, and never in a text field or
 * dialog, where it keeps its usual meaning.
 */
function useCtrlZ(undo: (() => void) | undefined) {
  useEffect(() => {
    if (!undo) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.shiftKey || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
      if (isEditingTarget(event.composedPath()[0])) return;
      if (document.querySelector('.dialog[data-open], dialog[open]')) return;
      event.preventDefault();
      undo();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [undo]);
}
