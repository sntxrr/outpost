import type { components, OutpostApiClient } from '@outpost/api-client';
import { frontmatterRange } from '@outpost/notes-editor-core/text';
import { useEffect, useMemo, useSyncExternalStore } from 'react';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import type { PendingChangesEngine } from '@/queue/engine';
import {
  NOTE_PENDING_ACTIONS,
  NOTE_QUEUE_ERROR_CODES,
  SCRATCHPAD_ITEM_KEY,
  enqueueNoteCreate,
  enqueueScratchpadSave,
  resolveNoteConflictOverwrite,
  resolveNoteConflictReloadLatest,
  type ScratchpadSavePayload,
} from '@/queue/notes-replay-rules';
import type { PendingChangesSnapshot } from '@/queue/types';
import type { CacheStore } from '@/storage/cache-db';
import type { PendingChangeRecord } from '@/storage/durable-db';
import type { DurableNotesStagingStore } from '@/storage/durable-notes-staging';

/**
 * Shared native `Scratchpad` session for Notes `Scratchpad` and tablet `Workbench`.
 *
 * One store per signed-in queue engine, so both editors show the same text and never
 * raise a `412` against each other. Every save goes through T8's durable Pending
 * Changes queue (`notes.scratchpad.save`), so edits survive offline and app restarts:
 *
 * - Typing marks the draft dirty and autosaves after a short pause (`flush()` saves now).
 * - A save sends the ETag it loaded with, or the text the server is known to hold, so
 *   the replay rule never overwrites an edit made on another device. A real divergence
 *   parks the save as a two-version conflict (`note_conflicts`) with Reload latest,
 *   Save local copy as Note, Overwrite, and Copy unsaved text.
 * - "Save as Note" queues a new Note titled from the first line, then clears the
 *   Scratchpad only when no newer edits arrived meanwhile (matching web).
 */

export type ScratchpadDocument = components['schemas']['ScratchpadDocument'];

export type ScratchpadLoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * - `saved`: the server has the draft.
 * - `dirty`: edits wait for the autosave pause.
 * - `syncing`: edits are queued (sending now, or waiting for a connection).
 * - `conflict`: another device changed it; the User picks which version to keep.
 * - `failed`: the server refused the save (see `error`).
 */
export type ScratchpadSyncStatus = 'saved' | 'dirty' | 'syncing' | 'conflict' | 'failed';

export interface ScratchpadConflict {
  readonly pendingChangeId: string;
  /** "Latest in storage". */
  readonly serverContent: string;
  /** "Your draft" as it was when the conflict was found. */
  readonly localContent: string;
  readonly serverEtag: string | null;
}

export interface ScratchpadSnapshot {
  readonly loadState: ScratchpadLoadState;
  /** The editor's current text. */
  readonly content: string;
  readonly status: ScratchpadSyncStatus;
  readonly conflict: ScratchpadConflict | null;
  readonly error: string | null;
  readonly updatedAt: string | null;
  /** "Save as Note" is running. */
  readonly promoting: boolean;
}

export interface ScratchpadTransport {
  /** `GET /api/v1/notes/scratchpad`. Throws when offline or refused. */
  readonly load: (signal?: AbortSignal) => Promise<ScratchpadDocument>;
}

/** Optional last-known copy for offline cold starts (e.g. `cache.db`). */
export interface ScratchpadOfflineCache {
  readonly read: () => Promise<ScratchpadDocument | null>;
  readonly write: (doc: ScratchpadDocument) => Promise<void>;
}

/** `cache_values` key for the last Scratchpad copy read from the server. */
export const SCRATCHPAD_OFFLINE_CACHE_KEY = 'notes.scratchpad.document';

/**
 * Keeps the last server copy of the Scratchpad in `cache.db`, so it opens offline
 * after the app restarts. Background refresh updates it too.
 */
export function createCacheScratchpadOfflineCache(
  cacheStore: Pick<CacheStore, 'getValue' | 'setValue'>,
): ScratchpadOfflineCache {
  return {
    read: async () => {
      const doc = await cacheStore.getValue<ScratchpadDocument>(SCRATCHPAD_OFFLINE_CACHE_KEY);
      return doc && typeof doc.content === 'string' ? doc : null;
    },
    write: (doc) => cacheStore.setValue(SCRATCHPAD_OFFLINE_CACHE_KEY, doc),
  };
}

