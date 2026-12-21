import type { components } from '@outpost/api-client';
import type {
  AttachmentImageSuggestion,
  AttachmentResolveRequest,
  ItemLinkCandidate,
  ItemLinkCandidateGroup,
  ItemLinkCanonicalResolution,
  ItemLinkKind,
  ItemLinkURIParams,
  ResolvedAttachment,
  TaskWikilinkCandidate,
  WikilinkResolution,
  WikilinkSuggestion,
} from '@outpost/notes-editor-core';

/**
 * A Drive attachment resolved on the native side. Images arrive with their
 * pixels already inlined as a raster `data:` URL (see
 * `hydrateAttachmentImageDataUrl`), so the sandboxed editor web view never
 * needs network access or a Bearer token.
 */
export interface MobileResolvedAttachment extends ResolvedAttachment {
  readonly image_data_url?: string | null;
}

/**
 * Native services the Markdown editor web view can ask for. Every member is
 * optional: the editor turns off the matching feature when a screen does not
 * supply it (for example Task descriptions have no attachments).
 */
export interface MarkdownEditorHost {
  /** Live Note search for `[[`, used once the preloaded suggestions run out. */
  readonly searchNotes?: (query: string, signal: AbortSignal) => Promise<readonly WikilinkSuggestion[]>;
  /** Live Task search for `[[T-`. */
  readonly searchTasks?: (query: string, signal: AbortSignal) => Promise<readonly TaskWikilinkCandidate[]>;
  /** Resolves a `[[Note]]` target so the link renders as found or missing. */
  readonly resolveNote?: (target: string, signal: AbortSignal) => Promise<WikilinkResolution>;
  /** Workspace search for `@` Item Links, grouped by kind. */
  readonly searchItems?: (
    params: { readonly q: string; readonly kinds: readonly ItemLinkKind[]; readonly limit: number },
    signal: AbortSignal,
  ) => Promise<readonly ItemLinkCandidateGroup[]>;
  /** Heals Email and Calendar links into durable URIs before they are inserted. */
  readonly resolveCanonicalURI?: (
    params: ItemLinkURIParams,
    signal: AbortSignal,
  ) => Promise<ItemLinkCanonicalResolution | null>;
  /** Server-verified unambiguous `[[target]]` for a Note picked from `@`. */
  readonly resolveNoteWikilinkTarget?: (
    candidate: Pick<ItemLinkCandidate, 'targetID' | 'title' | 'subtitle'>,
    signal: AbortSignal,
  ) => Promise<string | null>;
  /** Resolves `![[image.png]]` / `![](relative.png)` and inlines image pixels. */
  readonly resolveAttachment?: (
    request: AttachmentResolveRequest,
    signal: AbortSignal,
  ) => Promise<MobileResolvedAttachment | null>;
  /** Drive image search for `![[` autocomplete. */
  readonly searchImages?: (query: string, signal: AbortSignal) => Promise<readonly AttachmentImageSuggestion[]>;
  /**
   * Native only (never asked for by the web view): looks up a tapped Item
   * Link through `POST /api/v1/notes/resolve-item-link`, so the editor can
   * follow moved items and say when one was trashed or deleted.
   */
  readonly resolveItemLink?: (
    params: ItemLinkURIParams,
    signal: AbortSignal,
  ) => Promise<components['schemas']['ItemLinkResolution'] | null>;
  /** Markdown source (`![[name]]` or a relative link) for an existing Drive item. */
  readonly attachmentSourceForItem?: (itemId: string, signal: AbortSignal) => Promise<string | null>;
}

export interface MarkdownHostRequestMap {
  readonly searchNotes: { readonly req: { readonly query: string }; readonly res: readonly WikilinkSuggestion[] };
  readonly searchTasks: { readonly req: { readonly query: string }; readonly res: readonly TaskWikilinkCandidate[] };
  readonly resolveNote: { readonly req: { readonly target: string }; readonly res: WikilinkResolution };
  readonly searchItems: {
    readonly req: { readonly q: string; readonly kinds: readonly ItemLinkKind[]; readonly limit: number };
    readonly res: readonly ItemLinkCandidateGroup[];
  };
  readonly resolveCanonicalURI: { readonly req: ItemLinkURIParams; readonly res: ItemLinkCanonicalResolution | null };
  readonly resolveNoteWikilinkTarget: {
    readonly req: Pick<ItemLinkCandidate, 'targetID' | 'title' | 'subtitle'>;
    readonly res: string | null;
  };
  readonly resolveAttachment: { readonly req: AttachmentResolveRequest; readonly res: MobileResolvedAttachment | null };
  readonly searchImages: { readonly req: { readonly query: string }; readonly res: readonly AttachmentImageSuggestion[] };
  readonly attachmentSourceForItem: { readonly req: { readonly itemId: string }; readonly res: string | null };
}

