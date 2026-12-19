import { instantToWallClock } from '../../../calendar-primitives';
import { extractComposeAnalysis } from './html-text';
import type { MailIdentityResource, RecipientSuggestion } from './types';

export const SEND_CHECKS_DEBOUNCE_MS = 600;

export type SendCheck =
  | {
      readonly kind: 'forgotten_attachment';
      readonly dismissKey: 'forgotten_attachment';
    }
  | {
      readonly kind: 'missing_recipient';
      readonly dismissKey: string;
      readonly candidateName: string;
      readonly candidateKey: string;
      readonly matches: readonly RecipientSuggestion[];
    }
  | {
      readonly kind: 'empty_subject';
      readonly dismissKey: 'empty_subject';
    }
  | {
      readonly kind: 'relative_day_schedule';
      readonly dismissKey: 'relative_day_schedule';
      readonly matchedPhrase: string;
      readonly deliverAt: Date;
    };

// ---------------------------------------------------------------------------
// Check 1: Forgotten attachment
// ---------------------------------------------------------------------------

const ATTACHMENT_KEYWORD_RE =
  /\b(attached|attaching|attachments?|enclosed|enclosing|enclosures?)\b/giu;

const FIRST_PERSON_ATTACH_RE =
  /\b(?:i(?:'ll|’ll|\s+will|\s+can|\s+shall)|we(?:'ll|’ll|\s+will)|let\s+me|going\s+to)\s+(?:also\s+)?attach\b/giu;

const NEGATION_WORDS = new Set([
  'no',
  'not',
  'never',
  'without',
  'neither',
  'nor',
  'nothing',
  'none',
  'cannot',
  'unable',
  'non',
]);

const ATTACHED_IDIOM_BEFORE_WORDS = new Set([
  'emotionally',
  'deeply',
  'overly',
  'strongly',
  'personally',
  'sentimentally',
  'too',
  'very',
  'quite',
  'so',
  'get',
  'getting',
  'got',
  'become',
  'becoming',
  'became',
  'grow',
  'growing',
  'grew',
  'feel',
  'feeling',
  'felt',
  'stay',
  'staying',
  'stayed',
  'remain',
  'remaining',
  'remained',
]);

const ATTACHED_IDIOM_AFTER_RE =
  /^\s+to\s+(?:the\s+(?:idea|plan|outcome|result|project)|this\s+(?:idea|plan|outcome)|that\s+(?:idea|plan|outcome)|him|her|them|it|us|you|me)\b/iu;

const TRAILING_NEGATION_RE =
  /^\s+(?:[a-z]+\s+){0,2}(?:is\s+|are\s+|was\s+|were\s+)?(?:not\s+(?:needed|required|necessary|included)|no\s+longer\s+(?:needed|required|necessary)|unnecessary)\b/iu;

function normalizeApostrophes(value: string): string {
  return value.replaceAll('’', "'").replaceAll('‘', "'");
}

