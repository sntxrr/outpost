import { wallClockParts, zonedInstant } from '../time-presets';
import { extractComposeAnalysis } from './send-checks';

export const SUGGEST_FOLLOW_UP_DEBOUNCE_MS = 800;

export type FollowUpSuggestionKind = 'deadline' | 'meeting' | 'reply_ask';

export interface FollowUpSuggestion {
  kind: FollowUpSuggestionKind;
  remindAt: Date;
  matchedText: string;
}

interface YMD {
  year: number;
  month: number;
  day: number;
}

const DEFAULT_SUGGEST_HOUR = 9;
const DAY_MS = 24 * 60 * 60 * 1000;

const WEEKDAY_MAP: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const MONTH_MAP: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

function todayYMD(now: Date, zone: string): YMD {
  const dateStr = wallClockParts(now, zone).date;
  const [year, month, day] = dateStr.split('-').map(Number) as [number, number, number];
  return { year, month, day };
}

function ymdToEpochDay(d: YMD): number {
  return Math.floor(Date.UTC(d.year, d.month - 1, d.day) / DAY_MS);
}

function addDays(d: YMD, delta: number): YMD {
  const dt = new Date(Date.UTC(d.year, d.month - 1, d.day + delta));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function dayOfWeek(d: YMD): number {
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
}

function isValidYMD(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

function nextBusinessDay9AM(base: YMD, zone: string): Date {
  let next = addDays(base, 1);
  while (dayOfWeek(next) === 0 || dayOfWeek(next) === 6) {
    next = addDays(next, 1);
  }
  return zonedInstant(next.year, next.month, next.day, DEFAULT_SUGGEST_HOUR, 0, zone);
}

function addBusinessDays9AM(today: YMD, businessDays: number, zone: string): Date {
  let cursor = today;
  let remaining = businessDays;
  while (remaining > 0) {
    cursor = addDays(cursor, 1);
    const dow = dayOfWeek(cursor);
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
  }
  return zonedInstant(cursor.year, cursor.month, cursor.day, DEFAULT_SUGGEST_HOUR, 0, zone);
}

function resolveWeekday(today: YMD, weekdayToken: string, modifier?: string): YMD | null {
  const targetDow = WEEKDAY_MAP[weekdayToken.toLowerCase()];
  if (targetDow === undefined) return null;
  const currentDow = dayOfWeek(today);
  let delta = (targetDow - currentDow + 7) % 7;
  const mod = modifier?.toLowerCase() ?? '';
  if (mod === 'next') {
    if (delta === 0) {
      delta = 7;
    } else if (targetDow > currentDow) {
      delta += 7;
    }
  } else if (mod !== 'this') {
    // Bare weekday: upcoming occurrence (strictly after today if same weekday).
    // "this <weekday>" on the same weekday keeps delta = 0 (today).
    if (delta === 0) delta = 7;
  }
  return addDays(today, delta);
}

function resolveExplicitDate(
  today: YMD,
  monthToken: string,
  dayRaw: string,
  yearRaw?: string,
): YMD | null {
  const month = MONTH_MAP[monthToken.toLowerCase().replace(/\.$/u, '')];
  const day = Number(dayRaw);
  if (!month || !Number.isInteger(day)) return null;

  if (yearRaw) {
    const year = Number(yearRaw);
    if (!Number.isInteger(year) || !isValidYMD(year, month, day)) return null;
    const candidate: YMD = { year, month, day };
    return ymdToEpochDay(candidate) >= ymdToEpochDay(today) ? candidate : null;
  }

  const todayEpoch = ymdToEpochDay(today);
  if (isValidYMD(today.year, month, day)) {
    const thisYear: YMD = { year: today.year, month, day };
    if (ymdToEpochDay(thisYear) >= todayEpoch) {
      return thisYear;
    }
  }
  // Roll over year boundary only when the next-year date is within ~180 days (e.g., Dec -> Jan).
  if (isValidYMD(today.year + 1, month, day)) {
    const nextYear: YMD = { year: today.year + 1, month, day };
    const diff = ymdToEpochDay(nextYear) - todayEpoch;
    if (diff > 0 && diff <= 185) {
      return nextYear;
    }
  }
  return null;
}

function resolveISODate(today: YMD, yearRaw: string, monthRaw: string, dayRaw: string): YMD | null {
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (!isValidYMD(year, month, day)) return null;
  const candidate: YMD = { year, month, day };
  return ymdToEpochDay(candidate) >= ymdToEpochDay(today) ? candidate : null;
}

const WEEKDAY_PATTERN =
  '(?:(this|next)\\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\\b';
const MONTH_PATTERN =
  '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\\.?';
const MEETING_NOUN_PATTERN =
  '(?:meeting|call|sync|demo|review|presentation|standup|stand-up|check-?in|session)';

// Past-recap prefixes immediately preceding a meeting noun should not trigger a future meeting suggestion.
const PAST_MEETING_PREFIX_RE =
  /(?:\b(?:from|after|since|missed|skipped|following\s+up\s+on|thanks\s+for|thank\s+you\s+for|recap\s+(?:of|from)|notes\s+(?:of|from)|summary\s+(?:of|from)|minutes\s+(?:of|from)|last\s+week['’]s)\s+(?:(?:our|the|this|that|yesterday['’]s)\s+)?)$/iu;

const THANKS_BEFORE_FOR_RE = /\b(?:thanks|thank\s+you)\s+$/iu;

function isPastMeetingContext(text: string, matchIndex: number, matchedText = ''): boolean {
  const before = text.slice(Math.max(0, matchIndex - 64), matchIndex);
  if (PAST_MEETING_PREFIX_RE.test(before)) return true;
  if (/^for\s+/iu.test(matchedText) && THANKS_BEFORE_FOR_RE.test(before)) return true;
  return false;
}

// Meeting date patterns -> suggest 9:00 AM on the referenced meeting date.
const MEETING_BEFORE_WEEKDAY_POSSESSIVE_RE = new RegExp(
  `\\b(?:before|ahead\\s+of|prior\\s+to|for)\\s+${WEEKDAY_PATTERN}['’]s\\s+${MEETING_NOUN_PATTERN}\\b`,
  'iu',
);
const MEETING_ON_ISO_RE = new RegExp(
  `\\b${MEETING_NOUN_PATTERN}\\s+(?:is\\s+)?(?:on\\s+)(\\d{4})-(\\d{2})-(\\d{2})\\b`,
  'iu',
);
const MEETING_ON_MONTH_DAY_RE = new RegExp(
  `\\b${MEETING_NOUN_PATTERN}\\s+(?:is\\s+)?(?:on\\s+)${MONTH_PATTERN}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`,
  'iu',
);
const MEETING_ON_DAY_MONTH_RE = new RegExp(
  `\\b${MEETING_NOUN_PATTERN}\\s+(?:is\\s+)?(?:on\\s+)(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_PATTERN}(?:,?\\s+(\\d{4}))?\\b`,
  'iu',
);
const MEETING_ON_WEEKDAY_RE = new RegExp(
  `\\b(?:(?:before|ahead\\s+of|prior\\s+to|for)\\s+(?:(?:our|the|this|next)\\s+)?${MEETING_NOUN_PATTERN}\\s+(?:on\\s+)?|${MEETING_NOUN_PATTERN}\\s+(?:is\\s+)?on\\s+)${WEEKDAY_PATTERN}`,
  'iu',
);
const MEETING_TOMORROW_RE = new RegExp(
  `\\b(?:before|ahead\\s+of|prior\\s+to|for)\\s+(?:our|the)?\\s*${MEETING_NOUN_PATTERN}\\s+tomorrow\\b|\\b(?:before|ahead\\s+of|prior\\s+to|for)\\s+tomorrow['’]s\\s+${MEETING_NOUN_PATTERN}\\b`,
  'iu',
);

// Concrete future deadline patterns -> suggest next business day 9:00 AM after deadline.
const DEADLINE_CUE =
  '(?:by|before|due(?:\\s+by|\\s+on)?|deadline(?:\\s+is|\\s+on)?|no\\s+later\\s+than)';
const OPTIONAL_TOD =
  '(?:(?:eod|cob|end\\s+of\\s+(?:the\\s+)?day|noon|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm))\\s+(?:on\\s+)?)?';

const DEADLINE_ISO_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+${OPTIONAL_TOD}(\\d{4})-(\\d{2})-(\\d{2})\\b`,
  'iu',
);
const DEADLINE_MONTH_DAY_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+${OPTIONAL_TOD}${MONTH_PATTERN}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`,
  'iu',
);
const DEADLINE_DAY_MONTH_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+${OPTIONAL_TOD}(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_PATTERN}(?:,?\\s+(\\d{4}))?\\b`,
  'iu',
);
const DEADLINE_WEEKDAY_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+${OPTIONAL_TOD}${WEEKDAY_PATTERN}`,
  'iu',
);
const DEADLINE_TOMORROW_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+${OPTIONAL_TOD}tomorrow\\b`,
  'iu',
);
const DEADLINE_EOW_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+(?:the\\s+)?(?:end\\s+of\\s+(?:the\\s+)?week|eow)\\b`,
  'iu',
);
const DEADLINE_TODAY_RE = new RegExp(
  `\\b${DEADLINE_CUE}\\s+(?:today|tonight|eod|cob|end\\s+of\\s+(?:the\\s+)?day|\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)(?:\\s+today)?)\\b`,
  'iu',
);

