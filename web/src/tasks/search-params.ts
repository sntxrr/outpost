export const TASKS_VIEWS = ['board', 'list', 'today', 'upcoming', 'archive', 'trash'] as const;
export type TasksView = (typeof TASKS_VIEWS)[number];

export interface TasksSearch {
  view?: TasksView;
  tags?: string[];
}

const MAX_TAG_BYTES = 256;
const MAX_TASKS_SEARCH_TAGS = 20;
const TAG_SEGMENT_RE = /^[\p{L}\p{M}\p{N}_-]+$/u;
const TAG_NON_DIGIT_RE = /[^\p{N}/]/u;
const utf8Encoder = new TextEncoder();

/**
 * Mirrors Go `notemeta.NormalizeTag` (and `quick-add-parser.ts` `normalizeTag`):
 * strips leading `#`, validates segments and max 256 UTF-8 bytes, rejects
 * all-digit tags, and returns NFC lowercase. Kept local so this module stays
 * a zero-import leaf for router and shell consumers.
 */
function normalizeSearchTag(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith('#')) value = value.slice(1);
  if (!value) return null;
  if (utf8Encoder.encode(value).length > MAX_TAG_BYTES) return null;
  const segments = value.split('/');
  for (const seg of segments) {
    if (!seg || !TAG_SEGMENT_RE.test(seg)) return null;
  }
  if (!TAG_NON_DIGIT_RE.test(value)) return null;
  return value.normalize('NFC').toLowerCase();
}

export function validateTasksSearch(search: Record<string, unknown>): TasksSearch {
  const view = TASKS_VIEWS.includes(search.view as TasksView) ? (search.view as TasksView) : undefined;
  const rawTags = Array.isArray(search.tags)
    ? search.tags
    : typeof search.tags === 'string'
      ? [search.tags]
      : [];
  const tags: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const norm = normalizeSearchTag(item);
    if (norm && !tags.includes(norm)) {
      tags.push(norm);
      if (tags.length >= MAX_TASKS_SEARCH_TAGS) break;
    }
  }
  return {
    ...(view ? { view } : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
}
