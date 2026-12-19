import type React from 'react';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

import type { AppId } from './apps';
import { openComposer, parseMailtoUrl, type ComposerSeed } from './composer-bus';

export const OUTPOST_LINK_SCHEMES = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

export const DEFAULT_OUTPOST_LINK_SCHEME = OUTPOST_LINK_SCHEMES[0];

/** Apps built with native mobile screens in Wave 1. */
export const WAVE1_BUILT_APPS: readonly AppId[] = ['email', 'contacts'] as const;

export type BuiltLinkTargetKind = 'email-thread' | 'email-message' | 'contact';
export type UnbuiltLinkTargetKind = 'task' | 'calendar-event' | 'note' | 'drive-file';
export type WorkspaceLinkTargetKind = BuiltLinkTargetKind | UnbuiltLinkTargetKind;

export interface WorkspaceLinkTarget {
  readonly kind: WorkspaceLinkTargetKind;
  readonly appId: AppId;
  readonly id: string;
  readonly label?: string;
  /** Optional RFC Message-ID (`mid`) for healing moved Email links. */
  readonly messageIdHeader?: string;
  /** Optional Mail Account ID hint. */
  readonly accountId?: string;
  /** Optional Address Book ID hint for Contacts. */
  readonly addressBookId?: string;
  /** Optional iCalendar UID / occurrence hints for Calendar events. */
  readonly uid?: string;
  readonly occurrence?: string;
  readonly date?: string;
  /** Canonical Workspace path (e.g. `/mail/messages/msg_1`). */
  readonly canonicalPath: string;
}

export type ParsedOutpostLink =
  | {
      readonly type: 'workspace-item';
      readonly target: WorkspaceLinkTarget;
      readonly built: boolean;
      readonly rawUrl: string;
    }
  | {
      readonly type: 'mailto';
      readonly seed: ComposerSeed;
      readonly rawUrl: string;
    };

export type OverlayTargetStatus =
  | 'ready'
  | 'loading'
  | 'moved'
  | 'trashed'
  | 'deleted'
  | 'offline';

export interface OverlayTargetResolution {
  readonly status: OverlayTargetStatus;
  /** Optional human-readable destination when `status === 'moved'` (e.g. `"Archive"`). */
  readonly movedToLabel?: string;
  /** Optional updated target if resolved via Message-ID healing. */
  readonly resolvedTarget?: WorkspaceLinkTarget;
  /** Optional custom explanation shown in the status notice. */
  readonly message?: string;
}

export interface OverlayDetailEntry {
  readonly entryId: string;
  readonly target: WorkspaceLinkTarget;
  readonly status: OverlayTargetStatus;
  readonly movedToLabel?: string;
  readonly statusMessage?: string;
  readonly openedAtSeq: number;
}

export interface OverlayDetailRenderProps {
  readonly entry: OverlayDetailEntry;
  readonly target: WorkspaceLinkTarget;
  readonly onUpdateStatus: (resolution: OverlayTargetResolution) => void;
  readonly onOpenNestedLink: (
    input: string | WorkspaceLinkTarget,
    options?: OpenInAppLinkOptions,
  ) => OpenInAppLinkResult;
  readonly onClose: () => void;
}

export type OverlayDetailRenderer = (props: OverlayDetailRenderProps) => React.ReactNode;

export interface OpenInAppLinkOptions {
  readonly label?: string;
  readonly initialStatus?: OverlayTargetStatus;
  readonly statusMessage?: string;
  readonly movedToLabel?: string;
}

export type OpenInAppLinkResult =
  | {
      readonly handled: true;
      readonly action: 'overlay';
      readonly entry: OverlayDetailEntry;
    }
  | {
      readonly handled: true;
      readonly action: 'composer';
      readonly seed: ComposerSeed;
    }
  | {
      readonly handled: false;
      readonly reason: 'unbuilt_app';
      readonly target: WorkspaceLinkTarget;
    }
  | {
      readonly handled: false;
      readonly reason: 'invalid_link';
    };