// Explicit reply / action ask phrases -> suggest +3 business days 9:00 AM.
// Plain `?` questions are intentionally NOT matched.
const EXPLICIT_REPLY_ASK_PATTERNS: readonly RegExp[] = [
  /\b(?:please\s+)?let\s+(?:me|us)\s+know\b/iu,
  /\blmk\b/iu,
  /\b(?:please|kindly)\s+(?:confirm|reply|respond|send|share|review|approve|sign|provide|forward|get\s+back\s+to\s+(?:me|us)|follow\s+up|take\s+a\s+look|circle\s+back)\b/iu,
  /\b(?:could|can|would)\s+you\s+(?:please\s+)?(?:confirm|reply|respond|send|share|review|approve|sign|provide|forward|get\s+back\s+to\s+(?:me|us)|take\s+a\s+look)\b/iu,
  /\b(?:waiting|awaiting)\s+(?:on|for)\s+(?:your|a|the)?\s*(?:feedback|reply|response|confirmation|approval|input|update|sign-?off|answer|thoughts)\b/iu,
  /\blooking\s+forward\s+to\s+(?:your\s+(?:feedback|reply|response|thoughts|input|confirmation)|hearing\s+(?:from\s+you|back))\b/iu,
  /\b(?:get\s+back\s+to\s+(?:me|us)|reply\s+when\s+you\s+(?:can|get\s+a\s+chance)|circle\s+back\s+with\s+(?:me|us))\b/iu,
  /\b(?:need|would\s+appreciate|appreciate)\s+your\s+(?:feedback|reply|response|confirmation|approval|input|sign-?off)\b/iu,
];

