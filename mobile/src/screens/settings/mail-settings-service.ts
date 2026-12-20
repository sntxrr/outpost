import {
  recordQuerySeq,
  type OutpostApiClient,
  type components,
} from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import {
  hasCapability,
  MOBILE_CAPABILITIES,
  type CapabilitySource,
} from '../../auth/capabilities';
import {
  APPEARANCE_PREFERENCES_QUERY_KEY,
  type ServerPreferencePatch,
  type ServerPreferences,
} from './appearance-sync';

export type MailAccountResource = components['schemas']['MailAccountResource'];
export type MailViewResource = components['schemas']['MailViewResource'];

export type MailSwipeAction =
  | 'archive'
  | 'trash'
  | 'toggle_read'
  | 'snooze'
  | 'pin'
  | 'star'
  | 'move'
  | 'none';

export type MailMarkReadDelay = 'short_pause' | 'immediate' | 'manual';
export type MailUndoSendSeconds = 0 | 5 | 10 | 30;
export type MailInlineImageSize = 'small' | 'medium' | 'large' | 'original';

export type BuiltInMailViewSlug =
  | 'vip'
  | 'invites'
  | 'notifications'
  | 'newsletters'
  | 'purchases';

export interface MailOptionItem<T> {
  readonly value: T;
  readonly label: string;
  readonly shortLabel?: string;
}

export interface BuiltInMailViewOption {
  readonly id: BuiltInMailViewSlug;
  readonly name: string;
  readonly description: string;
}

export const MAIL_SWIPE_ACTION_OPTIONS: readonly MailOptionItem<MailSwipeAction>[] = [
  { value: 'archive', label: 'Archive' },
  { value: 'trash', label: 'Trash' },
  { value: 'toggle_read', label: 'Mark read / unread' },
  { value: 'snooze', label: 'Snooze' },
  { value: 'pin', label: 'Pin' },
  { value: 'star', label: 'Star' },
  { value: 'move', label: 'Move to folder' },
  { value: 'none', label: 'Off' },
] as const;

export const MAIL_MARK_READ_DELAY_OPTIONS: readonly MailOptionItem<MailMarkReadDelay>[] = [
  { value: 'short_pause', label: 'Short pause' },
  { value: 'immediate', label: 'Immediately' },
  { value: 'manual', label: 'Manually' },
] as const;

export const MAIL_UNDO_SEND_OPTIONS: readonly MailOptionItem<MailUndoSendSeconds>[] = [
  { value: 0, label: 'Off', shortLabel: 'Off' },
  { value: 5, label: '5 seconds', shortLabel: '5s' },
  { value: 10, label: '10 seconds', shortLabel: '10s' },
  { value: 30, label: '30 seconds', shortLabel: '30s' },
] as const;

export const MAIL_INLINE_IMAGE_SIZE_OPTIONS: readonly MailOptionItem<MailInlineImageSize>[] = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' },
  { value: 'original', label: 'Original' },
] as const;

export const BUILT_IN_MAIL_VIEWS: readonly BuiltInMailViewOption[] = [
  { id: 'vip', name: 'VIP', description: 'Messages from your VIP senders.' },
  { id: 'invites', name: 'Invites', description: 'Calendar invitations and event updates.' },
  {
    id: 'notifications',
    name: 'Notifications',
    description: 'Automated alerts, security notices, and account updates.',
  },
  {
    id: 'newsletters',
    name: 'Newsletters',
    description: 'Mailing lists, digests, and subscriptions.',
  },
  {
    id: 'purchases',
    name: 'Purchases',
    description: 'Receipts, invoices, order confirmations, and deliveries.',
  },
] as const;

export const DEFAULT_MAIL_SWIPE_LEFT: MailSwipeAction = 'archive';
export const DEFAULT_MAIL_SWIPE_RIGHT: MailSwipeAction = 'toggle_read';

export interface SyncedMailPreferences {
  readonly startupAccountId: string;
  readonly swipeLeft: MailSwipeAction;
  readonly swipeRight: MailSwipeAction;
  readonly conversationGrouping: boolean;
  readonly markReadDelay: MailMarkReadDelay;
  readonly markReadOnArchive: boolean;
  readonly markReadOnTrash: boolean;
  readonly markReadOnMove: boolean;
  readonly undoSendSeconds: MailUndoSendSeconds;
  readonly inlineImageSize: MailInlineImageSize;
  readonly sendChecksEnabled: boolean;
  readonly suggestFollowUp: boolean;
  readonly hiddenViews: readonly string[];
  readonly etag: string | null;
}