export function isWave1BuiltApp(appId: AppId): boolean {
  return (WAVE1_BUILT_APPS as readonly string[]).includes(appId);
}

export function isBuiltLinkTargetKind(kind: WorkspaceLinkTargetKind): kind is BuiltLinkTargetKind {
  return kind === 'email-thread' || kind === 'email-message' || kind === 'contact';
}

function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseQueryString(query: string): Map<string, string> {
  const params = new Map<string, string>();
  if (!query) {
    return params;
  }
  for (const pair of query.split('&')) {
    if (!pair) {
      continue;
    }
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
    const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
    const key = safeDecode(rawKey.replace(/\+/g, ' '));
    const val = safeDecode(rawVal.replace(/\+/g, ' '));
    if (key !== null && val !== null) {
      params.set(key, val);
    }
  }
  return params;
}

function encodeQueryPairs(entries: readonly (readonly [string, string | undefined])[]): string {
  const encoded: string[] = [];
  for (const [k, v] of entries) {
    if (v !== undefined && v.length > 0) {
      encoded.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
  }
  return encoded.length > 0 ? `?${encoded.join('&')}` : '';
}

function isValidItemId(id: string | undefined): id is string {
  return typeof id === 'string' && id.length > 0 && !/[\s\r\n#?]/.test(id);
}

function buildCanonicalPath(
  kind: WorkspaceLinkTargetKind,
  id: string,
  extra: {
    readonly messageIdHeader?: string;
    readonly accountId?: string;
    readonly addressBookId?: string;
    readonly uid?: string;
    readonly occurrence?: string;
    readonly date?: string;
  },
): string {
  const safeId = encodeURIComponent(id);
  switch (kind) {
    case 'email-thread':
      return `/mail/threads/${safeId}${encodeQueryPairs([['account_id', extra.accountId]])}`;
    case 'email-message':
      return `/mail/messages/${safeId}${encodeQueryPairs([
        ['mid', extra.messageIdHeader],
        ['account_id', extra.accountId],
      ])}`;
    case 'contact':
      return `/contacts/${safeId}${encodeQueryPairs([['address_book_id', extra.addressBookId]])}`;
    case 'task':
      return `/tasks/${safeId}`;
    case 'calendar-event':
      return `/calendar/events/${safeId}${encodeQueryPairs([
        ['uid', extra.uid],
        ['occ', extra.occurrence],
        ['date', extra.date],
      ])}`;
    case 'note':
      return `/notes/${safeId}`;
    case 'drive-file':
      return `/drive/files/${safeId}`;
  }
}

function parseWorkspacePath(
  rawPath: string,
  label?: string,
): WorkspaceLinkTarget | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }
  if (trimmed.includes('#') || /[\r\n]/.test(trimmed)) {
    return null;
  }

  const queryIndex = trimmed.indexOf('?');
  const pathOnly = queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed;
  const queryPart = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';
  const params = parseQueryString(queryPart);

  const rawSegments = pathOnly.split('/').filter(Boolean);
  const segments: string[] = [];
  for (const seg of rawSegments) {
    const decoded = safeDecode(seg);
    if (decoded === null || !decoded) {
      return null;
    }
    segments.push(decoded);
  }

  if (segments.length < 2) {
    return null;
  }

  const head = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();

  // Mail / Email routes
  if (head === 'mail' || head === 'email') {
    if ((second === 'threads' || second === 'thread') && segments.length === 3) {
      const id = segments[2];
      if (!isValidItemId(id)) {
        return null;
      }
      const accountId = params.get('account_id') ?? undefined;
      return {
        kind: 'email-thread',
        appId: 'email',
        id,
        ...(label ? { label } : {}),
        ...(accountId ? { accountId } : {}),
        canonicalPath: buildCanonicalPath('email-thread', id, { accountId }),
      };
    }
    if ((second === 'messages' || second === 'message') && segments.length === 3) {
      const id = segments[2];
      if (!isValidItemId(id)) {
        return null;
      }
      const messageIdHeader = params.get('mid') ?? undefined;
      const accountId = params.get('account_id') ?? undefined;
      return {
        kind: 'email-message',
        appId: 'email',
        id,
        ...(label ? { label } : {}),
        ...(messageIdHeader ? { messageIdHeader } : {}),
        ...(accountId ? { accountId } : {}),
        canonicalPath: buildCanonicalPath('email-message', id, { messageIdHeader, accountId }),
      };
    }
    return null;
  }

  // Contacts routes
  if (head === 'contacts') {
    let id: string | undefined;
    if (segments.length === 2) {
      id = segments[1];
    } else if (segments.length === 3 && (second === 'contact' || second === 'contacts')) {
      id = segments[2];
    }
    if (!isValidItemId(id)) {
      return null;
    }
    const addressBookId = params.get('address_book_id') ?? params.get('book') ?? undefined;
    return {
      kind: 'contact',
      appId: 'contacts',
      id,
      ...(label ? { label } : {}),
      ...(addressBookId ? { addressBookId } : {}),
      canonicalPath: buildCanonicalPath('contact', id, { addressBookId }),
    };
  }

  if (
    head === 'address-books' &&
    segments.length === 4 &&
    segments[2]?.toLowerCase() === 'contacts'
  ) {
    const addressBookId = segments[1];
    const id = segments[3];
    if (!isValidItemId(addressBookId) || !isValidItemId(id)) {
      return null;
    }
    return {
      kind: 'contact',
      appId: 'contacts',
      id,
      addressBookId,
      ...(label ? { label } : {}),
      canonicalPath: buildCanonicalPath('contact', id, { addressBookId }),
    };
  }

  // Wave 2/3 unbuilt App routes
  if (head === 'tasks') {
    const id =
      segments.length === 2
        ? segments[1]
        : segments.length === 3 && second === 'task'
          ? segments[2]
          : undefined;
    if (!isValidItemId(id)) {
      return null;
    }
    return {
      kind: 'task',
      appId: 'tasks',
      id,
      ...(label ? { label } : {}),
      canonicalPath: buildCanonicalPath('task', id, {}),
    };
  }

  if (head === 'calendar') {
    const id =
      segments.length === 3 && (second === 'events' || second === 'event')
        ? segments[2]
        : undefined;
    if (!isValidItemId(id)) {
      return null;
    }
    const uid = params.get('uid') ?? undefined;
    const occurrence = params.get('occ') ?? undefined;
    const date = params.get('date') ?? undefined;
    return {
      kind: 'calendar-event',
      appId: 'calendar',
      id,
      ...(label ? { label } : {}),
      ...(uid ? { uid } : {}),
      ...(occurrence ? { occurrence } : {}),
      ...(date ? { date } : {}),
      canonicalPath: buildCanonicalPath('calendar-event', id, { uid, occurrence, date }),
    };
  }

  if (head === 'notes') {
    const id =
      segments.length === 2
        ? segments[1]
        : segments.length === 3 && second === 'note'
          ? segments[2]
          : undefined;
    if (!isValidItemId(id)) {
      return null;
    }
    return {
      kind: 'note',
      appId: 'notes',
      id,
      ...(label ? { label } : {}),
      canonicalPath: buildCanonicalPath('note', id, {}),
    };
  }

  if (head === 'drive') {
    const id =
      segments.length === 2
        ? segments[1]
        : segments.length === 3 && (second === 'files' || second === 'file')
          ? segments[2]
          : undefined;
    if (!isValidItemId(id)) {
      return null;
    }
    return {
      kind: 'drive-file',
      appId: 'drive',
      id,
      ...(label ? { label } : {}),
      canonicalPath: buildCanonicalPath('drive-file', id, {}),
    };
  }

  return null;
}

