/**
 * Quick-add inline token & natural date parser for Tasks (Stories 20–21, ADR-0028, ADR-0029).
 *
 * Shared zero-dependency parser consumed by both web and mobile.
 *
 * Recognizes `#tag` (including nested `#work/q2`) and natural date/time tokens
 * (`today`, `tomorrow`, `fri`, `next mon`, `tomorrow 5pm`, `dec 15`, `2026-12-20`,
 * `in 3 days`, etc.), stripping recognized tokens from the saved title while
 * rejecting token-only input such as `#home` or `tomorrow`.
 *
 * Extension hooks (`parseContact`, `parseLink`, `knownContacts`) are built in so
 * `@contact` and `[[link]]` chips (#596) plug straight in without rewriting
 * quick-add parsing.
 */

export interface QuickAddParsedChip {
  kind: 'tag' | 'due' | 'contact' | 'link';
  raw: string;
  start: number;
  end: number;
  label: string;
  tag?: string;
  dueDate?: string;
  dueTime?: string;
  contactQuery?: string;
  contactId?: string;
  linkTarget?: string;
  linkKind?: 'email' | 'event' | 'note' | 'file' | 'contact' | 'task';
  targetId?: string;
}

export interface QuickAddKnownContact {
  id: string;
  label: string;
}

export interface QuickAddParserExtension {
  parseContact?: (rawToken: string) => { label: string; contactQuery: string; contactId?: string } | null;
  parseLink?: (rawInner: string) => {
    label: string;
    linkTarget: string;
    linkKind?: 'email' | 'event' | 'note' | 'file' | 'contact' | 'task';
    targetId?: string;
  } | null;
  /** Resolved existing Contacts (supports multi-word names such as `@Dana Whitfield`). */
  knownContacts?: readonly QuickAddKnownContact[];
}

export interface QuickAddParseOptions {
  /** Local "today" in YYYY-MM-DD (from calendar_timezone or device/browser timezone). */
  today: string;
  /** Optional extension hooks for @contact and [[link]] chips (#596). */
  extensions?: QuickAddParserExtension;
}

export interface QuickAddParseResult {
  /** Clean title after stripping recognized tokens and collapsing whitespace. */
  title: string;
  /** Normalized lowercase explicit tags without leading '#', deduplicated in order of appearance. */
  tags: string[];
  /** Parsed due date (YYYY-MM-DD), if recognized. */
  dueDate?: string;
  /** Parsed floating local due time (HH:MM, 24h), if recognized. */
  dueTime?: string;
  /** Extension outputs for #596. */
  contacts: string[];
  links: string[];
  /** Recognized inline chips with their source ranges for live preview and removal. */
  chips: QuickAddParsedChip[];
  /** True when the input contains tokens (e.g. `#home` or `tomorrow`) but no title text remains. */
  tokenOnly: boolean;
}

export interface ActiveHashTrigger {
  /** Index of the leading `#` character. */
  start: number;
  /** End index of the active `#token` (at or after caret). */
  end: number;
  /** Text typed after `#` up to the caret. */
  prefix: string;
}

export interface ActiveMentionTrigger {
  /** Index of the leading `@` character. */
  start: number;
  /** End index of the active `@token` (at or after caret). */
  end: number;
  /** Text typed after `@` up to the caret. */
  prefix: string;
}

export interface ActiveWikiLinkTrigger {
  /** Index of the leading `[[` sequence. */
  start: number;
  /** End index of the active `[[...` token (includes closing `]]` if immediately present). */
  end: number;
  /** Text typed after `[[` up to the caret. */
  prefix: string;
}

const MAX_TAG_BYTES = 256;
const TAG_SEGMENT_RE = /^[\p{L}\p{M}\p{N}_-]+$/u;
const TAG_NON_DIGIT_RE = /[^\p{N}/]/u;
const TAG_CHAR_RE = /[\p{L}\p{M}\p{N}_/-]/u;
const MENTION_CHAR_RE = /[\p{L}\p{M}\p{N}._+-]/u;

const WEEKDAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

// Pure ECMAScript UTF-8 byte length (avoids host globals like TextEncoder so
// web, Node, and React Native / Hermes share identical behavior).
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * Mirrors Go `notemeta.NormalizeTag`: strips leading `#`, validates segments
 * and max 256 UTF-8 bytes, rejects all-digit tags, and returns NFC lowercase.
 */
