export interface ExternalRevisionPayload<TPayload = string> {
  readonly docKey: string;
  readonly revision: number;
  readonly doc: TPayload;
}

export interface EditorRevisionSync<TPayload = string> {
  readonly currentDocKey: () => string | null;
  readonly currentRevision: () => number;
  readonly isComposing: () => boolean;
  readonly hasPending: () => boolean;
  readonly beginComposition: () => void;
  readonly endComposition: () => ExternalRevisionPayload<TPayload> | null;
  readonly recordLocalEdit: () => number;
  readonly shouldApplyExternal: (incoming: { docKey: string; revision: number }) => boolean;
  readonly markExternalApplied: (docKey: string, revision: number) => void;
  /**
   * Decides whether an incoming external document update should be applied
   * immediately, deferred until IME composition finishes, or ignored as stale.
   */
  readonly receiveExternal: (
    incoming: ExternalRevisionPayload<TPayload>,
    options?: { viewComposing?: boolean },
  ) => ExternalRevisionPayload<TPayload> | null;
  /**
   * Flushes any deferred external update once IME composition has ended
   * (returns null if still composing or if superseded by local edits).
   */
  readonly flushPending: (options?: { viewComposing?: boolean }) => ExternalRevisionPayload<TPayload> | null;
}

/**
 * IME-safe monotonic revision guard for CodeMirror 6 editors hosted across
 * async bridges (such as Expo `"use dom"` WebViews) or multi-view sessions.
 *
 * - Never overwrites in-flight local edits with stale echoed revisions
 *   (`revision <= currentRevision` for the same `docKey`).
 * - Never dispatches an external document update while CJK or Gboard IME
 *   composition is active (`composing === true` or `view.composing === true`);
 *   instead defers the latest payload until composition finishes.
 */
export function createEditorRevisionSync<TPayload = string>(
  initial?: { docKey: string; revision?: number },
): EditorRevisionSync<TPayload> {
  let docKey: string | null = initial?.docKey ?? null;
  let revision = initial?.revision ?? 0;
  let composing = false;
  let pending: ExternalRevisionPayload<TPayload> | null = null;

  const shouldApplyExternal = (incoming: { docKey: string; revision: number }): boolean => {
    if (docKey === null || incoming.docKey !== docKey) {
      return true;
    }
    return incoming.revision > revision;
  };

  const markExternalApplied = (nextDocKey: string, nextRevision: number): void => {
    docKey = nextDocKey;
    revision = nextRevision;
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
    currentRevision: () => revision,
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
      revision += 1;
      return revision;
    },
    shouldApplyExternal,
    markExternalApplied,
    receiveExternal: (incoming, options) => {
      if (!shouldApplyExternal(incoming)) {
        return null;
      }
      if (composing || options?.viewComposing) {
        pending = incoming;
        return null;
      }
      markExternalApplied(incoming.docKey, incoming.revision);
      return incoming;
    },
    flushPending,
  };
}
