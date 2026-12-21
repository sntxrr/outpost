import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * Apps the Universal Create sheet (long-press `+ New`) asks to start creating:
 * Calendar opens Quick Create, Tasks opens Quick Add, Drive opens its upload menu.
 * Notes has its own requests (`notes-create-actions`) and Mail uses `openComposer`.
 */
export type AppCreateTarget = 'calendar' | 'tasks' | 'drive';

type Listener = () => void;

const listenersByApp = new Map<AppCreateTarget, Set<Listener>>();
const pending = new Set<AppCreateTarget>();

/**
 * Asks an App to start creating. A request made before that App's screen mounts waits
 * and runs once it subscribes (a cold start straight into Calendar, for example).
 */
export function requestAppCreate(app: AppCreateTarget): void {
  const listeners = listenersByApp.get(app);
  if (!listeners || listeners.size === 0) {
    pending.add(app);
    return;
  }
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) listener();
  }
}

export function subscribeAppCreateRequests(app: AppCreateTarget, listener: Listener): () => void {
  let listeners = listenersByApp.get(app);
  if (!listeners) {
    listeners = new Set();
    listenersByApp.set(app, listeners);
  }
  listeners.add(listener);
  if (pending.delete(app)) {
    listener();
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Runs `onCreate` whenever Universal Create asks this App to start creating. */
export function useAppCreateRequest(app: AppCreateTarget, onCreate: () => void): void {
  const callbackRef = useRef(onCreate);
  useLayoutEffect(() => {
    callbackRef.current = onCreate;
  }, [onCreate]);
  useEffect(() => subscribeAppCreateRequests(app, () => callbackRef.current()), [app]);
}

/** Test-only reset. */
export function resetAppCreateRequests(): void {
  listenersByApp.clear();
  pending.clear();
}
