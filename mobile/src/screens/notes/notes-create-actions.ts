/**
 * Create requests other screens can send to Notes, so the long-press `+ New`
 * (Universal Create) sheet can offer "New from template" without importing Notes.
 * A request made before Notes mounts waits until it does.
 */
export type NotesCreateRequest =
  | { readonly kind: 'new-from-template' }
  | { readonly kind: 'new-note' }
  | { readonly kind: 'open-scratchpad' };

type Listener = (request: NotesCreateRequest) => void;

const listeners = new Set<Listener>();
let pending: NotesCreateRequest | null = null;

export function requestNotesCreate(request: NotesCreateRequest): void {
  if (listeners.size === 0) {
    pending = request;
    return;
  }
  for (const listener of [...listeners]) listener(request);
}

/** "New from template" (shown only when `notes_templates_folder_id` is set). */
export function requestNotesNewFromTemplate(): void {
  requestNotesCreate({ kind: 'new-from-template' });
}

export function subscribeNotesCreateRequests(listener: Listener): () => void {
  listeners.add(listener);
  if (pending) {
    const request = pending;
    pending = null;
    listener(request);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Test-only reset. */
export function resetNotesCreateRequests(): void {
  listeners.clear();
  pending = null;
}