export type MarkdownHostRequestKind = keyof MarkdownHostRequestMap;

export const MARKDOWN_HOST_REQUEST_KINDS: readonly MarkdownHostRequestKind[] = [
  'searchNotes',
  'searchTasks',
  'resolveNote',
  'searchItems',
  'resolveCanonicalURI',
  'resolveNoteWikilinkTarget',
  'resolveAttachment',
  'searchImages',
  'attachmentSourceForItem',
];

/** Which host services exist, sent to the web view as JSON so it only enables working features. */
export type MarkdownHostFeatures = Readonly<Record<MarkdownHostRequestKind, boolean>>;

export function markdownHostFeatures(host: MarkdownEditorHost | null | undefined): MarkdownHostFeatures {
  const features = {} as Record<MarkdownHostRequestKind, boolean>;
  for (const kind of MARKDOWN_HOST_REQUEST_KINDS) {
    features[kind] = typeof host?.[kind] === 'function';
  }
  return features;
}

export function parseMarkdownHostFeatures(json: string | undefined): MarkdownHostFeatures {
  const features = {} as Record<MarkdownHostRequestKind, boolean>;
  let parsed: unknown = null;
  try {
    parsed = json ? JSON.parse(json) : null;
  } catch {
    parsed = null;
  }
  for (const kind of MARKDOWN_HOST_REQUEST_KINDS) {
    features[kind] = Boolean(parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>)[kind] === true);
  }
  return features;
}

type HostResponseEnvelope = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/** Searches that a newer request of the same kind makes obsolete. */
const SUPERSEDING_KINDS: ReadonlySet<MarkdownHostRequestKind> = new Set([
  'searchNotes',
  'searchTasks',
  'searchItems',
  'searchImages',
]);

export const DEFAULT_HOST_REQUEST_TIMEOUT_MS = 8_000;

export interface DomHostRequester {
  request<K extends MarkdownHostRequestKind>(
    kind: K,
    payload: MarkdownHostRequestMap[K]['req'],
    signal?: AbortSignal,
  ): Promise<MarkdownHostRequestMap[K]['res']>;
  /** Called by the native side (through the DOM imperative handle) with a JSON response. */
  deliver(requestId: string, responseJson: string): void;
  /** Rejects every outstanding request (renderer teardown). */
  cancelAll(): void;
  readonly pendingCount: () => number;
}

export interface DomHostRequesterOptions {
  readonly timeoutMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export class HostRequestError extends Error {
  constructor(readonly reason: 'timeout' | 'aborted' | 'failed' | 'cancelled') {
    super(`Markdown host request ${reason}`);
    this.name = 'HostRequestError';
  }
}

/**
 * Web-view side of the editor ↔ native request channel. `send` posts the
 * request to native; native answers by calling `deliver` with the same id.
 * Requests time out (never hang autocomplete forever), honor `AbortSignal`,
 * and ignore late or duplicate answers.
 */
export function createDomHostRequester(
  send: (requestId: string, kind: MarkdownHostRequestKind, payloadJson: string) => void,
  options: DomHostRequesterOptions = {},
): DomHostRequester {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HOST_REQUEST_TIMEOUT_MS;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let seq = 0;
  const pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: HostRequestError) => void;
    timer: unknown;
    cleanup: () => void;
  }>();

  const settle = (requestId: string) => {
    const entry = pending.get(requestId);
    if (!entry) return null;
    pending.delete(requestId);
    clearTimer(entry.timer);
    entry.cleanup();
    return entry;
  };

  return {
    request(kind, payload, signal) {
      if (signal?.aborted) return Promise.reject(new HostRequestError('aborted'));
      seq += 1;
      const requestId = `mdh_${seq}`;
      return new Promise((resolve, reject) => {
        const onAbort = () => settle(requestId)?.reject(new HostRequestError('aborted'));
        signal?.addEventListener('abort', onAbort);
        const timer = setTimer(() => settle(requestId)?.reject(new HostRequestError('timeout')), timeoutMs);
        pending.set(requestId, {
          resolve: resolve as (value: unknown) => void,
          reject,
          timer,
          cleanup: () => signal?.removeEventListener('abort', onAbort),
        });
        try {
          send(requestId, kind, JSON.stringify(payload));
        } catch {
          settle(requestId)?.reject(new HostRequestError('failed'));
        }
      });
    },

    deliver(requestId, responseJson) {
      const entry = settle(requestId);
      if (!entry) return;
      let envelope: HostResponseEnvelope;
      try {
        envelope = JSON.parse(responseJson) as HostResponseEnvelope;
      } catch {
        entry.reject(new HostRequestError('failed'));
        return;
      }
      if (envelope && envelope.ok === true) {
        entry.resolve(envelope.value);
      } else {
        entry.reject(new HostRequestError('failed'));
      }
    },

    cancelAll() {
      for (const requestId of [...pending.keys()]) {
        settle(requestId)?.reject(new HostRequestError('cancelled'));
      }
    },

    pendingCount: () => pending.size,
  };
}

