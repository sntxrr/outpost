import type { MailIdentity } from '../identities';
import { wallClockParts } from '../time-presets';
import { toAddress } from './drafts';
import { addressOf } from './recipient-field';
import type { RecipientSuggestion } from './recipient-suggestions';
import { signatureSeparator } from './signature';

export {
  clearAllSessionDismissals,
  clearSessionDismissals,
  getSessionDismissals,
  recordSessionDismissal,
} from './send-check-dismissals';

export const SEND_CHECKS_DEBOUNCE_MS = 600;

export type SendCheck =
  | {
      kind: 'forgotten_attachment';
      dismissKey: 'forgotten_attachment';
    }
  | {
      kind: 'missing_recipient';
      dismissKey: string;
      /** Display name extracted from the draft (e.g. "Sarah" or "Sarah Chen"). */
      candidateName: string;
      /** Normalized lowercased key used for session dismissal scoping. */
      candidateKey: string;
      /** Matching Contacts / recent correspondents not already on the message or own identities. */
      matches: RecipientSuggestion[];
    }
  | {
      kind: 'empty_subject';
      dismissKey: 'empty_subject';
    }
  | {
      kind: 'relative_day_schedule';
      dismissKey: 'relative_day_schedule';
      matchedPhrase: string;
      deliverAt: Date;
    };

export interface ComposeTextAnalysis {
  /** Newly written text only, with signatures and quoted blocks stripped. */
  text: string;
  /** True when the newly written HTML body contains an inline image outside signatures/quotes. */
  hasInlineImage: boolean;
  /** True when the newly written body contains an inserted Outpost Drive Share Link. */
  hasDriveShareLink: boolean;
}

const FORWARD_MARKER_PATTERNS = [
  /^-{3,}\s*forwarded message\s*-{3,}$/iu,
  /^-{3,}\s*original message\s*-{3,}$/iu,
  /^begin forwarded message:$/iu,
];

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);

