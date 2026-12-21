import type { OutpostApiClient, components } from '@outpost/api-client';
import type {
  AttachmentImageSuggestion,
  AttachmentResolveRequest,
  ItemLinkCandidate,
  ItemLinkCandidateGroup,
  ItemLinkKind,
  WikilinkResolution,
  WikilinkSuggestion,
} from '@outpost/notes-editor-core';
import { noteWikilinkStem } from '@outpost/notes-editor-core';

import type { AutomaticFileCache } from '../storage/automatic-file-cache';
import { MAX_INLINE_IMAGE_BYTES, hydrateAttachmentImageDataUrl } from './attachment-hydration';
import type { MarkdownEditorHost, MobileResolvedAttachment } from './host-bridge';

type WorkspaceSearchResults = components['schemas']['WorkspaceSearchResults'];
type NoteAttachment = components['schemas']['NoteAttachment'];
export type NotesAttachmentSyntax = components['schemas']['Preferences']['notes_attachment_syntax'];
export type AttachmentSyntax = NotesAttachmentSyntax | 'relative';

const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;
const WIKI_IMAGE_TARGET_RE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** Whether a Drive filename should be embedded as a Markdown image (`![]` / `![[]]`). */
export function isMarkdownInlineImageName(name: string): boolean {
  return WIKI_IMAGE_TARGET_RE.test(name);
}

/**
 * Maps `GET /api/v1/search` results into `@` Item Link groups. Mirrors web's
 * `mapSearchResultsToLinkCandidates` so both apps offer the same items in the
 * same order (Notes, Files, Events, Emails, Contacts, Tasks).
 */
export function mapWorkspaceSearchToItemLinkGroups(
  results: WorkspaceSearchResults | null | undefined,
): ItemLinkCandidateGroup[] {
  if (!results) return [];
  const groups: ItemLinkCandidateGroup[] = [];
  const push = (kind: ItemLinkKind, items: ItemLinkCandidate[]) => {
    if (items.length > 0) groups.push({ kind, items });
  };

  push(
    'note',
    (results.notes ?? []).map((hit) => ({
      kind: 'note' as const,
      targetID: hit.id,
      title: hit.title || 'Untitled note',
      ...(hit.path ? { subtitle: hit.path } : {}),
    })),
  );
  push(
    'file',
    (results.drive ?? [])
      .filter((hit) => hit.kind === 'file' && !hit.in_trash)
      .map((hit) => ({
        kind: 'file' as const,
        targetID: hit.id,
        title: hit.name,
        ...(hit.path ? { subtitle: hit.path } : {}),
      })),
  );
  push(
    'event',
    (results.calendar ?? []).map((hit) => {
      const day = hit.start ? hit.start.slice(0, 10) : '';
      const subtitle = [hit.calendar, day].filter(Boolean).join(' · ');
      return {
        kind: 'event' as const,
        targetID: hit.id,
        title: hit.summary_highlight?.text || 'Untitled event',
        ...(subtitle ? { subtitle } : {}),
        ...(hit.recurrence_id ? { recurrenceID: hit.recurrence_id } : {}),
        ...(day ? { date: day } : {}),
      };
    }),
  );
  push(
    'email',
    (results.mail ?? [])
      .filter((hit) => !hit.is_draft && !hit.id.startsWith('drf_'))
      .map((hit) => {
        const subtitle = [hit.from?.name || hit.from?.address, hit.folder_name].filter(Boolean).join(' · ');
        return {
          kind: 'email' as const,
          targetID: hit.id,
          title: hit.subject || hit.subject_highlight?.text || '(No subject)',
          ...(subtitle ? { subtitle } : {}),
        };
      }),
  );
  push(
    'contact',
    (results.contacts ?? []).map((hit) => {
      const subtitle = [hit.emails?.[0], hit.organization].filter(Boolean).join(' · ');
      return {
        kind: 'contact' as const,
        targetID: hit.id,
        title: hit.name_highlight?.text || hit.emails?.[0] || 'Unnamed contact',
        ...(subtitle ? { subtitle } : {}),
      };
    }),
  );
  push(
    'task',
    (results.tasks ?? [])
      .filter((hit) => !hit.deleted_at)
      .map((hit) => {
        const subtitle = [hit.ref, hit.column_name].filter(Boolean).join(' · ');
        return {
          kind: 'task' as const,
          targetID: hit.id,
          title: hit.title,
          taskRef: hit.ref,
          ...(subtitle ? { subtitle } : {}),
        };
      }),
  );
  return groups;
}

