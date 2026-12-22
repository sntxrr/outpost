import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

export type ComposerLaunchMode = 'new' | 'reply' | 'reply_all' | 'forward' | 'draft';

export type ComposerLaunchSource =
  | 'email'
  | 'contacts'
  | 'contacts-group'
  | 'mailto'
  | 'share'
  | 'draft'
  | 'other';

export interface ComposerRecipient {
  readonly email: string;
  readonly name?: string;
}

export interface ComposerSeedAttachment {
  readonly uri: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface ComposerSeed {
  readonly mode?: ComposerLaunchMode;
  readonly accountId?: string;
  readonly identityId?: string;
  readonly draftId?: string;
  readonly localDraftId?: string;
  readonly pendingSendChangeId?: string;
  readonly localDraftPayload?: Readonly<Record<string, unknown>>;
  readonly messageId?: string;
  readonly threadId?: string;
  readonly to?: readonly ComposerRecipient[];
  readonly cc?: readonly ComposerRecipient[];
  readonly bcc?: readonly ComposerRecipient[];
  readonly subject?: string;
  readonly body?: string;
  readonly bodyHtml?: string;
  readonly attachments?: readonly ComposerSeedAttachment[];
  readonly source?: ComposerLaunchSource;
}

export interface ComposerLaunchRequest {
  readonly seq: number;
  readonly seed: ComposerSeed;
}

type ComposerRequestListener = (request: ComposerLaunchRequest) => void;

let currentRequest: ComposerLaunchRequest | null = null;
let nextSeq = 1;
const snapshotListeners = new Set<() => void>();
const imperativeListeners = new Set<ComposerRequestListener>();

function notifySnapshotListeners(): void {
  for (const listener of [...snapshotListeners]) {
    if (snapshotListeners.has(listener)) {
      listener();
    }
  }
}

/**
 * Launches the global Email composer modal with an optional seed.
 *
 * Used across Email list/reader, Contacts Email / Email Group (`bcc`), and
 * `mailto:` links without coupling callers to the Composer screen implementation.
 */
export function openComposer(seed: ComposerSeed = {}): ComposerLaunchRequest {
  const request: ComposerLaunchRequest = {
    seq: nextSeq++,
    seed: { ...seed },
  };

  if (imperativeListeners.size > 0) {
    currentRequest = null;
    for (const listener of [...imperativeListeners]) {
      if (imperativeListeners.has(listener)) {
        listener(request);
      }
    }
    notifySnapshotListeners();
    return request;
  }

  currentRequest = request;
  notifySnapshotListeners();
  return request;
}

/** Marks a pending composer launch request up to `seq` as consumed. */
export function consumeComposerRequest(seq: number): void {
  if (currentRequest && currentRequest.seq <= seq) {
    currentRequest = null;
    notifySnapshotListeners();
  }
}

/** Atomically reads and clears any pending unconsumed composer launch request. */
export function takePendingComposerRequest(): ComposerLaunchRequest | null {
  if (!currentRequest) {
    return null;
  }
  const pending = currentRequest;
  currentRequest = null;
  notifySnapshotListeners();
  return pending;
}

/**
 * Subscribes to live composer launch requests. While at least one listener is
 * attached, `openComposer()` delivers directly without leaving stale pending state.
 */
export function subscribeComposerRequests(listener: ComposerRequestListener): () => void {
  imperativeListeners.add(listener);
  return () => {
    imperativeListeners.delete(listener);
  };
}

/** Clears pending composer state (used on sign-out / terminal wipe and tests). */
export function resetComposerBus(): void {
  if (currentRequest === null) {
    return;
  }
  currentRequest = null;
  notifySnapshotListeners();
}

function subscribeSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function getSnapshot(): ComposerLaunchRequest | null {
  return currentRequest;
}

/**
 * Reactive subscription to the latest unconsumed composer launch request.
 */
export function useComposerLaunchRequest(): ComposerLaunchRequest | null {
  return useSyncExternalStore(subscribeSnapshot, getSnapshot, getSnapshot);
}

/**
 * Convenience host hook mounted by the Email Composer modal (#1093):
 * immediately drains any pending launch queued before mount, then delivers
 * every subsequent `openComposer(seed)` call live.
 */
export function useComposerLauncher(
  onLaunch: (seed: ComposerSeed, seq: number) => void,
): void {
  const callbackRef = useRef(onLaunch);

  useLayoutEffect(() => {
    callbackRef.current = onLaunch;
  }, [onLaunch]);

  useEffect(() => {
    const unsubscribe = subscribeComposerRequests((request) => {
      callbackRef.current(request.seed, request.seq);
    });
    const pending = takePendingComposerRequest();
    if (pending) {
      callbackRef.current(pending.seed, pending.seq);
    }
    return unsubscribe;
  }, []);
}

function decodeMailtoParam(raw: string): string {
  const plusNormalized = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plusNormalized);
  } catch {
    return plusNormalized;
  }
}

function decodeMailtoPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseSingleRecipient(rawEntry: string): ComposerRecipient | null {
  const trimmed = rawEntry.trim();
  if (!trimmed) {
    return null;
  }
  // Support `Display Name <addr@example.com>` and bare `addr@example.com`.
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (angleMatch) {
    const name = angleMatch[1]?.trim().replace(/^["']|["']$/g, '');
    const email = angleMatch[2]?.trim();
    if (!email || !email.includes('@')) {
      return null;
    }
    return name ? { email, name } : { email };
  }
  if (!trimmed.includes('@')) {
    return null;
  }
  return { email: trimmed };
}

function parseRecipientList(rawValue: string): ComposerRecipient[] {
  const result: ComposerRecipient[] = [];
  for (const part of rawValue.split(',')) {
    const parsed = parseSingleRecipient(part);
    if (parsed) {
      result.push(parsed);
    }
  }
  return result;
}

/**
 * Parses an RFC 6068 `mailto:` URI into a normalized `ComposerSeed`, or `null`
 * if the input is not a valid `mailto:` URL.
 */
export function parseMailtoUrl(rawUrl: string): ComposerSeed | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!/^mailto:/i.test(trimmed)) {
    return null;
  }

  const afterScheme = trimmed.slice('mailto:'.length);
  const queryIndex = afterScheme.indexOf('?');
  const pathPart = queryIndex >= 0 ? afterScheme.slice(0, queryIndex) : afterScheme;
  const queryPart = queryIndex >= 0 ? afterScheme.slice(queryIndex + 1) : '';

  const to: ComposerRecipient[] = pathPart ? parseRecipientList(decodeMailtoPath(pathPart)) : [];
  const cc: ComposerRecipient[] = [];
  const bcc: ComposerRecipient[] = [];
  let subject: string | undefined;
  let body: string | undefined;

  if (queryPart) {
    for (const pair of queryPart.split('&')) {
      if (!pair) {
        continue;
      }
      const eqIdx = pair.indexOf('=');
      const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
      const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
      const key = decodeMailtoParam(rawKey).trim().toLowerCase();
      const val = decodeMailtoParam(rawVal);

      if (key === 'to') {
        to.push(...parseRecipientList(val));
      } else if (key === 'cc') {
        cc.push(...parseRecipientList(val));
      } else if (key === 'bcc') {
        bcc.push(...parseRecipientList(val));
      } else if (key === 'subject') {
        subject = val;
      } else if (key === 'body') {
        body = val;
      }
    }
  }

  return {
    mode: 'new',
    ...(to.length > 0 ? { to } : {}),
    ...(cc.length > 0 ? { cc } : {}),
    ...(bcc.length > 0 ? { bcc } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(body !== undefined ? { body } : {}),
    source: 'mailto',
  };
}
