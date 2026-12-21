import type { components, OutpostApiClient } from '@outpost/api-client';
import { frontmatterRange } from '@outpost/notes-editor-core/text';
import { useQuery } from '@tanstack/react-query';

import { NOTES_QUERY_KEYS, NotesRequestError, notesProblemMessage } from './notes-queries';

export type RelatedNoteLinks = components['schemas']['RelatedNoteLinks'];
export type RelatedNoteLink = components['schemas']['RelatedNoteLink'];
type DriveListing = components['schemas']['Listing'];

export interface NoteOutlineHeading {
  readonly text: string;
  readonly level: number;
  /** 0-based line in the whole document (frontmatter included). */
  readonly line: number;
  /** Character offset of the heading line in the whole document. */
  readonly from: number;
}

const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Headings for the Info **Outline**, in document order. YAML frontmatter and fenced
 * code are skipped, and inline Markdown marks are dropped from the text.
 */
export function extractNoteOutline(markdown: string): NoteOutlineHeading[] {
  const fm = frontmatterRange(markdown);
  const bodyStart = fm ? fm.bodyFrom : 0;
  const skippedLines = markdown.slice(0, bodyStart).split('\n').length - 1;
  const rawLines = markdown.slice(bodyStart).split('\n');
  const headings: NoteOutlineHeading[] = [];
  let fence: string | null = null;
  let offset = bodyStart;
  rawLines.forEach((rawLine, index) => {
    const from = offset;
    offset += rawLine.length + 1;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) {
        fence = marker[0]!.repeat(3);
      } else if (marker.startsWith(fence)) {
        fence = null;
      }
      return;
    }
    if (fence !== null) return;
    const match = ATX_HEADING_RE.exec(line);
    if (!match) return;
    const text = (match[2] ?? '')
      .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
      .replace(/\[\[([^\]]+)\]\]/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/(\*\*|__|~~|==|`)(.+?)\1/g, '$2')
      .trim();
    if (text) headings.push({ text, level: match[1]!.length, line: skippedLines + index, from });
  });
  return headings;
}

/** Display label for one Info **Links** row. */
export function relatedLinkLabel(link: RelatedNoteLink, incoming: boolean): string {
  if (incoming) return link.note.name.replace(/\.md$/i, '');
  return (!link.embed && link.label) || link.destination || link.target?.name.replace(/\.md$/i, '') || 'Link';
}

export async function fetchRelatedNoteLinks(
  apiClient: OutpostApiClient,
  noteId: string,
  signal?: AbortSignal,
): Promise<RelatedNoteLinks> {
  const result = await apiClient.GET('/api/v1/notes/{id}/related', { signal, params: { path: { id: noteId } } });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(result.response.status, notesProblemMessage(result.error, 'Could not load links.'));
  }
  return result.data;
}

export function useRelatedNoteLinks(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly noteId: string | null;
  readonly isOffline: boolean;
  readonly enabled: boolean;
}) {
  const { apiClient, noteId, isOffline, enabled } = options;
  return useQuery({
    queryKey: [...NOTES_QUERY_KEYS.root, 'related', noteId],
    // Network-only, but never paused by `onlineManager`: `enabled` gates it instead.
    networkMode: 'always',
    enabled: enabled && !isOffline && apiClient !== null && noteId !== null && !noteId.startsWith('local_note_'),
    queryFn: ({ signal }) => fetchRelatedNoteLinks(apiClient!, noteId!, signal),
  });
}

export interface NoteTemplateFile {
  readonly id: string;
  readonly name: string;
}

/** Markdown files in the configured templates folder (`notes_templates_folder_id`). */
export async function fetchNoteTemplates(
  apiClient: OutpostApiClient,
  folderId: string,
  signal?: AbortSignal,
): Promise<NoteTemplateFile[]> {
  const files: NoteTemplateFile[] = [];
  let cursor: string | undefined;
  // A templates folder is small; stop after a few pages either way.
  for (let page = 0; page < 5; page += 1) {
    const result = await apiClient.GET('/api/v1/drive/items', {
      signal,
      params: { query: { parent_id: folderId, sort: 'name', limit: 200, ...(cursor ? { cursor } : {}) } },
    });
    if (!result.response.ok || !result.data) {
      throw new NotesRequestError(
        result.response.status,
        notesProblemMessage(result.error, 'Could not load templates.'),
      );
    }
    const listing: DriveListing = result.data;
    for (const item of listing.items ?? []) {
      if (item.kind === 'file' && /\.md$/i.test(item.name)) files.push({ id: item.id, name: item.name });
    }
    if (!listing.has_more || !listing.next_cursor) break;
    cursor = listing.next_cursor;
  }
  return files;
}

export function useNoteTemplates(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly folderId: string | null;
  readonly enabled: boolean;
}) {
  const { apiClient, folderId, enabled } = options;
  return useQuery({
    queryKey: [...NOTES_QUERY_KEYS.root, 'templates', folderId],
    networkMode: 'always',
    enabled: enabled && apiClient !== null && folderId !== null,
    queryFn: ({ signal }) => fetchNoteTemplates(apiClient!, folderId!, signal),
  });
}
