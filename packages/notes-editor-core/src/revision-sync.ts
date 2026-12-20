export interface ExternalRevisionPayload<TPayload = string> {
  readonly docKey: string;
  readonly revision: number;
  readonly doc: TPayload;
  /**
   * Optional local revision echoed back by the host bridge. When present and
   * `<= currentLocalRevision()`, the payload is recognized as an echo of our
   * own edit and skipped without blocking genuinely newer remote revisions.
   */
  readonly echoOfLocalRevision?: number;
}

export interface EditorRevisionSync<TPayload = string> {
  readonly currentDocKey: () => string | null;
  /** Highest external revision applied or acknowledged for the current `docKey`. */
  readonly currentRevision: () => number;
  /** Monotonic count of local edits recorded for the current `docKey`. */
  readonly currentLocalRevision: () => number;
  readonly isComposing: () => boolean;
  readonly hasPending: () => boolean;
  readonly beginComposition: () => void;
  readonly endComposition: () => ExternalRevisionPayload<TPayload> | null;
  readonly recordLocalEdit: () => number;
  readonly shouldApplyExternal: (incoming: {
    docKey: string;
    revision: number;
    echoOfLocalRevision?: number;
  }) => boolean;
  readonly markExternalApplied: (docKey: string, revision: number) => void;
  /**
   * Decides whether an incoming external document update should be applied
   * immediately, deferred until IME composition finishes, or ignored as stale/echo.
   */
  readonly receiveExternal: (
    incoming: ExternalRevisionPayload<TPayload>,
    options?: { viewComposing?: boolean },
  ) => ExternalRevisionPayload<TPayload> | null;
  /**
   * Flushes any deferred external update once IME composition has ended
   * (returns null if still composing or if no longer newer).
   */
  readonly flushPending: (options?: { viewComposing?: boolean }) => ExternalRevisionPayload<TPayload> | null;
}

/**
 * IME-safe monotonic revision guard for CodeMirror 6 editors hosted across
 * async bridges (such as Expo `"use dom"` WebViews) or multi-view sessions.
 *
 * Tracks `localRevision` and `lastExternalRevision` independently so local
 * typing never causes a genuinely newer remote revision to be dropped as
 * "stale", while still ignoring stale/duplicate external revisions and echoes
 * of our own emitted local edits (`echoOfLocalRevision <= localRevision`).
 *
 * Never dispatches an external document update while CJK or Gboard IME
 * composition is active (`composing === true` or `viewComposing === true`);
 * instead holds the latest newer payload until composition finishes.
 */
export function createEditorRevisionSync<TPayload = string>(
  initial?: { docKey: string; revision?: number },
): EditorRevisionSync<TPayload> {
  let docKey: string | null = initial?.docKey ?? null;
  let lastExternalRevision = initial?.revision ?? 0;
  let localRevision = 0;
  let composing = false;
  let pending: ExternalRevisionPayload<TPayload> | null = null;

  const isLocalEcho = (incoming: { docKey: string; echoOfLocalRevision?: number }): boolean => {
    if (docKey === null || incoming.docKey !== docKey) return false;
    return incoming.echoOfLocalRevision !== undefined && incoming.echoOfLocalRevision <= localRevision;
  };

  const shouldApplyExternal = (incoming: {
    docKey: string;
    revision: number;
    echoOfLocalRevision?: number;
  }): boolean => {
    if (docKey === null || incoming.docKey !== docKey) {
      return true;
    }
    if (isLocalEcho(incoming)) {
      return false;
    }
    return incoming.revision > lastExternalRevision;
  };

  const markExternalApplied = (nextDocKey: string, nextRevision: number): void => {
    if (docKey !== nextDocKey) {
      localRevision = 0;
    }
    docKey = nextDocKey;
    lastExternalRevision = nextRevision;
    pending = null;
  };

  const flushPending = (
    options?: { viewComposing?: boolean },
  ): ExternalRevisionPayload<TPayload> | null => {
    if (composing || options?.viewComposing) return null;
    const queued = pending;
    pending = null;
    if (!queued) return null;
    if (!shouldApplyExternal(queued)) return null;
    markExternalApplied(queued.docKey, queued.revision);
    return queued;
  };

  return {
    currentDocKey: () => docKey,
    currentRevision: () => lastExternalRevision,
    currentLocalRevision: () => localRevision,
    isComposing: () => composing,
    hasPending: () => pending !== null,
    beginComposition: () => {
      composing = true;
    },
    endComposition: () => {
      composing = false;
      return flushPending();
    },
    recordLocalEdit: () => {
      localRevision += 1;
      return localRevision;
    },
    shouldApplyExternal,
    markExternalApplied,
    receiveExternal: (incoming, options) => {
      if (isLocalEcho(incoming)) {
        if (incoming.revision > lastExternalRevision) {
          lastExternalRevision = incoming.revision;
        }
        return null;
      }
      if (!shouldApplyExternal(incoming)) {
        return null;
      }
      if (composing || options?.viewComposing) {
        if (!pending || pending.docKey !== incoming.docKey || incoming.revision >= pending.revision) {
          pending = incoming;
        }
        return null;
      }
      markExternalApplied(incoming.docKey, incoming.revision);
      return incoming;
    },
    flushPending,
  };
}
