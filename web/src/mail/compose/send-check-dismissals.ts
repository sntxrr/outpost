// Per-Compose-session Send check dismissal memory, keyed by ComposeSession.key.
// Kept in a zero-import module so store.ts stays light and free of UI imports.

const sessionDismissals = new Map<number, Set<string>>();

export function getSessionDismissals(sessionKey: number): Set<string> {
  const existing = sessionDismissals.get(sessionKey);
  return existing ? new Set(existing) : new Set();
}

export function recordSessionDismissal(sessionKey: number, dismissKey: string): Set<string> {
  let set = sessionDismissals.get(sessionKey);
  if (!set) {
    set = new Set<string>();
    sessionDismissals.set(sessionKey, set);
  }
  set.add(dismissKey);
  return new Set(set);
}

export function clearSessionDismissals(sessionKey: number): void {
  sessionDismissals.delete(sessionKey);
}

export function clearAllSessionDismissals(): void {
  sessionDismissals.clear();
}