function relativeAttachmentPath(notePath: string, target: string): string {
  const from = notePath.split('/').slice(0, -1);
  const to = target.split('/');
  let common = 0;
  while (common < from.length && from[common] === to[common]) common++;
  const encode = (segment: string) =>
    encodeURIComponent(segment).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const destination = [...from.slice(common).map(() => '..'), ...to.slice(common).map(encode)].join('/');
  return common === from.length && to[common]?.includes(':') ? `./${destination}` : destination;
}

/**
 * Markdown for an attachment, matching web's `attachmentSource`: `![[name]]`
 * for wiki-style images, otherwise a relative Markdown link from the Note.
 */
export function attachmentMarkdownSource(
  notePath: string,
  item: Pick<NoteAttachment, 'path' | 'name' | 'wiki_target'>,
  image: boolean,
  syntax: AttachmentSyntax,
): string {
  if (image && syntax === 'wiki' && item.wiki_target && WIKI_IMAGE_TARGET_RE.test(item.wiki_target)) {
    return `![[${item.wiki_target}]]`;
  }
  const label = image ? '' : item.name.replace(/[[\]\\]/g, '\\$&');
  return `${image ? '!' : ''}[${label}](${relativeAttachmentPath(notePath, item.path)})`;
}

export interface MobileMarkdownEditorHostOptions {
  readonly apiClient: OutpostApiClient | null | undefined;
  /** The Note being edited. Standalone surfaces leave it out and resolve against any Note. */
  readonly noteId?: string | null;
  readonly notePath?: string | null;
  readonly attachmentSyntax?: AttachmentSyntax;
  readonly automaticFileCache?: AutomaticFileCache | null;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: (() => Promise<string | null>) | null;
  readonly timezone?: string;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Default native services for the mobile Markdown editor: Workspace search
 * for `@`, Note search and resolution for `[[`, Drive image search for `![[`,
 * and attachment images loaded through the `2 GiB` LRU cache. The access
 * token is used only here, on the native side.
 */
export function createMobileMarkdownEditorHost(options: MobileMarkdownEditorHostOptions): MarkdownEditorHost {
  const { apiClient } = options;
  if (!apiClient) return {};

  let anchorNoteId: string | null = options.noteId ?? null;
  const anchorFor = async (signal: AbortSignal, refresh = false): Promise<string | null> => {
    if (options.noteId) return options.noteId;
    if (anchorNoteId && !refresh) return anchorNoteId;
    const res = await apiClient.GET('/api/v1/notes', { params: { query: { limit: 1 } }, signal });
    anchorNoteId = res.data?.items?.[0]?.id ?? null;
    return anchorNoteId;
  };

  const withAnchor = async <T>(
    signal: AbortSignal,
    run: (noteId: string) => Promise<{ data?: T; response: Response }>,
  ): Promise<T | null> => {
    const id = await anchorFor(signal);
    if (!id) return null;
    let res = await run(id);
    if (res.response.status === 404 && !options.noteId) {
      const retryId = await anchorFor(signal, true);
      if (!retryId) return null;
      res = await run(retryId);
    }
    return res.data ?? null;
  };

  const searchNotes = async (query: string, signal: AbortSignal): Promise<readonly WikilinkSuggestion[]> => {
    const data = await withAnchor(signal, (id) =>
      apiClient.GET('/api/v1/notes/{id}/wikilink-suggestions', {
        params: { path: { id }, query: { q: query } },
        signal,
      }),
    );
    return data?.items ?? [];
  };

  const resolveNote = async (target: string, signal: AbortSignal): Promise<WikilinkResolution> => {
    const data = await withAnchor(signal, (id) =>
      apiClient.GET('/api/v1/notes/{id}/wikilink', { params: { path: { id }, query: { target } }, signal }),
    );
    return data ?? { status: 'missing', creatable: false };
  };

  const imageDataUrl = async (attachment: NoteAttachment, signal: AbortSignal): Promise<string | null> => {
    if (!IMAGE_NAME_RE.test(attachment.name)) return null;
    // Too big to show inline: skip the download instead of fetching and rejecting it.
    if (attachment.size_bytes > MAX_INLINE_IMAGE_BYTES) return null;
    if (!options.automaticFileCache || !options.instanceUrl || !options.getAccessToken) return null;
    return hydrateAttachmentImageDataUrl({
      attachmentId: attachment.id,
      versionKey: [attachment.id, attachment.modified_at ?? '', attachment.size_bytes].join(':'),
      instanceUrl: options.instanceUrl,
      getAccessToken: options.getAccessToken,
      cache: options.automaticFileCache,
      signal,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  };

  const resolveItemLink: NonNullable<MarkdownEditorHost['resolveItemLink']> = async (params, signal) => {
    const res = await apiClient.POST('/api/v1/notes/resolve-item-link', {
      body: {
        kind: params.kind,
        target_id: params.targetID,
        ...(params.fallbackKey ? { fallback_key: params.fallbackKey } : {}),
        ...(params.recurrenceID ? { recurrence_id: params.recurrenceID } : {}),
        ...(params.date ? { date: params.date } : {}),
      },
      signal,
    });
    return res.data ?? null;
  };

  const host: MarkdownEditorHost = {
    searchNotes,
    resolveNote,
    searchItems: async ({ q, kinds, limit }, signal) => {
      const trimmed = q.trim();
      if (!trimmed) return [];
      const res = await apiClient.GET('/api/v1/search', {
        params: {
          query: {
            q: trimmed,
            ...(kinds.length > 0 ? { kinds: kinds.join(',') } : {}),
            limit,
            ...(options.timezone ? { timezone: options.timezone } : {}),
          },
        },
        signal,
      });
      return mapWorkspaceSearchToItemLinkGroups(res.data);
    },
    resolveItemLink,
    resolveCanonicalURI: async (params, signal) => {
      const resolved = await resolveItemLink(params, signal);
      return resolved ? { canonical_uri: resolved.canonical_uri } : null;
    },
    searchTasks: async (query, signal) => {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const res = await apiClient.GET('/api/v1/search', {
        params: { query: { q: trimmed, kinds: 'task', limit: 10 } },
        signal,
      });
      return (res.data?.tasks ?? [])
        .filter((hit) => !hit.deleted_at && hit.ref)
        .map((hit) => ({ id: hit.id, ref: hit.ref, title: hit.title }));
    },
    resolveNoteWikilinkTarget: async (candidate, signal) => {
      const path = candidate.subtitle?.trim() ?? '';
      const stem = noteWikilinkStem(path || candidate.title);
      if (!stem) return null;
      try {
        const bare = await resolveNote(stem, signal);
        if (bare.status === 'resolved' && bare.target?.id === candidate.targetID) return stem;
      } catch {
        // Fall through to the suggestion and full-path fallbacks.
      }
      if (path) {
        try {
          const exact = (await searchNotes(stem, signal)).find(
            (item) => item.path === path && !item.target.includes('|'),
          );
          if (exact?.target) return exact.target;
        } catch {
          // Fall through to the full-path fallback.
        }
        if (/\.(md|markdown)$/i.test(path)) {
          return `/${path.replace(/\.(md|markdown)$/i, '').replace(/^\/+/, '')}`;
        }
      }
      return null;
    },
    searchImages: async (query, signal): Promise<readonly AttachmentImageSuggestion[]> => {
      const res = await apiClient.GET('/api/v1/drive/search', {
        params: { query: { type: 'image', ...(query.trim() ? { q: query.trim() } : {}), limit: 20 } },
        signal,
      });
      return (res.data?.items ?? []).map((item) => ({ id: item.id, name: item.name, path: item.path }));
    },
  };

  if (!options.noteId) return host;
  const noteId = options.noteId;
  return {
    ...host,
    resolveAttachment: async (
      request: AttachmentResolveRequest,
      signal: AbortSignal,
    ): Promise<MobileResolvedAttachment | null> => {
      const res = await apiClient.GET('/api/v1/notes/{id}/attachment', {
        params: { path: { id: noteId }, query: { target: request.target, syntax: request.syntax } },
        signal,
      });
      const attachment = res.data;
      if (!attachment) return null;
      return {
        id: attachment.id,
        name: attachment.name,
        ...(attachment.modified_at ? { modified_at: attachment.modified_at } : {}),
        size_bytes: attachment.size_bytes,
        image_data_url: await imageDataUrl(attachment, signal),
      };
    },
    attachmentSourceForItem: async (itemId, signal) => {
      const res = await apiClient.GET('/api/v1/notes/{id}/attachment', {
        params: { path: { id: noteId }, query: { item_id: itemId } },
        signal,
      });
      if (!res.data) return null;
      const image = isMarkdownInlineImageName(res.data.name);
      return attachmentMarkdownSource(options.notePath ?? '', res.data, image, options.attachmentSyntax ?? 'wiki');
    },
  };
}
