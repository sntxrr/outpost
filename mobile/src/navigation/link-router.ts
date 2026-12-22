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
import type { CacheStore, DurableNotesStagingStore } from '../storage';
import type { AppId } from './apps';
import { openComposer, parseMailtoUrl, type ComposerSeed } from './composer-bus';

export const OUTPOST_LINK_SCHEMES = [
  'com.tumbleweedlabs.outpost',
  'com.tumbleweedlabs.outpost.dev',
] as const;

export const DEFAULT_OUTPOST_LINK_SCHEME = OUTPOST_LINK_SCHEMES[0];

/** All six Outpost Apps built as live in-app link overlay targets (Wave 1 + Wave 2 + Wave 3). */
export const BUILT_LINK_APPS: readonly AppId[] = [
  'email',
  'contacts',
  'calendar',
  'tasks',
  'notes',
  'drive',
] as const;

export type BuiltLinkTargetKind =
  | 'email-thread'
  | 'email-message'
  | 'contact'
  | 'calendar-event'
  | 'task'
  | 'note'
  | 'drive-file';
export type WorkspaceLinkTargetKind = BuiltLinkTargetKind;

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
  /** Optional Drive/Note parent folder ID hint. */
  readonly parentId?: string;
  /** True when a Drive link explicitly targets a folder. */
  readonly isFolder?: boolean;
  /** True when a Drive link targets a hidden item (dotfile / hidden folder). */
  readonly hidden?: boolean;
  /** Optional Workspace-relative path for Note or Drive targets. */
  readonly relPath?: string;
  /** True when resolved inside the Workspace Notes tree. */
  readonly inNoteFolder?: boolean;
  /** Optional `[[wikilink]]` title/path target to resolve to a Note ID on open. */
  readonly wikilinkTarget?: string;
  /** Optional destination App sub-view (e.g. `'trash'`, `'archive'`, or `'follow_ups'`) when promoting via `"Open in <App>"`. */
  readonly view?: 'trash' | 'archive' | 'follow_ups';
  /** Canonical Workspace path (e.g. `/mail/messages/msg_1`). */
  readonly canonicalPath: string;
}

export type ParsedOutpostLink =
  | {
      readonly type: 'workspace-item';
      readonly target: WorkspaceLinkTarget;
      readonly built: boolean;
      readonly rawUrl: string;
      readonly instanceOrigin?: string;
    }
  | {
      readonly type: 'workspace-app';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
      readonly canonicalPath: string;
      readonly rawUrl: string;
      readonly instanceOrigin?: string;
    }
  | {
      readonly type: 'mailto';
      readonly seed: ComposerSeed;
      readonly rawUrl: string;
    };

export type LinkInstanceOriginValidation =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reason: 'invalid_origin';
    }
  | {
      readonly valid: false;
      readonly reason: 'signed_out';
      readonly expectedOrigin: string;
    }
  | {
      readonly valid: false;
      readonly reason: 'instance_mismatch';
      readonly expectedOrigin: string;
      readonly actualOrigin: string;
    };

export type OverlayTargetStatus =
  | 'ready'
  | 'loading'
  | 'moved'
  | 'trashed'
  | 'deleted'
  | 'offline'
  | 'error';

export type OverlayTrashApp = 'calendar' | 'tasks' | 'notes' | 'drive';

export interface OverlayTargetResolution {
  readonly status: OverlayTargetStatus;
  /** Optional human-readable destination when `status === 'moved'` (e.g. `"Archive"`). */
  readonly movedToLabel?: string;
  /** Optional updated target if resolved via Message-ID, Calendar UID, or `resolve-item-link` healing. */
  readonly resolvedTarget?: WorkspaceLinkTarget;
  /** Optional custom explanation shown in the status notice. */
  readonly message?: string;
  /** Optional non-blocking toast shown over the overlay (e.g. In Trash toast or UID-healed notice). */
  readonly toastMessage?: string;
  /** Optional Trash App view destination when `status === 'trashed'` so the host can offer a Trash jump. */
  readonly trashView?: OverlayTrashApp;
  /** True when rendering a cached offline copy while disconnected. */
  readonly offlineCached?: boolean;
}

export interface OverlayDetailEntry {
  readonly entryId: string;
  /** Original target kind used to keep the mounted overlay host stable across cross-App healing. */
  readonly rendererKind: BuiltLinkTargetKind;
  readonly target: WorkspaceLinkTarget;
  readonly status: OverlayTargetStatus;
  readonly movedToLabel?: string;
  readonly statusMessage?: string;
  readonly toastMessage?: string;
  readonly trashView?: OverlayTrashApp;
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
  /**
   * Optional close guard invoked before Back, Close, backdrop tap, or phone swipe-dismiss
   * pops this overlay (e.g. flushing/conflict-checking an edited Markdown file). Return
   * `false` to keep the overlay open.
   */
  readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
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
      readonly action: 'app';
      readonly appId: AppId;
      readonly view?: WorkspaceLinkTarget['view'];
    }
  | {
      readonly handled: true;
      readonly action: 'composer';
      readonly seed: ComposerSeed;
    }
  | {
      readonly handled: false;
      readonly reason: 'invalid_link';
    };

export function isBuiltLinkApp(appId: AppId): boolean {
  return (BUILT_LINK_APPS as readonly string[]).includes(appId);
}

export function isBuiltLinkTargetKind(kind: WorkspaceLinkTargetKind): kind is BuiltLinkTargetKind {
  return (
    kind === 'email-thread' ||
    kind === 'email-message' ||
    kind === 'contact' ||
    kind === 'calendar-event' ||
    kind === 'task' ||
    kind === 'note' ||
    kind === 'drive-file'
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
    readonly isFolder?: boolean;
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
      return extra.isFolder ? `/drive/folders/${safeId}` : `/drive/files/${safeId}`;
  }
}

export type PushTargetKindInput =
  | 'mail_message'
  | 'mail_thread'
  | 'mail_followup'
  | 'calendar_event'
  | 'task'
  | 'mail'
  | 'calendar';

export interface StructuredPushTargetFields {
  readonly url?: string | null;
  readonly targetKind?: PushTargetKindInput | string | null;
  readonly target_kind?: PushTargetKindInput | string | null;
  readonly targetId?: string | null;
  readonly target_id?: string | null;
  readonly occurrence?: string | null;
  readonly date?: string | null;
  readonly eventType?: string | null;
  readonly event_type?: string | null;
  readonly label?: string | null;
}

export type ParseWorkspacePathOptions = Omit<StructuredPushTargetFields, 'url'>;

/**
 * Normalizes an Outpost Instance origin (`https://host[:port]` or `http://host[:port]`)
 * for link-origin comparison, rejecting malformed URLs, embedded credentials, non-empty
 * paths, queries, or fragments.
 *
 * Note: intentionally distinct from `storage/paths.ts`'s strict HTTPS-only
 * `normalizeInstanceOrigin` (which throws on non-HTTPS storage scopes); this helper
 * returns `null` on invalid inputs and tolerates `http:` origins solely so link-origin
 * validation can compare and report mismatches cleanly in local/test harnesses.
 */
export function normalizeInstanceOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\s\r\n]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.origin;
}

/**
 * Formats a clear, non-blocking toast message when an Outpost deep link targets a
 * different Instance origin than the currently signed-in Instance.
 */