function parseItemLinkUri(rawUrl: string, label?: string): WorkspaceLinkTarget | null {
  const afterScheme = rawUrl.slice('outpost-item://'.length);
  if (!afterScheme || afterScheme.includes('#') || /[\r\n]/.test(afterScheme)) {
    return null;
  }

  const queryIndex = afterScheme.indexOf('?');
  const pathPart = queryIndex >= 0 ? afterScheme.slice(0, queryIndex) : afterScheme;
  const queryPart = queryIndex >= 0 ? afterScheme.slice(queryIndex + 1) : '';
  const parts = pathPart.split('/');
  if (parts.length !== 2) {
    return null;
  }

  const kindToken = parts[0]?.toLowerCase();
  const decodedId = safeDecode(parts[1] ?? '');
  if (!decodedId || !isValidItemId(decodedId)) {
    return null;
  }

  const params = parseQueryString(queryPart);
  switch (kindToken) {
    case 'email': {
      const messageIdHeader = params.get('mid') ?? undefined;
      const accountId = params.get('account_id') ?? undefined;
      return {
        kind: 'email-message',
        appId: 'email',
        id: decodedId,
        ...(label ? { label } : {}),
        ...(messageIdHeader ? { messageIdHeader } : {}),
        ...(accountId ? { accountId } : {}),
        canonicalPath: buildCanonicalPath('email-message', decodedId, {
          messageIdHeader,
          accountId,
        }),
      };
    }
    case 'thread':
    case 'email-thread': {
      const accountId = params.get('account_id') ?? undefined;
      return {
        kind: 'email-thread',
        appId: 'email',
        id: decodedId,
        ...(label ? { label } : {}),
        ...(accountId ? { accountId } : {}),
        canonicalPath: buildCanonicalPath('email-thread', decodedId, { accountId }),
      };
    }
    case 'contact': {
      const addressBookId = params.get('address_book_id') ?? params.get('book') ?? undefined;
      return {
        kind: 'contact',
        appId: 'contacts',
        id: decodedId,
        ...(label ? { label } : {}),
        ...(addressBookId ? { addressBookId } : {}),
        canonicalPath: buildCanonicalPath('contact', decodedId, { addressBookId }),
      };
    }
    case 'task':
      return {
        kind: 'task',
        appId: 'tasks',
        id: decodedId,
        ...(label ? { label } : {}),
        canonicalPath: buildCanonicalPath('task', decodedId, {}),
      };
    case 'event': {
      const uid = params.get('uid') ?? undefined;
      const occurrence = params.get('occ') ?? undefined;
      const date = params.get('date') ?? undefined;
      return {
        kind: 'calendar-event',
        appId: 'calendar',
        id: decodedId,
        ...(label ? { label } : {}),
        ...(uid ? { uid } : {}),
        ...(occurrence ? { occurrence } : {}),
        ...(date ? { date } : {}),
        canonicalPath: buildCanonicalPath('calendar-event', decodedId, {
          uid,
          occurrence,
          date,
        }),
      };
    }
    case 'note':
      return {
        kind: 'note',
        appId: 'notes',
        id: decodedId,
        ...(label ? { label } : {}),
        canonicalPath: buildCanonicalPath('note', decodedId, {}),
      };
    case 'file':
    case 'drive':
      return {
        kind: 'drive-file',
        appId: 'drive',
        id: decodedId,
        ...(label ? { label } : {}),
        canonicalPath: buildCanonicalPath('drive-file', decodedId, {}),
      };
    default:
      return null;
  }
}