export function normalizeTag(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith('#')) value = value.slice(1);
  if (!value) return null;
  if (utf8ByteLength(value) > MAX_TAG_BYTES) return null;
  const segments = value.split('/');
  for (const seg of segments) {
    if (!seg || !TAG_SEGMENT_RE.test(seg)) return null;
  }
  if (!TAG_NON_DIGIT_RE.test(value)) return null;
  // JS `.toLowerCase()` differs from Go `cases.Fold` on rare Unicode cases (e.g. `ß` → `ss`);
  // server-normalized tag paths are authoritative once saved.
  return value.normalize('NFC').toLowerCase();
}

function parseISODateParts(iso: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) {
    return null;
  }
  return { y, m: mo, d };
}

function formatISODate(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function addDays(iso: string, days: number): string {
  const parts = parseISODateParts(iso);
  if (!parts) return iso;
  const dt = new Date(Date.UTC(parts.y, parts.m - 1, parts.d + days));
  return formatISODate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function weekdayOf(iso: string): number {
  const parts = parseISODateParts(iso);
  if (!parts) return 0;
  return new Date(Date.UTC(parts.y, parts.m - 1, parts.d)).getUTCDay();
}

function resolveMonthDay(today: string, month: number, day: number, explicitYear?: number): string | null {
  const todayParts = parseISODateParts(today);
  if (!todayParts) return null;
  if (explicitYear !== undefined) {
    const check = parseISODateParts(formatISODate(explicitYear, month, day));
    return check ? formatISODate(check.y, check.m, check.d) : null;
  }
  // Try current year first; if already passed, roll to next year.
  // Handle Feb 29 rolling to next leap year if needed.
  for (let offset = 0; offset <= 4; offset++) {
    const year = todayParts.y + offset;
    const candidate = formatISODate(year, month, day);
    if (!parseISODateParts(candidate)) continue;
    if (offset === 0 && candidate < today) continue;
    return candidate;
  }
  return null;
}

function resolveWeekday(today: string, targetDow: number, modifier?: 'this' | 'next'): string {
  const todayDow = weekdayOf(today);
  if (modifier === 'this') {
    const diff = (targetDow - todayDow + 7) % 7;
    return addDays(today, diff);
  }
  if (modifier === 'next') {
    // Next calendar week (Monday-based ISO week: Mon=0 .. Sun=6).
    const todayISO = (todayDow + 6) % 7;
    const targetISO = (targetDow + 6) % 7;
    const daysUntilNextMon = 7 - todayISO;
    return addDays(today, daysUntilNextMon + targetISO);
  }
  // Bare weekday: upcoming occurrence strictly after today (1..7 days ahead).
  const diff = (targetDow - todayDow + 7) % 7 || 7;
  return addDays(today, diff);
}

function parseClockTime(hourStr: string, minStr: string | undefined, meridiem: string | undefined): string | null {
  const hRaw = Number(hourStr);
  const mRaw = minStr !== undefined ? Number(minStr) : 0;
  if (!Number.isInteger(hRaw) || !Number.isInteger(mRaw) || mRaw < 0 || mRaw > 59) return null;
  if (meridiem) {
    if (hRaw < 1 || hRaw > 12) return null;
    const lower = meridiem.toLowerCase();
    let h = hRaw % 12;
    if (lower === 'pm') h += 12;
    return `${String(h).padStart(2, '0')}:${String(mRaw).padStart(2, '0')}`;
  }
  // 24-hour clock requires explicit minutes (e.g. 17:00, 09:30).
  if (minStr === undefined) return null;
  if (hRaw < 0 || hRaw > 23) return null;
  return `${String(hRaw).padStart(2, '0')}:${String(mRaw).padStart(2, '0')}`;
}

interface Range {
  start: number;
  end: number;
}

function overlapsAny(start: number, end: number, ranges: readonly Range[]): boolean {
  return ranges.some((r) => start < r.end && end > r.start);
}

function isWordBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  return /[\s(\[{,;]/.test(text[index - 1]!);
}

function isWordBoundaryAfter(text: string, index: number): boolean {
  if (index >= text.length) return true;
  return /[\s.,;:!?)}\]"]/.test(text[index]!);
}

const TIME_FRAGMENT =
  '(?:(?:at\\s+)?(?:(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)|(\\d{1,2}):(\\d{2})))';

const WEEKDAY_PATTERN =
  'sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat';

// Short weekday abbreviations (like "sun", "sat", "wed") are common English words;
// without "this"/"next" or an explicit time, only match them at the trailing end of prose
// (allowing trailing whitespace and already-consumed tokens such as #tags).
const SHORT_WEEKDAYS = new Set(['sun', 'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'thurs', 'fri', 'sat']);

function hasOnlyConsumedOrSpaceAfter(
  input: string,
  index: number,
  consumed: readonly Range[],
): boolean {
  let cursor = index;
  while (cursor < input.length) {
    if (/\s/.test(input[cursor]!)) {
      cursor++;
      continue;
    }
    const match = consumed.find((r) => r.start <= cursor && cursor < r.end);
    if (!match) return false;
    cursor = match.end;
  }
  return true;
}

const MONTH_PATTERN =
  'january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec';

interface DateCandidate {
  start: number;
  end: number;
  dueDate: string;
  dueTime?: string;
}

function matchOptionalTrailingTime(
  input: string,
  afterDateIdx: number,
  consumed: readonly Range[],
): { end: number; dueTime: string } | null {
  const rest = input.slice(afterDateIdx);
  const m = new RegExp(`^\\s+${TIME_FRAGMENT}(?=$|[\\s.,;:!?)}\\]"])`, 'i').exec(rest);
  if (!m) return null;
  const end = afterDateIdx + m[0].length;
  if (overlapsAny(afterDateIdx, end, consumed)) return null;
  const parsed = m[3]
    ? parseClockTime(m[1]!, m[2], m[3])
    : parseClockTime(m[4]!, m[5], undefined);
  if (!parsed) return null;
  return { end, dueTime: parsed };
}

function findDateCandidates(input: string, today: string, consumed: readonly Range[]): DateCandidate[] {
  const candidates: DateCandidate[] = [];

  const pushIfValid = (start: number, baseEnd: number, dueDate: string | null) => {
    if (!dueDate) return;
    if (!isWordBoundaryBefore(input, start) || !isWordBoundaryAfter(input, baseEnd)) return;
    if (overlapsAny(start, baseEnd, consumed)) return;
    const trailing = matchOptionalTrailingTime(input, baseEnd, consumed);
    candidates.push({
      start,
      end: trailing ? trailing.end : baseEnd,
      dueDate,
      dueTime: trailing?.dueTime,
    });
  };

  // 1. ISO dates: YYYY-MM-DD
  for (const m of input.matchAll(/\d{4}-\d{2}-\d{2}/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const valid = parseISODateParts(m[0]);
    if (valid) pushIfValid(start, end, formatISODate(valid.y, valid.m, valid.d));
  }

  // 2. Relative keywords: today, tomorrow, tmrw, next week
  for (const m of input.matchAll(/\b(today|tomorrow|tmrw|next\s+week)\b/gi)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const lower = m[1]!.toLowerCase().replace(/\s+/g, ' ');
    let dueDate: string | null = null;
    if (lower === 'today') dueDate = today;
    else if (lower === 'tomorrow' || lower === 'tmrw') dueDate = addDays(today, 1);
    else if (lower === 'next week') dueDate = resolveWeekday(today, 1, 'next');
    pushIfValid(start, end, dueDate);
  }

  // 3. Relative offsets: "in N days" / "in N weeks"
  for (const m of input.matchAll(/\bin\s+(\d{1,3})\s+(days?|weeks?)\b/gi)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const n = Number(m[1]);
    if (n >= 1 && n <= 365) {
      const unit = m[2]!.toLowerCase();
      const days = unit.startsWith('week') ? n * 7 : n;
      pushIfValid(start, end, addDays(today, days));
    }
  }

  // 4. Month + day (+ optional year): "dec 15", "December 15th", "jan 5 2027"
  const monthDayRe = new RegExp(
    `\\b(${MONTH_PATTERN})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:(?:,\\s*|\\s+)(\\d{4}))?\\b`,
    'gi',
  );
  for (const m of input.matchAll(monthDayRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const month = MONTHS[m[1]!.toLowerCase()];
    const day = Number(m[2]);
    const year = m[3] ? Number(m[3]) : undefined;
    if (month && day >= 1 && day <= 31) {
      pushIfValid(start, end, resolveMonthDay(today, month, day, year));
    }
  }

  // 5. Weekdays with optional "this" / "next": "fri", "next mon", "this wednesday"
  const weekdayRe = new RegExp(`\\b(?:(this|next)\\s+)?(${WEEKDAY_PATTERN})\\b`, 'gi');
  for (const m of input.matchAll(weekdayRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const mod = m[1]?.toLowerCase() as 'this' | 'next' | undefined;
    const word = m[2]!.toLowerCase();
    const dow = WEEKDAYS[word];
    if (dow === undefined) continue;
    if (!mod && SHORT_WEEKDAYS.has(word)) {
      const trailing = matchOptionalTrailingTime(input, end, consumed);
      if (!trailing && !hasOnlyConsumedOrSpaceAfter(input, end, consumed)) {
        continue;
      }
    }
    pushIfValid(start, end, resolveWeekday(today, dow, mod));
  }

  // Deduplicate overlapping candidates, keeping the longest span at any overlap.
  candidates.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const deduped: DateCandidate[] = [];
  for (const cand of candidates) {
    const prev = deduped[deduped.length - 1];
    if (prev && cand.start < prev.end) {
      if (cand.end - cand.start > prev.end - prev.start) {
        deduped[deduped.length - 1] = cand;
      }
      continue;
    }
    deduped.push(cand);
  }

  if (deduped.length > 0) return deduped;

  // 6. Fallback: standalone clock time (e.g. "5pm", "at 5:30pm", "17:00") implies today at that time.
  const standaloneTimeRe = new RegExp(TIME_FRAGMENT, 'gi');
  for (const m of input.matchAll(standaloneTimeRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (!isWordBoundaryBefore(input, start) || !isWordBoundaryAfter(input, end)) continue;
    if (overlapsAny(start, end, consumed)) continue;
    const parsed = m[3]
      ? parseClockTime(m[1]!, m[2], m[3])
      : parseClockTime(m[4]!, m[5], undefined);
    if (parsed) {
      deduped.push({ start, end, dueDate: today, dueTime: parsed });
    }
  }

  return deduped;
}

/**
 * Parses quick-add input into a clean title, normalized tags, optional due date/time,
 * extension chips, and a `tokenOnly` flag when no title text remains.
 */
export function parseQuickAddInput(input: string, options: QuickAddParseOptions): QuickAddParseResult {
  const { today, extensions } = options;
  const chips: QuickAddParsedChip[] = [];
  const consumed: Range[] = [];
  const tags: string[] = [];
  const seenTags = new Set<string>();
  const contacts: string[] = [];
  const links: string[] = [];

  // 1. Extension hook: [[link]] (#596)
  if (extensions?.parseLink) {
    for (const m of input.matchAll(/\[\[([^\][|\r\n]+(?:\|[^\][\r\n]+)?)\]\]/g)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const parsed = extensions.parseLink(m[1]!);
      if (!parsed) continue;
      consumed.push({ start, end });
      links.push(parsed.linkTarget);
      chips.push({
        kind: 'link',
        raw: m[0],
        start,
        end,
        label: parsed.label,
        linkTarget: parsed.linkTarget,
        ...(parsed.linkKind ? { linkKind: parsed.linkKind } : {}),
        ...(parsed.targetId ? { targetId: parsed.targetId } : {}),
      });
    }
  }

  // 2. Inline #tags (preceded by start of string or whitespace)
  for (const m of input.matchAll(/(^|\s)(#[\p{L}\p{M}\p{N}_/-]+)/gu)) {
    const leadLen = m[1]!.length;
    const rawToken = m[2]!;
    const start = (m.index ?? 0) + leadLen;
    const end = start + rawToken.length;
    if (overlapsAny(start, end, consumed)) continue;
    if (!isWordBoundaryAfter(input, end)) continue;
    const norm = normalizeTag(rawToken);
    if (!norm) continue;
    consumed.push({ start, end });
    if (!seenTags.has(norm)) {
      seenTags.add(norm);
      tags.push(norm);
    }
    chips.push({
      kind: 'tag',
      raw: rawToken,
      start,
      end,
      label: `#${norm}`,
      tag: norm,
    });
  }

  // 3a. Known multi-word or exact @contact mentions (#596), longest match first.
  if (extensions?.knownContacts?.length) {
    const sortedContacts = [...extensions.knownContacts]
      .filter((c) => c.label.trim().length > 0 && c.id.trim().length > 0)
      .sort((a, b) => b.label.length - a.label.length);
    const lowerInput = input.toLowerCase();
    for (const contact of sortedContacts) {
      const needle = `@${contact.label.trim().toLowerCase()}`;
      let from = 0;
      while (from < lowerInput.length) {
        const idx = lowerInput.indexOf(needle, from);
        if (idx < 0) break;
        const start = idx;
        const end = idx + needle.length;
        from = end;
        if (!isWordBoundaryBefore(input, start) || !isWordBoundaryAfter(input, end)) continue;
        if (overlapsAny(start, end, consumed)) continue;
        consumed.push({ start, end });
        if (!contacts.includes(contact.id)) {
          contacts.push(contact.id);
        }
        chips.push({
          kind: 'contact',
          raw: input.slice(start, end),
          start,
          end,
          label: `@${contact.label.trim()}`,
          contactQuery: contact.label.trim(),
          contactId: contact.id,
        });
      }
    }
  }

  // 3b. Extension hook: single-token @contact (#596)
  if (extensions?.parseContact) {
    for (const m of input.matchAll(/(^|\s)(@[\p{L}\p{M}\p{N}._+-]+)/gu)) {
      const leadLen = m[1]!.length;
      const rawToken = m[2]!;
      const start = (m.index ?? 0) + leadLen;
      const end = start + rawToken.length;
      if (overlapsAny(start, end, consumed)) continue;
      if (!isWordBoundaryAfter(input, end)) continue;
      const parsed = extensions.parseContact(rawToken);
      if (!parsed) continue;
      consumed.push({ start, end });
      const contactValue = parsed.contactId ?? parsed.contactQuery;
      if (!contacts.includes(contactValue)) {
        contacts.push(contactValue);
      }
      chips.push({
        kind: 'contact',
        raw: rawToken,
        start,
        end,
        label: parsed.label,
        contactQuery: parsed.contactQuery,
        ...(parsed.contactId ? { contactId: parsed.contactId } : {}),
      });
    }
  }

  // 4. Natural date & time (pick the last recognized date/time expression so
  // earlier prose words like "Move mon meeting fri" stay in the title).
  let dueDate: string | undefined;
  let dueTime: string | undefined;
  const dateCandidates = findDateCandidates(input, today, consumed);
  if (dateCandidates.length > 0) {
    const chosen = dateCandidates[dateCandidates.length - 1]!;
    consumed.push({ start: chosen.start, end: chosen.end });
    dueDate = chosen.dueDate;
    dueTime = chosen.dueTime;
    chips.push({
      kind: 'due',
      raw: input.slice(chosen.start, chosen.end),
      start: chosen.start,
      end: chosen.end,
      label: chosen.dueTime ? `${chosen.dueDate} ${chosen.dueTime}` : chosen.dueDate,
      dueDate: chosen.dueDate,
      dueTime: chosen.dueTime,
    });
  }

  // Sort consumed ranges and rebuild the stripped title cleanly.
  consumed.sort((a, b) => a.start - b.start);
  chips.sort((a, b) => a.start - b.start);

  let stripped = '';
  let cursor = 0;
  for (const range of consumed) {
    if (range.start > cursor) {
      stripped += input.slice(cursor, range.start);
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < input.length) {
    stripped += input.slice(cursor);
  }

  const title = stripped.replace(/\s+/g, ' ').trim();
  const tokenOnly = title.length === 0 && chips.length > 0;

  return {
    title,
    tags,
    dueDate,
    dueTime,
    contacts,
    links,
    chips,
    tokenOnly,
  };
}

/**
 * Removes one or more parsed chips' raw tokens using offsets against the original
 * input string, then collapses leftover spacing once at the end.
 */
export function removeQuickAddChips(
  input: string,
  chips: readonly Pick<QuickAddParsedChip, 'start' | 'end'>[],
): string {
  if (chips.length === 0) return input;
  const sorted = [...chips].sort((a, b) => b.start - a.start);
  let next = input;
  for (const chip of sorted) {
    const start = Math.max(0, Math.min(chip.start, next.length));
    const end = Math.max(start, Math.min(chip.end, next.length));
    next = `${next.slice(0, start)} ${next.slice(end)}`;
  }
  return next.replace(/\s+/g, ' ').trim();
}

/**
 * Removes a parsed chip's raw token from the input string and collapses leftover spacing.
 */
export function removeQuickAddChip(input: string, chip: Pick<QuickAddParsedChip, 'start' | 'end'>): string {
  return removeQuickAddChips(input, [chip]);
}

/**
 * Detects whether the text caret is currently inside an active `#tag` token
 * for live `#` autocomplete suggestions.
 */
export function findActiveHashTrigger(value: string, caret: number): ActiveHashTrigger | null {
  const pos = Math.max(0, Math.min(caret, value.length));
  // Scan backward from caret over valid tag characters.
  let idx = pos;
  while (idx > 0 && TAG_CHAR_RE.test(value[idx - 1]!)) {
    idx--;
  }
  if (idx === 0 || value[idx - 1] !== '#') return null;
  const hashStart = idx - 1;
  if (hashStart > 0 && !/\s/.test(value[hashStart - 1]!)) return null;

  // Scan forward from caret over valid tag characters so picking a suggestion
  // replaces the full token cleanly even if the caret is mid-word.
  let end = pos;
  while (end < value.length && TAG_CHAR_RE.test(value[end]!)) {
    end++;
  }

  return {
    start: hashStart,
    end,
    prefix: value.slice(hashStart + 1, pos),
  };
}

/**
 * Replaces the active `#...` trigger with the chosen normalized `#tag` and returns
 * the updated text and next caret position.
 */
export function applyHashSuggestion(
  value: string,
  trigger: ActiveHashTrigger,
  tagPath: string,
): { value: string; caret: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const insertion = `#${tagPath}${needsSpace ? ' ' : ''}`;
  return {
    value: before + insertion + after,
    caret: before.length + insertion.length,
  };
}

/**
 * Detects whether the text caret is currently inside an active `@contact` token
 * for live `@` existing-Contacts autocomplete. Ignores mid-word `@` (email addresses).
 */
export function findActiveMentionTrigger(value: string, caret: number): ActiveMentionTrigger | null {
  const pos = Math.max(0, Math.min(caret, value.length));
  let idx = pos;
  while (idx > 0 && MENTION_CHAR_RE.test(value[idx - 1]!)) {
    idx--;
  }
  if (idx === 0 || value[idx - 1] !== '@') return null;
  const atStart = idx - 1;
  if (atStart > 0 && !/\s/.test(value[atStart - 1]!)) return null;

  let end = pos;
  while (end < value.length && MENTION_CHAR_RE.test(value[end]!)) {
    end++;
  }

  return {
    start: atStart,
    end,
    prefix: value.slice(atStart + 1, pos),
  };
}

/**
 * Replaces the active `@...` trigger with `@<displayName>` and returns the updated text and caret.
 */
export function applyMentionSuggestion(
  value: string,
  trigger: ActiveMentionTrigger,
  displayName: string,
): { value: string; caret: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const insertion = `@${displayName.trim()}${needsSpace ? ' ' : ''}`;
  return {
    value: before + insertion + after,
    caret: before.length + insertion.length,
  };
}

/**
 * Detects whether the text caret is currently inside an unclosed `[[...` link token
 * for live cross-Pillar autocomplete.
 */
export function findActiveWikiLinkTrigger(value: string, caret: number): ActiveWikiLinkTrigger | null {
  const pos = Math.max(0, Math.min(caret, value.length));
  const before = value.slice(0, pos);
  const openIdx = before.lastIndexOf('[[');
  if (openIdx < 0) return null;
  const between = before.slice(openIdx + 2);
  if (/[\][\r\n]/.test(between)) return null;

  let end = pos;
  if (value.slice(pos, pos + 2) === ']]') {
    end = pos + 2;
  }

  return {
    start: openIdx,
    end,
    prefix: between,
  };
}

/**
 * Replaces the active `[[...` trigger with `[[<title>]]` and returns the updated text and caret.
 */
export function applyWikiLinkSuggestion(
  value: string,
  trigger: ActiveWikiLinkTrigger,
  displayTitle: string,
): { value: string; caret: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const clean = displayTitle.trim().replace(/[\][\r\n]+/g, ' ');
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const insertion = `[[${clean}]]${needsSpace ? ' ' : ''}`;
  return {
    value: before + insertion + after,
    caret: before.length + insertion.length,
  };
}