// Outpost Drive Share Links use `/s/<token>` on the current Outpost origin (or relative path).
const SHARE_LINK_PATH_RE = /^\/s\/[A-Za-z0-9_-]{4,}$/u;
const SHARE_LINK_CANDIDATE_RE = /(?:https?:\/\/[^\s<>()]+|(?:^|(?<=[\s<(\[]))\/s\/[A-Za-z0-9_-]{4,})(?=$|[\s<>().,;!?'"\]])/giu;

function resolveAppOrigin(appOrigin?: string): string {
  if (appOrigin !== undefined) return appOrigin;
  return typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
}

function isForwardMarkerLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return FORWARD_MARKER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function firstLineOf(text: string): string {
  const trimmed = text.trimStart();
  const nl = trimmed.indexOf('\n');
  return nl >= 0 ? trimmed.slice(0, nl).trim() : trimmed.trim();
}

export function isDriveShareLinkURL(
  rawURL: string | null | undefined,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): boolean {
  const trimmed = (rawURL ?? '').trim();
  if (!trimmed) return false;
  if (insertedShareURLs?.has(trimmed)) return true;
  if (SHARE_LINK_PATH_RE.test(trimmed)) return true;
  const expectedOrigin = resolveAppOrigin(appOrigin);
  if (!expectedOrigin) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === expectedOrigin &&
      SHARE_LINK_PATH_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

function containsDriveShareLinkText(
  text: string,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): boolean {
  if (insertedShareURLs && insertedShareURLs.size > 0) {
    for (const url of insertedShareURLs) {
      if (url && text.includes(url)) return true;
    }
  }
  SHARE_LINK_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHARE_LINK_CANDIDATE_RE.exec(text)) !== null) {
    if (isDriveShareLinkURL(match[0], insertedShareURLs, appOrigin)) return true;
  }
  return false;
}

function isQuotedParagraphHTML(el: Element): boolean {
  return (el.tagName === 'P' || el.tagName === 'DIV') && (el.textContent ?? '').trimStart().startsWith('>');
}

function isWroteAttributionText(text: string): boolean {
  return /wrote:\s*$/iu.test(text.trim());
}

function extractTextWithNewlines(root: Node): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    if (node.tagName === 'STYLE' || node.tagName === 'SCRIPT') return;
    const isBlock = BLOCK_TAGS.has(node.tagName);
    if (isBlock) parts.push('\n');
    node.childNodes.forEach(walk);
    if (isBlock) parts.push('\n');
  };
  root.childNodes.forEach(walk);
  return parts
    .join('')
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function stripHTMLToNewlyWritten(
  bodyHTML: string,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): ComposeTextAnalysis {
  if (!bodyHTML.trim()) {
    return { text: '', hasInlineImage: false, hasDriveShareLink: false };
  }
  const doc = new DOMParser().parseFromString(bodyHTML, 'text/html');
  const root = doc.body;

  // 1. Strip signature blocks and Gmail-style quote wrappers.
  for (const el of Array.from(root.querySelectorAll('[data-signature], .gmail_quote'))) {
    el.remove();
  }

  // 2. Strip inline forwarded message blocks (marker element and everything after it).
  const topChildren = Array.from(root.children);
  for (let i = 0; i < topChildren.length; i += 1) {
    const child = topChildren[i]!;
    if (isForwardMarkerLine(firstLineOf(extractTextWithNewlines(child)))) {
      for (let j = i; j < topChildren.length; j += 1) {
        topChildren[j]!.remove();
      }
      break;
    }
  }

  // 3. Strip reply attribution lines ("On ..., Bob wrote:") immediately preceding a blockquote
  //    or a plain-text-converted "> ..." quoted paragraph.
  const remainingChildren = Array.from(root.children);
  for (let i = 0; i < remainingChildren.length; i += 1) {
    const child = remainingChildren[i]!;
    const next = remainingChildren[i + 1];
    if (
      (child.tagName === 'P' || child.tagName === 'DIV') &&
      next &&
      (next.tagName === 'BLOCKQUOTE' || isQuotedParagraphHTML(next)) &&
      isWroteAttributionText(child.textContent ?? '')
    ) {
      child.remove();
    }
  }

  // 4. Strip all blockquotes (inline quoted replies at any depth) and "> ..." quoted paragraphs.
  for (const bq of Array.from(root.querySelectorAll('blockquote'))) {
    bq.remove();
  }
  for (const child of Array.from(root.children)) {
    if (isQuotedParagraphHTML(child)) {
      child.remove();
    }
  }

  // 5. Inspect remaining newly written DOM for inline images and Drive Share Links.
  const hasInlineImage = root.querySelector('img') !== null;
  let hasDriveShareLink = false;
  for (const anchor of Array.from(root.querySelectorAll('a[href]'))) {
    if (isDriveShareLinkURL(anchor.getAttribute('href'), insertedShareURLs, appOrigin)) {
      hasDriveShareLink = true;
      break;
    }
  }

  const text = extractTextWithNewlines(root);
  if (!hasDriveShareLink && text) {
    hasDriveShareLink = containsDriveShareLinkText(text, insertedShareURLs, appOrigin);
  }
  return { text, hasInlineImage, hasDriveShareLink };
}

function nextNonEmptyLine(lines: readonly string[], startIndex: number): string | undefined {
  for (let i = startIndex; i < lines.length; i += 1) {
    if (lines[i]!.trim() !== '') return lines[i];
  }
  return undefined;
}

function stripPlainTextToNewlyWritten(
  bodyText: string,
  insertedShareURLs?: ReadonlySet<string>,
  appOrigin?: string,
): ComposeTextAnalysis {
  if (!bodyText.trim()) {
    return { text: '', hasInlineImage: false, hasDriveShareLink: false };
  }
  const lines = bodyText.replace(/\r\n?/gu, '\n').split('\n');
  const kept: string[] = [];
  let inSignature = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    // Forwarded message marker drops this line and everything below it.
    if (isForwardMarkerLine(line)) {
      break;
    }

    // Standard RFC 3676 signature delimiter "-- ".
    if (line === signatureSeparator) {
      inSignature = true;
      continue;
    }

    // Inline quoted line ("> ...").
    if (trimmed.startsWith('>')) {
      inSignature = false;
      continue;
    }

    if (inSignature) {
      // A signature ends when an inline reply quote starts ("... wrote:" + ">").
      if (isWroteAttributionText(line) && (nextNonEmptyLine(lines, i + 1)?.trimStart().startsWith('>') ?? false)) {
        inSignature = false;
      }
      continue;
    }

    // Reply attribution line immediately before a ">" quoted block.
    if (isWroteAttributionText(line)) {
      const next = nextNonEmptyLine(lines, i + 1);
      if (next?.trimStart().startsWith('>')) {
        continue;
      }
    }

    // Two-line wrapped "On <date> ... <sender>\nwrote:" before a ">" quoted block.
    if (
      /^on\s+.+/iu.test(trimmed) &&
      i + 1 < lines.length &&
      /^wrote:\s*$/iu.test(lines[i + 1]!.trim()) &&
      (nextNonEmptyLine(lines, i + 2)?.trimStart().startsWith('>') ?? false)
    ) {
      i += 1;
      continue;
    }

    kept.push(line);
  }

  const text = kept.join('\n').replace(/\n{3,}/gu, '\n\n').trim();
  return {
    text,
    hasInlineImage: false,
    hasDriveShareLink: text ? containsDriveShareLinkText(text, insertedShareURLs, appOrigin) : false,
  };
}

/**
 * Extracts newly written prose and attachment-satisfaction signals from the active
 * Compose body, stripping signatures, collapsed quotes (already outside body),
 * inline quoted blocks/lines, and forwarded message headers.
 */
export function extractComposeAnalysis(input: {
  plain: boolean;
  bodyHTML: string;
  bodyText: string;
  insertedShareURLs?: ReadonlySet<string>;
  appOrigin?: string;
}): ComposeTextAnalysis {
  return input.plain
    ? stripPlainTextToNewlyWritten(input.bodyText, input.insertedShareURLs, input.appOrigin)
    : stripHTMLToNewlyWritten(input.bodyHTML, input.insertedShareURLs, input.appOrigin);
}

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

// Preceding phrases where "attached" is idiomatic / emotional rather than a file.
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
  return normalizeApostrophes(value)
    .toLowerCase()
    .match(/[a-z]+(?:'[a-z]+)?/gu) ?? [];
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

/**
 * Detects English attachment-intent wording in newly written text with a ~3-word
 * negation window. Returns false whenever the draft is already satisfied by a
 * file attachment, Drive attachment, inline image, Drive Share Link, or filled
 * Calendar invite.
 */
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

// Matches a single name token: either capitalized ("Sarah", "O'Connor", "Jean-Luc")
// or lowercase ("sarah") when permitted after unambiguous add/CC verbs.
const CAPITALIZED_WORD_RE = /^@?(\p{Lu}[\p{L}'’-]{1,29})$/u;
const LOWERCASE_WORD_RE = /^@?(\p{Ll}{2,29})$/u;

// Explicit add/CC trigger phrases placed directly BEFORE a name (or name list).
// Ambiguous verbs ("adding", "pulling in", "bringing in", "copying") require either
// a capitalized name or an explicit recipient tail ("to cc", "on this", "here") so
// ordinary phrases like "added sales tax" or "added support for SSO" never fire.
const ADD_CC_PREFIX_TRIGGERS: readonly {
  pattern: RegExp;
  allowLowercaseFirst: boolean;
  lowercaseRequiresRecipientTail?: boolean;
  requireRecipientTail?: boolean;
}[] = [
  // "adding Sarah", "added Sarah Chen", "adding sarah to cc"
  { pattern: /\b(?:adding|added)\s+(?:in\s+)?/giu, allowLowercaseFirst: true, lowercaseRequiresRecipientTail: true },
  // "looping in Sarah", "looping in sarah"
  { pattern: /\b(?:looping|looped)\s+in\s+/giu, allowLowercaseFirst: true },
  // "pulling in David", "bringing in Alex", "roping in Maya"
  { pattern: /\b(?:pulling|pulled|bringing|brought|roping|roped)\s+in\s+/giu, allowLowercaseFirst: true, lowercaseRequiresRecipientTail: true },
  // "cc'ing Sarah", "ccing David", "cc-ing Alex", "cc'd Maya", "cced Sam", "cc: Sarah"
  { pattern: /\b(?:cc['’-]?ing|cc['’]?d|cced|cc:)\s+/giu, allowLowercaseFirst: true },
  // "copying Sarah", "copying in David", "copied Alex"
  { pattern: /\b(?:copying|copied)\s+(?:in\s+)?/giu, allowLowercaseFirst: true, lowercaseRequiresRecipientTail: true },
  // "I'll cc Sarah", "let me cc David", "to cc Alex" (capitalized name only to avoid false triggers)
  { pattern: /\b(?:(?:i(?:'ll|’ll|\s+will)|we(?:'ll|’ll|\s+will)|let\s+me|to|also)\s+)?cc\s+/giu, allowLowercaseFirst: false },
  // "including Sarah on this / in the thread / here / to cc"
  { pattern: /\b(?:including|included)\s+/giu, allowLowercaseFirst: false, requireRecipientTail: true },
  // "+Sarah", "+ Sarah Chen" at start of text or after whitespace / opening bracket
  { pattern: /(?:^|[\s([,;])\+\s*/gu, allowLowercaseFirst: false },
];

// Split phrasal verb: "looping Sarah in", "pulling David and Alex in", "bringing Maya in"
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
  // Possessives ("adding Sarah's notes", "copying David's slides") refer to a thing, not adding a recipient.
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

  // Optional capitalized surname (e.g. "Sarah Chen"), never crossing punctuation or newlines.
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
): { names: string[]; consumed: number } {
  const names: string[] = [];
  let offset = 0;

  const first = parseSingleName(rest, allowLowercaseFirst);
  if (!first) return { names, consumed: 0 };
  names.push(first.name);
  offset += first.consumed;

  // Parse additional names separated by ", ", " and ", ", and ", or " & ".
  while (offset < rest.length && names.length < 5) {
    const sepMatch = /^(?:[ \t]*,[ \t]*(?:(?:and|&)[ \t]+)?|[ \t]+(?:and|&)[ \t]+)/iu.exec(rest.slice(offset));
    if (!sepMatch) break;
    const next = parseSingleName(rest.slice(offset + sepMatch[0].length), allowLowercaseFirst);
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

/**
 * Extracts explicit add/CC recipient candidate names from newly written text.
 * Skips greetings ("Hi Sarah"), casual mentions ("I talked to Sarah"), and common stopwords.
 */
export function extractNamedRecipientCandidates(text: string): string[] {
  if (!text.trim()) return [];
  const found: { index: number; name: string; key: string }[] = [];

  for (const trigger of ADD_CC_PREFIX_TRIGGERS) {
    trigger.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = trigger.pattern.exec(text)) !== null) {
      const startAfterTrigger = match.index + match[0].length;
      // Don't match negated add/CC statements like "not adding Sarah" or "without cc'ing David".
      const clauseBefore = text.slice(Math.max(0, match.index - 40), match.index).split(/[.!?;\n,]+/u).pop() ?? '';
      if (hasPrecedingNegation(clauseBefore, 2)) continue;

      const rest = text.slice(startAfterTrigger);
      const parsed = parseNameList(rest, trigger.allowLowercaseFirst);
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
    const clauseBefore = text.slice(Math.max(0, splitMatch.index - 40), splitMatch.index).split(/[.!?;\n,]+/u).pop() ?? '';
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

/**
 * True when a candidate name matches a person's display name, aliases, or email local-part.
 * Every word in the candidate must match either a display-name/alias word prefix or an email
 * local-part token (exact or prefix when >= 3 chars).
 */
export function personMatchesCandidate(
  person: { name?: string; address?: string; aliases?: readonly string[] },
  candidateName: string,
  options: { allowPrefix?: boolean } = {},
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
      nameTokens.some((word) => word === token || (allowPrefix && token.length >= 3 && word.startsWith(token))),
    )
  ) {
    return true;
  }
  if (
    localTokens.length > 0 &&
    candidateTokens.every((token) =>
      localTokens.some((part) => part === token || (allowPrefix && token.length >= 3 && part.startsWith(token))),
    )
  ) {
    return true;
  }
  return false;
}

/**
 * True when the named candidate is already present in To/Cc/Bcc OR matches one of the
 * User's own Sending Identities / profile name.
 */
export function isCandidateAlreadyCovered(
  candidateName: string,
  existingRecipients: readonly string[],
  ownIdentities: readonly Pick<MailIdentity, 'email' | 'display_name'>[],
  ownName: string,
  accountEmail?: string,
): boolean {
  for (const entry of existingRecipients) {
    const parsed = toAddress(entry);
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
    if (personMatchesCandidate({ name: identity.display_name, address: identity.email }, candidateName)) {
      return true;
    }
  }
  return false;
}

/**
 * Filters `/api/v1/mail/recipient-suggestions` results for a candidate name:
 * excludes existing To/Cc/Bcc recipients, excludes own identities, and requires a real
 * name/alias/local-part match for the candidate.
 */
export function filterMissingRecipientSuggestions(
  candidateName: string,
  suggestions: readonly RecipientSuggestion[],
  existingRecipients: readonly string[],
  ownIdentities: readonly Pick<MailIdentity, 'email' | 'display_name'>[],
  accountEmail?: string,
  limit = 8,
): RecipientSuggestion[] {
  const taken = new Set<string>();
  for (const entry of existingRecipients) {
    const addr = addressOf(entry).toLowerCase();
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

/**
 * Detects relative-day wording in newly written text when `deliverAt` lands on a
 * different calendar day from `now` in the User's preferred timezone (`zone`).
 */
export function detectRelativeDaySchedule(input: {
  text: string;
  deliverAt: Date;
  zone: string;
  now?: Date;
}): { matchedPhrase: string; deliverDate: string; nowDate: string } | null {
  const { text, deliverAt, zone, now = new Date() } = input;
  if (!text.trim()) return null;
  const nowDate = wallClockParts(now, zone).date;
  const deliverDate = wallClockParts(deliverAt, zone).date;
  if (deliverDate === nowDate) return null;

  const match = RELATIVE_DAY_RE.exec(text);
  if (!match) return null;
  const matchedPhrase = match[1]!.replace(/\s+/gu, ' ').toLowerCase();
  return { matchedPhrase, deliverDate, nowDate };
}

// ---------------------------------------------------------------------------
// Unified evaluator & session dismissal memory
// ---------------------------------------------------------------------------

export interface EvaluateSendChecksInput {
  enabled: boolean;
  phase: 'live' | 'send' | 'schedule';
  plain: boolean;
  bodyHTML: string;
  bodyText: string;
  subject: string;
  existingRecipients: readonly string[];
  ownIdentities: readonly Pick<MailIdentity, 'email' | 'display_name'>[];
  ownName: string;
  accountEmail?: string;
  hasRegularAttachments: boolean;
  hasPendingUploads: boolean;
  hasFilledCalendarInvite: boolean;
  insertedShareURLs?: ReadonlySet<string>;
  appOrigin?: string;
  /**
   * Resolved suggestions per normalized candidate key (`normalizeForRecipientMatch(name)`).
   * Missing/undefined entries represent in-flight or errored lookups and fail open (no warning).
   */
  suggestionsByCandidate: ReadonlyMap<string, readonly RecipientSuggestion[]>;
  dismissedKeys: ReadonlySet<string>;
  deliverAt?: Date;
  zone: string;
  now?: Date;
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

  // 1. Forgotten attachment (live + send + schedule)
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

  // 2. Named-but-missing recipient (live + send + schedule, fail-open when unresolved)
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
    // Fail open if lookup is in-flight, not yet fetched, or errored.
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

  // 3. Empty subject (send + schedule time ONLY)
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

  // 4. Relative-day scheduled send (Compose Schedule Send ONLY)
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