function findMeetingSuggestion(text: string, today: YMD, now: Date, zone: string): FollowUpSuggestion | null {
  const tryDate = (ymd: YMD | null, matchedText: string): FollowUpSuggestion | null => {
    if (!ymd) return null;
    const remindAt = zonedInstant(ymd.year, ymd.month, ymd.day, DEFAULT_SUGGEST_HOUR, 0, zone);
    if (remindAt.getTime() <= now.getTime()) return null;
    return { kind: 'meeting', remindAt, matchedText };
  };

  let m = MEETING_TOMORROW_RE.exec(text);
  if (m && !isPastMeetingContext(text, m.index, m[0])) {
    const res = tryDate(addDays(today, 1), m[0]);
    if (res) return res;
  }

  m = MEETING_BEFORE_WEEKDAY_POSSESSIVE_RE.exec(text);
  if (m && !isPastMeetingContext(text, m.index, m[0])) {
    const res = tryDate(resolveWeekday(today, m[2]!, m[1]), m[0]);
    if (res) return res;
  }

  m = MEETING_ON_ISO_RE.exec(text);
  if (m && !isPastMeetingContext(text, m.index, m[0])) {
    const res = tryDate(resolveISODate(today, m[1]!, m[2]!, m[3]!), m[0]);
    if (res) return res;
  }

  m = MEETING_ON_MONTH_DAY_RE.exec(text);
  if (m && !isPastMeetingContext(text, m.index, m[0])) {
    const res = tryDate(resolveExplicitDate(today, m[1]!, m[2]!, m[3]), m[0]);
    if (res) return res;
  }

  m = MEETING_ON_DAY_MONTH_RE.exec(text);
  if (m && !isPastMeetingContext(text, m.index, m[0])) {
    const res = tryDate(resolveExplicitDate(today, m[2]!, m[1]!, m[3]), m[0]);
    if (res) return res;
  }

  m = MEETING_ON_WEEKDAY_RE.exec(text);
  if (m && !isPastMeetingContext(text, m.index, m[0])) {
    const res = tryDate(resolveWeekday(today, m[2]!, m[1]), m[0]);
    if (res) return res;
  }

  return null;
}