export function formatInstanceMismatchMessage(expectedOrigin: string): string {
  try {
    const parsed = new URL(expectedOrigin);
    return `This link is for a different Outpost Instance (${parsed.host}).`;
  } catch {
    return 'This link is for a different Outpost Instance.';
  }
}

/**
 * Validates an incoming deep link's `instance` origin against the currently signed-in
 * Outpost Instance origin. Links without an `instance` parameter pass as valid.
 */
export function validateLinkInstanceOrigin(
  linkInstanceOrigin: string | null | undefined,
  signedInInstanceUrl: string | null | undefined,
): LinkInstanceOriginValidation {
  if (linkInstanceOrigin === undefined || linkInstanceOrigin === null || linkInstanceOrigin === '') {
    return { valid: true };
  }
  const expectedOrigin = normalizeInstanceOrigin(linkInstanceOrigin);
  if (!expectedOrigin) {
    return { valid: false, reason: 'invalid_origin' };
  }
  const actualOrigin = normalizeInstanceOrigin(signedInInstanceUrl);
  if (!actualOrigin) {
    return { valid: false, reason: 'signed_out', expectedOrigin };
  }
  if (expectedOrigin !== actualOrigin) {
    return {
      valid: false,
      reason: 'instance_mismatch',
      expectedOrigin,
      actualOrigin,
    };
  }
  return { valid: true };
}

type UnwrappedOutpostOpenLink =
  | { readonly path: string; readonly instanceOrigin?: string }
  | { readonly invalid: true }
  | null;

function unwrapOutpostOpenLink(trimmed: string): UnwrappedOutpostOpenLink {
  for (const scheme of OUTPOST_LINK_SCHEMES) {
    const prefix = `${scheme}://`;
    if (trimmed.toLowerCase().startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length);
      const queryIdx = rest.indexOf('?');
      const action = (queryIdx >= 0 ? rest.slice(0, queryIdx) : rest)
        .replace(/\/+$/, '')
        .toLowerCase();
      if (action !== 'open' || queryIdx < 0) {
        return null;
      }
      const params = parseQueryString(rest.slice(queryIdx + 1));
      const pathParam = params.get('path');
      if (!pathParam || pathParam.length === 0) {
        return null;
      }
      const rawInstance = params.get('instance');
      if (rawInstance !== undefined && rawInstance.trim().length > 0) {
        const instanceOrigin = normalizeInstanceOrigin(rawInstance);
        if (!instanceOrigin) {
          return { invalid: true };
        }
        return { path: pathParam, instanceOrigin };
      }
      return { path: pathParam };
    }
  }
  return null;
}

function unwrapOutpostOpenPath(trimmed: string): string | null {
  const unwrapped = unwrapOutpostOpenLink(trimmed);
  if (!unwrapped || 'invalid' in unwrapped) {
    return null;
  }
  return unwrapped.path;
}

function extractWorkspacePathQueryParams(rawUrl: string): Map<string, string> {
  const trimmed = rawUrl.trim();
  const candidate = unwrapOutpostOpenPath(trimmed)?.trim() ?? trimmed;
  if (!candidate.startsWith('/') || candidate.includes('#') || /[\r\n]/.test(candidate)) {
    return new Map();
  }
  const queryIdx = candidate.indexOf('?');
  if (queryIdx < 0) {
    return new Map();
  }
  return parseQueryString(candidate.slice(queryIdx + 1));
}

function parseWorkspacePathOnly(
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

  if (segments.length < 1) {
    return null;
  }

  const head = segments[0]?.toLowerCase();
  const second = segments[1]?.toLowerCase();

  // Mail / Email routes (canonical path routes + push detail query routes)
  if (head === 'mail' || head === 'email') {
    if (segments.length === 1) {
      const id = params.get('message')?.trim() || undefined;
      if (!isValidItemId(id)) {
        return null;
      }
      const rawView = params.get('view')?.trim().toLowerCase();
      const view =
        rawView === 'follow_ups' || rawView === 'trash' || rawView === 'archive'
          ? rawView
          : undefined;
      const accountId = params.get('account_id') ?? undefined;
      if (id.startsWith('thr_')) {
        return {
          kind: 'email-thread',
          appId: 'email',
          id,
          ...(label ? { label } : {}),
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
          canonicalPath: buildCanonicalPath('email-thread', id, { accountId }),
        };
      }
      const messageIdHeader = params.get('mid') ?? undefined;
      return {
        kind: 'email-message',
        appId: 'email',
        id,
        ...(label ? { label } : {}),
        ...(messageIdHeader ? { messageIdHeader } : {}),
        ...(accountId ? { accountId } : {}),
        ...(view ? { view } : {}),
        canonicalPath: buildCanonicalPath('email-message', id, { messageIdHeader, accountId }),
      };
    }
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
    if (segments.length === 1) {
      id = params.get('contact')?.trim() || undefined;
    } else if (segments.length === 2) {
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

  // Wave 2/3 App routes (Tasks, Calendar, Notes, Drive)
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
      segments.length === 1
        ? params.get('event')?.trim() || undefined
        : segments.length === 3 && (second === 'events' || second === 'event')
          ? segments[2]
          : undefined;
    if (!isValidItemId(id)) {
      return null;
    }
    const calendarId = params.get('calendar_id') ?? undefined;
    const uid = params.get('uid') ?? undefined;
    const occurrence =
      params.get('occurrence') ?? params.get('occ') ?? params.get('recurrence_id') ?? undefined;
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
    if (segments.length === 1) {
      const fileId =
        params.get('file')?.trim() ||
        params.get('preview')?.trim() ||
        params.get('select')?.trim() ||
        undefined;
      if (isValidItemId(fileId)) {
        const parentId = params.get('parent_id') ?? params.get('folder') ?? undefined;
        return {
          kind: 'drive-file',
          appId: 'drive',
          id: fileId,
          ...(label ? { label } : {}),
          ...(parentId ? { parentId } : {}),
          canonicalPath: buildCanonicalPath('drive-file', fileId, { isFolder: false }),
        };
      }
      const folderId = params.get('folder')?.trim() || undefined;
      if (isValidItemId(folderId)) {
        return {
          kind: 'drive-file',
          appId: 'drive',
          id: folderId,
          ...(label ? { label } : {}),
          isFolder: true,
          canonicalPath: buildCanonicalPath('drive-file', folderId, { isFolder: true }),
        };
      }
      return null;
    }
    const isFolderRoute =
      segments.length === 3 && (second === 'folders' || second === 'folder');
    const id =
      segments.length === 2
        ? segments[1]
        : segments.length === 3 &&
            (second === 'files' ||
              second === 'file' ||
              second === 'folders' ||
              second === 'folder')
          ? segments[2]
          : undefined;
    if (!isValidItemId(id)) {
      return null;
    }
    const parentId = params.get('parent_id') ?? params.get('folder') ?? undefined;
    return {
      kind: 'drive-file',
      appId: 'drive',
      id,
      ...(label ? { label } : {}),
      ...(parentId ? { parentId } : {}),
      ...(isFolderRoute ? { isFolder: true } : {}),
      canonicalPath: buildCanonicalPath('drive-file', id, { isFolder: isFolderRoute }),
    };
  }

  return null;
}

function parseWorkspaceAppPath(
  rawPath: string,
  options?: { readonly allowRoot?: boolean },
): {
  readonly appId: AppId;
  readonly view?: WorkspaceLinkTarget['view'];
  readonly canonicalPath: string;
} | null {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('#') || /[\r\n]/.test(trimmed)) {
    return null;
  }
  const queryIndex = trimmed.indexOf('?');
  const pathOnly = queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed;
  const queryPart = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : '';
  const params = parseQueryString(queryPart);

  const rawSegments = pathOnly.split('/').filter(Boolean);
  if (rawSegments.length === 0) {
    if (options?.allowRoot) {
      return { appId: 'email', canonicalPath: '/mail' };
    }
    return null;
  }
  if (rawSegments.length !== 1) {
    return null;
  }
  const head = safeDecode(rawSegments[0] ?? '')?.toLowerCase();
  if (!head) {
    return null;
  }
  switch (head) {
    case 'mail':
    case 'email': {
      const rawView = params.get('view')?.trim().toLowerCase();
      const view =
        rawView === 'follow_ups' || rawView === 'trash' || rawView === 'archive'
          ? rawView
          : undefined;
      return {
        appId: 'email',
        ...(view ? { view } : {}),
        canonicalPath: view ? `/mail?view=${encodeURIComponent(view)}` : '/mail',
      };
    }
    case 'contacts':
      return { appId: 'contacts', canonicalPath: '/contacts' };
    case 'calendar':
      return { appId: 'calendar', canonicalPath: '/calendar' };
    case 'tasks':
      return { appId: 'tasks', canonicalPath: '/tasks' };
    case 'notes':
      return { appId: 'notes', canonicalPath: '/notes' };
    case 'drive':
      return { appId: 'drive', canonicalPath: '/drive' };
    default:
      return null;
  }
}

