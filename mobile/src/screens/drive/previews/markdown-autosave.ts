/**
 * Autosave for a standalone Drive `.md` file opened in the Markdown editor.
 *
 * Every save sends `If-Match` with the ETag of the version the User is editing. A `412`
 * stops autosave and parks the draft as a two-version conflict ("Latest in storage" vs
 * "Your draft") until the User picks Reload latest or Overwrite, so another device's
 * change is never overwritten silently. Pure: the caller injects `save` and the timer.
 */

export type MarkdownSaveStatus = 'saved' | 'dirty' | 'saving' | 'conflict' | 'failed';

export type MarkdownSaveResult =
  | { readonly ok: true; readonly etag: string }
  | { readonly ok: false; readonly conflict: true }
  | { readonly ok: false; readonly conflict: false; readonly message: string };

export interface MarkdownAutosaveSnapshot {
  readonly status: MarkdownSaveStatus;
  readonly draft: string;
  /** Content of the version `etag` names. */
  readonly savedContent: string;
  readonly etag: string;
  readonly error: string | null;
}

export interface MarkdownAutosaveOptions {
  readonly initialContent: string;
  readonly initialEtag: string;
  readonly save: (content: string, etag: string) => Promise<MarkdownSaveResult>;
  /** Wait after the last keystroke before saving. */
  readonly delayMs?: number;
  /** Timer seam; returns a cancel function. */
  readonly schedule?: (run: () => void, ms: number) => () => void;
  readonly onChange?: (snapshot: MarkdownAutosaveSnapshot) => void;
}

export interface MarkdownAutosave {
  snapshot(): MarkdownAutosaveSnapshot;
  /** `useSyncExternalStore`-style subscription to snapshot changes. */
  subscribe(listener: () => void): () => void;
  edit(markdown: string): void;
  /** Saves now (Done, Close, app backgrounding). Resolves once nothing is left to send. */
  flush(): Promise<MarkdownAutosaveSnapshot>;
  /** Conflict → take the stored version; the draft is dropped. */
  reloadLatest(content: string, etag: string): void;
  /** Conflict → keep the draft, saved over the version the User just reviewed. */
  overwrite(latestContent: string, latestEtag: string): Promise<MarkdownAutosaveSnapshot>;
  dispose(): void;
}

export const MARKDOWN_AUTOSAVE_DELAY_MS = 1_000;

const defaultSchedule = (run: () => void, ms: number) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

export function createMarkdownAutosave(options: MarkdownAutosaveOptions): MarkdownAutosave {
  const delayMs = options.delayMs ?? MARKDOWN_AUTOSAVE_DELAY_MS;
  const schedule = options.schedule ?? defaultSchedule;
  let state: MarkdownAutosaveSnapshot = {
    status: 'saved',
    draft: options.initialContent,
    savedContent: options.initialContent,
    etag: options.initialEtag,
    error: null,
  };
  let cancelTimer: (() => void) | null = null;
  let inflight: Promise<MarkdownAutosaveSnapshot> | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();

  const set = (patch: Partial<MarkdownAutosaveSnapshot>) => {
    state = { ...state, ...patch };
    if (disposed) return;
    options.onChange?.(state);
    for (const listener of [...listeners]) listener();
  };

  const clearTimer = () => {
    cancelTimer?.();
    cancelTimer = null;
  };

  const sendLoop = async (): Promise<MarkdownAutosaveSnapshot> => {
    while (state.status !== 'conflict' && state.draft !== state.savedContent) {
      const sending = state.draft;
      set({ status: 'saving', error: null });
      let result: MarkdownSaveResult;
      try {
        result = await options.save(sending, state.etag);
      } catch (error) {
        result = { ok: false, conflict: false, message: error instanceof Error ? error.message : 'Couldn’t save.' };
      }
      if (result.ok) {
        set({
          etag: result.etag,
          savedContent: sending,
          status: state.draft === sending ? 'saved' : 'dirty',
        });
        continue;
      }
      if (result.conflict) {
        set({ status: 'conflict', error: null });
      } else {
        set({ status: 'failed', error: result.message });
      }
      break;
    }
    return state;
  };

  const flush = (): Promise<MarkdownAutosaveSnapshot> => {
    clearTimer();
    if (inflight) {
      // Whatever was typed while saving goes out right after.
      return inflight.then(() => (state.status === 'dirty' ? flush() : state));
    }
    if (state.status === 'conflict' || state.draft === state.savedContent) {
      return Promise.resolve(state);
    }
    inflight = sendLoop().finally(() => {
      inflight = null;
    });
    return inflight;
  };

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit(markdown) {
      if (markdown === state.draft) return;
      if (state.status === 'conflict') {
        set({ draft: markdown });
        return;
      }
      set({
        draft: markdown,
        status: state.status === 'saving' ? 'saving' : markdown === state.savedContent ? 'saved' : 'dirty',
      });
      clearTimer();
      if (markdown !== state.savedContent) {
        cancelTimer = schedule(() => {
          cancelTimer = null;
          void flush();
        }, delayMs);
      }
    },
    flush,
    reloadLatest(content, etag) {
      clearTimer();
      set({ draft: content, savedContent: content, etag, status: 'saved', error: null });
    },
    overwrite(latestContent, latestEtag) {
      clearTimer();
      // The version the User just reviewed becomes the base the draft is written over.
      set({
        savedContent: latestContent,
        etag: latestEtag,
        status: state.draft === latestContent ? 'saved' : 'dirty',
        error: null,
      });
      return flush();
    },
    dispose() {
      clearTimer();
      disposed = true;
      listeners.clear();
    },
  };
}
