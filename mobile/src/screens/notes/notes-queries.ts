import type { OutpostApiClient, components } from '@outpost/api-client';
import {
  frontmatterRange,
  normalizeCanonicalTag,
  tokenizeInlineTags,
} from '@outpost/notes-editor-core/text';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { hasCapability, MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth/capabilities';
import { useOptionalCoreRuntime } from '@/core';
import { MOBILE_REQUEST_PRIORITY_HEADER } from '@/core/http';
import { useMeCapabilitiesQuery } from '@/settings/me-capabilities';
import {
  listOfflineNoteSummaries,
  type CacheStore,
  type NoteOfflineSummary,
} from '@/storage';

import { deriveNotePreview } from './formatting';

export type NoteFolder = components['schemas']['NoteFolder'];
export type NoteFolderList = components['schemas']['NoteFolderList'];
export type ListedNote = components['schemas']['ListedNote'];
export type NoteTrashItem = components['schemas']['TrashItem'];
export type NotesSort = 'modified' | 'name' | 'created';
export type NotesLayout = 'compact' | 'comfortable';
type ServerPreferences = components['schemas']['Preferences'];

// -----------------------------------------------------------------------------
// Scopes (what the list shows)
// -----------------------------------------------------------------------------

/** All notes in the Notes tree, pinned floated to the top. */
export const ALL_NOTES_SCOPE = 'all';
/** Live non-trashed notes sorted strictly by `modified_at DESC` (no pin boost). */
export const RECENT_NOTES_SCOPE = 'recent';
/** Only pinned notes. */
export const PINNED_NOTES_SCOPE = 'pinned';
/** The Workspace `Scratchpad` (one live document, no list). */
export const SCRATCHPAD_SCOPE = 'scratchpad';
/** Recently deleted notes and note folders (online only). */
export const RECENTLY_DELETED_SCOPE = 'deleted';

const VIRTUAL_SCOPES: ReadonlySet<string> = new Set([
  ALL_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  PINNED_NOTES_SCOPE,
  SCRATCHPAD_SCOPE,
  RECENTLY_DELETED_SCOPE,
]);

/** `true` for a scope that names a Note folder rather than a built-in view. */
export function isFolderScope(scopeId: string): boolean {
  return !VIRTUAL_SCOPES.has(scopeId);
}

/** Copy shown whenever an online-only Notes action is tried without a connection. */
export const NEEDS_CONNECTION_LABEL = 'Needs connection';

/** Per-device memory of the last list and Note (kept in `cache.db` `cache_values`). */
export const NOTES_LAST_SCOPE_KEY = 'notes.last_scope';
export const NOTES_LAST_NOTE_KEY = 'notes.last_note';

/**
 * The scope to open on launch: the remembered one, or All notes when nothing is
 * remembered or the remembered folder has left the Notes tree.
 */
export function resolveInitialNotesScope(
  saved: string | null | undefined,
  folders: readonly NoteFolder[] | null,
): string {
  const value = typeof saved === 'string' ? saved.trim() : '';
  if (!value) {
    return ALL_NOTES_SCOPE;
  }
  if (!isFolderScope(value)) {
    return value;
  }
  if (!folders) {
    // Folders not loaded yet: keep the remembered folder until they are.
    return value;
  }
  return folders.slice(1).some((folder) => folder.id === value) ? value : ALL_NOTES_SCOPE;
}

// -----------------------------------------------------------------------------
// List rows
// -----------------------------------------------------------------------------

export interface NoteListItem {
  readonly id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  /** The Workspace Notes folder this note lives under. */
  readonly noteFolderId: string | null;
  readonly pinned: boolean;
  readonly modifiedAt: string;
  readonly preview: string;
  /** Tags known on this device (from the offline text store); empty when unknown. */
  readonly tags: readonly string[];
  readonly sizeBytes: number;
}

function stripFrontmatter(markdown: string): string {
  if (!markdown.startsWith('---')) {
    return markdown;
  }
  const end = markdown.indexOf('\n---', 3);
  if (end < 0) {
    return markdown;
  }
  const after = markdown.indexOf('\n', end + 4);
  return after < 0 ? '' : markdown.slice(after + 1);
}

/** One calm preview line from a Markdown prefix: no frontmatter, headings or marks. */
export function noteListPreview(markdown: string | null | undefined): string {
  if (!markdown) {
    return '';
  }
  const preview = deriveNotePreview(stripFrontmatter(markdown));
  return preview === 'Empty note — tap to start writing.' ? '' : preview;
}

export function noteItemFromListed(
  note: ListedNote,
  knownTags?: ReadonlyMap<string, readonly string[]>,
): NoteListItem {
  return {
    id: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    relPath: note.rel_path ?? '',
    parentId: note.parent_id ?? null,
    noteFolderId: note.note_folder_id ?? null,
    pinned: note.pinned,
    modifiedAt: note.modified_at,
    preview: noteListPreview(note.preview_markdown),
    tags: knownTags?.get(note.id) ?? [],
    sizeBytes: note.size_bytes,
  };
}

export function noteItemFromOffline(summary: NoteOfflineSummary): NoteListItem {
  return {
    id: summary.noteId,
    title: summary.title,
    name: summary.name,
    path: summary.path,
    relPath: summary.relPath,
    parentId: summary.parentId,
    noteFolderId: summary.noteFolderId,
    pinned: summary.pinned,
    modifiedAt: summary.modifiedAt,
    preview: noteListPreview(summary.contentPrefix),
    tags: summary.tags,
    sizeBytes: summary.contentBytes,
  };
}

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * Pinned notes first, then the synced `notes_sort`. The offline store has no
 * creation time, so `created` falls back to most recently modified offline.
 */
export function sortNoteItems(items: readonly NoteListItem[], sort: NotesSort): NoteListItem[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) {
      return a.pinned ? -1 : 1;
    }
    if (sort === 'name') {
      return nameCollator.compare(a.title || a.name, b.title || b.name) || a.id.localeCompare(b.id);
    }
    return timeMs(b.modifiedAt) - timeMs(a.modifiedAt) || a.id.localeCompare(b.id);
  });
}