/**
 * Resolves a Workspace link target from a relative Workspace path (including
 * server push detail query routes `/mail?message=...`,
 * `/mail?view=follow_ups&message=...`, `/calendar?view=agenda&event=...&occurrence=...`,
 * and `/tasks/<ref>`), optionally combined with structured `target_kind`,
 * `target_id`, and `occurrence` fields.
 */
export function parseWorkspacePath(
  rawPath: string,
  labelOrOptions?: string | ParseWorkspacePathOptions,
): WorkspaceLinkTarget | null {
  if (typeof labelOrOptions === 'string' || labelOrOptions === undefined) {
    return parseWorkspacePathOnly(rawPath, labelOrOptions);
  }
  const hasStructured =
    Boolean(labelOrOptions.targetKind ?? labelOrOptions.target_kind) ||
    Boolean(labelOrOptions.targetId ?? labelOrOptions.target_id) ||
    Boolean(labelOrOptions.occurrence) ||
    Boolean(labelOrOptions.date) ||
    Boolean(labelOrOptions.eventType ?? labelOrOptions.event_type);
  if (!hasStructured) {
    return parseWorkspacePathOnly(rawPath, labelOrOptions.label ?? undefined);
  }
  return resolvePushTargetFields({
    url: rawPath,
    ...labelOrOptions,
  });
}

/**
 * Resolves a `WorkspaceLinkTarget` from structured push notification fields
 * (`target_kind`, `target_id`, `occurrence`, `event_type`, `date`) and/or a
 * push detail `url`. Accepts both the exact server `PushNotificationDetail.target_kind`
 * enum (`mail_message`, `mail_thread`, `mail_followup`, `calendar_event`, `task`)
 * and the coarse `outpost-push` `PushTargetKind` values (`mail`, `calendar`, `task`).
 */