/**
 * Canonical parser for Outpost mobile links:
 * - `com.tumbleweedlabs.outpost://open?path=...` (and `.dev` variant)
 * - `outpost-item://<kind>/<id>` Workspace Item Links
 * - Canonical Workspace paths (`/mail/threads/...`, `/mail/messages/...`, `/contacts/...`, etc.)
 * - `mailto:` links (dispatched to `composer-bus`)
 *
 * Returns `null` for unsafe, unknown, or malformed URLs without throwing.
 */
export function parseOutpostLink(
  input: string,
  options?: { readonly label?: string },
): ParsedOutpostLink | null {
  if (typeof input !== 'string') {
    return null;
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  if (/^mailto:/i.test(trimmed)) {
    const seed = parseMailtoUrl(trimmed);
    if (!seed) {
      return null;
    }
    return {
      type: 'mailto',
      seed,
      rawUrl: trimmed,
    };
  }

  if (/^outpost-item:\/\//i.test(trimmed)) {
    const target = parseItemLinkUri(trimmed, options?.label);
    if (!target) {
      return null;
    }
    return {
      type: 'workspace-item',
      target,
      built: isWave1BuiltApp(target.appId),
      rawUrl: trimmed,
    };
  }

  // Check canonical deep-link scheme `com.tumbleweedlabs.outpost(.dev)://open?path=...`
  for (const scheme of OUTPOST_LINK_SCHEMES) {
    const prefix = `${scheme}://`;
    if (trimmed.toLowerCase().startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length);
      const queryIdx = rest.indexOf('?');
      const action = (queryIdx >= 0 ? rest.slice(0, queryIdx) : rest).replace(/\/+$/, '').toLowerCase();
      if (action !== 'open' || queryIdx < 0) {
        return null;
      }
      const params = parseQueryString(rest.slice(queryIdx + 1));
      const pathParam = params.get('path');
      if (!pathParam) {
        return null;
      }
      const target = parseWorkspacePath(pathParam, options?.label);
      if (!target) {
        return null;
      }
      return {
        type: 'workspace-item',
        target,
        built: isWave1BuiltApp(target.appId),
        rawUrl: trimmed,
      };
    }
  }

  // Relative Workspace path (e.g. `/mail/threads/thr_1`, `/contacts/cnt_2`).
  if (trimmed.startsWith('/')) {
    const target = parseWorkspacePath(trimmed, options?.label);
    if (!target) {
      return null;
    }
    return {
      type: 'workspace-item',
      target,
      built: isWave1BuiltApp(target.appId),
      rawUrl: trimmed,
    };
  }

  return null;
}