export interface ScratchpadTimers {
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

export interface ScratchpadSessionDeps {
  readonly engine: PendingChangesEngine;
  readonly stagingStore: DurableNotesStagingStore;
  readonly transport: ScratchpadTransport;
  readonly cache?: ScratchpadOfflineCache | null;
  readonly timers?: ScratchpadTimers;
  /** Pause after the last keystroke before autosaving (default 800 ms). */
  readonly autosaveDelayMs?: number;
}

export type SaveScratchpadAsNoteResult =
  | {
      readonly kind: 'saved';
      /** Local Note ID (`local_note_…`); Notes resolves it once the create syncs. */
      readonly localNoteId: string;
      readonly title: string;
      /** `true` when edits made during the save were kept instead of clearing. */
      readonly newerEditsKept: boolean;
    }
  | {
      readonly kind: 'skipped';
      /** `failed`: an earlier Scratchpad save was refused; fix it in Sync issues first. */
      readonly reason: 'empty' | 'busy' | 'conflict' | 'failed' | 'not_ready';
    };

export interface ScratchpadSession {
  readonly getSnapshot: () => ScratchpadSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Loads once (later calls reuse the first load). */
  readonly load: () => Promise<void>;
  /** Re-reads the server copy when nothing local is unsaved (foreground, pull to refresh). */
  readonly refresh: () => Promise<void>;
  readonly setContent: (content: string) => void;
  /** Queues unsaved edits now instead of after the autosave pause. */
  readonly flush: () => Promise<void>;
  readonly reloadLatest: () => Promise<void>;
  readonly overwrite: () => Promise<void>;
  readonly saveLocalCopyAsNote: () => Promise<{ readonly localNoteId: string } | null>;
  readonly copyUnsavedText: (copy?: (text: string) => void | Promise<void>) => Promise<string>;
  readonly saveAsNote: () => Promise<SaveScratchpadAsNoteResult>;
  readonly dispose: () => void;
}

// -----------------------------------------------------------------------------
// "Save as Note" title (ported from web `deriveScratchpadNoteTitle`)
// -----------------------------------------------------------------------------

const MAX_TITLE_CHARS = 80;
const MAX_TITLE_BYTES = 180;
const FALLBACK_PROMOTED_TITLE = 'Scratchpad note';

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~|==)([^\n]+?)\1/g, '$2')
    .replace(/(^|\s)(\*|_)([^\s*_](?:[^\n]*?[^\s*_])?)\2(?=\s|$|[.,!?;:])/g, '$1$3');
}

function utf8Length(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code < 0x10000) return 3;
  return 4;
}

function sanitizeTitleCandidate(rawLine: string): string {
  const withoutBlockPrefix = rawLine
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^#{1,6}[ \t]+/, '')
    .replace(/[ \t]+#+[ \t]*$/, '')
    .replace(/^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '');

  const cleaned = stripInlineMarkdown(withoutBlockPrefix)
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();

  if (!cleaned || /^[-_*=~\s]+$/.test(cleaned)) return '';

  let bytes = 0;
  let chars = 0;
  let out = '';
  for (const ch of cleaned) {
    const chBytes = utf8Length(ch);
    if (chars + 1 > MAX_TITLE_CHARS || bytes + chBytes > MAX_TITLE_BYTES) break;
    out += ch;
    chars += 1;
    bytes += chBytes;
  }
  return out.replace(/\.+$/, '').trim();
}

/**
 * Note title for "Save as Note": the first heading or usable line (skipping YAML
 * frontmatter and Markdown syntax), at most 80 characters. Empty for a blank Scratchpad.
 */
export function deriveScratchpadNoteTitle(content: string): string {
  if (!content.trim()) return '';
  const fm = frontmatterRange(content);
  const bodyStart = fm ? fm.bodyFrom : content.startsWith('\uFEFF') ? 1 : 0;
  const body = content.slice(bodyStart);
  if (!body.trim()) return FALLBACK_PROMOTED_TITLE;
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const candidate = sanitizeTitleCandidate(line);
    if (candidate) return candidate;
  }
  return FALLBACK_PROMOTED_TITLE;
}