export const DEFAULT_SYNCED_MAIL_PREFERENCES: SyncedMailPreferences = {
  startupAccountId: '',
  swipeLeft: DEFAULT_MAIL_SWIPE_LEFT,
  swipeRight: DEFAULT_MAIL_SWIPE_RIGHT,
  conversationGrouping: true,
  markReadDelay: 'short_pause',
  markReadOnArchive: true,
  markReadOnTrash: true,
  markReadOnMove: false,
  undoSendSeconds: 5,
  inlineImageSize: 'large',
  sendChecksEnabled: true,
  suggestFollowUp: true,
  hiddenViews: [],
  etag: null,
};

export interface MailSwipePreferencePatch {
  readonly swipeLeft?: MailSwipeAction;
  readonly swipeRight?: MailSwipeAction;
}

export interface GeneralMailPreferencePatch {
  readonly startupAccountId?: string;
  readonly conversationGrouping?: boolean;
  readonly markReadDelay?: MailMarkReadDelay;
  readonly markReadOnArchive?: boolean;
  readonly markReadOnTrash?: boolean;
  readonly markReadOnMove?: boolean;
  readonly undoSendSeconds?: MailUndoSendSeconds;
  readonly inlineImageSize?: MailInlineImageSize;
  readonly sendChecksEnabled?: boolean;
  readonly suggestFollowUp?: boolean;
  readonly hiddenViews?: readonly string[];
}