/**
 * Builds the canonical `com.tumbleweedlabs.outpost://open?path=...` deep link
 * for a `WorkspaceLinkTarget` or relative Workspace path.
 */
export function buildOutpostOpenUrl(
  targetOrPath: WorkspaceLinkTarget | string,
  options?: { readonly scheme?: string },
): string {
  const scheme = options?.scheme ?? DEFAULT_OUTPOST_LINK_SCHEME;
  const path = typeof targetOrPath === 'string' ? targetOrPath : targetOrPath.canonicalPath;
  return `${scheme}://open?path=${encodeURIComponent(path)}`;
}

// ---------------------------------------------------------------------------
// Module-level overlay detail stack store & renderer registry
// ---------------------------------------------------------------------------

let overlayStack: readonly OverlayDetailEntry[] = [];
let nextOverlaySeq = 1;
const stackListeners = new Set<() => void>();
const openInAppListeners = new Set<(target: WorkspaceLinkTarget) => void>();
const openInAppListenersByApp = new Map<AppId, Set<(target: WorkspaceLinkTarget) => void>>();
const pendingOpenInAppByApp = new Map<AppId, WorkspaceLinkTarget>();
const detailRenderers = new Map<BuiltLinkTargetKind, OverlayDetailRenderer>();
const rendererListeners = new Set<() => void>();
let rendererRegistryVersion = 0;

function notifyStackListeners(): void {
  for (const listener of [...stackListeners]) {
    if (stackListeners.has(listener)) {
      listener();
    }
  }
}

function notifyRendererListeners(): void {
  rendererRegistryVersion += 1;
  for (const listener of [...rendererListeners]) {
    if (rendererListeners.has(listener)) {
      listener();
    }
  }
}

export function getOverlayDetailStack(): readonly OverlayDetailEntry[] {
  return overlayStack;
}

