export interface ExternalLoadDescriptor<TPayload = unknown> {
  readonly draftKey: string;
  readonly revision: number;
  readonly payload?: TPayload;
}

export interface DomRevisionSyncController<TPayload = unknown> {
  readonly currentDraftKey: () => string | null;
  readonly currentRevision: () => number;
  readonly isComposing: () => boolean;
  readonly beginComposition: () => void;
  readonly endComposition: () => ExternalLoadDescriptor<TPayload> | null;
  readonly recordLocalEdit: () => number;
  readonly shouldApplyExternalLoad: (incoming: { draftKey: string; revision: number }) => boolean;
  readonly markExternalApplied: (draftKey: string, revision: number) => void;
  readonly enqueueOrApplyExternal: (
    incoming: ExternalLoadDescriptor<TPayload>,
  ) => ExternalLoadDescriptor<TPayload> | null;
}

/**
 * IME-safe monotonic revision guard shared across Expo `"use dom"` editors.
 *
 * Prevents async native→DOM echoes from overwriting in-flight local keystrokes
 * or interrupting active Android Gboard / iOS CJK composition sessions.
 */
export function createDomRevisionSyncController<TPayload = unknown>(): DomRevisionSyncController<TPayload> {
  let draftKey: string | null = null;
  let revision = 0;
  let composing = false;
  let pendingExternal: ExternalLoadDescriptor<TPayload> | null = null;

  const shouldApplyExternalLoad = (incoming: { draftKey: string; revision: number }): boolean => {
    if (draftKey === null || incoming.draftKey !== draftKey) {
      return true;
    }
    return incoming.revision > revision;
  };

  const markExternalApplied = (nextDraftKey: string, nextRevision: number): void => {
    draftKey = nextDraftKey;
    revision = nextRevision;
    pendingExternal = null;
  };

  return {
    currentDraftKey: () => draftKey,
    currentRevision: () => revision,
    isComposing: () => composing,
    beginComposition: () => {
      composing = true;
    },
    endComposition: () => {
      composing = false;
      const queued = pendingExternal;
      pendingExternal = null;
      if (!queued) return null;
      if (!shouldApplyExternalLoad(queued)) return null;
      markExternalApplied(queued.draftKey, queued.revision);
      return queued;
    },
    recordLocalEdit: () => {
      revision += 1;
      return revision;
    },
    shouldApplyExternalLoad,
    markExternalApplied,
    enqueueOrApplyExternal: (incoming) => {
      if (!shouldApplyExternalLoad(incoming)) {
        return null;
      }
      if (composing) {
        pendingExternal = incoming;
        return null;
      }
      markExternalApplied(incoming.draftKey, incoming.revision);
      return incoming;
    },
  };
}

export interface DebouncedChangeFlusher<T> {
  readonly schedule: (value: T) => void;
  readonly flush: () => void;
  readonly cancel: () => void;
  readonly hasPending: () => boolean;
}

/**
 * Debounces frequent editor document updates (150–300 ms) while allowing an
 * immediate synchronous `flush()` on blur, app background, draft save, or send.
 */
export function createDebouncedChangeFlusher<T>(
  delayMs: number,
  onEmit: (value: T) => void,
): DebouncedChangeFlusher<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingValue: T | null = null;
  let pending = false;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending = false;
    pendingValue = null;
  };

  const flush = () => {
    if (!pending) return;
    const value = pendingValue as T;
    cancel();
    onEmit(value);
  };

  const schedule = (value: T) => {
    pendingValue = value;
    pending = true;
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      flush();
    }, delayMs);
  };

  return {
    schedule,
    flush,
    cancel,
    hasPending: () => pending,
  };
}
