import type { UnifiedSearchScope } from './search-query';

export interface UnifiedSearchLaunchRequest {
  readonly scope?: UnifiedSearchScope;
  readonly query?: string;
}

type UnifiedSearchListener = (request: UnifiedSearchLaunchRequest) => void;

const listeners = new Set<UnifiedSearchListener>();

export function openUnifiedSearch(request: UnifiedSearchLaunchRequest = {}): boolean {
  if (listeners.size === 0) {
    return false;
  }
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener(request);
    }
  }
  return true;
}

export function subscribeUnifiedSearchRequests(
  listener: UnifiedSearchListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetUnifiedSearchBus(): void {
  listeners.clear();
}