export function resolvePushTargetFields(
  fields: StructuredPushTargetFields,
): WorkspaceLinkTarget | null {
  const rawUrl = fields.url?.trim() || '';
  const label = fields.label?.trim() || undefined;
  const rawKind = (fields.targetKind ?? fields.target_kind)?.trim().toLowerCase() || '';
  const rawTargetId = (fields.targetId ?? fields.target_id)?.trim() || '';
  const rawOccurrence = fields.occurrence?.trim() || undefined;
  const rawDate = fields.date?.trim() || undefined;
  const rawEventType = (fields.eventType ?? fields.event_type)?.trim().toLowerCase() || '';

  let urlTarget: WorkspaceLinkTarget | null = null;
  if (rawUrl) {
    const parsed = parseOutpostLink(rawUrl, { label });
    if (parsed?.type === 'workspace-item') {
      urlTarget = parsed.target;
    }
  }

  const urlParams = rawUrl ? extractWorkspacePathQueryParams(rawUrl) : new Map<string, string>();
  const urlViewParam = urlParams.get('view')?.trim().toLowerCase();
  const isFollowUpView =
    rawEventType === 'mail_followup' ||
    rawKind === 'mail_followup' ||
    urlTarget?.view === 'follow_ups' ||
    urlViewParam === 'follow_ups';

  if (rawKind && isValidItemId(rawTargetId)) {
    switch (rawKind) {
      case 'mail_thread': {
        const accountId =
          (urlTarget?.appId === 'email' ? urlTarget.accountId : undefined) ??
          urlParams.get('account_id') ??
          undefined;
        const view = isFollowUpView ? 'follow_ups' : urlTarget?.view;
        return {
          kind: 'email-thread',
          appId: 'email',
          id: rawTargetId,
          ...(label ? { label } : {}),
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
          canonicalPath: buildCanonicalPath('email-thread', rawTargetId, { accountId }),
        };
      }
      case 'mail_message': {
        const accountId =
          (urlTarget?.appId === 'email' ? urlTarget.accountId : undefined) ??
          urlParams.get('account_id') ??
          undefined;
        const messageIdHeader =
          (urlTarget?.appId === 'email' ? urlTarget.messageIdHeader : undefined) ??
          urlParams.get('mid') ??
          undefined;
        const view = isFollowUpView ? 'follow_ups' : urlTarget?.view;
        return {
          kind: 'email-message',
          appId: 'email',
          id: rawTargetId,
          ...(label ? { label } : {}),
          ...(messageIdHeader ? { messageIdHeader } : {}),
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
          canonicalPath: buildCanonicalPath('email-message', rawTargetId, {
            messageIdHeader,
            accountId,
          }),
        };
      }
      case 'mail': {
        const isThread =
          urlTarget?.kind === 'email-thread' || rawTargetId.startsWith('thr_');
        const accountId =
          (urlTarget?.appId === 'email' ? urlTarget.accountId : undefined) ??
          urlParams.get('account_id') ??
          undefined;
        const view = isFollowUpView ? 'follow_ups' : urlTarget?.view;
        if (isThread) {
          return {
            kind: 'email-thread',
            appId: 'email',
            id: rawTargetId,
            ...(label ? { label } : {}),
            ...(accountId ? { accountId } : {}),
            ...(view ? { view } : {}),
            canonicalPath: buildCanonicalPath('email-thread', rawTargetId, { accountId }),
          };
        }
        const messageIdHeader =
          (urlTarget?.appId === 'email' ? urlTarget.messageIdHeader : undefined) ??
          urlParams.get('mid') ??
          undefined;
        return {
          kind: 'email-message',
          appId: 'email',
          id: rawTargetId,
          ...(label ? { label } : {}),
          ...(messageIdHeader ? { messageIdHeader } : {}),
          ...(accountId ? { accountId } : {}),
          ...(view ? { view } : {}),
          canonicalPath: buildCanonicalPath('email-message', rawTargetId, {
            messageIdHeader,
            accountId,
          }),
        };
      }
      case 'mail_followup': {
        const accountId =
          (urlTarget?.appId === 'email' ? urlTarget.accountId : undefined) ??
          urlParams.get('account_id') ??
          undefined;
        if (rawTargetId.startsWith('thr_')) {
          return {
            kind: 'email-thread',
            appId: 'email',
            id: rawTargetId,
            ...(label ? { label } : {}),
            ...(accountId ? { accountId } : {}),
            view: 'follow_ups',
            canonicalPath: buildCanonicalPath('email-thread', rawTargetId, { accountId }),
          };
        }
        if (rawTargetId.startsWith('msg_')) {
          const messageIdHeader =
            (urlTarget?.appId === 'email' ? urlTarget.messageIdHeader : undefined) ??
            urlParams.get('mid') ??
            undefined;
          return {
            kind: 'email-message',
            appId: 'email',
            id: rawTargetId,
            ...(label ? { label } : {}),
            ...(messageIdHeader ? { messageIdHeader } : {}),
            ...(accountId ? { accountId } : {}),
            view: 'follow_ups',
            canonicalPath: buildCanonicalPath('email-message', rawTargetId, {
              messageIdHeader,
              accountId,
            }),
          };
        }
        if (urlTarget && (urlTarget.kind === 'email-thread' || urlTarget.kind === 'email-message')) {
          return {
            ...urlTarget,
            ...(label && !urlTarget.label ? { label } : {}),
            view: 'follow_ups',
          };
        }
        // Follow-up without an underlying thread or sent message (e.g. target_id === mfu_...):
        // no concrete mail item exists, so callers land in Email's follow_ups view.
        return null;
      }
      case 'calendar_event':
      case 'calendar': {
        const calendarId =
          (urlTarget?.appId === 'calendar' ? urlTarget.calendarId : undefined) ??
          urlParams.get('calendar_id') ??
          undefined;
        const uid =
          (urlTarget?.appId === 'calendar' ? urlTarget.uid : undefined) ??
          urlParams.get('uid') ??
          undefined;
        const occurrence =
          rawOccurrence ??
          (urlTarget?.appId === 'calendar' ? urlTarget.occurrence : undefined) ??
          urlParams.get('occurrence') ??
          urlParams.get('occ') ??
          urlParams.get('recurrence_id') ??
          undefined;
        const date =
          rawDate ??
          (urlTarget?.appId === 'calendar' ? urlTarget.date : undefined) ??
          urlParams.get('date') ??
          undefined;
        return {
          kind: 'calendar-event',
          appId: 'calendar',
          id: rawTargetId,
          ...(label ? { label } : {}),
          ...(calendarId ? { calendarId } : {}),
          ...(uid ? { uid } : {}),
          ...(occurrence ? { occurrence } : {}),
          ...(date ? { date } : {}),
          canonicalPath: buildCanonicalPath('calendar-event', rawTargetId, {
            uid,
            occurrence,
            date,
          }),
        };
      }
      case 'task': {
        return {
          kind: 'task',
          appId: 'tasks',
          id: rawTargetId,
          ...(label ? { label } : {}),
          canonicalPath: buildCanonicalPath('task', rawTargetId, {}),
        };
      }
      default:
        break;
    }
  }

  if (!urlTarget) {
    return null;
  }

  if (urlTarget.kind === 'calendar-event') {
    const occurrence = rawOccurrence ?? urlTarget.occurrence;
    const date = rawDate ?? urlTarget.date;
    if (occurrence !== urlTarget.occurrence || date !== urlTarget.date) {
      return {
        ...urlTarget,
        ...(occurrence ? { occurrence } : {}),
        ...(date ? { date } : {}),
        canonicalPath: buildCanonicalPath('calendar-event', urlTarget.id, {
          uid: urlTarget.uid,
          occurrence,
          date,
        }),
      };
    }
  }

  if (
    (urlTarget.kind === 'email-thread' || urlTarget.kind === 'email-message') &&
    isFollowUpView &&
    urlTarget.view !== 'follow_ups'
  ) {
    return {
      ...urlTarget,
      view: 'follow_ups',
    };
  }

  return urlTarget;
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
    case 'drive': {
      const parentId = params.get('parent_id') ?? params.get('folder') ?? undefined;
      return {
        kind: 'drive-file',
        appId: 'drive',
        id: decodedId,
        ...(label ? { label } : {}),
        ...(parentId ? { parentId } : {}),
        canonicalPath: buildCanonicalPath('drive-file', decodedId, {}),
      };
    }
    case 'folder':
    case 'drive-folder':
      return {
        kind: 'drive-file',
        appId: 'drive',
        id: decodedId,
        isFolder: true,
        ...(label ? { label } : {}),
        canonicalPath: buildCanonicalPath('drive-file', decodedId, { isFolder: true }),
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

  // Check canonical deep-link scheme `com.tumbleweedlabs.outpost(.dev)://open?path=...&instance=...`
  const unwrapped = unwrapOutpostOpenLink(trimmed);
  if (unwrapped !== null) {
    if ('invalid' in unwrapped) {
      return null;
    }
    const target = parseWorkspacePath(unwrapped.path, options?.label);
    if (target) {
      return {
        type: 'workspace-item',
        target,
        built: isBuiltLinkApp(target.appId),
        rawUrl: trimmed,
        ...(unwrapped.instanceOrigin ? { instanceOrigin: unwrapped.instanceOrigin } : {}),
      };
    }
    const appTarget = parseWorkspaceAppPath(unwrapped.path, { allowRoot: true });
    if (appTarget) {
      return {
        type: 'workspace-app',
        appId: appTarget.appId,
        ...(appTarget.view ? { view: appTarget.view } : {}),
        canonicalPath: appTarget.canonicalPath,
        rawUrl: trimmed,
        ...(unwrapped.instanceOrigin ? { instanceOrigin: unwrapped.instanceOrigin } : {}),
      };
    }
    return null;
  }

  // Relative Workspace path (e.g. `/mail/threads/thr_1`, `/contacts/cnt_2`, or App root `/calendar`).
  if (trimmed.startsWith('/')) {
    const target = parseWorkspacePath(trimmed, options?.label);
    if (target) {
      return {
        type: 'workspace-item',
        target,
        built: isBuiltLinkApp(target.appId),
        rawUrl: trimmed,
      };
    }
    const appTarget = parseWorkspaceAppPath(trimmed);
    if (appTarget) {
      return {
        type: 'workspace-app',
        appId: appTarget.appId,
        ...(appTarget.view ? { view: appTarget.view } : {}),
        canonicalPath: appTarget.canonicalPath,
        rawUrl: trimmed,
      };
    }
    return null;
  }

  return null;
}

/**
 * Builds a `WorkspaceLinkTarget` for a `[[wikilink]]` title/path target (as emitted by
 * `NativeMarkdownView.onPressNoteLink`), distinct from resolved Note IDs so titles are
 * never misclassified by ID prefix heuristics.
 */
export function createNoteWikilinkTarget(
  wikilinkTarget: string,
  alias?: string,
): WorkspaceLinkTarget {
  const clean = wikilinkTarget.trim();
  const displayLabel = alias?.trim() || clean;
  return {
    kind: 'note',
    appId: 'notes',
    id: clean,
    wikilinkTarget: clean,
    ...(displayLabel ? { label: displayLabel } : {}),
    canonicalPath: buildCanonicalPath('note', clean, {}),
  };
}

/**
 * Builds the canonical `com.tumbleweedlabs.outpost://open?path=...&instance=...` deep link
 * for a `WorkspaceLinkTarget` or relative Workspace path.
 */
export function buildOutpostOpenUrl(
  targetOrPath: WorkspaceLinkTarget | string,
  options?: {
    readonly scheme?: string;
    readonly instanceUrl?: string | null;
    readonly instance?: string | null;
  },
): string {
  const scheme = options?.scheme ?? DEFAULT_OUTPOST_LINK_SCHEME;
  const path = typeof targetOrPath === 'string' ? targetOrPath : targetOrPath.canonicalPath;
  const rawInstance = options?.instanceUrl ?? options?.instance;
  const origin = normalizeInstanceOrigin(rawInstance);
  if (origin) {
    return `${scheme}://open?path=${encodeURIComponent(path)}&instance=${encodeURIComponent(origin)}`;
  }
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
 * Parses and dispatches an Outpost link or target across all six Workspace Apps:
 * - `mailto:` -> opens the global Email composer via `composer-bus`.
 * - Any Workspace item (`email-thread`, `email-message`, `contact`, `calendar-event`,
 *   `task`, `note`, `drive-file`) -> pushes an entry onto the overlay detail stack on top
 *   of the current screen.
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
    if (parsed.type === 'workspace-app') {
      return {
        handled: true,
        action: 'app',
        appId: parsed.appId,
        ...(parsed.view ? { view: parsed.view } : {}),
      };
    }
    return pushOverlayTarget(parsed.target, options);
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
    rendererKind: target.kind,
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
export type OverlayDriveItem = components['schemas']['Item'];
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

// ---------------------------------------------------------------------------
// Wave 3 Note & Drive overlay target resolution (web parity + resolve-item-link)
// ---------------------------------------------------------------------------

export type NoteOverlayResolution =
  | {
      readonly kind: 'live';
      readonly noteId: string;
      readonly title: string;
      readonly parentId?: string;
      readonly relPath?: string;
      readonly resolvedTarget: WorkspaceLinkTarget;
    }
  | {
      readonly kind: 'healed';
      readonly previousId: string;
      readonly noteId: string;
      readonly title: string;
      readonly parentId?: string;
      readonly relPath?: string;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'moved-to-drive';
      readonly item: OverlayDriveItem;
      readonly isFolder: boolean;
      readonly hidden: boolean;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly movedToLabel: string;
      readonly message: string;
    }
  | {
      readonly kind: 'resolved-as-drive';
      readonly item: OverlayDriveItem;
      readonly isFolder: boolean;
      readonly hidden: boolean;
      readonly resolvedTarget: WorkspaceLinkTarget;
    }
  | {
      readonly kind: 'cached-offline';
      readonly noteId: string;
      readonly title: string;
      readonly parentId?: string;
      readonly relPath?: string;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'trashed';
      readonly trashView: 'notes';
      readonly trashTitle?: string;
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

export type DriveOverlayResolution =
  | {
      readonly kind: 'live';
      readonly item: OverlayDriveItem;
      readonly isFolder: boolean;
      readonly hidden: boolean;
      readonly resolvedTarget: WorkspaceLinkTarget;
    }
  | {
      readonly kind: 'healed';
      readonly previousId: string;
      readonly item: OverlayDriveItem;
      readonly isFolder: boolean;
      readonly hidden: boolean;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly movedToLabel?: string;
      readonly message: string;
    }
  | {
      readonly kind: 'resolved-as-note';
      readonly noteId: string;
      readonly title: string;
      readonly parentId?: string;
      readonly relPath?: string;
      readonly resolvedTarget: WorkspaceLinkTarget;
    }
  | {
      readonly kind: 'cached-offline';
      readonly item: OverlayDriveItem;
      readonly isFolder: boolean;
      readonly resolvedTarget: WorkspaceLinkTarget;
      readonly message: string;
    }
  | {
      readonly kind: 'trashed';
      readonly trashView: 'drive';
      readonly isFolder: boolean;
      readonly trashTitle?: string;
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

export interface ResolveNoteOverlayParams {
  readonly target: WorkspaceLinkTarget;
  readonly apiClient?: OutpostApiClient | null;
  readonly queryClient?: QueryClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly isOffline?: boolean;
  readonly signal?: AbortSignal;
}

export interface ResolveDriveOverlayParams {
  readonly target: WorkspaceLinkTarget;
  readonly apiClient?: OutpostApiClient | null;
  readonly queryClient?: QueryClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly signal?: AbortSignal;
}

function enrichNoteTarget(
  target: WorkspaceLinkTarget,
  fields: {
    readonly id?: string;
    readonly label?: string;
    readonly parentId?: string;
    readonly relPath?: string;
    readonly inNoteFolder?: boolean;
    readonly view?: 'trash' | 'archive';
  },
): WorkspaceLinkTarget {
  const id = fields.id || target.id;
  const label = fields.label || target.label;
  const parentId = fields.parentId ?? target.parentId;
  const relPath = fields.relPath ?? target.relPath;
  return {
    ...target,
    kind: 'note',
    appId: 'notes',
    id,
    wikilinkTarget: undefined,
    isFolder: undefined,
    ...(label ? { label } : {}),
    ...(parentId ? { parentId } : {}),
    ...(relPath ? { relPath } : {}),
    ...(fields.inNoteFolder !== undefined ? { inNoteFolder: fields.inNoteFolder } : {}),
    ...(fields.view ? { view: fields.view } : {}),
    canonicalPath: buildCanonicalPath('note', id, {}),
  };
}

function enrichDriveTarget(
  target: WorkspaceLinkTarget,
  fields: {
    readonly id?: string;
    readonly label?: string;
    readonly parentId?: string;
    readonly isFolder?: boolean;
    readonly hidden?: boolean;
    readonly relPath?: string;
    readonly view?: 'trash' | 'archive';
  },
): WorkspaceLinkTarget {
  const id = fields.id || target.id;
  const label = fields.label || target.label;
  const parentId = fields.parentId !== undefined ? fields.parentId : target.parentId;
  const isFolder = fields.isFolder !== undefined ? fields.isFolder : target.isFolder;
  const hidden = fields.hidden !== undefined ? fields.hidden : target.hidden;
  const relPath = fields.relPath ?? target.relPath;
  return {
    ...target,
    kind: 'drive-file',
    appId: 'drive',
    id,
    wikilinkTarget: undefined,
    ...(label ? { label } : {}),
    ...(parentId ? { parentId } : {}),
    ...(isFolder !== undefined ? { isFolder } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(relPath ? { relPath } : {}),
    ...(fields.view ? { view: fields.view } : {}),
    canonicalPath: buildCanonicalPath('drive-file', id, { isFolder }),
  };
}

function normalizeWikilinkMatchKey(raw: string): string {
  return raw
    .trim()
    .replace(/^\/+/, '')
    .replace(/\.md$/iu, '')
    .toLowerCase();
}

interface RawCachedNoteRow {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly in_note_folder: number;
  readonly [key: string]: unknown;
}

async function lookupNoteInCacheDb(
  cacheStore: CacheStore | null | undefined,
  idOrWikilink: string,
  isWikilink: boolean,
): Promise<RawCachedNoteRow | null> {
  if (!cacheStore) {
    return null;
  }
  const clean = idOrWikilink.trim();
  if (!clean) {
    return null;
  }
  try {
    if (!isWikilink) {
      const byId = await cacheStore.withDatabase((db) =>
        db.getFirst<RawCachedNoteRow>(
          `SELECT note_id, title, name, path, rel_path, parent_id, in_note_folder
           FROM notes_offline_text
           WHERE note_id = ?
           LIMIT 1`,
          [clean],
        ),
      );
      if (byId) {
        return byId;
      }
      return null;
    }

    const bare = normalizeWikilinkMatchKey(clean);
    const withMd = `${bare}.md`;
    const rows = await cacheStore.withDatabase((db) =>
      db.getAll<RawCachedNoteRow>(
        `SELECT note_id, title, name, path, rel_path, parent_id, in_note_folder
         FROM notes_offline_text
         WHERE LOWER(title) = ?
            OR LOWER(name) = ?
            OR LOWER(name) = ?
            OR LOWER(rel_path) = ?
            OR LOWER(rel_path) = ?
         ORDER BY modified_ms DESC
         LIMIT 5`,
        [bare, bare, withMd, bare, withMd],
      ),
    );
    return rows[0] ?? null;
  } catch {
    return null;
  }
}

async function lookupNoteOffline(
  target: WorkspaceLinkTarget,
  cacheStore?: CacheStore | null,
): Promise<NoteOverlayResolution> {
  const isWikilink = Boolean(target.wikilinkTarget);
  const lookupKey = target.wikilinkTarget ?? target.id;
  const cached = await lookupNoteInCacheDb(cacheStore, lookupKey, isWikilink);
  if (!cached) {
    return {
      kind: 'offline-unavailable',
      message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
    };
  }
  const title = cached.title || cached.name.replace(/\.md$/iu, '') || target.label || cached.note_id;
  return {
    kind: 'cached-offline',
    noteId: cached.note_id,
    title,
    ...(cached.parent_id ? { parentId: cached.parent_id } : {}),
    ...(cached.rel_path ? { relPath: cached.rel_path } : {}),
    resolvedTarget: enrichNoteTarget(target, {
      id: cached.note_id,
      label: title,
      parentId: cached.parent_id ?? undefined,
      relPath: cached.rel_path || undefined,
      inNoteFolder: Boolean(cached.in_note_folder),
    }),
    message: 'Showing cached copy offline',
  };
}

function isDriveItemLike(value: unknown): value is OverlayDriveItem {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.name === 'string' &&
    (obj.kind === 'file' || obj.kind === 'folder')
  );
}

function lookupDriveItemInQueryCache(
  queryClient: QueryClient | null | undefined,
  itemId: string,
): OverlayDriveItem | null {
  if (!queryClient) {
    return null;
  }
  const exact = queryClient.getQueryData<OverlayDriveItem>(['drive', 'item', itemId]);
  if (isDriveItemLike(exact)) {
    return exact;
  }
  const allDriveQueries = queryClient.getQueriesData<unknown>({ queryKey: ['drive'] });
  for (const [, data] of allDriveQueries) {
    if (!data) {
      continue;
    }
    if (isDriveItemLike(data) && data.id === itemId) {
      return data;
    }
    if (Array.isArray(data)) {
      const found = data.find((entry) => isDriveItemLike(entry) && entry.id === itemId);
      if (found && isDriveItemLike(found)) {
        return found;
      }
    }
    if (typeof data === 'object') {
      const obj = data as {
        readonly items?: readonly unknown[];
        readonly pages?: readonly { readonly items?: readonly unknown[] }[];
      };
      if (Array.isArray(obj.items)) {
        const found = obj.items.find((entry) => isDriveItemLike(entry) && entry.id === itemId);
        if (found && isDriveItemLike(found)) {
          return found;
        }
      }
      if (Array.isArray(obj.pages)) {
        for (const page of obj.pages) {
          if (Array.isArray(page?.items)) {
            const found = page.items.find(
              (entry: unknown) => isDriveItemLike(entry) && entry.id === itemId,
            );
            if (found && isDriveItemLike(found)) {
              return found;
            }
          }
        }
      }
    }
  }
  return null;
}

interface RawCachedDriveRow {
  readonly item_id: string;
  readonly parent_id: string | null;
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  readonly size_bytes: number;
  readonly starred: number;
  readonly hidden: number;
  readonly tags_json: string;
  readonly modified_at: string;
  readonly [key: string]: unknown;
}

async function lookupDriveItemInCacheDb(
  cacheStore: CacheStore | null | undefined,
  itemId: string,
): Promise<OverlayDriveItem | null> {
  if (!cacheStore) {
    return null;
  }
  try {
    const row = await cacheStore.withDatabase((db) =>
      db.getFirst<RawCachedDriveRow>(
        `SELECT item_id, parent_id, kind, name, path, size_bytes, starred, hidden, tags_json, modified_at
         FROM drive_search_items
         WHERE item_id = ?
         LIMIT 1`,
        [itemId],
      ),
    );
    if (!row) {
      return null;
    }
    const tags = safeJsonParseArray(row.tags_json);
    return {
      id: row.item_id,
      name: row.name,
      path: row.path,
      kind: row.kind === 'folder' ? 'folder' : 'file',
      size_bytes: Number(row.size_bytes) || 0,
      starred: Boolean(row.starred),
      hidden: Boolean(row.hidden),
      ...(row.parent_id ? { parent_id: row.parent_id } : {}),
      ...(row.modified_at ? { modified_at: row.modified_at } : {}),
      ...(tags.length > 0 ? { tags } : {}),
    };
  } catch {
    return null;
  }
}

async function lookupDriveItemOffline(
  target: WorkspaceLinkTarget,
  queryClient?: QueryClient | null,
  cacheStore?: CacheStore | null,
): Promise<DriveOverlayResolution> {
  const cached =
    lookupDriveItemInQueryCache(queryClient, target.id) ??
    (await lookupDriveItemInCacheDb(cacheStore, target.id));
  if (!cached) {
    return {
      kind: 'offline-unavailable',
      message: OFFLINE_UNAVAILABLE_OVERLAY_MESSAGE,
    };
  }
  const isFolder = cached.kind === 'folder';
  return {
    kind: 'cached-offline',
    item: cached,
    isFolder,
    resolvedTarget: enrichDriveTarget(target, {
      id: cached.id,
      label: cached.name || target.label,
      parentId: cached.parent_id,
      isFolder,
      hidden: cached.hidden,
      relPath: cached.path,
    }),
    message: 'Showing cached copy offline',
  };
}

function buildFallbackDriveItemFromResolution(
  resolved: OverlayItemLinkResolution,
  fallbackName: string,
): OverlayDriveItem {
  const relPath = resolved.rel_path || '';
  const nameFromPath = relPath.split('/').filter(Boolean).pop();
  return {
    id: resolved.target_id,
    name: resolved.title || nameFromPath || fallbackName || resolved.target_id,
    path: relPath ? (relPath.startsWith('/') ? relPath : `/${relPath}`) : `/${resolved.title || resolved.target_id}`,
    kind: resolved.is_folder ? 'folder' : 'file',
    size_bytes: 0,
    starred: false,
    hidden: Boolean(resolved.hidden),
    ...(resolved.parent_id ? { parent_id: resolved.parent_id } : {}),
  };
}

async function fetchDriveItemForOverlay(
  apiClient: OutpostApiClient,
  id: string,
  options: { readonly showHidden?: boolean; readonly signal?: AbortSignal },
  queryClient?: QueryClient | null,
): Promise<OverlayDriveItem> {
  const res = await apiClient.GET('/api/v1/drive/items/{id}', {
    signal: options.signal,
    params: {
      path: { id },
      ...(options.showHidden ? { query: { show_hidden: true } } : {}),
    },
  });
  const item = requireData(res);
  queryClient?.setQueryData(['drive', 'item', item.id], item);
  return item;
}

/**
 * Web-parity Note overlay target resolution:
 * - Supports `outpost-item://note/{id}`, `/notes/{id}`, locally staged `local_note_...` IDs,
 *   and `[[wikilink]]` title targets.
 * - Online: resolves via `POST /api/v1/notes/resolve-item-link` (handling live, moved out of
 *   Notes folder into Drive, trashed, deleted, and pillar-disabled 503).
 * - Offline (or network error): serves cached copy from `cache.db` `notes_offline_text`,
 *   else returns `"Can't open this offline"`.
 */
export async function resolveNoteOverlayTarget(
  params: ResolveNoteOverlayParams,
): Promise<NoteOverlayResolution> {
  const {
    target,
    apiClient,
    queryClient,
    cacheStore,
    notesStagingStore,
    isOffline = false,
    signal,
  } = params;

  if (isOffline || !apiClient) {
    return lookupNoteOffline(target, cacheStore);
  }

  let effectiveId = target.id;

  // Remap locally staged offline Note IDs if the Pending Changes engine has synced them.
  if (effectiveId.startsWith('local_note_') && notesStagingStore) {
    const mapped = await notesStagingStore.resolveServerId(effectiveId).catch(() => null);
    if (mapped) {
      effectiveId = mapped;
    } else {
      const localCached = await lookupNoteInCacheDb(cacheStore, effectiveId, false);
      if (localCached) {
        const title = localCached.title || target.label || 'Untitled Note';
        return {
          kind: 'live',
          noteId: localCached.note_id,
          title,
          ...(localCached.parent_id ? { parentId: localCached.parent_id } : {}),
          ...(localCached.rel_path ? { relPath: localCached.rel_path } : {}),
          resolvedTarget: enrichNoteTarget(target, {
            id: localCached.note_id,
            label: title,
            parentId: localCached.parent_id ?? undefined,
            relPath: localCached.rel_path || undefined,
            inNoteFolder: true,
          }),
        };
      }
    }
  }

  // Resolve `[[wikilink]]` title/path targets via the server's canonical
  // `GET /api/v1/notes/{id}/wikilink?target=` endpoint (matching web `link-api.ts`),
  // anchoring on any existing Note ID in the Workspace.
  if (target.wikilinkTarget) {
    try {
      const anchorRes = await apiClient.GET('/api/v1/notes', {
        signal,
        params: { query: { limit: 1 } },
      });
      const anchorData = requireData(anchorRes);
      const anchorId = anchorData.items?.[0]?.id ?? null;
      if (!anchorId) {
        return {
          kind: 'deleted',
          message: 'This note could not be found.',
        };
      }
      const wikiRes = await apiClient.GET('/api/v1/notes/{id}/wikilink', {
        signal,
        params: {
          path: { id: anchorId },
          query: { target: target.wikilinkTarget },
        },
      });
      const wikiData = requireData(wikiRes);
      if (wikiData.status === 'resolved' && wikiData.target?.id) {
        effectiveId = wikiData.target.id;
      } else if (wikiData.status === 'ambiguous') {
        return {
          kind: 'error',
          message: 'Multiple notes match this link.',
        };
      } else {
        return {
          kind: 'deleted',
          message: 'This note could not be found.',
        };
      }
    } catch (wikiError) {
      if (isAbortError(wikiError)) {
        throw wikiError;
      }
      const status = getHttpErrorStatus(wikiError);
      if (status === 503) {
        return {
          kind: 'error',
          status: 503,
          message: getErrorDisplayMessage(wikiError, 'Notes is turned off in this Workspace.'),
        };
      }
      if (status !== null && status !== 404) {
        return {
          kind: 'error',
          status,
          message: getErrorDisplayMessage(wikiError, 'Could not load this note.'),
        };
      }
      if (status === null) {
        return lookupNoteOffline(target, cacheStore);
      }
      return {
        kind: 'deleted',
        message: 'This note could not be found.',
      };
    }
  }

  let resolved: OverlayItemLinkResolution;
  try {
    const resolveRes = await apiClient.POST('/api/v1/notes/resolve-item-link', {
      signal,
      body: {
        kind: 'note',
        target_id: effectiveId,
      },
    });
    resolved = requireData(resolveRes);
  } catch (resolveError) {
    if (isAbortError(resolveError)) {
      throw resolveError;
    }
    const status = getHttpErrorStatus(resolveError);
    if (status === 503) {
      return {
        kind: 'error',
        status: 503,
        message: getErrorDisplayMessage(resolveError, 'Notes is turned off in this Workspace.'),
      };
    }
    if (status !== null && status !== 404) {
      return {
        kind: 'error',
        status,
        message: getErrorDisplayMessage(resolveError, 'Could not load this note.'),
      };
    }
    if (status === null) {
      return lookupNoteOffline(target, cacheStore);
    }
    return {
      kind: 'deleted',
      message: 'This note was deleted.',
    };
  }

  if (resolved.status === 'deleted') {
    return {
      kind: 'deleted',
      message: 'This note was deleted.',
    };
  }

  if (resolved.status === 'trashed') {
    const title = resolved.title || target.label;
    return {
      kind: 'trashed',
      trashView: 'notes',
      ...(title ? { trashTitle: title } : {}),
      resolvedTarget: enrichNoteTarget(target, {
        id: resolved.target_id || effectiveId,
        label: title,
        view: 'trash',
      }),
      message: 'This note is in Trash.',
    };
  }

  // status === 'live': check whether the item is a folder or left the Notes tree.
  // Go omits `in_note_folder` (`omitempty`) when false, so falsy means outside Notes.
  if (resolved.is_folder || !resolved.in_note_folder) {
    let driveItem: OverlayDriveItem;
    try {
      driveItem = await fetchDriveItemForOverlay(
        apiClient,
        resolved.target_id || effectiveId,
        { showHidden: Boolean(resolved.hidden), signal },
        queryClient,
      );
    } catch (itemError) {
      if (isAbortError(itemError)) {
        throw itemError;
      }
      driveItem = buildFallbackDriveItemFromResolution(resolved, target.label ?? '');
    }
    const isFolder = driveItem.kind === 'folder' || Boolean(resolved.is_folder);
    const resolvedTarget = enrichDriveTarget(target, {
      id: driveItem.id,
      label: driveItem.name || resolved.title || target.label,
      parentId: resolved.parent_id || driveItem.parent_id,
      isFolder,
      hidden: Boolean(resolved.hidden || driveItem.hidden),
      relPath: resolved.rel_path || driveItem.path,
    });
    if (isFolder) {
      return {
        kind: 'resolved-as-drive',
        item: driveItem,
        isFolder: true,
        hidden: Boolean(resolved.hidden || driveItem.hidden),
        resolvedTarget,
      };
    }
    return {
      kind: 'moved-to-drive',
      item: driveItem,
      isFolder: false,
      hidden: Boolean(resolved.hidden || driveItem.hidden),
      resolvedTarget,
      movedToLabel: 'Drive',
      message: 'Moved to Drive',
    };
  }

  const resolvedId = resolved.target_id || effectiveId;
  const title = resolved.title || target.label || resolvedId;
  const resolvedTarget = enrichNoteTarget(target, {
    id: resolvedId,
    label: title,
    parentId: resolved.parent_id || undefined,
    relPath: resolved.rel_path || undefined,
    inNoteFolder: true,
  });

  if (!target.wikilinkTarget && resolvedId !== target.id) {
    return {
      kind: 'healed',
      previousId: target.id,
      noteId: resolvedId,
      title,
      ...(resolved.parent_id ? { parentId: resolved.parent_id } : {}),
      ...(resolved.rel_path ? { relPath: resolved.rel_path } : {}),
      resolvedTarget,
      message: 'Note moved — opened updated copy.',
    };
  }

  return {
    kind: 'live',
    noteId: resolvedId,
    title,
    ...(resolved.parent_id ? { parentId: resolved.parent_id } : {}),
    ...(resolved.rel_path ? { relPath: resolved.rel_path } : {}),
    resolvedTarget,
  };
}

/**
 * Web-parity Drive file & folder overlay target resolution:
 * - Online: resolves via `POST /api/v1/notes/resolve-item-link` (handling live files &
 *   folders, hidden items, items moved into the Notes folder, trashed files/folders, deleted
 *   items, and pillar-disabled 503), then hydrates `GET /api/v1/drive/items/{id}`.
 * - Offline (or network error): serves cached metadata from TanStack Query or `cache.db`
 *   `drive_search_items`, else returns `"Can't open this offline"`.
 */
export async function resolveDriveOverlayTarget(
  params: ResolveDriveOverlayParams,
): Promise<DriveOverlayResolution> {
  const { target, apiClient, queryClient, cacheStore, isOffline = false, signal } = params;

  if (isOffline || !apiClient) {
    return lookupDriveItemOffline(target, queryClient, cacheStore);
  }

  let resolved: OverlayItemLinkResolution;
  try {
    const resolveRes = await apiClient.POST('/api/v1/notes/resolve-item-link', {
      signal,
      body: {
        kind: 'file',
        target_id: target.id,
      },
    });
    resolved = requireData(resolveRes);
  } catch (resolveError) {
    if (isAbortError(resolveError)) {
      throw resolveError;
    }
    const status = getHttpErrorStatus(resolveError);
    if (status === 503) {
      return {
        kind: 'error',
        status: 503,
        message: getErrorDisplayMessage(resolveError, 'Drive is turned off in this Workspace.'),
      };
    }
    if (status !== null && status !== 404) {
      return {
        kind: 'error',
        status,
        message: getErrorDisplayMessage(resolveError, 'Could not load this file.'),
      };
    }
    if (status === null) {
      return lookupDriveItemOffline(target, queryClient, cacheStore);
    }
    return {
      kind: 'deleted',
      message: target.isFolder ? 'This folder was deleted.' : 'This file was deleted.',
    };
  }

  if (resolved.status === 'deleted') {
    return {
      kind: 'deleted',
      message: target.isFolder ? 'This folder was deleted.' : 'This file was deleted.',
    };
  }

  if (resolved.status === 'trashed') {
    const isFolder = Boolean(resolved.is_folder || target.isFolder);
    const title = resolved.title || target.label;
    return {
      kind: 'trashed',
      trashView: 'drive',
      isFolder,
      ...(title ? { trashTitle: title } : {}),
      resolvedTarget: enrichDriveTarget(target, {
        id: resolved.target_id || target.id,
        label: title,
        isFolder,
        view: 'trash',
      }),
      message: isFolder ? 'This folder is in Trash.' : 'This file is in Trash.',
    };
  }

  // status === 'live': eligible Note inside the Workspace Notes folder opens cleanly in Notes
  // without a bogus "Moved" banner (matching web `planItemLinkNavigation`).
  if (resolved.in_note_folder && !resolved.is_folder) {
    const noteId = resolved.target_id || target.id;
    const title = resolved.title || target.label || noteId;
    return {
      kind: 'resolved-as-note',
      noteId,
      title,
      ...(resolved.parent_id ? { parentId: resolved.parent_id } : {}),
      ...(resolved.rel_path ? { relPath: resolved.rel_path } : {}),
      resolvedTarget: enrichNoteTarget(target, {
        id: noteId,
        label: title,
        parentId: resolved.parent_id || undefined,
        relPath: resolved.rel_path || undefined,
        inNoteFolder: true,
      }),
    };
  }

  const resolvedId = resolved.target_id || target.id;
  let item: OverlayDriveItem;
  try {
    item = await fetchDriveItemForOverlay(
      apiClient,
      resolvedId,
      { showHidden: Boolean(resolved.hidden), signal },
      queryClient,
    );
  } catch (itemError) {
    if (isAbortError(itemError)) {
      throw itemError;
    }
    const status = getHttpErrorStatus(itemError);
    if (status === 404) {
      return {
        kind: 'deleted',
        message: resolved.is_folder ? 'This folder was deleted.' : 'This file was deleted.',
      };
    }
    if (status === null) {
      return lookupDriveItemOffline(target, queryClient, cacheStore);
    }
    // Metadata fetch failed with a non-404 HTTP error after resolve-item-link succeeded:
    // synthesize a minimal DriveItem so the user can still inspect/open it cleanly.
    item = buildFallbackDriveItemFromResolution(resolved, target.label ?? '');
  }

  const isFolder = item.kind === 'folder' || Boolean(resolved.is_folder);
  const hidden = Boolean(resolved.hidden || item.hidden);
  const parentId = resolved.parent_id || item.parent_id;
  const resolvedTarget = enrichDriveTarget(target, {
    id: item.id,
    label: item.name || resolved.title || target.label,
    parentId,
    isFolder,
    hidden,
    relPath: resolved.rel_path || item.path,
  });

  const movedParent =
    Boolean(target.parentId) && parentId !== undefined && target.parentId !== parentId;
  if (item.id !== target.id || movedParent) {
    return {
      kind: 'healed',
      previousId: target.id,
      item,
      isFolder,
      hidden,
      resolvedTarget,
      message: isFolder
        ? 'Folder moved — opened updated location.'
        : 'File moved — opened updated location.',
    };
  }

  return {
    kind: 'live',
    item,
    isFolder,
    hidden,
    resolvedTarget,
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