function tokenizeWords(value: string): string[] {
  return (
    normalizeApostrophes(value)
      .toLowerCase()
      .match(/[a-z]+(?:'[a-z]+)?/gu) ?? []
  );
}

function isNegationWord(word: string): boolean {
  return NEGATION_WORDS.has(word) || word.endsWith("n't");
}

function hasPrecedingNegation(clauseBefore: string, windowSize = 3): boolean {
  const words = tokenizeWords(clauseBefore);
  const window = words.slice(-windowSize);
  return window.some(isNegationWord);
}

function isAttachedIdiom(keyword: string, clauseBefore: string, clauseAfter: string): boolean {
  if (keyword.toLowerCase() !== 'attached') return false;
  const beforeWords = tokenizeWords(clauseBefore);
  const prev1 = beforeWords[beforeWords.length - 1] ?? '';
  const prev2 = beforeWords[beforeWords.length - 2] ?? '';
  if (prev2 === 'no' && prev1 === 'strings') return true;
  if (prev1 === 'strings') return true;
  if (ATTACHED_IDIOM_BEFORE_WORDS.has(prev1)) return true;
  if (ATTACHED_IDIOM_AFTER_RE.test(clauseAfter)) return true;
  return false;
}

export function detectForgottenAttachment(text: string, satisfied: boolean): boolean {
  if (satisfied || !text.trim()) return false;
  const clauses = text.split(/[.!?;\n,]+/u);

  for (const clause of clauses) {
    if (!clause.trim()) continue;

    ATTACHMENT_KEYWORD_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ATTACHMENT_KEYWORD_RE.exec(clause)) !== null) {
      const keyword = match[1]!;
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      if (isAttachedIdiom(keyword, before, after)) continue;
      if (hasPrecedingNegation(before, 3)) continue;
      if (TRAILING_NEGATION_RE.test(after)) continue;
      return true;
    }

    FIRST_PERSON_ATTACH_RE.lastIndex = 0;
    while ((match = FIRST_PERSON_ATTACH_RE.exec(clause)) !== null) {
      const before = clause.slice(0, match.index);
      if (hasPrecedingNegation(before, 3)) continue;
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Check 2: Named-but-missing recipient
// ---------------------------------------------------------------------------

const NON_NAME_STOPWORDS = new Set([
  'a', 'about', 'after', 'again', 'all', 'also', 'am', 'an', 'and', 'another', 'any', 'anyone',
  'anything', 'are', 'as', 'at', 'back', 'be', 'because', 'been', 'before', 'being', 'between',
  'both', 'but', 'by', 'can', 'cc', 'context', 'copy', 'could', 'day', 'details', 'do', 'doc',
  'docs', 'document', 'documents', 'does', 'done', 'down', 'draft', 'each', 'email', 'emails',
  'etc', 'every', 'everyone', 'everything', 'extra', 'few', 'file', 'files', 'first', 'folks',
  'for', 'from', 'get', 'group', 'had', 'has', 'have', 'he', 'her', 'here', 'hers', 'him', 'his',
  'how', 'i', 'if', 'in', 'info', 'information', 'into', 'is', 'it', 'item', 'items', 'its',
  'just', 'last', 'later', 'link', 'links', 'list', 'little', 'many', 'may', 'me', 'message',
  'messages', 'might', 'more', 'most', 'much', 'my', 'new', 'next', 'no', 'nobody', 'none', 'nor',
  'not', 'note', 'notes', 'now', 'of', 'off', 'on', 'one', 'only', 'onto', 'or', 'other', 'others',
  'our', 'ours', 'out', 'over', 'people', 'please', 'quick', 're', 'same', 'second', 'see', 'she',
  'should', 'since', 'so', 'some', 'someone', 'something', 'soon', 'still', 'such', 'team', 'text',
  'than', 'thanks', 'that', 'the', 'their', 'theirs', 'them', 'then', 'there', 'these', 'they',
  'thing', 'things', 'this', 'those', 'thread', 'three', 'through', 'to', 'today', 'tomorrow',
  'tonight', 'too', 'two', 'under', 'up', 'update', 'updates', 'us', 'very', 'was', 'we', 'week',
  'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with', 'without',
  'would', 'yesterday', 'yet', 'you', 'your', 'yours',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october',
  'november', 'december',
]);

const CAPITALIZED_WORD_RE = /^@?(\p{Lu}[\p{L}'’-]{1,29})$/u;
const LOWERCASE_WORD_RE = /^@?(\p{Ll}{2,29})$/u;

const ADD_CC_PREFIX_TRIGGERS: readonly {
  readonly pattern: RegExp;
  readonly allowLowercaseFirst: boolean;
  readonly lowercaseRequiresRecipientTail?: boolean;
  readonly requireRecipientTail?: boolean;
}[] = [
  {
    pattern: /\b(?:adding|added)\s+(?:in\s+)?/giu,
    allowLowercaseFirst: true,
    lowercaseRequiresRecipientTail: true,
  },
  { pattern: /\b(?:looping|looped)\s+in\s+/giu, allowLowercaseFirst: true },
  {
    pattern: /\b(?:pulling|pulled|bringing|brought|roping|roped)\s+in\s+/giu,
    allowLowercaseFirst: true,
    lowercaseRequiresRecipientTail: true,
  },
  { pattern: /\b(?:cc['’-]?ing|cc['’]?d|cced|cc:)\s+/giu, allowLowercaseFirst: true },
  {
    pattern: /\b(?:copying|copied)\s+(?:in\s+)?/giu,
    allowLowercaseFirst: true,
    lowercaseRequiresRecipientTail: true,
  },
  {
    pattern: /\b(?:(?:i(?:'ll|’ll|\s+will)|we(?:'ll|’ll|\s+will)|let\s+me|to|also)\s+)?cc\s+/giu,
    allowLowercaseFirst: false,
  },
  {
    pattern: /\b(?:including|included)\s+/giu,
    allowLowercaseFirst: false,
    requireRecipientTail: true,
  },
  { pattern: /(?:^|[\s([,;])\+\s*/gu, allowLowercaseFirst: false },
];

const SPLIT_PHRASAL_TRIGGER_RE =
  /\b(looping|looped|pulling|pulled|bringing|brought|roping|roped)\s+(@?[\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,4})\s+in\b/giu;

const RECIPIENT_TAIL_RE =
  /^\s+(?:on\s+(?:this|the|cc|bcc|here)|in\s+(?:this|the\s+(?:thread|loop|chain|email|conversation))|to\s+(?:this|the|cc|bcc)|here\b)/iu;

export function normalizeForRecipientMatch(value: string): string {
  return value.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

export function candidateDismissKey(candidateName: string): string {
  return `missing_recipient:${normalizeForRecipientMatch(candidateName).trim().replace(/\s+/gu, ' ')}`;
}

function parseSingleName(
  rest: string,
  allowLowercaseFirst: boolean,
): { name: string; consumed: number } | null {
  const firstMatch = /^(@?[\p{L}'’-]+)/u.exec(rest);
  if (!firstMatch) return null;
  const rawFirst = firstMatch[1]!;
  if (/(?:'|’)s$/iu.test(rawFirst)) return null;
  let first = '';
  const capMatch = CAPITALIZED_WORD_RE.exec(rawFirst);
  if (capMatch) {
    first = capMatch[1]!;
  } else if (allowLowercaseFirst) {
    const lowMatch = LOWERCASE_WORD_RE.exec(rawFirst);
    if (lowMatch) first = lowMatch[1]!;
  }
  if (!first) return null;
  const lowerFirst = normalizeForRecipientMatch(first);
  if (NON_NAME_STOPWORDS.has(lowerFirst)) return null;

  let consumed = firstMatch[0].length;
  let name = first;

  const afterFirst = rest.slice(consumed);
  const secondMatch = /^[ \t]+([\p{Lu}][\p{L}'’-]{1,29})\b/u.exec(afterFirst);
  if (secondMatch && !/(?:'|’)s$/iu.test(secondMatch[1]!)) {
    const second = secondMatch[1]!;
    const lowerSecond = normalizeForRecipientMatch(second);
    if (!NON_NAME_STOPWORDS.has(lowerSecond)) {
      name = `${first} ${second}`;
      consumed += secondMatch[0].length;
    }
  }
  return { name, consumed };
}

function parseNameList(
  rest: string,
  allowLowercaseFirst: boolean,
  allowLowercaseSubsequent: boolean = allowLowercaseFirst,
): { names: string[]; consumed: number } {
  const names: string[] = [];
  let offset = 0;

  const first = parseSingleName(rest, allowLowercaseFirst);
  if (!first) return { names, consumed: 0 };
  names.push(first.name);
  offset += first.consumed;

  while (offset < rest.length && names.length < 5) {
    const sepMatch =
      /^(?:[ \t]*,[ \t]*(?:(?:and|&)[ \t]+)?|[ \t]+(?:and|&)[ \t]+)/iu.exec(rest.slice(offset));
    if (!sepMatch) break;
    const next = parseSingleName(
      rest.slice(offset + sepMatch[0].length),
      allowLowercaseSubsequent,
    );
    if (!next) break;
    names.push(next.name);
    offset += sepMatch[0].length + next.consumed;
  }

  return { names, consumed: offset };
}

function formatCandidateDisplayName(raw: string): string {
  return raw
    .split(/\s+/u)
    .map((part) => (part === part.toLowerCase() ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ');
}

export function extractNamedRecipientCandidates(text: string): string[] {
  if (!text.trim()) return [];
  const found: { index: number; name: string; key: string }[] = [];

  for (const trigger of ADD_CC_PREFIX_TRIGGERS) {
    trigger.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = trigger.pattern.exec(text)) !== null) {
      const startAfterTrigger = match.index + match[0].length;
      const clauseBefore =
        text.slice(Math.max(0, match.index - 40), match.index).split(/[.!?;\n,]+/u).pop() ?? '';
      if (hasPrecedingNegation(clauseBefore, 2)) continue;

      const rest = text.slice(startAfterTrigger);
      const parsed = parseNameList(
        rest,
        trigger.allowLowercaseFirst,
        trigger.allowLowercaseFirst && !trigger.lowercaseRequiresRecipientTail,
      );
      if (parsed.names.length === 0) continue;

      const tail = rest.slice(parsed.consumed);
      if (trigger.requireRecipientTail && !RECIPIENT_TAIL_RE.test(tail)) continue;
      if (trigger.lowercaseRequiresRecipientTail) {
        const hasLowercaseOnly = parsed.names.some((name) => !/^\p{Lu}/u.test(name));
        if (hasLowercaseOnly && !RECIPIENT_TAIL_RE.test(tail)) continue;
      }

      for (const rawName of parsed.names) {
        const display = formatCandidateDisplayName(rawName);
        const key = normalizeForRecipientMatch(display);
        found.push({ index: startAfterTrigger, name: display, key });
      }
    }
  }

  SPLIT_PHRASAL_TRIGGER_RE.lastIndex = 0;
  let splitMatch: RegExpExecArray | null;
  while ((splitMatch = SPLIT_PHRASAL_TRIGGER_RE.exec(text)) !== null) {
    const clauseBefore =
      text.slice(Math.max(0, splitMatch.index - 40), splitMatch.index).split(/[.!?;\n,]+/u).pop() ??
      '';
    if (hasPrecedingNegation(clauseBefore, 2)) continue;
    const verb = splitMatch[1]!.toLowerCase();
    const middle = splitMatch[2]!;
    const allowLowercase = verb === 'looping' || verb === 'looped';
    const parsed = parseNameList(middle, allowLowercase);
    if (parsed.consumed !== middle.length) continue;
    for (const rawName of parsed.names) {
      const display = formatCandidateDisplayName(rawName);
      const key = normalizeForRecipientMatch(display);
      found.push({ index: splitMatch.index, name: display, key });
    }
  }

  found.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of found) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry.name);
  }
  return out;
}

function splitNameTokens(value: string): string[] {
  return normalizeForRecipientMatch(value)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function emailLocalTokens(address: string): string[] {
  const at = address.indexOf('@');
  const local = at >= 0 ? address.slice(0, at) : address;
  return normalizeForRecipientMatch(local)
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function parseRecipientEntry(raw: string): { name: string; address: string } {
  const trimmed = raw.trim();
  const match = /^(.*)<([^<>]+)>$/.exec(trimmed);
  if (match) {
    return {
      name: (match[1] ?? '').trim().replace(/^["']|["']$/g, ''),
      address: (match[2] ?? '').trim(),
    };
  }
  return { name: '', address: trimmed };
}

export function personMatchesCandidate(
  person: { readonly name?: string; readonly address?: string; readonly aliases?: readonly string[] },
  candidateName: string,
  options: { readonly allowPrefix?: boolean } = {},
): boolean {
  const { allowPrefix = false } = options;
  const candidateTokens = splitNameTokens(candidateName);
  if (candidateTokens.length === 0) return false;

  const nameTokens = [
    ...splitNameTokens(person.name ?? ''),
    ...(person.aliases ?? []).flatMap(splitNameTokens),
  ];
  const localTokens = person.address ? emailLocalTokens(person.address) : [];

  if (
    nameTokens.length > 0 &&
    candidateTokens.every((token) =>
      nameTokens.some(
        (word) => word === token || (allowPrefix && token.length >= 3 && word.startsWith(token)),
      ),
    )
  ) {
    return true;
  }
  if (
    localTokens.length > 0 &&
    candidateTokens.every((token) =>
      localTokens.some(
        (part) => part === token || (allowPrefix && token.length >= 3 && part.startsWith(token)),
      ),
    )
  ) {
    return true;
  }
  return false;
}

export function isCandidateAlreadyCovered(
  candidateName: string,
  existingRecipients: readonly string[],
  ownIdentities: readonly Pick<MailIdentityResource, 'email' | 'display_name'>[],
  ownName: string,
  accountEmail?: string,
): boolean {
  for (const entry of existingRecipients) {
    const parsed = parseRecipientEntry(entry);
    if (personMatchesCandidate({ name: parsed.name, address: parsed.address }, candidateName)) {
      return true;
    }
  }
  if (ownName.trim() && personMatchesCandidate({ name: ownName }, candidateName)) {
    return true;
  }
  if (accountEmail?.trim() && personMatchesCandidate({ address: accountEmail }, candidateName)) {
    return true;
  }
  for (const identity of ownIdentities) {
    if (
      personMatchesCandidate(
        { name: identity.display_name, address: identity.email },
        candidateName,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function filterMissingRecipientSuggestions(
  candidateName: string,
  suggestions: readonly RecipientSuggestion[],
  existingRecipients: readonly string[],
  ownIdentities: readonly Pick<MailIdentityResource, 'email' | 'display_name'>[],
  accountEmail?: string,
  limit = 8,
): RecipientSuggestion[] {
  const taken = new Set<string>();
  for (const entry of existingRecipients) {
    const addr = parseRecipientEntry(entry).address.toLowerCase();
    if (addr) taken.add(addr);
  }
  for (const identity of ownIdentities) {
    const addr = identity.email.trim().toLowerCase();
    if (addr) taken.add(addr);
  }
  if (accountEmail?.trim()) {
    taken.add(accountEmail.trim().toLowerCase());
  }
  return suggestions
    .filter((item) => {
      const addr = item.address.trim().toLowerCase();
      if (!addr || taken.has(addr)) return false;
      return personMatchesCandidate(
        { name: item.name, address: item.address, aliases: item.aliases },
        candidateName,
        { allowPrefix: true },
      );
    })
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Check 3: Empty subject (send / schedule-send time only)
// ---------------------------------------------------------------------------

export function detectEmptySubject(subject: string): boolean {
  return subject.trim() === '';
}

// ---------------------------------------------------------------------------
// Check 4: Relative-day scheduled send (Compose Schedule Send only)
// ---------------------------------------------------------------------------

const RELATIVE_DAY_RE =
  /\b(this\s+(?:morning|afternoon|evening)|today|tonight|tomorrow|yesterday)\b/iu;

export function detectRelativeDaySchedule(input: {
  readonly text: string;
  readonly deliverAt: Date;
  readonly zone: string;
  readonly now?: Date;
}): { readonly matchedPhrase: string; readonly deliverDate: string; readonly nowDate: string } | null {
  const { text, deliverAt, zone, now = new Date() } = input;
  if (!text.trim()) return null;
  const nowDate = instantToWallClock(now, zone).slice(0, 10);
  const deliverDate = instantToWallClock(deliverAt, zone).slice(0, 10);
  if (deliverDate === nowDate) return null;

  const match = RELATIVE_DAY_RE.exec(text);
  if (!match) return null;
  const matchedPhrase = match[1]!.replace(/\s+/gu, ' ').toLowerCase();
  return { matchedPhrase, deliverDate, nowDate };
}

// ---------------------------------------------------------------------------
// Unified evaluator
// ---------------------------------------------------------------------------

export interface EvaluateSendChecksInput {
  readonly enabled: boolean;
  readonly phase: 'live' | 'send' | 'schedule';
  readonly plain: boolean;
  readonly bodyHTML: string;
  readonly bodyText: string;
  readonly subject: string;
  readonly existingRecipients: readonly string[];
  readonly ownIdentities: readonly Pick<MailIdentityResource, 'email' | 'display_name'>[];
  readonly ownName: string;
  readonly accountEmail?: string;
  readonly hasRegularAttachments: boolean;
  readonly hasPendingUploads: boolean;
  readonly hasFilledCalendarInvite: boolean;
  readonly insertedShareURLs?: ReadonlySet<string>;
  readonly appOrigin?: string;
  readonly suggestionsByCandidate: ReadonlyMap<string, readonly RecipientSuggestion[]>;
  readonly dismissedKeys: ReadonlySet<string>;
  readonly deliverAt?: Date;
  readonly zone: string;
  readonly now?: Date;
}

export function evaluateSendChecks(input: EvaluateSendChecksInput): SendCheck[] {
  if (!input.enabled) return [];

  const analysis = extractComposeAnalysis({
    plain: input.plain,
    bodyHTML: input.bodyHTML,
    bodyText: input.bodyText,
    insertedShareURLs: input.insertedShareURLs,
    appOrigin: input.appOrigin,
  });

  const checks: SendCheck[] = [];

  if (!input.dismissedKeys.has('forgotten_attachment')) {
    const attachmentSatisfied =
      input.hasRegularAttachments ||
      input.hasPendingUploads ||
      analysis.hasInlineImage ||
      analysis.hasDriveShareLink ||
      input.hasFilledCalendarInvite;
    if (detectForgottenAttachment(analysis.text, attachmentSatisfied)) {
      checks.push({
        kind: 'forgotten_attachment',
        dismissKey: 'forgotten_attachment',
      });
    }
  }

  const candidates = extractNamedRecipientCandidates(analysis.text);
  for (const candidateName of candidates) {
    const candidateKey = normalizeForRecipientMatch(candidateName);
    const dismissKey = candidateDismissKey(candidateName);
    if (input.dismissedKeys.has(dismissKey)) continue;
    if (
      isCandidateAlreadyCovered(
        candidateName,
        input.existingRecipients,
        input.ownIdentities,
        input.ownName,
        input.accountEmail,
      )
    ) {
      continue;
    }
    const rawSuggestions = input.suggestionsByCandidate.get(candidateKey);
    if (!rawSuggestions || rawSuggestions.length === 0) continue;
    const matches = filterMissingRecipientSuggestions(
      candidateName,
      rawSuggestions,
      input.existingRecipients,
      input.ownIdentities,
      input.accountEmail,
    );
    if (matches.length > 0) {
      checks.push({
        kind: 'missing_recipient',
        dismissKey,
        candidateName,
        candidateKey,
        matches,
      });
    }
  }

  if (
    (input.phase === 'send' || input.phase === 'schedule') &&
    !input.dismissedKeys.has('empty_subject') &&
    detectEmptySubject(input.subject)
  ) {
    checks.push({
      kind: 'empty_subject',
      dismissKey: 'empty_subject',
    });
  }

  if (
    input.phase === 'schedule' &&
    input.deliverAt &&
    !input.dismissedKeys.has('relative_day_schedule')
  ) {
    const rel = detectRelativeDaySchedule({
      text: analysis.text,
      deliverAt: input.deliverAt,
      zone: input.zone,
      now: input.now,
    });
    if (rel) {
      checks.push({
        kind: 'relative_day_schedule',
        dismissKey: 'relative_day_schedule',
        matchedPhrase: rel.matchedPhrase,
        deliverAt: input.deliverAt,
      });
    }
  }

  return checks;
}