export type FetchMailSettingsPreferencesResult =
  | {
      readonly status: 'ok';
      readonly mail: SyncedMailPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type PatchMailPreferencesResult =
  | {
      readonly status: 'ok';
      readonly mail: SyncedMailPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: SyncedMailPreferences | null;
      readonly latestPreferences: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'unsupported';
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type FetchMailAccountsResult =
  | {
      readonly status: 'ok';
      readonly items: readonly MailAccountResource[];
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type FetchBuiltInMailViewsResult =
  | {
      readonly status: 'ok';
      readonly items: readonly BuiltInMailViewOption[];
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

const VALID_SWIPE_ACTIONS = new Set<string>(MAIL_SWIPE_ACTION_OPTIONS.map((opt) => opt.value));
const VALID_MARK_READ_DELAYS = new Set<string>(
  MAIL_MARK_READ_DELAY_OPTIONS.map((opt) => opt.value),
);
const VALID_UNDO_SEND_SECONDS = new Set<number>(MAIL_UNDO_SEND_OPTIONS.map((opt) => opt.value));
const VALID_INLINE_IMAGE_SIZES = new Set<string>(
  MAIL_INLINE_IMAGE_SIZE_OPTIONS.map((opt) => opt.value),
);
const VALID_BUILT_IN_VIEW_SLUGS = new Set<string>(BUILT_IN_MAIL_VIEWS.map((view) => view.id));

const BUILT_IN_VIEW_META_MAP = new Map<string, BuiltInMailViewOption>(
  BUILT_IN_MAIL_VIEWS.map((view) => [view.id, view]),
);

export function getMailSwipeActionLabel(action: MailSwipeAction): string {
  return MAIL_SWIPE_ACTION_OPTIONS.find((opt) => opt.value === action)?.label ?? 'Off';
}

function sanitizeHiddenViews(raw: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const slug of raw) {
    if (typeof slug !== 'string') {
      continue;
    }
    const normalized = slug.trim().toLowerCase();
    if (!VALID_BUILT_IN_VIEW_SLUGS.has(normalized) || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function normalizeServerMailPreferences(
  prefs: Partial<ServerPreferences>,
  responseEtag?: string | null,
): SyncedMailPreferences {
  const swipeLeft: MailSwipeAction =
    typeof prefs.mail_swipe_left === 'string' && VALID_SWIPE_ACTIONS.has(prefs.mail_swipe_left)
      ? (prefs.mail_swipe_left as MailSwipeAction)
      : DEFAULT_MAIL_SWIPE_LEFT;
  const swipeRight: MailSwipeAction =
    typeof prefs.mail_swipe_right === 'string' && VALID_SWIPE_ACTIONS.has(prefs.mail_swipe_right)
      ? (prefs.mail_swipe_right as MailSwipeAction)
      : DEFAULT_MAIL_SWIPE_RIGHT;
  const markReadDelay: MailMarkReadDelay =
    typeof prefs.mail_mark_read_delay === 'string' &&
    VALID_MARK_READ_DELAYS.has(prefs.mail_mark_read_delay)
      ? (prefs.mail_mark_read_delay as MailMarkReadDelay)
      : DEFAULT_SYNCED_MAIL_PREFERENCES.markReadDelay;
  const undoSendSeconds: MailUndoSendSeconds =
    typeof prefs.mail_undo_send_seconds === 'number' &&
    VALID_UNDO_SEND_SECONDS.has(prefs.mail_undo_send_seconds)
      ? (prefs.mail_undo_send_seconds as MailUndoSendSeconds)
      : DEFAULT_SYNCED_MAIL_PREFERENCES.undoSendSeconds;
  const inlineImageSize: MailInlineImageSize =
    typeof prefs.mail_inline_image_size === 'string' &&
    VALID_INLINE_IMAGE_SIZES.has(prefs.mail_inline_image_size)
      ? (prefs.mail_inline_image_size as MailInlineImageSize)
      : DEFAULT_SYNCED_MAIL_PREFERENCES.inlineImageSize;
  const rawEtag = prefs.etag?.trim() || responseEtag?.trim() || null;

  return {
    startupAccountId:
      typeof prefs.mail_startup_account_id === 'string' ? prefs.mail_startup_account_id : '',
    swipeLeft,
    swipeRight,
    conversationGrouping:
      typeof prefs.mail_conversation_grouping === 'boolean'
        ? prefs.mail_conversation_grouping
        : DEFAULT_SYNCED_MAIL_PREFERENCES.conversationGrouping,
    markReadDelay,
    markReadOnArchive:
      typeof prefs.mail_mark_read_on_archive === 'boolean'
        ? prefs.mail_mark_read_on_archive
        : DEFAULT_SYNCED_MAIL_PREFERENCES.markReadOnArchive,
    markReadOnTrash:
      typeof prefs.mail_mark_read_on_trash === 'boolean'
        ? prefs.mail_mark_read_on_trash
        : DEFAULT_SYNCED_MAIL_PREFERENCES.markReadOnTrash,
    markReadOnMove:
      typeof prefs.mail_mark_read_on_move === 'boolean'
        ? prefs.mail_mark_read_on_move
        : DEFAULT_SYNCED_MAIL_PREFERENCES.markReadOnMove,
    undoSendSeconds,
    inlineImageSize,
    sendChecksEnabled:
      typeof prefs.mail_send_checks_enabled === 'boolean'
        ? prefs.mail_send_checks_enabled
        : DEFAULT_SYNCED_MAIL_PREFERENCES.sendChecksEnabled,
    suggestFollowUp:
      typeof prefs.mail_suggest_follow_up === 'boolean'
        ? prefs.mail_suggest_follow_up
        : DEFAULT_SYNCED_MAIL_PREFERENCES.suggestFollowUp,
    hiddenViews: sanitizeHiddenViews(prefs.mail_hidden_views),
    etag: rawEtag,
  };
}

/**
 * Builds a dedicated swipe-only `PreferencePatch` containing ONLY
 * `mail_swipe_left` and/or `mail_swipe_right`. Never includes Appearance,
 * `mail_density`, or any other preference field.
 */
export function buildMailSwipePreferencePatchBody(
  patch: MailSwipePreferencePatch,
): Pick<ServerPreferencePatch, 'mail_swipe_left' | 'mail_swipe_right'> {
  const body: Pick<ServerPreferencePatch, 'mail_swipe_left' | 'mail_swipe_right'> = {};
  if (patch.swipeLeft !== undefined && VALID_SWIPE_ACTIONS.has(patch.swipeLeft)) {
    body.mail_swipe_left = patch.swipeLeft;
  }
  if (patch.swipeRight !== undefined && VALID_SWIPE_ACTIONS.has(patch.swipeRight)) {
    body.mail_swipe_right = patch.swipeRight;
  }
  return body;
}

type GeneralMailServerPatchKeys =
  | 'mail_startup_account_id'
  | 'mail_conversation_grouping'
  | 'mail_mark_read_delay'
  | 'mail_mark_read_on_archive'
  | 'mail_mark_read_on_trash'
  | 'mail_mark_read_on_move'
  | 'mail_undo_send_seconds'
  | 'mail_inline_image_size'
  | 'mail_send_checks_enabled'
  | 'mail_suggest_follow_up'
  | 'mail_hidden_views';

/**
 * Builds a general synced Mail `PreferencePatch`. Explicitly omits
 * `mail_density` (local-only on mobile), `mail_swipe_left`/`mail_swipe_right`
 * (dedicated capability-gated PATCH), and Appearance fields (`theme`/`mode`/`surface`).
 */
export function buildMailPreferencePatchBody(
  patch: GeneralMailPreferencePatch,
): Pick<ServerPreferencePatch, GeneralMailServerPatchKeys> {
  const body: Pick<ServerPreferencePatch, GeneralMailServerPatchKeys> = {};
  if (patch.startupAccountId !== undefined) {
    body.mail_startup_account_id = patch.startupAccountId;
  }
  if (patch.conversationGrouping !== undefined) {
    body.mail_conversation_grouping = patch.conversationGrouping;
  }
  if (patch.markReadDelay !== undefined && VALID_MARK_READ_DELAYS.has(patch.markReadDelay)) {
    body.mail_mark_read_delay = patch.markReadDelay;
  }
  if (patch.markReadOnArchive !== undefined) {
    body.mail_mark_read_on_archive = patch.markReadOnArchive;
  }
  if (patch.markReadOnTrash !== undefined) {
    body.mail_mark_read_on_trash = patch.markReadOnTrash;
  }
  if (patch.markReadOnMove !== undefined) {
    body.mail_mark_read_on_move = patch.markReadOnMove;
  }
  if (patch.undoSendSeconds !== undefined && VALID_UNDO_SEND_SECONDS.has(patch.undoSendSeconds)) {
    body.mail_undo_send_seconds = patch.undoSendSeconds;
  }
  if (patch.inlineImageSize !== undefined && VALID_INLINE_IMAGE_SIZES.has(patch.inlineImageSize)) {
    body.mail_inline_image_size = patch.inlineImageSize;
  }
  if (patch.sendChecksEnabled !== undefined) {
    body.mail_send_checks_enabled = patch.sendChecksEnabled;
  }
  if (patch.suggestFollowUp !== undefined) {
    body.mail_suggest_follow_up = patch.suggestFollowUp;
  }
  if (patch.hiddenViews !== undefined) {
    body.mail_hidden_views = sanitizeHiddenViews(patch.hiddenViews);
  }
  return body;
}

function extractProblemMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.title === 'string' && record.title.trim()) {
      return record.title.trim();
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

/**
 * Builds the canonical HTTPS URL for the Instance's web Mail settings page
 * where full Mail Account and Mail Rule management lives. Returns `null` for
 * missing, malformed, or non-HTTPS URLs.
 */
export function buildWebMailSettingsUrl(instanceUrl: string | null | undefined): string | null {
  const trimmed = instanceUrl?.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }
  return `${parsed.origin}/settings/mail`;
}

export async function fetchMailSettingsPreferences(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
  },
): Promise<FetchMailSettingsPreferencesResult> {
  try {
    const result = await apiClient.GET('/api/v1/me/preferences', {
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load Mail preferences (${result.response.status}).`,
        ),
      };
    }

    const mail = normalizeServerMailPreferences(
      result.data,
      result.response.headers.get('ETag'),
    );

    if (options?.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    return {
      status: 'ok',
      mail,
      preferences: result.data,
      etag: mail.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(error, 'Could not reach Instance to load Mail preferences.'),
    };
  }
}

async function executePreferencesPatch(
  apiClient: OutpostApiClient,
  body: ServerPreferencePatch,
  options: {
    readonly ifMatch?: string | null;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
    readonly retryOnConflict?: boolean;
  },
): Promise<PatchMailPreferencesResult> {
  const sendPatch = async (ifMatch?: string | null) => {
    const trimmedIfMatch = ifMatch?.trim();
    return apiClient.PATCH('/api/v1/me/preferences', {
      ...(trimmedIfMatch ? { params: { header: { 'If-Match': trimmedIfMatch } } } : {}),
      body,
    });
  };

  try {
    let result = await sendPatch(options.ifMatch);

    if (result.response.status === 412) {
      const refreshed = await fetchMailSettingsPreferences(apiClient, {
        queryClient: options.queryClient,
        queryKey: options.queryKey,
      });

      if (options.retryOnConflict && refreshed.status === 'ok' && refreshed.etag) {
        result = await sendPatch(refreshed.etag);
      } else {
        return {
          status: 'conflict',
          latest: refreshed.status === 'ok' ? refreshed.mail : null,
          latestPreferences: refreshed.status === 'ok' ? refreshed.preferences : null,
          etag: refreshed.status === 'ok' ? refreshed.etag : null,
          message: 'Mail preferences changed in another session. Reloaded latest settings — try again.',
        };
      }
    }

    if (result.response.status === 412) {
      const refreshed = await fetchMailSettingsPreferences(apiClient, {
        queryClient: options.queryClient,
        queryKey: options.queryKey,
      });
      return {
        status: 'conflict',
        latest: refreshed.status === 'ok' ? refreshed.mail : null,
        latestPreferences: refreshed.status === 'ok' ? refreshed.preferences : null,
        etag: refreshed.status === 'ok' ? refreshed.etag : null,
        message: 'Mail preferences changed in another session. Reloaded latest settings — try again.',
      };
    }

    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not save Mail preferences (${result.response.status}).`,
        ),
      };
    }

    const mail = normalizeServerMailPreferences(
      result.data,
      result.response.headers.get('ETag'),
    );

    if (options.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    return {
      status: 'ok',
      mail,
      preferences: result.data,
      etag: mail.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(error, 'Could not reach Instance to save Mail preferences.'),
    };
  }
}

export interface PatchMailSwipePreferencesOptions {
  readonly patch: MailSwipePreferencePatch;
  readonly capabilities: CapabilitySource;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly queryKey?: QueryKey;
  readonly retryOnConflict?: boolean;
}

/**
 * Dedicated swipe-only `PATCH /api/v1/me/preferences` with `If-Match` / `412`
 * conflict handling and ADR-0037 `mail_swipe_preferences` capability gating.
 * Never bundles Appearance or non-swipe Mail fields.
 */
export async function patchMailSwipePreferences(
  apiClient: OutpostApiClient,
  options: PatchMailSwipePreferencesOptions,
): Promise<PatchMailPreferencesResult> {
  if (!hasCapability(options.capabilities, MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES)) {
    return {
      status: 'unsupported',
      message: 'This Outpost server does not support synced Mail swipe preferences.',
    };
  }

  const body = buildMailSwipePreferencePatchBody(options.patch);
  if (body.mail_swipe_left === undefined && body.mail_swipe_right === undefined) {
    return {
      status: 'error',
      message: 'No swipe preference fields specified to update.',
    };
  }

  return executePreferencesPatch(apiClient, body, options);
}

export interface PatchMailPreferencesOptions {
  readonly patch: GeneralMailPreferencePatch;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly queryKey?: QueryKey;
  readonly retryOnConflict?: boolean;
}

/**
 * Syncs non-swipe Mail preferences (`mail_startup_account_id`, reading/triage,
 * composing, hidden built-in views) via `PATCH /api/v1/me/preferences` with
 * `If-Match` / `412` conflict handling. Never sends `mail_density`, swipe fields,
 * or Appearance fields.
 */
export async function patchMailPreferences(
  apiClient: OutpostApiClient,
  options: PatchMailPreferencesOptions,
): Promise<PatchMailPreferencesResult> {
  const body = buildMailPreferencePatchBody(options.patch);
  if (Object.keys(body).length === 0) {
    return {
      status: 'error',
      message: 'No Mail preference fields specified to update.',
    };
  }
  return executePreferencesPatch(apiClient, body, options);
}

export async function fetchMailAccounts(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<FetchMailAccountsResult> {
  try {
    const result = await apiClient.GET('/api/v1/mail/accounts', {
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load Mail accounts (${result.response.status}).`,
        ),
      };
    }
    return {
      status: 'ok',
      items: result.data.items ?? [],
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(error, 'Could not reach Instance to load Mail accounts.'),
    };
  }
}

export async function fetchBuiltInMailViews(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<FetchBuiltInMailViewsResult> {
  try {
    const result = await apiClient.GET('/api/v1/mail/views', {
      params: { query: { include_hidden: true } },
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load Mail views (${result.response.status}).`,
        ),
      };
    }
    const items = (result.data.items ?? [])
      .filter((view) => view.kind === 'builtin' && VALID_BUILT_IN_VIEW_SLUGS.has(view.id))
      .map((view) => {
        const meta = BUILT_IN_VIEW_META_MAP.get(view.id);
        return {
          id: view.id as BuiltInMailViewSlug,
          name: view.name || meta?.name || view.id,
          description: meta?.description ?? 'Built-in Mail View.',
        };
      });

    return {
      status: 'ok',
      items: items.length > 0 ? items : BUILT_IN_MAIL_VIEWS,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(error, 'Could not reach Instance to load Mail views.'),
    };
  }
}
