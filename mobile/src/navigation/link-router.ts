import {
  isAPIError,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import type React from 'react';
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

import { CALENDAR_QUERY_KEYS } from '../screens/calendar/query-keys';
import type { TaskResource } from '../screens/tasks/types';
import type { CacheStore } from '../storage';
import type { AppId } from './apps';
import { openComposer, parseMailtoUrl, type ComposerSeed } from './composer-bus';

export const OUTPOST_LINK_SCHEMES = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

export const DEFAULT_OUTPOST_LINK_SCHEME = OUTPOST_LINK_SCHEMES[0];

/** Apps built with native mobile screens in Wave 1 (retained for backward compatibility). */
export const WAVE1_BUILT_APPS: readonly AppId[] = ['email', 'contacts'] as const;

/** Apps built as live in-app link overlay targets (Wave 1 + Wave 2 Calendar & Tasks). */
export const BUILT_LINK_APPS: readonly AppId[] = [
  'email',
  'contacts',
  'calendar',
  'tasks',
] as const;

export type BuiltLinkTargetKind =
  | 'email-thread'
  | 'email-message'
  | 'contact'
  | 'calendar-event'
  | 'task';
export type UnbuiltLinkTargetKind = 'note' | 'drive-file';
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
  /** Optional Calendar ID hint for Calendar events. */
  readonly calendarId?: string;
  /** Optional iCalendar UID / occurrence hints for Calendar events. */
  readonly uid?: string;
  readonly occurrence?: string;
  readonly date?: string;
  /** Optional destination App sub-view (e.g. `'trash'` or `'archive'`) when promoting via `"Open in <App>"`. */
  readonly view?: 'trash' | 'archive';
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
  | 'offline'
  | 'error';

export interface OverlayTargetResolution {
  readonly status: OverlayTargetStatus;
  /** Optional human-readable destination when `status === 'moved'` (e.g. `"Archive"`). */
  readonly movedToLabel?: string;
  /** Optional updated target if resolved via Message-ID or Calendar UID healing. */
  readonly resolvedTarget?: WorkspaceLinkTarget;
  /** Optional custom explanation shown in the status notice. */
  readonly message?: string;
  /** Optional non-blocking toast shown over the overlay (e.g. In Trash toast or UID-healed notice). */
  readonly toastMessage?: string;
  /** Optional Trash App view destination when `status === 'trashed'` so the host can offer a Trash jump. */
  readonly trashView?: 'calendar' | 'tasks';
  /** True when rendering a cached offline copy while disconnected. */
  readonly offlineCached?: boolean;
}

export interface OverlayDetailEntry {
  readonly entryId: string;
  readonly target: WorkspaceLinkTarget;
  readonly status: OverlayTargetStatus;
  readonly movedToLabel?: string;
  readonly statusMessage?: string;
  readonly toastMessage?: string;
  readonly trashView?: 'calendar' | 'tasks';
  readonly offlineCached?: boolean;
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

export function isBuiltLinkApp(appId: AppId): boolean {
  return (BUILT_LINK_APPS as readonly string[]).includes(appId);
}

export function isBuiltLinkTargetKind(kind: WorkspaceLinkTargetKind): kind is BuiltLinkTargetKind {
  return (
    kind === 'email-thread' ||
    kind === 'email-message' ||
    kind === 'contact' ||
    kind === 'calendar-event' ||
    kind === 'task'
  );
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
    const calendarId = params.get('calendar_id') ?? undefined;
    const uid = params.get('uid') ?? undefined;
    const occurrence = params.get('occ') ?? params.get('recurrence_id') ?? undefined;
    const date = params.get('date') ?? undefined;
    return {
      kind: 'calendar-event',
      appId: 'calendar',
      id,
      ...(label ? { label } : {}),
      ...(calendarId ? { calendarId } : {}),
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
    case 'event':
    case 'calendar_event':
    case 'calendar-event': {
      const calendarId = params.get('calendar_id') ?? undefined;
      const uid = params.get('uid') ?? undefined;
      const occurrence = params.get('occ') ?? params.get('recurrence_id') ?? undefined;
      const date = params.get('date') ?? undefined;
      return {
        kind: 'calendar-event',
        appId: 'calendar',
        id: decodedId,
        ...(label ? { label } : {}),
        ...(calendarId ? { calendarId } : {}),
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
      built: isBuiltLinkApp(target.appId),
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
        built: isBuiltLinkApp(target.appId),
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
      built: isBuiltLinkApp(target.appId),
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

  if (!isBuiltLinkApp(input.appId)) {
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
    toastMessage: resolution.toastMessage,
    trashView: resolution.trashView,
    offlineCached: resolution.offlineCached,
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

export type OverlayCalendarEventDocument = components['schemas']['CalendarEventDocument'];
export type OverlayCalendarTrashItem = components['schemas']['CalendarTrashItemResource'];
export type OverlayTaskResource = TaskResource;
export type OverlayItemLinkResolution = components['schemas']['ItemLinkResolution'];

export const OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE = "Can't open this offline";

export type CalendarEventOverlayResolution =
  | {
      readonly kind: 'live';
      readonly document: OverlayCalendarEventDocument;
      readonly resolvedTarget: WorkspaceLinkTarget;
    }
  | {
      readonly kind: 'healed';
      readonly previousId: string;
      readonly document: OverlayCalendarEventDocument;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'cached-offline';
      readonly document: OverlayCalendarEventDocument;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'trashed';
      readonly trashView: 'calendar';
      readonly trashTitle?: string;
      readonly trashItem?: OverlayCalendarTrashItem;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'deleted';
      readonly message: string;
    }
  | {
      readonly kind: 'offline-unavailable';
      readonly message: string;
    }
  | {
      readonly kind: 'error';
      readonly status?: number;
      readonly message: string;
    };

export type TaskOverlayResolution =
  | {
      readonly kind: 'live';
      readonly task: OverlayTaskResource;
      readonly resolvedTarget: WorkspaceLinkTarget;
    }
  | {
      readonly kind: 'cached-offline';
      readonly task: OverlayTaskResource;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'trashed';
      readonly trashView: 'tasks';
      readonly trashTitle?: string;
      readonly task?: OverlayTaskResource;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly offlineCached?: boolean;
      readonly message: string;
    }
  | {
      readonly kind: 'deleted';
      readonly message: string;
    }
  | {
      readonly kind: 'offline-unavailable';
      readonly message: string;
    }
  | {
      readonly kind: 'error';
      readonly status?: number;
      readonly message: string;
    };

export interface ResolveCalendarEventOverlayParams {
  readonly target: WorkspaceLinkTarget;
  readonly apiClient?: OutpostApiClient | null;
  readonly queryClient?: QueryClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly signal?: AbortSignal;
}

export interface ResolveTaskOverlayParams {
  readonly target: WorkspaceLinkTarget;
  readonly apiClient?: OutpostApiClient | null;
  readonly queryClient?: QueryClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly timezone?: string;
  readonly isOffline?: boolean;
  readonly signal?: AbortSignal;
}

function isAbortError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function getHttpErrorStatus(error: unknown): number | null {
  if (isAPIError(error)) {
    return error.status;
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    'status' in error &&
    typeof (error as { status?: unknown }).status === 'number'
  ) {
    return (error as { status: number }).status;
  }
  return null;
}

function getErrorDisplayMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (
    error !== null &&
    typeof error === 'object' &&
    'detail' in error &&
    typeof (error as { detail?: unknown }).detail === 'string' &&
    (error as { detail: string }).detail.trim()
  ) {
    return (error as { detail: string }).detail.trim();
  }
  return fallback;
}

function extractDateFromIso(raw: string | undefined | null): string | undefined {
  if (!raw || raw.length < 10) {
    return undefined;
  }
  const prefix = raw.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(prefix) ? prefix : undefined;
}

function enrichCalendarTarget(
  target: WorkspaceLinkTarget,
  fields: {
    readonly id?: string;
    readonly label?: string;
    readonly calendarId?: string;
    readonly uid?: string;
    readonly occurrence?: string;
    readonly date?: string;
    readonly view?: 'trash' | 'archive';
  },
): WorkspaceLinkTarget {
  const id = fields.id || target.id;
  const uid = fields.uid || target.uid;
  const occurrence = fields.occurrence ?? target.occurrence;
  const date = fields.date || target.date;
  const calendarId = fields.calendarId || target.calendarId;
  const label = fields.label || target.label;
  return {
    ...target,
    kind: 'calendar-event',
    appId: 'calendar',
    id,
    ...(label ? { label } : {}),
    ...(calendarId ? { calendarId } : {}),
    ...(uid ? { uid } : {}),
    ...(occurrence ? { occurrence } : {}),
    ...(date ? { date } : {}),
    ...(fields.view ? { view: fields.view } : {}),
    canonicalPath: buildCanonicalPath('calendar-event', id, { uid, occurrence, date }),
  };
}

function enrichTaskTarget(
  target: WorkspaceLinkTarget,
  fields: {
    readonly id?: string;
    readonly label?: string;
    readonly view?: 'trash' | 'archive';
  },
): WorkspaceLinkTarget {
  const id = fields.id || target.id;
  const label = fields.label || target.label;
  return {
    ...target,
    kind: 'task',
    appId: 'tasks',
    id,
    ...(label ? { label } : {}),
    ...(fields.view ? { view: fields.view } : {}),
    canonicalPath: buildCanonicalPath('task', id, {}),
  };
}

function safeJsonParseArray(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // Ignore malformed JSON in cache row
  }
  return [];
}

function isCalendarEventDocumentLike(value: unknown): value is OverlayCalendarEventDocument {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.calendar_id === 'string' &&
    typeof obj.start === 'string' &&
    typeof obj.end === 'string'
  );
}

function lookupCalendarEventInQueryCache(
  queryClient: QueryClient | null | undefined,
  target: WorkspaceLinkTarget,
): OverlayCalendarEventDocument | null {
  if (!queryClient) {
    return null;
  }

  const exact = queryClient.getQueryData<OverlayCalendarEventDocument>(
    CALENDAR_QUERY_KEYS.eventDetail(target.id, target.occurrence),
  );
  if (isCalendarEventDocumentLike(exact)) {
    return exact;
  }

  const detailEntries = queryClient.getQueriesData<OverlayCalendarEventDocument>({
    queryKey: CALENDAR_QUERY_KEYS.eventDetailRoot(target.id),
  });
  for (const [, data] of detailEntries) {
    if (isCalendarEventDocumentLike(data)) {
      return data;
    }
  }

  const occurrenceEntries = queryClient.getQueriesData<{
    readonly items?: readonly components['schemas']['CalendarEventResource'][];
  }>({
    queryKey: CALENDAR_QUERY_KEYS.occurrencesRoot,
  });
  for (const [, data] of occurrenceEntries) {
    const items = data?.items;
    if (!Array.isArray(items)) {
      continue;
    }
    const found =
      items.find(
        (ev) =>
          ev.id === target.id &&
          (!target.occurrence || ev.recurrence_id === target.occurrence),
      ) ?? items.find((ev) => ev.id === target.id);
    if (found) {
      return {
        id: found.id,
        calendar_id: found.calendar_id,
        summary: found.summary,
        start: found.start,
        end: found.end,
        wall_start: found.start,
        wall_end: found.end,
        start_zone: found.start_zone,
        end_zone: found.end_zone,
        timezone: found.start_zone,
        end_timezone: found.end_zone,
        availability: 'busy',
        editable_start: found.editable_start,
        recurring: found.recurring,
        recurrence_id: found.recurrence_id,
        etag: found.etag,
        icalendar: '',
        alarm_offsets: null,
        other_alarms: 0,
        attendees: null,
        can_counter: false,
        participation: found.participation,
      };
    }
  }

  return null;
}

interface RawCachedCalendarRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly calendar_name: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees_json: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

async function lookupCalendarEventInCacheDb(
  cacheStore: CacheStore | null | undefined,
  target: WorkspaceLinkTarget,
): Promise<OverlayCalendarEventDocument | null> {
  if (!cacheStore) {
    return null;
  }
  try {
    const row = await cacheStore.withDatabase((db) =>
      db.getFirst<RawCachedCalendarRow>(
        `SELECT event_id, recurrence_id, calendar_id, calendar_name, summary, location,
                description, attendees_json, starts_at, ends_at, wall_start, wall_end,
                timezone, all_day, recurring, etag
         FROM calendar_search_items
         WHERE event_id = ?
         ORDER BY CASE WHEN recurrence_id = ? THEN 0 WHEN recurrence_id = '' THEN 1 ELSE 2 END
         LIMIT 1`,
        [target.id, target.occurrence ?? ''],
      ),
    );
    if (!row) {
      return null;
    }
    const attendees = safeJsonParseArray(row.attendees_json);
    return {
      id: row.event_id,
      calendar_id: row.calendar_id,
      summary: row.summary,
      start: row.starts_at,
      end: row.ends_at || row.starts_at,
      wall_start: row.wall_start || row.starts_at,
      ...(row.wall_end ? { wall_end: row.wall_end } : {}),
      ...(row.timezone ? { timezone: row.timezone, start_zone: row.timezone } : {}),
      ...(row.location ? { location: row.location } : {}),
      ...(row.description ? { description: row.description } : {}),
      availability: 'busy',
      editable_start: true,
      recurring: Boolean(row.recurring),
      ...(row.recurrence_id ? { recurrence_id: row.recurrence_id } : {}),
      etag: row.etag ?? '',
      icalendar: '',
      alarm_offsets: null,
      other_alarms: 0,
      attendees: attendees.length > 0 ? attendees : null,
      can_counter: false,
    };
  } catch {
    return null;
  }
}

async function lookupCalendarEventOffline(
  target: WorkspaceLinkTarget,
  queryClient?: QueryClient | null,
  cacheStore?: CacheStore | null,
): Promise<CalendarEventOverlayResolution> {
  const cached =
    lookupCalendarEventInQueryCache(queryClient, target) ??
    (await lookupCalendarEventInCacheDb(cacheStore, target));
  if (!cached) {
    return {
      kind: 'offline-unavailable',
      message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
    };
  }
  return {
    kind: 'cached-offline',
    document: cached,
    resolvedTarget: enrichCalendarTarget(target, {
      id: cached.id,
      calendarId: cached.calendar_id,
      label: cached.summary || target.label,
      date: extractDateFromIso(cached.wall_start ?? cached.start),
      occurrence: cached.recurrence_id ?? target.occurrence,
    }),
    message: 'Showing cached copy offline',
  };
}

async function findEventInCalendarTrash(
  apiClient: OutpostApiClient,
  eventId: string,
  signal?: AbortSignal,
): Promise<OverlayCalendarTrashItem | null> {
  let cursor: string | undefined;
  // Bound pagination to 3 pages (150 trashed events) to keep link lookup snappy.
  for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
    const res = await apiClient.GET('/api/v1/calendar/trash', {
      signal,
      params: {
        query: {
          limit: 50,
          ...(cursor ? { cursor } : {}),
        },
      },
    });
    if (!res.data) {
      return null;
    }
    const items = res.data.items ?? [];
    const match = items.find((item) => item.id === eventId);
    if (match) {
      return match;
    }
    if (!res.data.has_more || !res.data.next_cursor) {
      return null;
    }
    cursor = res.data.next_cursor;
  }
  return null;
}

/**
 * Web-parity Calendar event overlay target resolution:
 * - Online: direct `GET /api/v1/calendar/events/{id}`, falling back on 404 to
 *   `POST /api/v1/notes/resolve-item-link` for iCalendar UID healing (`?uid=`),
 *   then `GET /api/v1/calendar/trash` to detect In Trash events vs permanently deleted.
 * - Offline (or network error): serves cached copy from TanStack Query cache or
 *   `cache.db` FTS5 (`calendar_search_items`), else returns `"Can't open this offline"`.
 */
export async function resolveCalendarEventOverlayTarget(
  params: ResolveCalendarEventOverlayParams,
): Promise<CalendarEventOverlayResolution> {
  const { target, apiClient, queryClient, cacheStore, isOffline = false, signal } = params;

  if (isOffline || !apiClient) {
    return lookupCalendarEventOffline(target, queryClient, cacheStore);
  }

  try {
    const directRes = await apiClient.GET('/api/v1/calendar/events/{id}', {
      signal,
      params: {
        path: { id: target.id },
        ...(target.occurrence ? { query: { recurrence_id: target.occurrence } } : {}),
      },
    });
    const doc = requireData(directRes);
    queryClient?.setQueryData(
      ['calendar', 'event', doc.id, doc.recurrence_id ?? target.occurrence ?? ''],
      doc,
    );
    return {
      kind: 'live',
      document: doc,
      resolvedTarget: enrichCalendarTarget(target, {
        id: doc.id,
        calendarId: doc.calendar_id,
        label: doc.summary || target.label,
        date: extractDateFromIso(doc.wall_start ?? doc.start),
        occurrence: doc.recurrence_id ?? target.occurrence,
      }),
    };
  } catch (directError) {
    if (isAbortError(directError)) {
      throw directError;
    }
    const httpStatus = getHttpErrorStatus(directError);
    if (httpStatus !== null && httpStatus !== 404) {
      return {
        kind: 'error',
        status: httpStatus,
        message: getErrorDisplayMessage(directError, 'Could not load this event.'),
      };
    }
    if (httpStatus === null) {
      // Transport/network failure -> serve cached copy if available, else offline notice.
      return lookupCalendarEventOffline(target, queryClient, cacheStore);
    }
  }

  // Direct ID returned 404: invoke server item-link resolution for iCalendar UID healing.
  let itemLinkRes: OverlayItemLinkResolution | null = null;
  try {
    const resolveRes = await apiClient.POST('/api/v1/notes/resolve-item-link', {
      signal,
      body: {
        kind: 'event',
        target_id: target.id,
        ...(target.uid ? { fallback_key: target.uid } : {}),
        ...(target.occurrence ? { recurrence_id: target.occurrence } : {}),
        ...(target.date ? { date: target.date } : {}),
      },
    });
    if (resolveRes.data) {
      itemLinkRes = resolveRes.data;
    }
  } catch (resolveError) {
    if (isAbortError(resolveError)) {
      throw resolveError;
    }
    if (getHttpErrorStatus(resolveError) === null) {
      return lookupCalendarEventOffline(target, queryClient, cacheStore);
    }
  }

  if (itemLinkRes?.status === 'live' && itemLinkRes.target_id) {
    const healedId = itemLinkRes.target_id;
    const healedOccurrence = itemLinkRes.recurrence_id || target.occurrence;
    try {
      const healedRes = await apiClient.GET('/api/v1/calendar/events/{id}', {
        signal,
        params: {
          path: { id: healedId },
          ...(healedOccurrence ? { query: { recurrence_id: healedOccurrence } } : {}),
        },
      });
      const healedDoc = requireData(healedRes);
      queryClient?.setQueryData(
        ['calendar', 'event', healedDoc.id, healedDoc.recurrence_id ?? healedOccurrence ?? ''],
        healedDoc,
      );
      const resolvedTarget = enrichCalendarTarget(target, {
        id: healedDoc.id,
        calendarId: itemLinkRes.calendar_id || healedDoc.calendar_id,
        uid: itemLinkRes.uid || target.uid,
        label: healedDoc.summary || itemLinkRes.title || target.label,
        date: itemLinkRes.date || extractDateFromIso(healedDoc.wall_start ?? healedDoc.start),
        occurrence: itemLinkRes.recurrence_id || healedDoc.recurrence_id || target.occurrence,
      });
      if (healedDoc.id !== target.id) {
        return {
          kind: 'healed',
          previousId: target.id,
          document: healedDoc,
          resolvedTarget,
          message: 'Event moved — opened updated copy.',
        };
      }
      return {
        kind: 'live',
        document: healedDoc,
        resolvedTarget,
      };
    } catch (healedError) {
      if (isAbortError(healedError)) {
        throw healedError;
      }
      const healedStatus = getHttpErrorStatus(healedError);
      if (healedStatus !== null && healedStatus !== 404) {
        return {
          kind: 'error',
          status: healedStatus,
          message: getErrorDisplayMessage(healedError, 'Could not load this event.'),
        };
      }
      if (healedStatus === null) {
        return lookupCalendarEventOffline(target, queryClient, cacheStore);
      }
    }
  }

  if (itemLinkRes?.status === 'trashed') {
    const title = itemLinkRes.title || target.label;
    return {
      kind: 'trashed',
      trashView: 'calendar',
      ...(title ? { trashTitle: title } : {}),
      resolvedTarget: enrichCalendarTarget(target, {
        label: title,
        view: 'trash',
      }),
      message: 'This event is in Trash.',
    };
  }

  // Server resolveItemLinkEventTx queries only live `calendar_events` and never
  // inspects `calendar_trash`, so trashed events come back as `status: 'deleted'`.
  // Check Calendar Trash to distinguish In Trash events from permanently deleted ones.
  try {
    const trashedItem = await findEventInCalendarTrash(apiClient, target.id, signal);
    if (trashedItem) {
      const title = trashedItem.summary || target.label;
      return {
        kind: 'trashed',
        trashView: 'calendar',
        ...(title ? { trashTitle: title } : {}),
        trashItem: trashedItem,
        resolvedTarget: enrichCalendarTarget(target, {
          calendarId: trashedItem.calendar_id,
          label: title,
          date: extractDateFromIso(trashedItem.starts_at),
          view: 'trash',
        }),
        message: 'This event is in Trash.',
      };
    }
  } catch (trashError) {
    if (isAbortError(trashError)) {
      throw trashError;
    }
  }

  return {
    kind: 'deleted',
    message: 'This event was deleted.',
  };
}

function isTaskResourceLike(value: unknown): value is OverlayTaskResource {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return typeof obj.id === 'string' && typeof obj.ref === 'string' && typeof obj.title === 'string';
}

function matchesTaskTarget(task: OverlayTaskResource, idOrRef: string): boolean {
  const clean = idOrRef.trim();
  if (!clean) {
    return false;
  }
  return task.id === clean || task.ref.toLowerCase() === clean.toLowerCase();
}

function findMatchingTaskInList(
  list: readonly OverlayTaskResource[],
  idOrRef: string,
): OverlayTaskResource | null {
  for (const item of list) {
    if (!isTaskResourceLike(item)) {
      continue;
    }
    if (matchesTaskTarget(item, idOrRef)) {
      return item;
    }
    if (Array.isArray(item.subtasks)) {
      const subMatch = item.subtasks.find(
        (sub) => isTaskResourceLike(sub) && matchesTaskTarget(sub, idOrRef),
      );
      if (subMatch) {
        return subMatch;
      }
    }
  }
  return null;
}

function lookupTaskInQueryCache(
  queryClient: QueryClient | null | undefined,
  target: WorkspaceLinkTarget,
): OverlayTaskResource | null {
  if (!queryClient) {
    return null;
  }

  const exact = queryClient.getQueryData<OverlayTaskResource>(['tasks', 'detail', target.id]);
  if (isTaskResourceLike(exact)) {
    return exact;
  }

  const allTaskQueries = queryClient.getQueriesData<unknown>({ queryKey: ['tasks'] });
  for (const [, data] of allTaskQueries) {
    if (!data) {
      continue;
    }
    if (isTaskResourceLike(data) && matchesTaskTarget(data, target.id)) {
      return data;
    }
    if (Array.isArray(data)) {
      const found = findMatchingTaskInList(data as readonly OverlayTaskResource[], target.id);
      if (found) {
        return found;
      }
    }
    if (typeof data === 'object') {
      const obj = data as {
        readonly items?: readonly OverlayTaskResource[];
        readonly pages?: readonly { readonly items?: readonly OverlayTaskResource[] }[];
      };
      if (Array.isArray(obj.items)) {
        const found = findMatchingTaskInList(obj.items, target.id);
        if (found) {
          return found;
        }
      }
      if (Array.isArray(obj.pages)) {
        for (const page of obj.pages) {
          if (Array.isArray(page?.items)) {
            const found = findMatchingTaskInList(page.items, target.id);
            if (found) {
              return found;
            }
          }
        }
      }
    }
  }

  return null;
}

interface RawCachedTaskRow {
  readonly task_id: string;
  readonly task_number: number;
  readonly task_ref: string;
  readonly parent_id: string | null;
  readonly column_id: string;
  readonly title: string;
  readonly description: string;
  readonly priority: string;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly start_date: string | null;
  readonly return_date: string | null;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly has_recurrence: number;
  readonly is_blocked: number;
  readonly tags_json: string;
  readonly etag: string | null;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

function normalizeCachedPriority(raw: string): OverlayTaskResource['priority'] {
  if (raw === 'low' || raw === 'medium' || raw === 'high') {
    return raw;
  }
  return 'none';
}

async function lookupTaskInCacheDb(
  cacheStore: CacheStore | null | undefined,
  target: WorkspaceLinkTarget,
): Promise<OverlayTaskResource | null> {
  if (!cacheStore) {
    return null;
  }
  try {
    const row = await cacheStore.withDatabase((db) =>
      db.getFirst<RawCachedTaskRow>(
        `SELECT task_id, task_number, task_ref, parent_id, column_id, title, description,
                priority, due_date, due_time, start_date, return_date, completed_at,
                archived_at, deleted_at, has_recurrence, is_blocked, tags_json, etag, updated_at
         FROM tasks_search_items
         WHERE task_id = ? OR LOWER(task_ref) = LOWER(?)
         LIMIT 1`,
        [target.id, target.id],
      ),
    );
    if (!row) {
      return null;
    }
    const tags = safeJsonParseArray(row.tags_json);
    return {
      id: row.task_id,
      task_number: row.task_number,
      ref: row.task_ref || target.id,
      column_id: row.column_id,
      ...(row.parent_id ? { parent_id: row.parent_id } : {}),
      title: row.title,
      description: row.description,
      priority: normalizeCachedPriority(row.priority),
      position: '0',
      ...(row.due_date ? { due_date: row.due_date } : {}),
      ...(row.due_time ? { due_time: row.due_time } : {}),
      ...(row.start_date ? { start_date: row.start_date } : {}),
      ...(row.return_date ? { return_date: row.return_date } : {}),
      ...(row.completed_at ? { completed_at: row.completed_at } : {}),
      ...(row.archived_at ? { archived_at: row.archived_at } : {}),
      ...(row.deleted_at ? { deleted_at: row.deleted_at } : {}),
      has_recurrence: Boolean(row.has_recurrence),
      is_blocked: Boolean(row.is_blocked),
      ...(tags.length > 0 ? { tags } : {}),
      created_at: row.updated_at || '',
      updated_at: row.updated_at || '',
      version: 1,
      etag: row.etag ?? '',
    };
  } catch {
    return null;
  }
}

async function lookupTaskOffline(
  target: WorkspaceLinkTarget,
  queryClient?: QueryClient | null,
  cacheStore?: CacheStore | null,
): Promise<TaskOverlayResolution> {
  const cached =
    lookupTaskInQueryCache(queryClient, target) ??
    (await lookupTaskInCacheDb(cacheStore, target));
  if (!cached) {
    return {
      kind: 'offline-unavailable',
      message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
    };
  }
  if (cached.deleted_at) {
    return {
      kind: 'trashed',
      trashView: 'tasks',
      trashTitle: cached.title || target.label,
      task: cached,
      offlineCached: true,
      resolvedTarget: enrichTaskTarget(target, {
        id: cached.id,
        label: cached.title || target.label,
        view: 'trash',
      }),
      message: 'This task is in Trash.',
    };
  }
  return {
    kind: 'cached-offline',
    task: cached,
    resolvedTarget: enrichTaskTarget(target, {
      id: cached.id,
      label: cached.title || target.label,
      ...(cached.archived_at ? { view: 'archive' as const } : {}),
    }),
    message: 'Showing cached copy offline',
  };
}

/**
 * Web-parity Task overlay target resolution (accepting `tsk_` IDs or `T-n` refs):
 * - Online: direct `GET /api/v1/tasks/{id}`, detecting In Trash via `deleted_at` or
 *   falling back on 404 to `POST /api/v1/notes/resolve-item-link` for trashed/deleted status.
 * - Offline (or network error): serves cached copy from TanStack Query cache or
 *   `cache.db` FTS5 (`tasks_search_items`), else returns `"Can't open this offline"`.
 */
export async function resolveTaskOverlayTarget(
  params: ResolveTaskOverlayParams,
): Promise<TaskOverlayResolution> {
  const {
    target,
    apiClient,
    queryClient,
    cacheStore,
    timezone,
    isOffline = false,
    signal,
  } = params;

  if (isOffline || !apiClient) {
    return lookupTaskOffline(target, queryClient, cacheStore);
  }

  try {
    const directRes = await apiClient.GET('/api/v1/tasks/{id}', {
      signal,
      params: {
        path: { id: target.id },
        ...(timezone ? { query: { timezone } } : {}),
      },
    });
    const task = requireData(directRes);
    queryClient?.setQueryData(['tasks', 'detail', task.id], task);
    if (task.ref) {
      queryClient?.setQueryData(['tasks', 'detail', task.ref], task);
    }
    if (task.deleted_at) {
      return {
        kind: 'trashed',
        trashView: 'tasks',
        trashTitle: task.title || target.label,
        task,
        resolvedTarget: enrichTaskTarget(target, {
          id: task.id,
          label: task.title || target.label,
          view: 'trash',
        }),
        message: 'This task is in Trash.',
      };
    }
    return {
      kind: 'live',
      task,
      resolvedTarget: enrichTaskTarget(target, {
        id: task.id,
        label: task.title || target.label,
        ...(task.archived_at ? { view: 'archive' as const } : {}),
      }),
    };
  } catch (directError) {
    if (isAbortError(directError)) {
      throw directError;
    }
    const httpStatus = getHttpErrorStatus(directError);
    if (httpStatus !== null && httpStatus !== 404) {
      return {
        kind: 'error',
        status: httpStatus,
        message: getErrorDisplayMessage(directError, 'Could not load this task.'),
      };
    }
    if (httpStatus === null) {
      return lookupTaskOffline(target, queryClient, cacheStore);
    }
  }

  // Direct GET returned 404 -> verify trashed vs permanently deleted via resolve-item-link.
  try {
    const resolveRes = await apiClient.POST('/api/v1/notes/resolve-item-link', {
      signal,
      body: {
        kind: 'task',
        target_id: target.id,
      },
    });
    const resolved = resolveRes.data;
    if (resolved?.status === 'trashed') {
      const title = resolved.title || target.label;
      return {
        kind: 'trashed',
        trashView: 'tasks',
        ...(title ? { trashTitle: title } : {}),
        resolvedTarget: enrichTaskTarget(target, {
          id: resolved.parent_ref || resolved.ref || resolved.target_id || target.id,
          label: title,
          view: 'trash',
        }),
        message: 'This task is in Trash.',
      };
    }
    if (resolved?.status === 'live' && resolved.target_id) {
      const retryRes = await apiClient.GET('/api/v1/tasks/{id}', {
        signal,
        params: {
          path: { id: resolved.target_id },
          ...(timezone ? { query: { timezone } } : {}),
        },
      });
      const task = requireData(retryRes);
      queryClient?.setQueryData(['tasks', 'detail', task.id], task);
      if (task.ref) {
        queryClient?.setQueryData(['tasks', 'detail', task.ref], task);
      }
      return {
        kind: 'live',
        task,
        resolvedTarget: enrichTaskTarget(target, {
          id: task.id,
          label: task.title || resolved.title || target.label,
          ...(task.archived_at ? { view: 'archive' as const } : {}),
        }),
      };
    }
  } catch (resolveError) {
    if (isAbortError(resolveError)) {
      throw resolveError;
    }
    const resolveStatus = getHttpErrorStatus(resolveError);
    if (resolveStatus !== null && resolveStatus !== 404 && resolveStatus !== 503) {
      return {
        kind: 'error',
        status: resolveStatus,
        message: getErrorDisplayMessage(resolveError, 'Could not load this task.'),
      };
    }
    if (resolveStatus === null) {
      return lookupTaskOffline(target, queryClient, cacheStore);
    }
  }

  return {
    kind: 'deleted',
    message: 'This task was deleted.',
  };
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