/**
 * Parses and dispatches an Outpost link or target:
 * - `mailto:` -> opens the global Email composer via `composer-bus`.
 * - Wave 1 built item (`email-thread`, `email-message`, `contact`) -> pushes an
 *   entry onto the overlay detail stack on top of the current screen.
 * - Wave 2/3 unbuilt item (`task`, `calendar-event`, `note`, `drive-file`) ->
 *   returns `{ handled: false, reason: 'unbuilt_app', target }` safely.
 */
export function openInAppLink(
  input: string | WorkspaceLinkTarget,
  options?: OpenInAppLinkOptions,
): OpenInAppLinkResult {
  if (typeof input === 'string') {
    const parsed = parseOutpostLink(input, { label: options?.label });
    if (!parsed) {
      return { handled: false, reason: 'invalid_link' };
    }
    if (parsed.type === 'mailto') {
      openComposer(parsed.seed);
      return { handled: true, action: 'composer', seed: parsed.seed };
    }
    if (!parsed.built) {
      return { handled: false, reason: 'unbuilt_app', target: parsed.target };
    }
    return pushOverlayTarget(parsed.target, options);
  }

  if (!isWave1BuiltApp(input.appId)) {
    return { handled: false, reason: 'unbuilt_app', target: input };
  }
  const target: WorkspaceLinkTarget =
    options?.label && !input.label ? { ...input, label: options.label } : input;
  return pushOverlayTarget(target, options);
}

function pushOverlayTarget(
  target: WorkspaceLinkTarget,
  options?: OpenInAppLinkOptions,
): { readonly handled: true; readonly action: 'overlay'; readonly entry: OverlayDetailEntry } {
  const seq = nextOverlaySeq++;
  const entry: OverlayDetailEntry = {
    entryId: `overlay_${seq}_${target.kind}_${target.id}`,
    target,
    status: options?.initialStatus ?? 'ready',
    ...(options?.movedToLabel ? { movedToLabel: options.movedToLabel } : {}),
    ...(options?.statusMessage ? { statusMessage: options.statusMessage } : {}),
    openedAtSeq: seq,
  };
  overlayStack = [...overlayStack, entry];
  notifyStackListeners();
  return { handled: true, action: 'overlay', entry };
}

/** Pops the top overlay detail entry, unwinding nested links one at a time. */
export function popOverlayDetail(): OverlayDetailEntry | null {
  if (overlayStack.length === 0) {
    return null;
  }
  const popped = overlayStack[overlayStack.length - 1] ?? null;
  overlayStack = overlayStack.slice(0, -1);
  notifyStackListeners();
  return popped;
}

/** Clears the entire overlay detail stack. */
export function closeAllOverlayDetails(): void {
  if (overlayStack.length === 0) {
    return;
  }
  overlayStack = [];
  notifyStackListeners();
}

/** Updates target resolution status (`moved`, `trashed`, `deleted`, `offline`, `ready`) on a mounted overlay entry. */
export function updateOverlayDetailStatus(
  entryId: string,
  resolution: OverlayTargetResolution,
): void {
  const idx = overlayStack.findIndex((item) => item.entryId === entryId);
  if (idx < 0) {
    return;
  }
  const current = overlayStack[idx]!;
  const updated: OverlayDetailEntry = {
    ...current,
    target: resolution.resolvedTarget ?? current.target,
    status: resolution.status,
    movedToLabel: resolution.movedToLabel,
    statusMessage: resolution.message,
  };
  const next = [...overlayStack];
  next[idx] = updated;
  overlayStack = next;
  notifyStackListeners();
}

/** Registers a detail component renderer for a built link target kind (`email-thread`, `email-message`, `contact`). */
export function registerOverlayDetailRenderer(
  kind: BuiltLinkTargetKind,
  renderer: OverlayDetailRenderer,
): () => void {
  detailRenderers.set(kind, renderer);
  notifyRendererListeners();
  return () => {
    if (detailRenderers.get(kind) === renderer) {
      detailRenderers.delete(kind);
      notifyRendererListeners();
    }
  };
}