// -----------------------------------------------------------------------------
// Session
// -----------------------------------------------------------------------------

const DEFAULT_TIMERS: ScratchpadTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function isScratchpadSave(record: PendingChangeRecord): boolean {
  return record.itemKey === SCRATCHPAD_ITEM_KEY && record.action === NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE;
}

function queuedContent(record: PendingChangeRecord): string | null {
  const payload = record.payload as Partial<ScratchpadSavePayload> | null;
  return typeof payload?.content === 'string' ? payload.content : null;
}

const OFFLINE_MESSAGE = 'Scratchpad isn’t on this device yet. Connect to load it.';
const FAILED_MESSAGE = 'The Scratchpad couldn’t be saved.';

export function createScratchpadSession(deps: ScratchpadSessionDeps): ScratchpadSession {
  const timers = deps.timers ?? DEFAULT_TIMERS;
  const autosaveDelayMs = deps.autosaveDelayMs ?? 800;
  const listeners = new Set<() => void>();

  let snapshot: ScratchpadSnapshot = {
    loadState: 'idle',
    content: '',
    status: 'saved',
    conflict: null,
    error: null,
    updatedAt: null,
    promoting: false,
  };
  /** Text the server is known to hold (base for the next save). */
  let serverContent = '';
  /** ETag matching `serverContent`, or `null` once a save moved it (the rule re-reads). */
  let serverEtag: string | null = null;
  /** Saves this session is watching, oldest first: id → text it sends. */
  const tracked = new Map<string, string>();
  /** Last status seen per tracked save, to spot a Sync issues resolution. */
  const lastStatus = new Map<string, PendingChangeRecord['status']>();
  /** Tracked saves the server refused (not a two-version conflict): id → message. */
  const failedSaves = new Map<string, string>();
  /** An adopted save landed while `load()` was still reading the server copy. */
  let landedWhileLoading = false;
  let autosaveTimer: unknown = null;
  let loadPromise: Promise<void> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let disposed = false;

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const set = (patch: Partial<ScratchpadSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    emit();
  };

  /** Text the server will hold once every queued save lands. */
  const expectedServerText = (): string => {
    const values = [...tracked.values()];
    return values.length > 0 ? values[values.length - 1]! : serverContent;
  };

  const settledStatus = (): ScratchpadSyncStatus => {
    if (snapshot.conflict) return 'conflict';
    if (failedSaves.size > 0) return 'failed';
    if (snapshot.content !== expectedServerText()) return 'dirty';
    return tracked.size > 0 ? 'syncing' : 'saved';
  };

  /** Recomputes `status` and keeps `error` in step with it. */
  const applyStatus = () => {
    const status = settledStatus();
    const failures = [...failedSaves.values()];
    set({ status, error: status === 'failed' ? (failures[failures.length - 1] ?? FAILED_MESSAGE) : null });
  };

  const clearAutosave = () => {
    if (autosaveTimer !== null) {
      timers.clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }
  };

  /** Runs async work one at a time, so queued saves keep their order. */
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const forget = (pendingChangeId: string) => {
    tracked.delete(pendingChangeId);
    lastStatus.delete(pendingChangeId);
    failedSaves.delete(pendingChangeId);
  };

  const showConflict = async (record: PendingChangeRecord) => {
    const stored = await deps.stagingStore.getConflictByPendingChangeId(record.id);
    if (disposed || !tracked.has(record.id) || lastStatus.get(record.id) !== 'conflict') return;
    const conflict: ScratchpadConflict = {
      pendingChangeId: record.id,
      serverContent: stored?.serverContent ?? '',
      localContent: stored?.localContent ?? tracked.get(record.id) ?? snapshot.content,
      serverEtag: stored?.serverEtag ?? null,
    };
    clearAutosave();
    set({ conflict, status: 'conflict', error: null });
  };

  const onEngineSnapshot = (engineSnapshot: PendingChangesSnapshot) => {
    if (disposed) return;
    const present = new Map(engineSnapshot.items.map((item) => [item.id, item]));
    let changed = false;
    let externallyResolved = false;
    for (const [id, content] of [...tracked]) {
      const record = present.get(id);
      const before = lastStatus.get(id);
      if (!record) {
        forget(id);
        changed = true;
        if (before === 'conflict' || before === 'failed') {
          // Resolved (Reload latest / Discard / Save as copy) from Sync issues. The
          // session's own resolutions forget their saves first, so never land here.
          externallyResolved = true;
        } else {
          serverContent = content;
          serverEtag = null;
          if (snapshot.loadState === 'loading') landedWhileLoading = true;
        }
        continue;
      }
      if (before === record.status) continue;
      lastStatus.set(id, record.status);
      changed = true;
      const isScratchpadConflict =
        record.status === 'conflict' &&
        (record.lastErrorCode === NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_CONFLICT || !record.lastErrorCode);
      if (isScratchpadConflict) {
        failedSaves.delete(id);
        void showConflict(record);
      } else if (record.status === 'conflict' || record.status === 'failed') {
        failedSaves.set(id, record.lastError ?? FAILED_MESSAGE);
      } else {
        // Retried (for example Overwrite from Sync issues): back in the queue.
        failedSaves.delete(id);
      }
    }
    const conflictId = snapshot.conflict?.pendingChangeId;
    if (conflictId && (!tracked.has(conflictId) || lastStatus.get(conflictId) !== 'conflict')) {
      snapshot = { ...snapshot, conflict: null };
      changed = true;
    }
    if (!changed || snapshot.loadState !== 'ready') return;
    applyStatus();
    if (externallyResolved && tracked.size === 0) {
      void reloadFromServer({ replaceDraft: true });
    }
  };

  const unsubscribeEngine = deps.engine.subscribe(onEngineSnapshot);

  const reloadFromServer = async (options: { replaceDraft: boolean }) => {
    const contentBefore = snapshot.content;
    try {
      const doc = await deps.transport.load();
      if (disposed) return;
      serverContent = doc.content;
      serverEtag = doc.etag || null;
      void deps.cache?.write(doc).catch(() => undefined);
      // Never replace text typed while the request was out.
      const replace = options.replaceDraft && snapshot.content === contentBefore && tracked.size === 0;
      const content = replace ? doc.content : snapshot.content;
      snapshot = { ...snapshot, content, updatedAt: doc.updated_at ?? null };
      applyStatus();
    } catch {
      // Offline: keep what the editor shows; the next refresh tries again.
    }
  };

  const load = (): Promise<void> => {
    if (loadPromise) return loadPromise;
    set({ loadState: 'loading', error: null });
    landedWhileLoading = false;
    loadPromise = (async () => {
      // Adopt saves still queued from an earlier run (e.g. edited offline, app closed).
      // Their status is left unseen so the engine snapshot below reports it.
      const engineSnapshot = await deps.engine.refreshSnapshot();
      const queued = engineSnapshot.items.filter(isScratchpadSave);
      for (const record of queued) {
        const content = queuedContent(record);
        if (content !== null && !tracked.has(record.id)) tracked.set(record.id, content);
      }
      let doc: ScratchpadDocument | null = null;
      let fromServer = false;
      try {
        doc = await deps.transport.load();
        fromServer = true;
        void deps.cache?.write(doc).catch(() => undefined);
      } catch {
        doc = (await deps.cache?.read().catch(() => null)) ?? null;
      }
      if (disposed) return;
      // Catch up on anything that landed, failed or conflicted while we were reading.
      onEngineSnapshot(deps.engine.getSnapshot());
      const firstBase = (queued[0]?.payload as Partial<ScratchpadSavePayload> | null)?.baseContent;
      if (landedWhileLoading) {
        // `serverContent` already holds the landed text; the read may predate it.
        serverEtag = null;
      } else if (doc) {
        serverContent = doc.content;
        // A cached ETag may be stale: let the replay rule re-read before writing.
        serverEtag = fromServer ? doc.etag || null : null;
      } else if (typeof firstBase === 'string') {
        serverContent = firstBase;
        serverEtag = null;
      } else if (tracked.size === 0) {
        set({ loadState: 'error', error: OFFLINE_MESSAGE });
        loadPromise = null;
        return;
      }
      snapshot = {
        ...snapshot,
        loadState: 'ready',
        content: tracked.size > 0 ? expectedServerText() : serverContent,
        updatedAt: doc?.updated_at ?? null,
      };
      applyStatus();
    })();
    return loadPromise;
  };

  const enqueueDraft = (): Promise<void> =>
    serialize(async () => {
      if (disposed || snapshot.loadState !== 'ready' || snapshot.conflict) return;
      const content = snapshot.content;
      if (content === expectedServerText()) {
        applyStatus();
        return;
      }
      const record = await enqueueScratchpadSave(deps.engine, {
        ifMatch: tracked.size === 0 ? serverEtag : null,
        content,
        baseContent: expectedServerText(),
      });
      if (!tracked.has(record.id)) {
        tracked.set(record.id, content);
        lastStatus.set(record.id, record.status);
      }
      applyStatus();
      void deps.engine.flush().catch(() => undefined);
    });

  const flush = async () => {
    clearAutosave();
    await enqueueDraft();
  };

  const scheduleAutosave = () => {
    clearAutosave();
    if (snapshot.conflict || snapshot.content === expectedServerText()) return;
    autosaveTimer = timers.setTimeout(() => {
      autosaveTimer = null;
      void enqueueDraft();
    }, autosaveDelayMs);
  };

  const setContent = (content: string) => {
    if (disposed || snapshot.loadState !== 'ready' || content === snapshot.content) return;
    snapshot = { ...snapshot, content };
    applyStatus();
    scheduleAutosave();
  };

  const refresh = async () => {
    if (snapshot.loadState !== 'ready') {
      loadPromise = null;
      await load();
      return;
    }
    if (tracked.size > 0 || snapshot.conflict || snapshot.content !== serverContent) return;
    await reloadFromServer({ replaceDraft: true });
  };

  const requireConflict = (): ScratchpadConflict => {
    if (!snapshot.conflict) throw new Error('The Scratchpad has no conflict to resolve.');
    return snapshot.conflict;
  };

  /**
   * Drops saves queued behind the conflicted one: their base is the conflicted text,
   * so they would only raise the same conflict again. Discarded before the head so the
   * lane never starts one of them mid-resolution.
   */
  const discardTrailingSaves = async (conflictId: string) => {
    const trailing = [...tracked.keys()].filter((id) => id !== conflictId);
    for (const id of trailing) forget(id);
    for (const id of trailing) await deps.engine.discardItem(id);
  };

  /** Stops watching the conflicted save before resolving it, so our own resolution isn't
   * mistaken for one made from Sync issues. Returns a restore for when it fails. */
  const detachConflict = (conflict: ScratchpadConflict) => {
    const content = tracked.get(conflict.pendingChangeId);
    const status = lastStatus.get(conflict.pendingChangeId);
    tracked.delete(conflict.pendingChangeId);
    lastStatus.delete(conflict.pendingChangeId);
    return () => {
      if (content === undefined) return;
      // Put it back at the front: it is still the head of the lane.
      const rest = [...tracked];
      tracked.clear();
      tracked.set(conflict.pendingChangeId, content);
      for (const [id, text] of rest) tracked.set(id, text);
      if (status) lastStatus.set(conflict.pendingChangeId, status);
    };
  };

  const reloadLatest = () =>
    serialize(async () => {
      const conflict = requireConflict();
      clearAutosave();
      const restore = detachConflict(conflict);
      try {
        await discardTrailingSaves(conflict.pendingChangeId);
        const { snapshot: stored } = await resolveNoteConflictReloadLatest(
          deps.engine,
          deps.stagingStore,
          conflict.pendingChangeId,
        );
        serverContent = stored.serverContent;
        serverEtag = stored.serverEtag;
        snapshot = { ...snapshot, content: stored.serverContent, conflict: null };
        applyStatus();
      } catch (error) {
        restore();
        throw error;
      }
    });

  const overwrite = () =>
    serialize(async () => {
      const conflict = requireConflict();
      clearAutosave();
      await resolveNoteConflictOverwrite(deps.engine, deps.stagingStore, conflict.pendingChangeId);
      if (tracked.has(conflict.pendingChangeId)) {
        // Still queued (not already landed): it now sends the reviewed draft over the
        // server version the User saw. Saves queued behind it follow in order.
        tracked.set(conflict.pendingChangeId, conflict.localContent);
        lastStatus.set(conflict.pendingChangeId, 'pending');
        failedSaves.delete(conflict.pendingChangeId);
        serverContent = conflict.serverContent;
        serverEtag = conflict.serverEtag;
      }
      snapshot = { ...snapshot, conflict: null };
      applyStatus();
      void deps.engine.flush().catch(() => undefined);
    }).then(() =>
      // Edits typed while the conflict was open (and not already queued) follow it.
      enqueueDraft(),
    );

  const saveLocalCopyAsNote = () =>
    serialize(async () => {
      if (!snapshot.conflict) return null;
      const conflict = snapshot.conflict;
      clearAutosave();
      // The copy keeps everything the User has typed, including edits made after the
      // conflicted save was queued.
      const draft = snapshot.content;
      const restore = detachConflict(conflict);
      let localNoteId: string;
      try {
        await discardTrailingSaves(conflict.pendingChangeId);
        const created = await enqueueNoteCreate(deps.engine, deps.stagingStore, {
          title: deriveScratchpadNoteTitle(draft) || FALLBACK_PROMOTED_TITLE,
          content: draft,
        });
        localNoteId = created.localNoteId;
        await deps.engine.discardItem(conflict.pendingChangeId);
        await deps.stagingStore.deleteConflictByPendingChangeId(conflict.pendingChangeId);
      } catch (error) {
        restore();
        throw error;
      }
      serverContent = conflict.serverContent;
      serverEtag = conflict.serverEtag;
      snapshot = { ...snapshot, content: conflict.serverContent, conflict: null };
      applyStatus();
      void deps.engine.flush().catch(() => undefined);
      return { localNoteId };
    });

  const copyUnsavedText = async (copy?: (text: string) => void | Promise<void>) => {
    const text = snapshot.content;
    await copy?.(text);
    return text;
  };

  const blockedReason = (): 'conflict' | 'failed' | null => {
    if (snapshot.conflict) return 'conflict';
    if (failedSaves.size > 0) return 'failed';
    return null;
  };

  const saveAsNote = async (): Promise<SaveScratchpadAsNoteResult> => {
    if (snapshot.loadState !== 'ready') return { kind: 'skipped', reason: 'not_ready' };
    if (snapshot.promoting) return { kind: 'skipped', reason: 'busy' };
    const blockedBefore = blockedReason();
    if (blockedBefore) return { kind: 'skipped', reason: blockedBefore };
    const content = snapshot.content;
    if (!content.trim()) return { kind: 'skipped', reason: 'empty' };
    set({ promoting: true });
    try {
      // Queue pending edits first so the Scratchpad's own history stays in order.
      await flush();
      const blocked = blockedReason();
      if (blocked) return { kind: 'skipped', reason: blocked };
      const title = deriveScratchpadNoteTitle(content) || FALLBACK_PROMOTED_TITLE;
      const created = await enqueueNoteCreate(deps.engine, deps.stagingStore, { title, content });
      const newerEditsKept = snapshot.content !== content;
      if (!newerEditsKept && !snapshot.conflict) {
        clearAutosave();
        snapshot = { ...snapshot, content: '' };
        applyStatus();
        await enqueueDraft();
      }
      void deps.engine.flush().catch(() => undefined);
      return { kind: 'saved', localNoteId: created.localNoteId, title, newerEditsKept };
    } finally {
      set({ promoting: false });
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    refresh,
    setContent,
    flush,
    reloadLatest,
    overwrite,
    saveLocalCopyAsNote,
    copyUnsavedText,
    saveAsNote,
    dispose: () => {
      disposed = true;
      clearAutosave();
      unsubscribeEngine();
      listeners.clear();
    },
  };
}

// -----------------------------------------------------------------------------
// Shared instance + hook
// -----------------------------------------------------------------------------

export function createApiScratchpadTransport(apiClient: OutpostApiClient): ScratchpadTransport {
  return {
    load: async (signal) => {
      const result = await apiClient.GET('/api/v1/notes/scratchpad', { signal });
      if (!result.response.ok || !result.data) {
        throw new Error(`Scratchpad request failed (${result.response.status})`);
      }
      return result.data;
    },
  };
}

interface RegistryEntry {
  readonly session: ScratchpadSession;
  retainCount: number;
}

/** One session per queue engine: a new sign-in gets a new engine, so a fresh session. */
const registry = new WeakMap<PendingChangesEngine, RegistryEntry>();

export function getSharedScratchpadSession(
  deps: Omit<ScratchpadSessionDeps, 'transport'> & { readonly transport: ScratchpadTransport },
): ScratchpadSession {
  let entry = registry.get(deps.engine);
  if (!entry) {
    entry = { session: createScratchpadSession(deps), retainCount: 0 };
    registry.set(deps.engine, entry);
  }
  return entry.session;
}

function retainShared(engine: PendingChangesEngine): () => void {
  const entry = registry.get(engine);
  if (!entry) return () => undefined;
  entry.retainCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.retainCount -= 1;
    if (entry.retainCount === 0) {
      // Last editor closed: queue any unsaved text right away.
      void entry.session.flush().catch(() => undefined);
    }
  };
}