export interface NativeHostResponder {
  /** Answers one web-view request; resolves with the JSON envelope to deliver back. */
  answer(requestId: string, kind: string, payloadJson: string): Promise<string>;
  /** Aborts every in-flight native call (sheet unmount or document switch). */
  abortAll(): void;
}

const FAILED_ENVELOPE = JSON.stringify({ ok: false } satisfies HostResponseEnvelope);

/**
 * Native side of the request channel. Looks up the matching host service,
 * runs it with an `AbortSignal` (a newer search of the same kind aborts the
 * older one), and always resolves with a JSON envelope — never throws across
 * the bridge.
 */
export function createNativeHostResponder(getHost: () => MarkdownEditorHost | null | undefined): NativeHostResponder {
  const inFlight = new Map<string, { kind: MarkdownHostRequestKind; controller: AbortController }>();
  const latestByKind = new Map<MarkdownHostRequestKind, string>();

  return {
    async answer(requestId, kind, payloadJson) {
      if (!(MARKDOWN_HOST_REQUEST_KINDS as readonly string[]).includes(kind)) return FAILED_ENVELOPE;
      const typedKind = kind as MarkdownHostRequestKind;
      const service = getHost()?.[typedKind] as ((payload: unknown, signal: AbortSignal) => Promise<unknown>) | undefined;
      if (typeof service !== 'function') return FAILED_ENVELOPE;
      let payload: unknown;
      try {
        payload = JSON.parse(payloadJson);
      } catch {
        return FAILED_ENVELOPE;
      }

      if (SUPERSEDING_KINDS.has(typedKind)) {
        const previous = latestByKind.get(typedKind);
        if (previous) inFlight.get(previous)?.controller.abort();
        latestByKind.set(typedKind, requestId);
      }
      const controller = new AbortController();
      inFlight.set(requestId, { kind: typedKind, controller });
      try {
        const args = unpackServiceArgs(typedKind, payload);
        const value = await service.call(getHost(), args, controller.signal);
        if (controller.signal.aborted) return FAILED_ENVELOPE;
        return JSON.stringify({ ok: true, value: value ?? null } satisfies HostResponseEnvelope);
      } catch {
        return FAILED_ENVELOPE;
      } finally {
        inFlight.delete(requestId);
        if (latestByKind.get(typedKind) === requestId) latestByKind.delete(typedKind);
      }
    },

    abortAll() {
      for (const { controller } of inFlight.values()) controller.abort();
      inFlight.clear();
      latestByKind.clear();
    },
  };
}

function unpackServiceArgs(kind: MarkdownHostRequestKind, payload: unknown): unknown {
  const record = (payload ?? {}) as Record<string, unknown>;
  switch (kind) {
    case 'searchNotes':
    case 'searchTasks':
    case 'searchImages':
      return typeof record.query === 'string' ? record.query : '';
    case 'resolveNote':
      return typeof record.target === 'string' ? record.target : '';
    case 'attachmentSourceForItem':
      return typeof record.itemId === 'string' ? record.itemId : '';
    default:
      return payload;
  }
}