export function getOverlayDetailRenderer(
  kind: WorkspaceLinkTargetKind,
): OverlayDetailRenderer | undefined {
  if (!isBuiltLinkTargetKind(kind)) {
    return undefined;
  }
  return detailRenderers.get(kind);
}

/** Subscribes to `"Open in <App>"` promotions emitted from `OverlayDetailHost`. */
export function subscribeOverlayOpenInApp(
  listener: (target: WorkspaceLinkTarget) => void,
): () => void {
  openInAppListeners.add(listener);
  return () => {
    openInAppListeners.delete(listener);
  };
}

/** Emits an `"Open in <App>"` event so the destination App focuses `target`.
 * If no screen for `target.appId` has mounted yet (lazy tab), the promotion is
 * buffered until `useOpenInAppTarget(target.appId, ...)` mounts and consumes it. */
export function emitOverlayOpenInApp(target: WorkspaceLinkTarget): void {
  const appListeners = openInAppListenersByApp.get(target.appId);
  if (appListeners && appListeners.size > 0) {
    pendingOpenInAppByApp.delete(target.appId);
    for (const listener of [...appListeners]) {
      if (appListeners.has(listener)) {
        listener(target);
      }
    }
  } else {
    pendingOpenInAppByApp.set(target.appId, target);
  }
  for (const listener of [...openInAppListeners]) {
    if (openInAppListeners.has(listener)) {
      listener(target);
    }
  }
}

/** Clears buffered `"Open in <App>"` target promotions (called on sign-out / terminal wipe). */
export function clearPendingOpenInAppTargets(): void {
  pendingOpenInAppByApp.clear();
}

/** Resets overlay stack, open-in-app listeners, and registered renderers (used on sign-out / tests). */
export function resetLinkRouter(): void {
  overlayStack = [];
  detailRenderers.clear();
  openInAppListeners.clear();
  openInAppListenersByApp.clear();
  pendingOpenInAppByApp.clear();
  notifyStackListeners();
  notifyRendererListeners();
}

function subscribeStack(listener: () => void): () => void {
  stackListeners.add(listener);
  return () => {
    stackListeners.delete(listener);
  };
}

function subscribeRenderers(listener: () => void): () => void {
  rendererListeners.add(listener);
  return () => {
    rendererListeners.delete(listener);
  };
}

function getRendererVersion(): number {
  return rendererRegistryVersion;
}

export function useOverlayDetailStack(): readonly OverlayDetailEntry[] {
  return useSyncExternalStore(subscribeStack, getOverlayDetailStack, getOverlayDetailStack);
}

export function useOverlayRendererRegistryVersion(): number {
  return useSyncExternalStore(subscribeRenderers, getRendererVersion, getRendererVersion);
}

/**
 * Convenience hook for Email and Contacts screens to receive `"Open in <App>"`
 * target promotions from `OverlayDetailHost`.
 */
export function useOpenInAppTarget(
  appId: AppId,
  onOpenTarget: (target: WorkspaceLinkTarget) => void,
): void {
  const callbackRef = useRef(onOpenTarget);
  useLayoutEffect(() => {
    callbackRef.current = onOpenTarget;
  }, [onOpenTarget]);

  useEffect(() => {
    const listener = (target: WorkspaceLinkTarget) => {
      if (target.appId === appId) {
        callbackRef.current(target);
      }
    };
    let set = openInAppListenersByApp.get(appId);
    if (!set) {
      set = new Set();
      openInAppListenersByApp.set(appId, set);
    }
    set.add(listener);

    // Immediately consume any buffered "Open in <App>" promotion that arrived
    // before this lazy tab mounted.
    const pending = pendingOpenInAppByApp.get(appId);
    if (pending) {
      pendingOpenInAppByApp.delete(appId);
      callbackRef.current(pending);
    }

    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        openInAppListenersByApp.delete(appId);
      }
    };
  }, [appId]);
}
