import { decodeHtmlEntities, unescapeMarkdown } from './markdown-text';

export const ITEM_LINK_SCHEME = 'outpost-item://';

export const ITEM_LINK_KINDS = ['contact', 'email', 'task', 'event', 'file', 'note'] as const;

export type ItemLinkKind = (typeof ITEM_LINK_KINDS)[number];

export interface ItemLinkURIParams {
  kind: ItemLinkKind;
  targetID: string;
  fallbackKey?: string;
  recurrenceID?: string;
  date?: string;
}

export interface ParsedItemLinkURI extends ItemLinkURIParams {
  rawURI: string;
}

const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const WHITESPACE_RE = /\s/;
const SCHEME_PREFIX_RE = /^outpost-item:\/\//i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KIND_SET = new Set<string>(ITEM_LINK_KINDS);

function normalizeMessageID(raw: string): string {
  let value = raw.trim();
  if (value.startsWith('<')) value = value.slice(1);
  if (value.endsWith('>')) value = value.slice(0, -1);
  return value.trim();
}

function validateCivilDate(raw: string): string | undefined {
  const value = raw.trim();
  if (!DATE_RE.test(value)) return undefined;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime())
    || dt.getUTCFullYear() !== y
    || dt.getUTCMonth() + 1 !== m
    || dt.getUTCDate() !== d
  ) {
    return undefined;
  }
  return value;
}

export function isItemLinkKind(value: string): value is ItemLinkKind {
  return KIND_SET.has(value);
}

/**
 * Formats a canonical `outpost-item://<kind>/<id>[?query]` URI.
 * Distinct from ADR-0031's MCP `outpost://` Resource namespace.
 */
export function formatItemLinkURI({
  kind,
  targetID,
  fallbackKey,
  recurrenceID,
  date,
}: ItemLinkURIParams): string {
  const base = `${ITEM_LINK_SCHEME}${kind}/${encodeURIComponent(targetID.trim())}`;
  const queryParts: string[] = [];
  if (kind === 'email' && fallbackKey) {
    const mid = normalizeMessageID(fallbackKey);
    if (mid) queryParts.push(`mid=${encodeURIComponent(mid)}`);
  } else if (kind === 'event') {
    const uid = fallbackKey?.trim();
    if (uid) queryParts.push(`uid=${encodeURIComponent(uid)}`);
    const occ = recurrenceID?.trim();
    if (occ) queryParts.push(`occ=${encodeURIComponent(occ)}`);
    const validDate = date ? validateCivilDate(date) : undefined;
    if (validDate) queryParts.push(`date=${encodeURIComponent(validDate)}`);
  }
  return queryParts.length > 0 ? `${base}?${queryParts.join('&')}` : base;
}

/**
 * Parses and validates an `outpost-item://<kind>/<id>[?query]` URI.
 * Returns null for any other scheme (including `outpost://`, `http:`, `https:`,
 * `javascript:`), unknown kinds, malformed IDs, or control characters.
 */
export function parseItemLinkURI(
  raw: string,
  options: { unescapeMarkdown?: boolean } = {},
): ParsedItemLinkURI | null {
  if (!raw || ASCII_CONTROL_RE.test(raw)) return null;

  let candidate = raw.trim();
  if (options.unescapeMarkdown && candidate.startsWith('<') && candidate.endsWith('>')) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate || candidate.includes('<') || candidate.includes('>') || ASCII_CONTROL_RE.test(candidate)) {
    return null;
  }

  if (options.unescapeMarkdown) {
    candidate = unescapeMarkdown(candidate);
    if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
  }

  if (!SCHEME_PREFIX_RE.test(candidate)) return null;

  if (options.unescapeMarkdown && candidate.includes('&')) {
    candidate = decodeHtmlEntities(candidate);
    if (!candidate || ASCII_CONTROL_RE.test(candidate) || !SCHEME_PREFIX_RE.test(candidate)) {
      return null;
    }
  }

  const rest = candidate.slice(ITEM_LINK_SCHEME.length);
  if (!rest || rest.includes('#') || WHITESPACE_RE.test(rest)) return null;

  const queryIndex = rest.indexOf('?');
  const pathPart = queryIndex >= 0 ? rest.slice(0, queryIndex) : rest;
  const queryPart = queryIndex >= 0 ? rest.slice(queryIndex + 1) : '';

  const slashIndex = pathPart.indexOf('/');
  if (slashIndex <= 0) return null;
  const rawKind = pathPart.slice(0, slashIndex).toLowerCase();
  const rawTarget = pathPart.slice(slashIndex + 1);
  if (!isItemLinkKind(rawKind) || !rawTarget || rawTarget.includes('/')) return null;

  let targetID: string;
  try {
    targetID = decodeURIComponent(rawTarget).trim();
  } catch {
    return null;
  }
  if (!targetID || targetID.length > 128 || targetID.includes('/') || WHITESPACE_RE.test(targetID) || ASCII_CONTROL_RE.test(targetID)) {
    return null;
  }

  let fallbackKey: string | undefined;
  let recurrenceID: string | undefined;
  let date: string | undefined;

  if (queryPart) {
    const params = new URLSearchParams(queryPart);
    if (rawKind === 'email') {
      const mid = normalizeMessageID(params.get('mid') ?? '');
      if (mid && !ASCII_CONTROL_RE.test(mid) && mid.length <= 512) {
        fallbackKey = mid;
      }
    } else if (rawKind === 'event') {
      const uid = (params.get('uid') ?? '').trim();
      if (uid && !ASCII_CONTROL_RE.test(uid) && uid.length <= 512) {
        fallbackKey = uid;
      }
      const occ = (params.get('occ') ?? '').trim();
      if (occ && !ASCII_CONTROL_RE.test(occ) && occ.length <= 35) {
        recurrenceID = occ;
      }
      const parsedDate = validateCivilDate(params.get('date') ?? '');
      if (parsedDate) {
        date = parsedDate;
      }
    }
  }

  return {
    kind: rawKind,
    targetID,
    ...(fallbackKey ? { fallbackKey } : {}),
    ...(recurrenceID ? { recurrenceID } : {}),
    ...(date ? { date } : {}),
    rawURI: formatItemLinkURI({ kind: rawKind, targetID, fallbackKey, recurrenceID, date }),
  };
}

/**
 * Escapes brackets, backslashes, and line breaks so any item title renders
 * safely as a CommonMark link label inside `[Label](outpost-item://...)`.
 */
export function escapeItemLinkLabel(label: string): string {
  return label
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/([\\[\]])/g, '\\$1');
}

/** Formats a Markdown Item Link `[Escaped Label](outpost-item://...)`. */
export function formatItemLinkMarkdown(label: string, uri: string): string {
  const escaped = escapeItemLinkLabel(label) || uri;
  return `[${escaped}](${uri})`;
}