const EMPTY_SNAPSHOT: ScratchpadSnapshot = {
  loadState: 'idle',
  content: '',
  status: 'saved',
  conflict: null,
  error: null,
  updatedAt: null,
  promoting: false,
};

const noopSubscribe = () => () => undefined;

export interface UseScratchpadSessionResult {
  readonly snapshot: ScratchpadSnapshot;
  /** `null` while signed out or before the durable queue is ready. */
  readonly session: ScratchpadSession | null;
}

/**
 * The shared Scratchpad for this signed-in session. Notes `Scratchpad` and tablet
 * `Workbench` both call this and get the same live text.
 */
export interface UseScratchpadSessionOptions {
  /** Explicit wiring (tests, previews). Defaults to the signed-in runtime. */
  readonly apiClient?: OutpostApiClient | null;
  readonly engine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableNotesStagingStore | null;
  readonly cacheStore?: Pick<CacheStore, 'getValue' | 'setValue'> | null;
}

export function useScratchpadSession(options: UseScratchpadSessionOptions = {}): UseScratchpadSessionResult {
  const core = useOptionalCoreRuntime();
  const mobile = useOptionalMobileRuntime();
  const apiClient = options.apiClient !== undefined ? options.apiClient : (core?.apiClient ?? null);
  const engine = options.engine !== undefined ? options.engine : (mobile?.queueEngine ?? null);
  const stagingStore =
    options.stagingStore !== undefined ? options.stagingStore : (mobile?.notesStagingStore ?? null);
  const cacheStore = options.cacheStore !== undefined ? options.cacheStore : (mobile?.storage?.cache ?? null);

  const session = useMemo(() => {
    if (!engine || !stagingStore || !apiClient) return null;
    return getSharedScratchpadSession({
      engine,
      stagingStore,
      transport: createApiScratchpadTransport(apiClient),
      cache: cacheStore ? createCacheScratchpadOfflineCache(cacheStore) : null,
    });
  }, [apiClient, cacheStore, engine, stagingStore]);

  useEffect(() => {
    if (!session || !engine) return undefined;
    const release = retainShared(engine);
    void session.load().catch(() => undefined);
    return release;
  }, [engine, session]);

  const snapshot = useSyncExternalStore(
    session?.subscribe ?? noopSubscribe,
    session?.getSnapshot ?? (() => EMPTY_SNAPSHOT),
    session?.getSnapshot ?? (() => EMPTY_SNAPSHOT),
  );

  return { snapshot, session };
}