/**
 * Matches server `ListNotesInRegisteredFolders` (`internal/db/queries/notes.sql`)
 * recent ordering (`modified_at DESC, lower(title) ASC, id ASC`) without pin boost.
 */
export function compareNotesByRecent(
  a: Pick<NoteListItem, 'id' | 'title' | 'name' | 'modifiedAt'>,
  b: Pick<NoteListItem, 'id' | 'title' | 'name' | 'modifiedAt'>,
): number {
  const diff = timeMs(b.modifiedAt) - timeMs(a.modifiedAt);
  if (diff !== 0) {
    return diff;
  }
  if (a.modifiedAt !== b.modifiedAt) {
    return a.modifiedAt < b.modifiedAt ? 1 : -1;
  }
  const aName = (a.title || a.name).toLowerCase();
  const bName = (b.title || b.name).toLowerCase();
  if (aName !== bName) {
    return aName < bName ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

/**
 * Orders fetched rows for the active scope:
 * - `recent`: keeps server order verbatim when `serverRecent` is true; on older servers
 *   (`serverRecent === false`), re-sorts loaded pages strictly by `modified_at DESC` without
 *   pinned-first boost.
 * - All other views: keeps pinned notes floated above unpinned notes across pages.
 */
export function orderNotesForScope(
  rows: readonly NoteListItem[],
  scopeId: string,
  serverRecent: boolean,
): NoteListItem[] {
  if (scopeId === RECENT_NOTES_SCOPE) {
    return serverRecent ? [...rows] : [...rows].sort(compareNotesByRecent);
  }
  return [...rows.filter((n) => n.pinned), ...rows.filter((n) => !n.pinned)];
}

/** RFC 3339 time as epoch ms (offsets and fractions compare correctly); 0 when unparsable. */
function timeMs(value: string | null | undefined): number {
  const ms = value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeTagPath(tag: string): string {
  return tag.trim().replace(/^#/, '').toLowerCase();
}

/**
 * `#tag` OR filter matching the server: a note matches when it carries any selected
 * tag or a nested descendant of one (`work` matches `work/q4`). Case-insensitive.
 */
export function noteMatchesAnyTag(
  noteTags: readonly string[],
  selected: readonly string[],
): boolean {
  if (selected.length === 0) {
    return true;
  }
  const wanted = selected.map(normalizeTagPath).filter(Boolean);
  return noteTags.some((raw) => {
    const tag = normalizeTagPath(raw);
    return wanted.some((want) => tag === want || tag.startsWith(`${want}/`));
  });
}

/** Offline version of the server's list filters for one scope. */
export function filterNoteItemsForScope(
  items: readonly NoteListItem[],
  scopeId: string,
  selectedTags: readonly string[],
): NoteListItem[] {
  return items.filter((note) => {
    if (scopeId === PINNED_NOTES_SCOPE && !note.pinned) {
      return false;
    }
    if (isFolderScope(scopeId) && note.parentId !== scopeId) {
      return false;
    }
    return noteMatchesAnyTag(note.tags, selectedTags);
  });
}

export interface NoteCounts {
  readonly total: number;
  readonly pinned: number;
  /** Notes directly inside each folder ID. */
  readonly byFolder: Readonly<Record<string, number>>;
}

export function countNotesFromFolderList(list: NoteFolderList | null | undefined): NoteCounts {
  const byFolder: Record<string, number> = {};
  let total = 0;
  for (const entry of list?.note_counts ?? []) {
    byFolder[entry.folder_id] = entry.count;
    total += entry.count;
  }
  return { total, pinned: list?.pinned_count ?? 0, byFolder };
}

export function countNoteItems(items: readonly NoteListItem[]): NoteCounts {
  const byFolder: Record<string, number> = {};
  let pinned = 0;
  for (const note of items) {
    if (note.pinned) {
      pinned += 1;
    }
    if (note.parentId) {
      byFolder[note.parentId] = (byFolder[note.parentId] ?? 0) + 1;
    }
  }
  return { total: items.length, pinned, byFolder };
}

export interface NotesTagCount {
  readonly tag: string;
  readonly count: number;
}

/** Tag list with counts from offline notes, including parent paths like the server. */
export function aggregateNoteTags(items: readonly NoteListItem[]): NotesTagCount[] {
  const counts = new Map<string, number>();
  for (const note of items) {
    const paths = new Set<string>();
    for (const raw of note.tags) {
      const tag = raw.trim().replace(/^#/, '');
      if (!tag) {
        continue;
      }
      const parts = tag.split('/');
      for (let i = 1; i <= parts.length; i += 1) {
        paths.add(parts.slice(0, i).join('/'));
      }
    }
    for (const path of paths) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

// -----------------------------------------------------------------------------
// Folders
// -----------------------------------------------------------------------------

export interface NotesFolderTreeNode {
  readonly folder: NoteFolder;
  readonly depth: number;
  readonly children: readonly NotesFolderTreeNode[];
}

/**
 * Folder tree for the App Drawer: the folders inside the Workspace Notes folder
 * (`folders[0]` is the Notes folder itself), nested by path.
 */
export function buildNotesFolderTree(folders: readonly NoteFolder[]): readonly NotesFolderTreeNode[] {
  const root = folders[0];
  if (!root) {
    return [];
  }
  const inside = folders.slice(1);
  const normalize = (p: string) => p.replace(/\/+$/, '');
  const byPath = new Map(inside.map((folder) => [normalize(folder.path), folder]));
  const children = new Map<string | null, NoteFolder[]>();
  for (const folder of inside) {
    const path = normalize(folder.path);
    const parentPath = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const parent = byPath.get(parentPath);
    const key = parent ? parent.id : null;
    const list = children.get(key) ?? [];
    list.push(folder);
    children.set(key, list);
  }
  const build = (parentId: string | null, depth: number): NotesFolderTreeNode[] =>
    (children.get(parentId) ?? [])
      .slice()
      .sort((a, b) => nameCollator.compare(a.name, b.name))
      .map((folder) => ({ folder, depth, children: build(folder.id, depth + 1) }));
  return build(null, 0);
}

/**
 * Offline fallback when no folder list has been saved on this device yet: the
 * Notes folder and the folders that hold notes, rebuilt from each note's path.
 */
export function deriveNoteFoldersFromItems(items: readonly NoteListItem[]): NoteFolder[] {
  const withRoot = items.find(
    (note) => note.noteFolderId && note.relPath && note.path.endsWith(`/${note.relPath}`),
  );
  if (!withRoot?.noteFolderId) {
    return [];
  }
  const rootPath = withRoot.path.slice(0, withRoot.path.length - withRoot.relPath.length - 1);
  const root: NoteFolder = {
    id: withRoot.noteFolderId,
    name: rootPath.slice(rootPath.lastIndexOf('/') + 1) || 'Notes',
    path: rootPath,
  };
  const byId = new Map<string, NoteFolder>();
  for (const note of items) {
    if (!note.parentId || note.parentId === root.id || byId.has(note.parentId)) {
      continue;
    }
    const rel = note.relPath.slice(0, Math.max(0, note.relPath.lastIndexOf('/')));
    if (!rel) {
      continue;
    }
    byId.set(note.parentId, {
      id: note.parentId,
      name: rel.slice(rel.lastIndexOf('/') + 1),
      path: `${rootPath}/${rel}`,
    });
  }
  return [root, ...byId.values()];
}

/** The folder name shown on a row: the Notes folder's own name for top-level notes. */
export function noteFolderLabel(
  note: NoteListItem,
  foldersById: ReadonlyMap<string, NoteFolder>,
): string {
  if (note.parentId) {
    const folder = foldersById.get(note.parentId);
    if (folder) {
      return folder.name;
    }
  }
  const rel = note.relPath || note.path;
  const parent = rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

// -----------------------------------------------------------------------------
// Recently deleted
// -----------------------------------------------------------------------------

/** Notes and note folders, without attachments deleted alongside them (matches web). */
export function isNoteTrashEntry(item: NoteTrashItem): boolean {
  return item.kind === 'folder' || /\.md$/i.test(item.original_path);
}

export function trashEntryName(item: NoteTrashItem): string {
  const name = item.original_path.slice(item.original_path.lastIndexOf('/') + 1);
  return item.kind === 'file' ? name.replace(/\.md$/i, '') : name;
}

/** The folder the entry was in, as Notes shows it. */
export function trashEntryFolder(item: NoteTrashItem): string {
  const parent = item.original_path.slice(0, Math.max(0, item.original_path.lastIndexOf('/')));
  return parent.slice(parent.lastIndexOf('/') + 1);
}

// -----------------------------------------------------------------------------
// Bulk Tag (inline `#tag`s & YAML frontmatter `tags:`)
// -----------------------------------------------------------------------------

interface CodeSpanSegment {
  readonly text: string;
  readonly isCode: boolean;
}

/**
 * Splits one Markdown line into alternating literal text and CommonMark inline
 * backtick-code spans (supporting multi-backtick fences like `` ``#tag`` ``) so
 * tag extraction and removal never match `#tag` inside inline code.
 */
function splitLineOutsideInlineCode(line: string): CodeSpanSegment[] {
  const out: CodeSpanSegment[] = [];
  let cursor = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let tickCount = 1;
    while (i + tickCount < line.length && line[i + tickCount] === '`') {
      tickCount += 1;
    }
    // Find matching closing run of exact length `tickCount`.
    let j = i + tickCount;
    let closeStart = -1;
    while (j < line.length) {
      if (line[j] !== '`') {
        j += 1;
        continue;
      }
      let run = 1;
      while (j + run < line.length && line[j + run] === '`') {
        run += 1;
      }
      if (run === tickCount) {
        closeStart = j;
        break;
      }
      j += run;
    }
    if (closeStart >= 0) {
      if (i > cursor) {
        out.push({ text: line.slice(cursor, i), isCode: false });
      }
      const closeEnd = closeStart + tickCount;
      out.push({ text: line.slice(i, closeEnd), isCode: true });
      cursor = closeEnd;
      i = closeEnd;
    } else {
      i += tickCount;
    }
  }
  if (cursor < line.length) {
    out.push({ text: line.slice(cursor), isCode: false });
  }
  return out;
}

function cleanFrontmatterTagEntry(raw: string): { readonly display: string; readonly canonical: string } | null {
  const unquoted = raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/^#/, '');
  if (!unquoted) {
    return null;
  }
  const canonical = normalizeCanonicalTag(unquoted);
  if (!canonical) {
    return null;
  }
  return { display: unquoted, canonical };
}

function removeTagsFromFrontmatterYaml(
  yamlInterior: string,
  removeCanonical: ReadonlySet<string>,
): string {
  if (removeCanonical.size === 0 || !yamlInterior) {
    return yamlInterior;
  }
  const eol = yamlInterior.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingEol = /\r?\n$/.test(yamlInterior);
  const rawLines = hasTrailingEol
    ? yamlInterior.slice(0, yamlInterior.length - eol.length).split(/\r?\n/)
    : yamlInterior.split(/\r?\n/);
  const out: string[] = [];
  let inTagsBlock = false;
  let tagsBlockHeaderIndex = -1;
  let keptBlockItems = 0;

  const flushEmptyTagsBlock = () => {
    if (inTagsBlock && tagsBlockHeaderIndex >= 0 && keptBlockItems === 0) {
      out.splice(tagsBlockHeaderIndex, 1);
    }
    inTagsBlock = false;
    tagsBlockHeaderIndex = -1;
    keptBlockItems = 0;
  };

  for (const line of rawLines) {
    const keyMatch = /^(\s*tags\s*:\s*)(.*)$/i.exec(line);
    if (keyMatch) {
      flushEmptyTagsBlock();
      const prefix = keyMatch[1]!;
      const rest = keyMatch[2]!.trim();
      if (!rest) {
        inTagsBlock = true;
        tagsBlockHeaderIndex = out.length;
        keptBlockItems = 0;
        out.push(line);
        continue;
      }
      if (rest.startsWith('[') && rest.endsWith(']')) {
        const inner = rest.slice(1, -1);
        const kept = inner
          .split(',')
          .map((part) => part.trim())
          .filter((part) => {
            if (!part) return false;
            const parsed = cleanFrontmatterTagEntry(part);
            return !parsed || !removeCanonical.has(parsed.canonical);
          });
        if (kept.length > 0) {
          out.push(`${prefix}[${kept.join(', ')}]`);
        }
        continue;
      }
      const sep = rest.includes(',') ? ',' : /\s+/;
      const joiner = rest.includes(',') ? ', ' : ' ';
      const kept = rest
        .split(sep)
        .map((part) => part.trim())
        .filter((part) => {
          if (!part) return false;
          const parsed = cleanFrontmatterTagEntry(part);
          return !parsed || !removeCanonical.has(parsed.canonical);
        });
      if (kept.length > 0) {
        out.push(`${prefix}${kept.join(joiner)}`);
      }
      continue;
    }
    if (inTagsBlock) {
      const itemMatch = /^\s*-\s+(.+)$/.exec(line);
      if (itemMatch) {
        const parsed = cleanFrontmatterTagEntry(itemMatch[1]!);
        if (parsed && removeCanonical.has(parsed.canonical)) {
          continue;
        }
        keptBlockItems += 1;
        out.push(line);
        continue;
      }
      if (/^\s*$/.test(line)) {
        out.push(line);
        continue;
      }
      flushEmptyTagsBlock();
    }
    out.push(line);
  }
  flushEmptyTagsBlock();
  if (out.length === 0) {
    return '';
  }
  return out.join(eol) + (hasTrailingEol ? eol : '');
}

/** Whether `#tag` already appears as a canonical tag in frontmatter or outside code spans/fences. */
function hasCanonicalNoteTag(content: string, canonicalTarget: string): boolean {
  return extractNoteTagsFromMarkdown(content).some(
    (existing) => (normalizeCanonicalTag(existing) ?? normalizeTagPath(existing)) === canonicalTarget,
  );
}

/**
 * Adds and removes Note tags across both inline `#tag`s (using `@outpost/notes-editor-core`'s
 * canonical tokenizer, skipping fenced and inline code, URLs, and wikilink anchors) and YAML
 * frontmatter `tags:` entries. Added tags go on one trailing line; untouched frontmatter keys
 * and tags remain intact.
 */
export function applyInlineNoteTags(
  content: string,
  add: readonly string[],
  remove: readonly string[],
  existingTags: readonly string[] = [],
): string {
  let body = content;
  const removeCanonical = new Set(
    remove
      .map((tag) => normalizeCanonicalTag(tag) ?? normalizeTagPath(tag))
      .filter(Boolean),
  );
  if (removeCanonical.size > 0) {
    const fm = frontmatterRange(content);
    const fmCut = fm ? fm.bodyFrom : 0;
    const head = fm
      ? content.slice(0, fm.from) +
        removeTagsFromFrontmatterYaml(content.slice(fm.from, fm.to), removeCanonical) +
        content.slice(fm.to, fm.bodyFrom)
      : '';
    const rest = content.slice(fmCut);
    const originalLines = rest.split('\n');
    let inFence = false;
    const nextLines = originalLines.map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) {
        return line;
      }
      let lineChanged = false;
      const rebuilt = splitLineOutsideInlineCode(line)
        .map((segment) => {
          if (segment.isCode) {
            return segment.text;
          }
          const tokens = tokenizeInlineTags(segment.text);
          let out = '';
          for (const token of tokens) {
            if (token.kind === 'tag' && removeCanonical.has(token.tag)) {
              lineChanged = true;
              continue;
            }
            out += token.kind === 'tag' ? token.raw : token.text;
          }
          return out;
        })
        .join('');
      if (!lineChanged) {
        return line;
      }
      return rebuilt
        .replace(/\(\s*\)/g, '')
        .replace(/\[\s*\]/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^[ \t]+/, '')
        .replace(/[ \t]+$/, '');
    });
    // Drop lines a removal emptied entirely (e.g. a trailing tag line).
    body =
      head +
      nextLines
        .filter((line, index) => line.trim() !== '' || originalLines[index]?.trim() === '')
        .join('\n');
  }

  const known = new Set(
    existingTags
      .map((tag) => normalizeCanonicalTag(tag) ?? normalizeTagPath(tag))
      .filter((tag) => tag && !removeCanonical.has(tag)),
  );
  const toAdd: string[] = [];
  const addedCanonical = new Set<string>();
  for (const raw of add) {
    const display = raw.trim().replace(/^#/, '');
    if (!display) continue;
    const canonical = normalizeCanonicalTag(display) ?? normalizeTagPath(display);
    if (!canonical || addedCanonical.has(canonical) || known.has(canonical)) continue;
    if (hasCanonicalNoteTag(body, canonical)) continue;
    addedCanonical.add(canonical);
    toAdd.push(display);
  }
  if (toAdd.length === 0) {
    return body;
  }
  const line = toAdd.map((tag) => `#${tag}`).join(' ');
  const trimmed = body.replace(/\s+$/, '');
  return trimmed ? `${trimmed}\n\n${line}\n` : `${line}\n`;
}

/**
 * Extracts deduplicated YAML frontmatter `tags:` and canonical inline `#tag`s from
 * Markdown using `@outpost/notes-editor-core`'s `frontmatterRange` and
 * `tokenizeInlineTags` (matching server Go rules: Unicode letters, rejects numeric-only
 * `#123` and `-#tag`, skips fenced & inline code, URLs, and wikilink anchors).
 */
export function extractNoteTagsFromMarkdown(markdown: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (display: string, canonical: string) => {
    if (!display || !canonical || seen.has(canonical)) return;
    seen.add(canonical);
    out.push(display);
  };

  const fm = frontmatterRange(markdown);
  const bodyStart = fm ? fm.bodyFrom : 0;
  if (fm) {
    const fmLines = markdown.slice(fm.from, fm.to).split(/\r?\n/);
    let inTagsList = false;
    for (const line of fmLines) {
      const keyMatch = /^\s*tags\s*:\s*(.*)$/i.exec(line);
      if (keyMatch) {
        const rest = keyMatch[1]!.trim();
        if (rest.startsWith('[') && rest.endsWith(']')) {
          for (const entry of rest.slice(1, -1).split(',')) {
            const parsed = cleanFrontmatterTagEntry(entry);
            if (parsed) push(parsed.display, parsed.canonical);
          }
          inTagsList = false;
        } else if (rest.length > 0) {
          for (const entry of rest.split(/[,\s]+/)) {
            const parsed = cleanFrontmatterTagEntry(entry);
            if (parsed) push(parsed.display, parsed.canonical);
          }
          inTagsList = false;
        } else {
          inTagsList = true;
        }
        continue;
      }
      if (inTagsList) {
        const itemMatch = /^\s*-\s+(.+)$/.exec(line);
        if (itemMatch) {
          const parsed = cleanFrontmatterTagEntry(itemMatch[1]!);
          if (parsed) push(parsed.display, parsed.canonical);
        } else if (/^\S/.test(line)) {
          inTagsList = false;
        }
      }
    }
  }

  let inFence = false;
  for (const line of markdown.slice(bodyStart).split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const segment of splitLineOutsideInlineCode(line)) {
      if (segment.isCode) continue;
      for (const token of tokenizeInlineTags(segment.text)) {
        if (token.kind === 'tag') {
          push(token.raw.slice(1), token.tag);
        }
      }
    }
  }
  return out;
}

// -----------------------------------------------------------------------------
// Network
// -----------------------------------------------------------------------------

export class NotesRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'NotesRequestError';
    this.status = status;
  }
}

/** `true` when an error looks like no connection rather than a server answer. */
export function isLikelyNotesNetworkError(error: unknown): boolean {
  if (!(error instanceof Error) || error instanceof NotesRequestError) {
    return false;
  }
  const msg = error.message.toLowerCase();
  return (
    error.name === 'TypeError' ||
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('offline') ||
    msg.includes('timed out') ||
    msg.includes('connection')
  );
}

export function notesProblemMessage(error: unknown, fallback: string): string {
  const problem = error as { detail?: unknown; title?: unknown } | undefined;
  if (typeof problem?.detail === 'string' && problem.detail.trim()) {
    return problem.detail.trim();
  }
  if (typeof problem?.title === 'string' && problem.title.trim()) {
    return problem.title.trim();
  }
  return fallback;
}

export async function fetchNoteFolders(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<NoteFolderList> {
  const result = await apiClient.GET('/api/v1/notes/folders', { signal });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(
      result.response.status,
      notesProblemMessage(result.error, 'Could not load Note folders.'),
    );
  }
  return result.data;
}

/** Most folders the App Drawer loads; deeper trees stop here rather than stall the drawer. */
export const NOTE_FOLDER_TREE_LIMIT = 2000;
/**
 * Bounded BFS concurrency for nested Notes subfolders so recursive folder
 * discovery never saturates Android OkHttp's per-host dispatcher limit (5) or
 * starves active note/list fetches.
 */
export const NOTE_FOLDER_LISTING_CONCURRENCY = 2;

type FolderListingItem = { id: string; name: string; path: string; has_subfolders?: boolean };

async function fetchSubfolders(
  apiClient: OutpostApiClient,
  parentId: string,
  signal?: AbortSignal,
): Promise<FolderListingItem[]> {
  const out: FolderListingItem[] = [];
  let cursor: string | undefined;
  do {
    const result = await apiClient.GET('/api/v1/drive/items', {
      signal,
      headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'background' },
      params: { query: { parent_id: parentId, folders_only: true, ...(cursor ? { cursor } : {}) } },
    });
    if (result.response.status === 404) {
      // The folder went away between levels: skip it, keep the rest of the tree.
      return out;
    }
    if (!result.response.ok || !result.data) {
      throw new NotesRequestError(
        result.response.status,
        notesProblemMessage(result.error, 'Could not load Note folders.'),
      );
    }
    for (const item of result.data.items ?? []) {
      if (item.kind === 'folder') {
        out.push({ id: item.id, name: item.name, path: item.path, has_subfolders: item.has_subfolders });
      }
    }
    cursor = result.data.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

/**
 * The registered Note Folders (from `/api/v1/notes/folders`, with note counts)
 * followed by every folder inside them. The Notes endpoint lists only the
 * registered roots, so the folders inside come from the Drive folder listing,
 * level by level, as the web Notes tree loads them.
 */
export async function fetchNoteFolderTree(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<NoteFolderList> {
  const list = await fetchNoteFolders(apiClient, signal);
  const roots = list.items ?? [];
  const seen = new Set(roots.map((folder) => folder.id));
  const inside: NoteFolder[] = [];
  let frontier = roots.map((folder) => folder.id);
  while (frontier.length > 0 && seen.size < NOTE_FOLDER_TREE_LIMIT) {
    const next: string[] = [];
    for (let i = 0; i < frontier.length; i += NOTE_FOLDER_LISTING_CONCURRENCY) {
      const batch = frontier.slice(i, i + NOTE_FOLDER_LISTING_CONCURRENCY);
      const levels = await Promise.all(batch.map((id) => fetchSubfolders(apiClient, id, signal)));
      for (const child of levels.flat()) {
        if (seen.has(child.id) || seen.size >= NOTE_FOLDER_TREE_LIMIT) {
          continue;
        }
        seen.add(child.id);
        inside.push({ id: child.id, name: child.name, path: child.path });
        if (child.has_subfolders !== false) {
          next.push(child.id);
        }
      }
    }
    frontier = next;
  }
  return { ...list, items: [...roots, ...inside] };
}

export interface NotesListRequest {
  readonly scopeId: string;
  readonly tags: readonly string[];
  readonly sort: NotesSort;
  /** Whether the connected server advertises ADR-0037 `notes_recent_view`. */
  readonly serverRecent?: boolean;
}

export const NOTES_PAGE_LIMIT = 100;

export function buildNotesListQueryParams(
  request: NotesListRequest,
  cursor: string | undefined,
): NonNullable<components['schemas']['NoteList']> extends never
  ? never
  : {
      readonly view?: 'recent';
      readonly sort?: NotesSort;
      readonly preview: boolean;
      readonly limit: number;
      readonly parent_id?: string;
      readonly direct?: boolean;
      readonly pinned?: boolean;
      readonly tag?: string[];
      readonly cursor?: string;
    } {
  if (request.scopeId === RECENT_NOTES_SCOPE) {
    if (request.serverRecent) {
      return {
        view: 'recent',
        preview: true,
        limit: NOTES_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      };
    }
    // Graceful ADR-0037 fallback for older servers lacking `notes_recent_view`:
    // omit `view=recent` (which older servers reject with 422) and page `sort=modified`.
    return {
      sort: 'modified',
      preview: true,
      limit: NOTES_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    };
  }
  const folder = isFolderScope(request.scopeId) ? request.scopeId : undefined;
  return {
    sort: request.sort,
    preview: true,
    limit: NOTES_PAGE_LIMIT,
    ...(folder ? { parent_id: folder, direct: true } : {}),
    ...(request.scopeId === PINNED_NOTES_SCOPE ? { pinned: true } : {}),
    ...(request.tags.length > 0 ? { tag: [...request.tags] } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export async function fetchNotesPage(
  apiClient: OutpostApiClient,
  request: NotesListRequest,
  cursor: string | undefined,
  signal?: AbortSignal,
): Promise<components['schemas']['NoteList']> {
  const result = await apiClient.GET('/api/v1/notes', {
    signal,
    params: {
      query: buildNotesListQueryParams(request, cursor),
    },
  });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(
      result.response.status,
      notesProblemMessage(result.error, 'Could not load notes.'),
    );
  }
  return result.data;
}

export async function fetchNoteTags(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<NotesTagCount[]> {
  const result = await apiClient.GET('/api/v1/notes/tags', {
    signal,
    params: { query: { sort: 'count', limit: 200 } },
  });
  if (!result.response.ok || !result.data) {
    throw new NotesRequestError(
      result.response.status,
      notesProblemMessage(result.error, 'Could not load tags.'),
    );
  }
  return (result.data.items ?? []).map((tag) => ({ tag: tag.path, count: tag.count }));
}

const TRASH_PAGE_CAP = 10;

/** Recently deleted notes under the Notes folder, newest deletion first. */
export async function fetchNotesTrash(
  apiClient: OutpostApiClient,
  notesPath: string,
  signal?: AbortSignal,
): Promise<{ readonly items: NoteTrashItem[]; readonly retentionDays: number }> {
  const items: NoteTrashItem[] = [];
  let cursor: string | undefined;
  let retentionDays = 30;
  for (let page = 0; page < TRASH_PAGE_CAP; page += 1) {
    const result = await apiClient.GET('/api/v1/drive/trash', {
      signal,
      params: { query: { under: notesPath, limit: 200, ...(cursor ? { cursor } : {}) } },
    });
    if (!result.response.ok || !result.data) {
      throw new NotesRequestError(
        result.response.status,
        notesProblemMessage(result.error, 'Could not load Recently deleted.'),
      );
    }
    retentionDays = result.data.retention_days;
    items.push(...(result.data.items ?? []).filter(isNoteTrashEntry));
    if (!result.data.has_more || !result.data.next_cursor) {
      break;
    }
    cursor = result.data.next_cursor;
  }
  items.sort((a, b) => timeMs(b.expires_at) - timeMs(a.expires_at));
  return { items, retentionDays };
}

// -----------------------------------------------------------------------------
// Query keys
// -----------------------------------------------------------------------------

export const NOTES_QUERY_KEYS = {
  root: ['notes'] as const,
  folders: ['notes', 'folders'] as const,
  tags: ['notes', 'tags'] as const,
  offline: ['notes', 'offline-summaries'] as const,
  list: (request: NotesListRequest) =>
    [
      'notes',
      'list',
      request.scopeId,
      request.scopeId === RECENT_NOTES_SCOPE ? 'modified' : request.sort,
      request.scopeId === RECENT_NOTES_SCOPE ? [] : [...request.tags].sort(),
      request.scopeId === RECENT_NOTES_SCOPE ? Boolean(request.serverRecent) : false,
    ] as const,
  trash: (notesPath: string) => ['notes', 'deleted', notesPath] as const,
  /** Shared with the rest of the app (`['me','preferences']`). */
  preferences: ['me', 'preferences'] as const,
};

const FOLDERS_SNAPSHOT_KEY = 'notes.folders_snapshot';

// -----------------------------------------------------------------------------
// Library hook
// -----------------------------------------------------------------------------

export interface UseNotesLibraryOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly isOffline: boolean;
  readonly scopeId: string;
  readonly tags: readonly string[];
  /** Explicit capabilities override (tests); defaults to runtime/me-capabilities. */
  readonly capabilities?: CapabilitySource;
}

export interface NotesLibrary {
  /** `folders[0]` is the Workspace Notes folder; the rest are inside it. */
  readonly folders: readonly NoteFolder[] | null;
  readonly foldersById: ReadonlyMap<string, NoteFolder>;
  readonly notesFolder: NoteFolder | null;
  readonly unavailableReason: string | null;
  readonly counts: NoteCounts;
  readonly tags: readonly NotesTagCount[];
  readonly notes: readonly NoteListItem[];
  readonly sort: NotesSort;
  readonly layout: NotesLayout;
  /** Synced preferences (`null` until loaded, and while offline before any load). */
  readonly preferences: ServerPreferences | null;
  /** True while the first online preferences read is still in flight. */
  readonly preferencesPending: boolean;
  /** `'offline'` when rows come from the on-device text store. */
  readonly source: 'live' | 'offline';
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly hasNextPage: boolean;
  readonly fetchNextPage: () => void;
  readonly refetch: () => Promise<void>;
}

/**
 * Live Notes data with the 500 MiB offline text store behind it.
 *
 * Every query here runs with `networkMode: 'always'`: the app tells TanStack Query
 * it is offline (`onlineManager`) when the Instance is unreachable, and a query in
 * the default mode would pause instead of reading SQLite. Network reads are turned
 * off by `enabled` when offline instead.
 */
export function useNotesLibrary({
  apiClient,
  cacheStore,
  isOffline,
  scopeId,
  tags,
  capabilities: explicitCapabilities,
}: UseNotesLibraryOptions): NotesLibrary {
  const coreRuntime = useOptionalCoreRuntime();
  const live = !isOffline && apiClient !== null;

  const sessionState = coreRuntime?.authSession.state;
  const sessionCapabilities =
    sessionState?.status === 'signed_in' ? sessionState.capabilities : undefined;
  const capabilitiesQuery = useMeCapabilitiesQuery({
    apiClient,
    enabled: explicitCapabilities === undefined && live,
  });
  const effectiveCapabilities =
    explicitCapabilities !== undefined
      ? explicitCapabilities
      : (capabilitiesQuery.data?.capabilities ?? sessionCapabilities);
  const serverRecent = hasCapability(effectiveCapabilities, MOBILE_CAPABILITIES.NOTES_RECENT_VIEW);
  // Use TanStack Query v5 `isLoading` (`isPending && fetchStatus !== 'idle'`) so a
  // disabled capabilities query (e.g. standalone render without QueryClient/auth)
  // never leaves Recent stuck pending forever.
  const recentCapabilitiesPending =
    scopeId === RECENT_NOTES_SCOPE &&
    explicitCapabilities === undefined &&
    live &&
    capabilitiesQuery.data === undefined &&
    !(sessionCapabilities && sessionCapabilities.length > 0) &&
    capabilitiesQuery.isLoading;

  const preferencesQuery = useQuery<ServerPreferences | null>({
    queryKey: NOTES_QUERY_KEYS.preferences,
    networkMode: 'always',
    enabled: live,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const res = await apiClient!.GET('/api/v1/me/preferences', { signal });
      if (!res.response.ok) {
        throw new NotesRequestError(res.response.status, 'Could not load preferences.');
      }
      return res.data ?? null;
    },
  });
  const sort: NotesSort = preferencesQuery.data?.notes_sort ?? 'modified';
  const layout: NotesLayout = preferencesQuery.data?.notes_layout ?? 'comfortable';

  const foldersQuery = useQuery<NoteFolderList | null>({
    queryKey: [...NOTES_QUERY_KEYS.folders, live ? 'live' : 'offline'],
    networkMode: 'always',
    enabled: live || cacheStore !== null,
    queryFn: async ({ signal }) => {
      const readSnapshot = async () =>
        cacheStore ? await cacheStore.getValue<NoteFolderList>(FOLDERS_SNAPSHOT_KEY) : null;
      if (!live) {
        return readSnapshot();
      }
      try {
        const list = await fetchNoteFolderTree(apiClient!, signal);
        await cacheStore?.setValue(FOLDERS_SNAPSHOT_KEY, list).catch(() => undefined);
        return list;
      } catch (error) {
        if (isLikelyNotesNetworkError(error)) {
          return readSnapshot();
        }
        throw error;
      }
    },
  });

  const offlineQuery = useQuery<NoteListItem[]>({
    queryKey: NOTES_QUERY_KEYS.offline,
    networkMode: 'always',
    enabled: cacheStore !== null,
    queryFn: async () =>
      cacheStore ? (await listOfflineNoteSummaries(cacheStore)).map(noteItemFromOffline) : [],
  });

  const request = useMemo<NotesListRequest>(
    () => ({
      scopeId,
      tags: scopeId === RECENT_NOTES_SCOPE ? [] : tags,
      sort: scopeId === RECENT_NOTES_SCOPE ? 'modified' : sort,
      serverRecent: scopeId === RECENT_NOTES_SCOPE ? serverRecent : false,
    }),
    [scopeId, serverRecent, sort, tags],
  );
  const listEnabled =
    live &&
    scopeId !== SCRATCHPAD_SCOPE &&
    scopeId !== RECENTLY_DELETED_SCOPE &&
    !recentCapabilitiesPending;
  const liveListQuery = useInfiniteQuery({
    queryKey: NOTES_QUERY_KEYS.list(request),
    networkMode: 'always',
    enabled: listEnabled,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: components['schemas']['NoteList']) =>
      page.has_more && page.next_cursor ? page.next_cursor : undefined,
    queryFn: ({ pageParam, signal }) => fetchNotesPage(apiClient!, request, pageParam, signal),
  });

  const tagsQuery = useQuery<NotesTagCount[]>({
    queryKey: NOTES_QUERY_KEYS.tags,
    networkMode: 'always',
    enabled: live,
    queryFn: ({ signal }) => fetchNoteTags(apiClient!, signal),
  });

  const offlineItems = offlineQuery.data;
  const liveFailedOffline =
    liveListQuery.isError && isLikelyNotesNetworkError(liveListQuery.error);
  const useOfflineRows = !live || liveFailedOffline;
  const source: 'live' | 'offline' = live && !liveFailedOffline ? 'live' : 'offline';

  const notes = useMemo<NoteListItem[]>(() => {
    if (scopeId === SCRATCHPAD_SCOPE || scopeId === RECENTLY_DELETED_SCOPE) {
      return [];
    }
    if (useOfflineRows) {
      const filtered = filterNoteItemsForScope(
        offlineItems ?? [],
        scopeId,
        scopeId === RECENT_NOTES_SCOPE ? [] : tags,
      );
      if (scopeId === RECENT_NOTES_SCOPE) {
        return [...filtered].sort(compareNotesByRecent);
      }
      return sortNoteItems(filtered, sort);
    }
    const tagsById = new Map((offlineItems ?? []).map((item) => [item.id, item.tags] as const));
    // A note that moved across a page boundary between fetches shows once.
    const seen = new Set<string>();
    const rows = (liveListQuery.data?.pages ?? [])
      .flatMap((page) => page.items ?? [])
      .filter((note) => !seen.has(note.id) && Boolean(seen.add(note.id)))
      .map((note) => noteItemFromListed(note, tagsById));
    return orderNotesForScope(rows, scopeId, serverRecent);
  }, [liveListQuery.data, offlineItems, scopeId, serverRecent, sort, tags, useOfflineRows]);

  const savedFolders = foldersQuery.data?.items ?? null;
  const foldersSnapshotLoading = foldersQuery.isLoading;
  const folders = useMemo<readonly NoteFolder[] | null>(() => {
    if (savedFolders) {
      return savedFolders;
    }
    // Rebuild from note paths only once the saved snapshot has been read and
    // came back empty; deriving earlier would drop empty folders for a moment.
    if (!live && !foldersSnapshotLoading && offlineItems && offlineItems.length > 0) {
      return deriveNoteFoldersFromItems(offlineItems);
    }
    return null;
  }, [foldersSnapshotLoading, live, offlineItems, savedFolders]);
  const foldersById = useMemo(
    () => new Map((folders ?? []).map((folder) => [folder.id, folder] as const)),
    [folders],
  );

  const counts = useMemo<NoteCounts>(() => {
    if (live && foldersQuery.data && !liveFailedOffline) {
      return countNotesFromFolderList(foldersQuery.data);
    }
    return countNoteItems(offlineItems ?? []);
  }, [foldersQuery.data, live, liveFailedOffline, offlineItems]);

  const tagCounts = useMemo<readonly NotesTagCount[]>(() => {
    if (live && tagsQuery.data) {
      return tagsQuery.data;
    }
    return aggregateNoteTags(offlineItems ?? []);
  }, [live, offlineItems, tagsQuery.data]);

  const listError =
    liveListQuery.isError && !liveFailedOffline
      ? liveListQuery.error instanceof Error
        ? liveListQuery.error.message
        : 'Could not load notes.'
      : null;

  const { fetchNextPage, hasNextPage, isFetchingNextPage, refetch: refetchList } = liveListQuery;
  const refetchFolders = foldersQuery.refetch;
  const refetchOffline = offlineQuery.refetch;
  const refetchTags = tagsQuery.refetch;

  const handleFetchNextPage = useCallback(() => {
    if (!useOfflineRows && hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage, useOfflineRows]);

  const handleRefetch = useCallback(async () => {
    await Promise.all([
      refetchOffline(),
      live ? refetchFolders() : Promise.resolve(),
      listEnabled ? refetchList() : Promise.resolve(),
      live ? refetchTags() : Promise.resolve(),
    ]);
  }, [listEnabled, live, refetchFolders, refetchList, refetchOffline, refetchTags]);

  return {
    folders,
    foldersById,
    notesFolder: folders?.[0] ?? null,
    unavailableReason: foldersQuery.data?.unavailable?.trim() || null,
    counts,
    tags: tagCounts,
    notes,
    sort,
    layout,
    preferences: preferencesQuery.data ?? null,
    preferencesPending: live && preferencesQuery.isPending,
    source,
    isLoading: useOfflineRows
      ? offlineQuery.isPending && cacheStore !== null
      : recentCapabilitiesPending || liveListQuery.isPending,
    error: listError,
    hasNextPage: !useOfflineRows && Boolean(hasNextPage),
    fetchNextPage: handleFetchNextPage,
    refetch: handleRefetch,
  };
}

export interface UseNotesTrashOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  readonly notesPath: string | null;
  readonly enabled: boolean;
}

export function useNotesTrash({ apiClient, isOffline, notesPath, enabled }: UseNotesTrashOptions) {
  return useQuery({
    queryKey: NOTES_QUERY_KEYS.trash(notesPath ?? ''),
    networkMode: 'always',
    enabled: enabled && !isOffline && apiClient !== null && Boolean(notesPath),
    queryFn: ({ signal }) => fetchNotesTrash(apiClient!, notesPath!, signal),
  });
}