function findDeadlineSuggestion(text: string, today: YMD, now: Date, zone: string): FollowUpSuggestion | null {
  const tryDeadline = (ymd: YMD | null, matchedText: string): FollowUpSuggestion | null => {
    if (!ymd) return null;
    const remindAt = nextBusinessDay9AM(ymd, zone);
    if (remindAt.getTime() <= now.getTime()) return null;
    return { kind: 'deadline', remindAt, matchedText };
  };

  let m = DEADLINE_ISO_RE.exec(text);
  if (m) {
    const res = tryDeadline(resolveISODate(today, m[1]!, m[2]!, m[3]!), m[0]);
    if (res) return res;
  }

  m = DEADLINE_MONTH_DAY_RE.exec(text);
  if (m) {
    const res = tryDeadline(resolveExplicitDate(today, m[1]!, m[2]!, m[3]), m[0]);
    if (res) return res;
  }

  m = DEADLINE_DAY_MONTH_RE.exec(text);
  if (m) {
    const res = tryDeadline(resolveExplicitDate(today, m[2]!, m[1]!, m[3]), m[0]);
    if (res) return res;
  }

  m = DEADLINE_WEEKDAY_RE.exec(text);
  if (m) {
    const res = tryDeadline(resolveWeekday(today, m[2]!, m[1]), m[0]);
    if (res) return res;
  }

  m = DEADLINE_TOMORROW_RE.exec(text);
  if (m) {
    const res = tryDeadline(addDays(today, 1), m[0]);
    if (res) return res;
  }

  m = DEADLINE_EOW_RE.exec(text);
  if (m) {
    const dow = dayOfWeek(today);
    const daysToFriday = dow <= 5 ? 5 - dow : 5 + (7 - dow);
    const res = tryDeadline(addDays(today, daysToFriday), m[0]);
    if (res) return res;
  }

  m = DEADLINE_TODAY_RE.exec(text);
  if (m) {
    const res = tryDeadline(today, m[0]);
    if (res) return res;
  }

  return null;
}

function findReplyAskSuggestion(text: string, today: YMD, now: Date, zone: string): FollowUpSuggestion | null {
  for (const pattern of EXPLICIT_REPLY_ASK_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      const remindAt = addBusinessDays9AM(today, 3, zone);
      if (remindAt.getTime() > now.getTime()) {
        return { kind: 'reply_ask', remindAt, matchedText: match[0] };
      }
    }
  }
  return null;
}

/**
 * Deterministic browser-local scanner for Suggested Follow-Up reminders over
 * already-stripped newly written compose text.
 *
 * Precedence:
 *   1. Referenced future meeting date -> 9:00 AM on that meeting date
 *   2. Concrete future deadline -> next business day 9:00 AM after deadline
 *   3. Explicit reply / action ask phrase -> +3 business days 9:00 AM
 *   Plain `?` questions are ignored.
 */
export function detectSuggestedFollowUp(
  text: string,
  options: { now?: Date; zone: string },
): FollowUpSuggestion | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const now = options.now ?? new Date();
  const today = todayYMD(now, options.zone);

  const meeting = findMeetingSuggestion(trimmed, today, now, options.zone);
  if (meeting) return meeting;

  const deadline = findDeadlineSuggestion(trimmed, today, now, options.zone);
  if (deadline) return deadline;

  return findReplyAskSuggestion(trimmed, today, now, options.zone);
}

/**
 * Strips signatures and quoted blocks from rich HTML or plain-text compose
 * bodies (reusing Send checks' extractor) and evaluates local Suggested
 * Follow-Up rules.
 */
export function evaluateSuggestedFollowUp(input: {
  enabled: boolean;
  armed: boolean;
  dismissed: boolean;
  plain: boolean;
  bodyHTML: string;
  bodyText: string;
  zone: string;
  now?: Date;
}): FollowUpSuggestion | null {
  if (!input.enabled || input.armed || input.dismissed) return null;
  const analysis = extractComposeAnalysis({
    plain: input.plain,
    bodyHTML: input.bodyHTML,
    bodyText: input.bodyText,
  });
  return detectSuggestedFollowUp(analysis.text, {
    now: input.now,
    zone: input.zone,
  });
}
