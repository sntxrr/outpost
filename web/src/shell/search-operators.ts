/*
 * Pure client-side parser, auto-scoping resolver, autocomplete engine, and
 * chip-synchronization helpers for Unified Search typed operators.
 *
 * Scoped strictly to the operators the Mail, Drive, Notes, and Tasks backends
 * actually parse (`internal/mail/search_query.go`,
 * `internal/drive/search_query.go`, `internal/drive/notes_search.go`,
 * `internal/tasks/search_query.go`).
 */
import { foldTagPrefix, normalizeCanonicalTag } from '../lib/tags';
import type { SearchPillar } from './search-entries';

export interface SearchLexeme {
  /** Exact slice from the input string (including leading `-` and quotes). */
  raw: string;
  /** Lexeme text with leading `-` and outer quote wrappers stripped when `quoted`. */
  text: string;
  quoted: boolean;
  negated: boolean;
  start: number;
  end: number;
}

export interface ParsedOperator {
  /** Exact token as typed in the query, e.g. `-from:samira` or `folder:"Project notes"`. */
  raw: string;
  /** Lowercased operator key (`from`, `to`, `is`, `has`, `type`, `ext`, `in`, `include`, `folder`, `account`, `before`, `after`, `with`, `tag`). */
  key: string;
  /** Unquoted value as written (trimmed). */
  value: string;
  /** Canonical normalized value (lowercase alias for enum/type/ext/tag, original value for free-form text). */
  canonicalValue: string;
  quoted: boolean;
  negated: boolean;
  start: number;
  end: number;
  /** Pillars whose backend natively parses this operator + value + negation. */
  pillars: readonly SearchPillar[];
  /** Set when exactly one Pillar supports this operator. */
  exclusivePillar?: SearchPillar;
}

export interface ParsedQueryOperators {
  tokens: SearchLexeme[];
  operators: ParsedOperator[];
  /**
   * Intersection of Pillars that support every recognized operator (and any
   * incomplete exclusive key like `from:` or `type:`), filtered by
   * `searchablePillars`. `undefined` when no operator narrows Pillars or when
   * operators conflict across disjoint Pillars.
   */
  allowedPillars: SearchPillar[] | undefined;
  /**
   * Single Pillar to auto-scope to when `allowedPillars` narrows to exactly one
   * enabled Pillar.
   */
  autoScope: SearchPillar | undefined;
}

export interface SearchMailAccount {
  id: string;
  name: string;
  email: string;
}

export interface SearchTagSuggestion {
  path: string;
  count: number;
  note_count?: number;
  task_count?: number;
  drive_count?: number;
}

export interface ActiveTagQuery {
  /** Raw prefix typed after `#` or `tag:` (empty string for bare `#`, `-#`, `tag:`, `-tag:`). */
  prefix: string;
  negated: boolean;
  trigger: 'hash' | 'operator';
  replaceStart: number;
  replaceEnd: number;
}

export interface AppScopeSpec {
  pillar: SearchPillar;
  /** Canonical lowercase value after `in:`, e.g. `email`, `calendar`. */
  value: string;
  /** Additional lowercase aliases that match this app scope (e.g. `mail` for `email`). */
  aliases?: readonly string[];
  description: string;
}

export const APP_SCOPE_SPECS: readonly AppScopeSpec[] = [
  { pillar: 'mail', value: 'mail', aliases: ['email'], description: 'Search in Mail' },
  { pillar: 'calendar', value: 'calendar', description: 'Search in Calendar' },
  { pillar: 'contacts', value: 'contacts', description: 'Search in Contacts' },
  { pillar: 'tasks', value: 'tasks', description: 'Search in Tasks' },
  { pillar: 'drive', value: 'drive', description: 'Search in Drive' },
  { pillar: 'notes', value: 'notes', description: 'Search in Notes' },
];

export interface SearchFilterPill {
  id: string;
  /** Raw token preserved in the composed query sent to backends and URLs. */
  token: string;
  /** Unified lowercase no-space label rendered in the pill (e.g. `from:samira`, `has:attachments`). */
  label: string;
  operator: ParsedOperator;
}

export interface ParseOperatorOptions {
  mailAccounts?: readonly SearchMailAccount[];
  scope?: SearchPillar;
  /** When true (e.g. committed Mail-only `?q=` chips), treat any non-role `in:<val>` as a Mail account filter. */
  acceptAnyMailInAccount?: boolean;
}

export interface OperatorSuggestion {
  id: string;
  /** Text displayed as the primary label, e.g. `is:unread` or `from:`. */
  label: string;
  /** Short description shown below the label, e.g. `Email · Unread messages`. */
  description: string;
  /** Text to splice into the search input in place of `[replaceStart, replaceEnd]`. */
  insertText: string;
  /** Character span in the original search string replaced by `insertText`. */
  replaceStart: number;
  replaceEnd: number;
  /** True when `insertText` is a complete operator (e.g. `is:unread `) rather than a prefix awaiting a value (`from:`). */
  complete: boolean;
  pillar: SearchPillar;
  /** When set, selecting this suggestion converts the token into a Pillar scope pill rather than keeping it as query text. */
  scopePillar?: SearchPillar;
  /** True when this suggestion comes from live `#tag` / `tag:` autocomplete. */
  isTag?: boolean;
}

export interface OperatorSuggestionsResult {
  /**
   * - `'value'`: user typed an incomplete `key:` or `key:partial` enum operator
   *   (promote suggestions to the top of the dropdown so Enter/Tab completes it).
   * - `'key'`: user typed a partial operator keyword without `:` (show below
   *   Pillar hits so plain text Enter stays intact).
   * - `'starter'`: scoped to Mail/Drive/Notes with an empty query (show quiet
   *   discoverable filter starters).
   * - `'none'`: no operator suggestions.
   */
  mode: 'none' | 'starter' | 'key' | 'value';
  suggestions: OperatorSuggestion[];
}

export interface OperatorValueSpec {
  value: string;
  description: string;
  pillars: readonly SearchPillar[];
  negatablePillars: readonly SearchPillar[];
}

export interface OperatorKeySpec {
  key: string;
  description: string;
  /** Hint suffix shown for free-form keys (e.g. `sender`, `YYYY-MM-DD`). */
  placeholder?: string;
  pillars: readonly SearchPillar[];
  negatablePillars: readonly SearchPillar[];
  /** Fixed enum values when the backend only accepts known keywords/categories. */
  values?: readonly OperatorValueSpec[];
}

const MAIL_ROLE_ALIASES: Record<string, string> = {
  inbox: 'inbox',
  drafts: 'drafts',
  draft: 'drafts',
  sent: 'sent',
  archive: 'archive',
  trash: 'trash',
  bin: 'trash',
  spam: 'spam',
  junk: 'spam',
  snoozed: 'snoozed',
};

function resolveAppScopeValue(lower: string): SearchPillar | undefined {
  for (const app of APP_SCOPE_SPECS) {
    if (app.value === lower || app.aliases?.includes(lower)) {
      return app.pillar;
    }
  }
  return undefined;
}

function matchesAppScopePrefix(lowerPartial: string, searchablePillars?: readonly SearchPillar[]): boolean {
  for (const app of APP_SCOPE_SPECS) {
    if (searchablePillars && !searchablePillars.includes(app.pillar)) continue;
    if (app.value.startsWith(lowerPartial) || app.aliases?.some((alias) => alias.startsWith(lowerPartial))) {
      return true;
    }
  }
  return false;
}

/**
 * Matches a leading top-level app scope token such as `in:contacts` or `in:mail`
 * (case-insensitive) when enabled in `searchablePillars`.
 */
export function matchLeadingAppScope(
  raw: string,
  searchablePillars: readonly SearchPillar[],
  requireTrailingSpace: boolean,
): { pillar: SearchPillar; rest: string } | null {
  const pattern = requireTrailingSpace
    ? /^\s*in:([a-z]+)\s+([\s\S]*)$/i
    : /^\s*in:([a-z]+)$/i;
  const match = raw.match(pattern);
  if (!match) return null;
  const pillar = resolveAppScopeValue(match[1]!.toLowerCase());
  if (!pillar || !searchablePillars.includes(pillar)) return null;
  return { pillar, rest: match[2] ?? '' };
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function matchesMailAccount(value: string, mailAccounts?: readonly SearchMailAccount[]): boolean {
  if (!mailAccounts || mailAccounts.length === 0) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const folded = asciiLower(trimmed);
  return mailAccounts.some((acct) =>
    acct.id === trimmed
    || asciiLower(acct.email.trim()) === folded
    || asciiLower(acct.name.trim()) === folded,
  );
}

function formatMailAccountInToken(
  account: SearchMailAccount,
  allAccounts: readonly SearchMailAccount[],
  avoidAppScopes: boolean,
): { rawValue: string; tokenValue: string } {
  const trimmedName = account.name.trim();
  const lowerName = trimmedName.toLowerCase();
  const duplicateName = lowerName !== ''
    && allAccounts.filter((item) => item.name.trim().toLowerCase() === lowerName).length > 1;
  const collidesWithRole = lowerName in MAIL_ROLE_ALIASES
    || lowerName === 'anywhere'
    || lowerName === 'all'
    || lowerName === 'hidden';
  const collidesWithApp = avoidAppScopes && resolveAppScopeValue(lowerName) !== undefined;
  const usableName = lowerName !== '' && !lowerName.includes('"') && !duplicateName && !collidesWithRole && !collidesWithApp;
  // SQLite COLLATE NOCASE only folds ASCII A-Z, so preserve original casing
  // when an account name contains non-ASCII letters (e.g. "Ärbeit").
  const formattedName = /^[\x00-\x7f]*$/.test(trimmedName) ? lowerName : trimmedName;
  const trimmedEmail = account.email.trim();
  const formattedEmail = /^[\x00-\x7f]*$/.test(trimmedEmail) ? trimmedEmail.toLowerCase() : trimmedEmail;
  const rawValue = usableName
    ? formattedName
    : (formattedEmail !== '' && !formattedEmail.includes('"') ? formattedEmail : account.id);
  const tokenValue = /\s/.test(rawValue) ? `"${rawValue}"` : rawValue;
  return { rawValue, tokenValue };
}

export const DRIVE_TYPE_ALIASES: Record<string, string> = {
  folder: 'folder',
  folders: 'folder',
  dir: 'folder',
  directory: 'folder',
  file: 'file',
  files: 'file',
  image: 'image',
  images: 'image',
  photo: 'image',
  photos: 'image',
  video: 'video',
  videos: 'video',
  audio: 'audio',
  audios: 'audio',
  music: 'audio',
  pdf: 'pdf',
  pdfs: 'pdf',
  document: 'document',
  documents: 'document',
  doc: 'document',
  docs: 'document',
  markdown: 'markdown',
  md: 'markdown',
  spreadsheet: 'spreadsheet',
  spreadsheets: 'spreadsheet',
  presentation: 'presentation',
  presentations: 'presentation',
  text: 'text',
  txt: 'text',
  code: 'code',
  archive: 'archive',
  archives: 'archive',
  other: 'other',
};

export const DRIVE_TYPE_LABELS: Record<string, string> = {
  folder: 'Folders',
  file: 'Files',
  image: 'Images',
  video: 'Video',
  audio: 'Audio',
  pdf: 'PDF',
  document: 'Documents',
  markdown: 'Markdown',
  spreadsheet: 'Spreadsheets',
  presentation: 'Presentations',
  text: 'Text',
  code: 'Code',
  archive: 'Archives',
  other: 'Other',
};

const DRIVE_TYPE_VALUES: readonly OperatorValueSpec[] = [
  { value: 'pdf', description: 'PDF documents', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'image', description: 'Images and photos', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'document', description: 'Documents', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'markdown', description: 'Markdown files', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'folder', description: 'Folders', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'spreadsheet', description: 'Spreadsheets', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'presentation', description: 'Presentations', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'video', description: 'Videos', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'audio', description: 'Audio files', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'code', description: 'Source code files', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'text', description: 'Plain text files', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'archive', description: 'Archive files', pillars: ['drive'], negatablePillars: ['drive'] },
  { value: 'file', description: 'Files only', pillars: ['drive'], negatablePillars: ['drive'] },
];

export const OPERATOR_SPECS: readonly OperatorKeySpec[] = [
  {
    key: 'from',
    description: 'Sender name or email address',
    placeholder: 'sender',
    pillars: ['mail'],
    negatablePillars: ['mail'],
  },
  {
    key: 'to',
    description: 'Recipient name or email address',
    placeholder: 'recipient',
    pillars: ['mail'],
    negatablePillars: ['mail'],
  },
  {
    key: 'has',
    description: 'Messages with attachments',
    pillars: ['mail'],
    negatablePillars: ['mail'],
    values: [
      { value: 'attachments', description: 'Messages with attachments', pillars: ['mail'], negatablePillars: ['mail'] },
    ],
  },
  {
    key: 'is',
    description: 'Item state',
    pillars: ['mail', 'drive', 'tasks'],
    negatablePillars: ['mail', 'tasks'],
    values: [
      { value: 'unread', description: 'Unread messages', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'read', description: 'Read messages', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'flagged', description: 'Starred messages', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'starred', description: 'Starred Drive items', pillars: ['drive'], negatablePillars: [] },
      { value: 'hidden', description: 'Hidden dotfiles only', pillars: ['drive'], negatablePillars: [] },
      { value: 'trash', description: 'Items in Drive Trash', pillars: ['drive'], negatablePillars: [] },
      { value: 'open', description: 'Open tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'done', description: 'Finished tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'blocked', description: 'Blocked tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'recurring', description: 'Repeating tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
    ],
  },
  {
    key: 'in',
    description: 'Folder role, Archive, or Trash scope',
    pillars: ['mail', 'drive', 'tasks'],
    negatablePillars: ['mail', 'tasks'],
    values: [
      { value: 'inbox', description: 'Messages in Inbox', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'sent', description: 'Messages in Sent', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'drafts', description: 'Messages in Drafts', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'archive', description: 'Items in Archive', pillars: ['mail', 'tasks'], negatablePillars: ['mail', 'tasks'] },
      { value: 'trash', description: 'Items in Trash', pillars: ['mail', 'drive', 'tasks'], negatablePillars: ['mail', 'tasks'] },
      { value: 'spam', description: 'Messages in Spam', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'snoozed', description: 'Snoozed messages', pillars: ['mail'], negatablePillars: ['mail'] },
      { value: 'anywhere', description: 'Include Trash and Spam', pillars: ['mail'], negatablePillars: [] },
      { value: 'hidden', description: 'Include hidden dotfiles', pillars: ['drive'], negatablePillars: [] },
    ],
  },
  {
    key: 'before',
    description: 'Before date (YYYY-MM-DD)',
    placeholder: 'YYYY-MM-DD',
    pillars: ['mail', 'tasks'],
    negatablePillars: ['mail', 'tasks'],
  },
  {
    key: 'after',
    description: 'On or after date (YYYY-MM-DD)',
    placeholder: 'YYYY-MM-DD',
    pillars: ['mail', 'tasks'],
    negatablePillars: ['mail', 'tasks'],
  },
  {
    key: 'account',
    description: 'Mail account name or address',
    placeholder: 'account',
    pillars: ['mail'],
    negatablePillars: ['mail'],
  },
  {
    key: 'with',
    description: 'Exact sender or recipient email address',
    placeholder: 'email@example.com',
    pillars: ['mail'],
    negatablePillars: ['mail'],
  },
  {
    key: 'folder',
    description: 'Folder name or path',
    placeholder: 'folder',
    pillars: ['mail', 'drive', 'notes'],
    negatablePillars: ['mail', 'drive', 'notes'],
  },
  {
    key: 'type',
    description: 'Drive file or media type',
    pillars: ['drive'],
    negatablePillars: ['drive'],
    values: DRIVE_TYPE_VALUES,
  },
  {
    key: 'ext',
    description: 'Drive file extension (e.g. pdf, md)',
    placeholder: 'ext',
    pillars: ['drive'],
    negatablePillars: ['drive'],
  },
  {
    key: 'include',
    description: 'Include hidden or trashed Drive items',
    pillars: ['drive'],
    negatablePillars: [],
    values: [
      { value: 'hidden', description: 'Include hidden dotfiles', pillars: ['drive'], negatablePillars: [] },
      { value: 'trash', description: 'Include items in Trash', pillars: ['drive'], negatablePillars: [] },
    ],
  },
  {
    key: 'tag',
    description: 'Filter by #tag',
    placeholder: 'tag',
    pillars: ['notes', 'tasks', 'drive'],
    negatablePillars: ['notes', 'tasks', 'drive'],
  },
  {
    key: 'column',
    description: 'Filter by Board Column',
    placeholder: 'column',
    pillars: ['tasks'],
    negatablePillars: ['tasks'],
  },
  {
    key: 'priority',
    description: 'Task priority level',
    pillars: ['tasks'],
    negatablePillars: ['tasks'],
    values: [
      { value: 'high', description: 'High priority tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'medium', description: 'Medium priority tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'low', description: 'Low priority tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'none', description: 'Tasks with no priority', pillars: ['tasks'], negatablePillars: ['tasks'] },
    ],
  },
  {
    key: 'due',
    description: 'Task due date filter',
    placeholder: 'YYYY-MM-DD',
    pillars: ['tasks'],
    negatablePillars: ['tasks'],
    values: [
      { value: 'today', description: 'Tasks due today', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'tomorrow', description: 'Tasks due tomorrow', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'overdue', description: 'Overdue tasks', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'week', description: 'Tasks due within 7 days', pillars: ['tasks'], negatablePillars: ['tasks'] },
      { value: 'none', description: 'Tasks with no due date', pillars: ['tasks'], negatablePillars: ['tasks'] },
    ],
  },
];

const SPEC_BY_KEY = new Map<string, OperatorKeySpec>(
  OPERATOR_SPECS.map((spec) => [spec.key, spec]),
);

const PILLAR_LABELS: Record<SearchPillar, string> = {
  mail: 'Mail',
  calendar: 'Calendar',
  contacts: 'Contacts',
  tasks: 'Tasks',
  drive: 'Drive',
  notes: 'Notes',
};

const STARTERS_BY_PILLAR: Partial<Record<SearchPillar, readonly {
  label: string;
  insertText: string;
  description: string;
  complete: boolean;
}[]>> = {
  mail: [
    { label: 'from:', insertText: 'from:', description: 'Sender name or address', complete: false },
    { label: 'to:', insertText: 'to:', description: 'Recipient name or address', complete: false },
    { label: 'has:attachments', insertText: 'has:attachments ', description: 'Messages with attachments', complete: true },
    { label: 'is:unread', insertText: 'is:unread ', description: 'Unread messages', complete: true },
    { label: 'is:flagged', insertText: 'is:flagged ', description: 'Starred messages', complete: true },
    { label: 'in:anywhere', insertText: 'in:anywhere ', description: 'Include Trash and Spam', complete: true },
    { label: 'before:', insertText: 'before:', description: 'Before date (YYYY-MM-DD)', complete: false },
    { label: 'after:', insertText: 'after:', description: 'On or after date (YYYY-MM-DD)', complete: false },
  ],
  drive: [
    { label: 'type:pdf', insertText: 'type:pdf ', description: 'PDF documents', complete: true },
    { label: 'type:image', insertText: 'type:image ', description: 'Images and photos', complete: true },
    { label: 'type:folder', insertText: 'type:folder ', description: 'Folders', complete: true },
    { label: 'type:markdown', insertText: 'type:markdown ', description: 'Markdown files', complete: true },
    { label: 'ext:', insertText: 'ext:', description: 'File extension (e.g. pdf, txt)', complete: false },
    { label: 'folder:', insertText: 'folder:', description: 'Folder path', complete: false },
    { label: 'tag:', insertText: 'tag:', description: 'Filter by #tag', complete: false },
    { label: 'is:starred', insertText: 'is:starred ', description: 'Starred Drive items', complete: true },
    { label: 'include:hidden', insertText: 'include:hidden ', description: 'Include hidden dotfiles', complete: true },
    { label: 'in:trash', insertText: 'in:trash ', description: 'Search items in Trash', complete: true },
  ],
  notes: [
    { label: 'tag:', insertText: 'tag:', description: 'Filter by #tag', complete: false },
    { label: 'folder:', insertText: 'folder:', description: 'Filter by Note folder', complete: false },
  ],
  tasks: [
    { label: 'due:today', insertText: 'due:today ', description: 'Tasks due today', complete: true },
    { label: 'due:overdue', insertText: 'due:overdue ', description: 'Overdue tasks', complete: true },
    { label: 'due:week', insertText: 'due:week ', description: 'Tasks due within 7 days', complete: true },
    { label: 'priority:high', insertText: 'priority:high ', description: 'High priority tasks', complete: true },
    { label: 'is:open', insertText: 'is:open ', description: 'Open tasks', complete: true },
    { label: 'is:done', insertText: 'is:done ', description: 'Finished tasks', complete: true },
    { label: 'is:recurring', insertText: 'is:recurring ', description: 'Repeating tasks', complete: true },
    { label: 'column:', insertText: 'column:', description: 'Filter by Board Column', complete: false },
    { label: 'tag:', insertText: 'tag:', description: 'Filter by #tag', complete: false },
    { label: 'before:', insertText: 'before:', description: 'Due before date (YYYY-MM-DD)', complete: false },
    { label: 'after:', insertText: 'after:', description: 'Due on or after date (YYYY-MM-DD)', complete: false },
    { label: 'in:archive', insertText: 'in:archive ', description: 'Search archived tasks', complete: true },
    { label: 'in:trash', insertText: 'in:trash ', description: 'Search tasks in Trash', complete: true },
  ],
};

/**
 * Mirrors `internal/fts/query.go` `Lex`: splits a raw search string into
 * words, `"quoted phrases"`, `-exclusions`, and `key:"quoted value"` operators
 * while preserving exact `[start, end]` character offsets.
 */
export function lexSearchTokens(raw: string): SearchLexeme[] {
  const lexemes: SearchLexeme[] = [];
  let i = 0;
  const n = raw.length;

  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i++;
    if (i >= n) break;

    const tokenStart = i;
    let negated = false;
    if (raw[i] === '-' && i + 1 < n && !/\s/.test(raw[i + 1]!)) {
      negated = true;
      i++;
    }

    if (raw[i] === '"') {
      i++;
      const textStart = i;
      while (i < n && raw[i] !== '"') i++;
      const text = raw.slice(textStart, i);
      if (i < n && raw[i] === '"') i++;
      if (text.trim() !== '') {
        lexemes.push({
          raw: raw.slice(tokenStart, i),
          text,
          quoted: true,
          negated,
          start: tokenStart,
          end: i,
        });
      }
      continue;
    }

    const textStart = i;
    while (i < n && !/\s/.test(raw[i]!)) {
      if (raw[i] === '"') {
        i++;
        while (i < n && raw[i] !== '"') i++;
        if (i < n && raw[i] === '"') i++;
        continue;
      }
      i++;
    }
    const text = raw.slice(textStart, i);
    if (text !== '') {
      lexemes.push({
        raw: raw.slice(tokenStart, i),
        text,
        quoted: false,
        negated,
        start: tokenStart,
        end: i,
      });
    }
  }

  return lexemes;
}

/**
 * Mirrors `internal/fts/operators.go` `SplitOperator`: splits an unquoted
 * lexeme like `from:samira` or `folder:"Project notes"` into `{ key, value, quoted }`.
 */
export function splitOperatorToken(text: string): { key: string; value: string; quoted: boolean } | null {
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  const key = text.slice(0, colon).toLowerCase();
  let value = text.slice(colon + 1);
  let quoted = false;
  if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
    value = value.slice(1, -1);
    quoted = true;
  } else {
    value = value.replace(/^"+|"+$/g, '');
  }
  if (value.trim() === '') return null;
  return { key, value, quoted };
}

function isValidSearchDate(value: string): boolean {
  const match = value.trim().match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function hasSearchableChar(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value);
}

function normalizeFolderPath(raw: string): string {
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed === '.') return '';
  return trimmed
    .split('/')
    .filter((part) => part !== '' && part !== '.' && part !== '..')
    .join('/');
}

const TAG_PILLARS: readonly SearchPillar[] = ['notes', 'tasks', 'drive'];
const ACTIVE_TAG_PREFIX_RE = /^[\p{L}\p{M}\p{N}_-]+(?:\/[\p{L}\p{M}\p{N}_-]*)*$/u;

function classifyOperator(lex: SearchLexeme, options?: ParseOperatorOptions): ParsedOperator | null {
  if (lex.quoted) return null;

  // Bare `#tag` / `-#tag` shorthand mirroring Go `notemeta.ParseSearchTagShorthand`.
  if (lex.text.startsWith('#')) {
    const body = lex.text.slice(1);
    if (!body || body.startsWith('#') || body.trim() !== body) return null;
    const normalized = normalizeCanonicalTag(body);
    if (!normalized) return null;
    return {
      raw: lex.raw,
      key: 'tag',
      value: body,
      canonicalValue: normalized,
      quoted: false,
      negated: lex.negated,
      start: lex.start,
      end: lex.end,
      pillars: TAG_PILLARS,
      exclusivePillar: undefined,
    };
  }

  const split = splitOperatorToken(lex.text);
  if (!split) return null;

  const { key, value, quoted } = split;
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  const negated = lex.negated;

  const make = (canonicalValue: string, pillars: readonly SearchPillar[]): ParsedOperator => ({
    raw: lex.raw,
    key,
    value: trimmed,
    canonicalValue,
    quoted,
    negated,
    start: lex.start,
    end: lex.end,
    pillars,
    exclusivePillar: pillars.length === 1 ? pillars[0] : undefined,
  });

  switch (key) {
    case 'from':
    case 'to':
      return hasSearchableChar(trimmed) ? make(trimmed, ['mail']) : null;
    case 'with':
      return trimmed.includes('@') && hasSearchableChar(trimmed) ? make(trimmed, ['mail']) : null;
    case 'account':
      return make(trimmed, ['mail']);
    case 'before':
    case 'after':
      if (isValidSearchDate(trimmed)) {
        return make(trimmed, ['mail', 'tasks']);
      }
      if (lower === 'today' || lower === 'tomorrow') {
        return make(lower, ['tasks']);
      }
      return null;
    case 'has':
      if (lower === 'attachment' || lower === 'attachments') {
        return make('attachments', ['mail']);
      }
      return null;
    case 'is':
      if (lower === 'unread' || lower === 'read' || lower === 'flagged') {
        return make(lower, ['mail']);
      }
      if (lower === 'starred') {
        return make('starred', negated ? ['mail'] : ['mail', 'drive']);
      }
      if (!negated && (lower === 'hidden' || lower === 'trash')) {
        return make(lower, ['drive']);
      }
      if (lower === 'open' || lower === 'done' || lower === 'blocked' || lower === 'recurring') {
        return make(lower, ['tasks']);
      }
      return null;
    case 'in':
      if (lower === 'anywhere' || lower === 'all') {
        return negated ? null : make('anywhere', ['mail']);
      }
      if (lower === 'hidden') {
        return negated ? null : make('hidden', ['drive']);
      }
      if (lower === 'archive') {
        return make('archive', ['mail', 'tasks']);
      }
      if (lower === 'trash') {
        return make('trash', negated ? ['mail', 'tasks'] : ['mail', 'drive', 'tasks']);
      }
      if (lower in MAIL_ROLE_ALIASES) {
        return make(MAIL_ROLE_ALIASES[lower]!, ['mail']);
      }
      if (!options?.scope && !negated && resolveAppScopeValue(lower) !== undefined) {
        return null;
      }
      if (matchesMailAccount(trimmed, options?.mailAccounts) || options?.acceptAnyMailInAccount) {
        return make(lower, ['mail']);
      }
      return null;
    case 'column':
      return trimmed ? make(trimmed, ['tasks']) : null;
    case 'priority':
      if (lower === 'high' || lower === 'medium' || lower === 'low' || lower === 'none') {
        return make(lower, ['tasks']);
      }
      return null;
    case 'due':
      if (lower === 'today' || lower === 'tomorrow' || lower === 'overdue' || lower === 'week' || lower === 'none') {
        return make(lower, ['tasks']);
      }
      return isValidSearchDate(trimmed) ? make(trimmed, ['tasks']) : null;
    case 'type': {
      if (lower in DRIVE_TYPE_ALIASES) {
        return make(DRIVE_TYPE_ALIASES[lower]!, ['drive']);
      }
      if (/^[^/\s]+\/[^/\s]+$/.test(lower)) {
        return make(lower, ['drive']);
      }
      return null;
    }
    case 'ext': {
      const ext = lower.replace(/^\.+/, '');
      return ext ? make(ext, ['drive']) : null;
    }
    case 'include':
      if (!negated && (lower === 'hidden' || lower === 'trash')) {
        return make(lower, ['drive']);
      }
      return null;
    case 'folder': {
      // Mail accepts raw folder IDs or display names; Drive/Notes normalize paths.
      const normalized = normalizeFolderPath(trimmed);
      if (!normalized && !trimmed) return null;
      return make(trimmed, ['mail', 'drive', 'notes']);
    }
    case 'tag': {
      if (trimmed.startsWith('##')) return null;
      const normalized = normalizeCanonicalTag(trimmed);
      return normalized ? make(normalized, TAG_PILLARS) : null;
    }
    default:
      return null;
  }
}

function classifyIncompleteKeyPillars(
  lex: SearchLexeme,
  searchablePillars?: readonly SearchPillar[],
  options?: ParseOperatorOptions,
): readonly SearchPillar[] | null {
  if (lex.quoted) return null;
  if (lex.text === '#') {
    return TAG_PILLARS;
  }
  const colon = lex.text.indexOf(':');
  if (colon <= 0) return null;
  const key = lex.text.slice(0, colon).toLowerCase();
  const rest = lex.text.slice(colon + 1).trim();
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) return null;
  const keyPillars = lex.negated ? spec.negatablePillars : spec.pillars;
  if (keyPillars.length === 0) return null;
  if (key === 'in' && !lex.negated && !options?.scope) {
    // Unscoped `in:` covers all top-level apps (`in:mail`, `in:calendar`, ...),
    // so never auto-scope to a single pillar while the user is typing an app scope.
    if (rest === '' || matchesAppScopePrefix(rest.toLowerCase(), searchablePillars)) {
      return null;
    }
  }
  // Only apply incomplete-key scoping when the operator has no value yet or
  // is a partial prefix of a known value / date for that single-pillar key.
  if (rest === '') {
    return keyPillars;
  }
  if (spec.values) {
    const lowerRest = rest.toLowerCase();
    const matching = spec.values.filter((v) => {
      const supported = lex.negated ? v.negatablePillars : v.pillars;
      return supported.length > 0 && v.value.startsWith(lowerRest);
    });
    if (matching.length > 0) {
      const union = new Set<SearchPillar>();
      for (const item of matching) {
        for (const p of (lex.negated ? item.negatablePillars : item.pillars)) {
          union.add(p);
        }
      }
      return [...union];
    }
  }
  if ((key === 'before' || key === 'after') && rest.length < 10) {
    if (/^[\d/-]+$/.test(rest)) {
      return ['mail', 'tasks'];
    }
    const lowerRest = rest.toLowerCase();
    if ('today'.startsWith(lowerRest) || 'tomorrow'.startsWith(lowerRest)) {
      return ['tasks'];
    }
  }
  if (key === 'due' && rest.length < 10 && /^[\d/-]+$/.test(rest)) {
    return ['tasks'];
  }
  return null;
}

/**
 * True when `raw` contains an unquoted, non-negated bare positive integer token
 * (e.g. `12` or `01`). Used to ensure unscoped Unified Search never matches bare
 * numbers by `T-` ref while Tasks-scoped searches do.
 */
export function hasBarePositiveIntegerToken(raw: string): boolean {
  return lexSearchTokens(raw).some(
    (lex) => !lex.quoted && !lex.negated && /^[0-9]+$/.test(lex.text) && Number(lex.text) > 0,
  );
}

/**
 * Parses recognized Mail, Drive, and Notes operators from a raw query string
 * and computes auto-scoping (`allowedPillars` and `autoScope`).
 */
export function parseQueryOperators(
  raw: string,
  searchablePillars?: readonly SearchPillar[],
  options?: ParseOperatorOptions,
): ParsedQueryOperators {
  const tokens = lexSearchTokens(raw);
  const operators: ParsedOperator[] = [];
  let intersected: SearchPillar[] | undefined;
  let conflicted = false;

  const narrow = (pillars: readonly SearchPillar[]) => {
    const filtered = searchablePillars
      ? pillars.filter((p) => searchablePillars.includes(p))
      : [...pillars];
    if (filtered.length === 0) {
      conflicted = true;
      return;
    }
    if (!intersected) {
      intersected = [...filtered];
      return;
    }
    intersected = intersected.filter((p) => filtered.includes(p));
    if (intersected.length === 0) {
      conflicted = true;
    }
  };

  for (const lex of tokens) {
    const op = classifyOperator(lex, options);
    if (op) {
      operators.push(op);
      narrow(op.pillars);
      continue;
    }
    const incomplete = classifyIncompleteKeyPillars(lex, searchablePillars, options);
    if (incomplete) {
      narrow(incomplete);
    }
  }

  const allowedPillars = !conflicted && intersected && intersected.length > 0 ? intersected : undefined;
  const autoScope = allowedPillars && allowedPillars.length === 1 ? allowedPillars[0] : undefined;

  return { tokens, operators, allowedPillars, autoScope };
}

function pickPrimaryPillar(
  pillars: readonly SearchPillar[],
  scope: SearchPillar | undefined,
  activePillar: SearchPillar | undefined,
): SearchPillar {
  if (scope && pillars.includes(scope)) return scope;
  if (activePillar && pillars.includes(activePillar)) return activePillar;
  return pillars[0]!;
}

/**
 * Detects whether the active trailing token in `raw` is a live `#`, `-#`, `tag:`,
 * or `-tag:` query eligible for async tag autocomplete from `GET /api/v1/tags`.
 */
export function getActiveTagQuery(
  raw: string,
  options: {
    searchablePillars: readonly SearchPillar[];
    scope?: SearchPillar;
  },
): ActiveTagQuery | null {
  const { searchablePillars, scope } = options;
  const enabledTagPillars = TAG_PILLARS.filter((p) => searchablePillars.includes(p));
  if (enabledTagPillars.length === 0) return null;
  if (scope && !enabledTagPillars.includes(scope)) return null;
  if (raw.trim() === '' || /\s$/.test(raw)) return null;

  const tokens = lexSearchTokens(raw);
  const last = tokens.at(-1);
  if (!last || last.quoted) return null;

  const colon = last.text.indexOf(':');
  if (colon > 0) {
    const key = last.text.slice(0, colon).toLowerCase();
    if (key !== 'tag') return null;
    const rawVal = last.text.slice(colon + 1);
    if (rawVal.includes('"') || rawVal.startsWith('##')) return null;
    const prefix = rawVal.startsWith('#') ? rawVal.slice(1) : rawVal;
    if (prefix !== '' && !ACTIVE_TAG_PREFIX_RE.test(prefix)) return null;
    return {
      prefix,
      negated: last.negated,
      trigger: 'operator',
      replaceStart: last.start,
      replaceEnd: last.end,
    };
  }

  if (last.text.startsWith('#')) {
    const body = last.text.slice(1);
    if (body.startsWith('#')) return null;
    if (body !== '' && !ACTIVE_TAG_PREFIX_RE.test(body)) return null;
    return {
      prefix: body,
      negated: last.negated,
      trigger: 'hash',
      replaceStart: last.start,
      replaceEnd: last.end,
    };
  }

  return null;
}

/**
 * Returns inline operator autocomplete suggestions for the current input string.
 */
export function getOperatorSuggestions(
  raw: string,
  options: {
    searchablePillars: readonly SearchPillar[];
    scope?: SearchPillar;
    activePillar?: SearchPillar;
    mailAccounts?: readonly SearchMailAccount[];
    tagSuggestions?: readonly SearchTagSuggestion[];
    excludeTagKeys?: ReadonlySet<string>;
  },
): OperatorSuggestionsResult {
  const { searchablePillars, scope, activePillar, mailAccounts, tagSuggestions, excludeTagKeys } = options;
  const enabledSet = new Set(searchablePillars);

  const pillarAllowed = (pillars: readonly SearchPillar[]) => {
    const available = pillars.filter((p) => enabledSet.has(p));
    if (available.length === 0) return false;
    if (scope) return available.includes(scope);
    return true;
  };

  // 1. Scoped with empty input: offer quiet discoverable starters for the scoped Pillar.
  if (raw.trim() === '') {
    if (!scope || !enabledSet.has(scope)) {
      return { mode: 'none', suggestions: [] };
    }
    const starters = STARTERS_BY_PILLAR[scope];
    if (!starters || starters.length === 0) {
      return { mode: 'none', suggestions: [] };
    }
    return {
      mode: 'starter',
      suggestions: starters.map((item) => ({
        id: `op-starter-${scope}-${item.label}`,
        label: item.label,
        description: item.description,
        insertText: item.insertText,
        replaceStart: 0,
        replaceEnd: raw.length,
        complete: item.complete,
        pillar: scope,
      })),
    };
  }

  // If the user just typed trailing whitespace, the previous token is finished.
  if (/\s$/.test(raw)) {
    return { mode: 'none', suggestions: [] };
  }

  // 1b. Live tag autocomplete for `#`, `-#`, `tag:`, `-tag:` backed by `GET /api/v1/tags`.
  const activeTag = getActiveTagQuery(raw, { searchablePillars, scope });
  if (activeTag) {
    if (!tagSuggestions || tagSuggestions.length === 0) {
      return { mode: 'none', suggestions: [] };
    }
    const foldedPrefix = foldTagPrefix(activeTag.prefix);
    const prefixSign = activeTag.negated ? '-' : '';
    const supportedTagPillars = TAG_PILLARS.filter((p) => enabledSet.has(p));
    const primary = pickPrimaryPillar(supportedTagPillars, scope, activePillar);

    const countForScope = (item: SearchTagSuggestion): number => {
      if (scope === 'notes' && typeof item.note_count === 'number') return item.note_count;
      if (scope === 'tasks' && typeof item.task_count === 'number') return item.task_count;
      if (scope === 'drive' && typeof item.drive_count === 'number') return item.drive_count;
      return item.count;
    };

    const matched = tagSuggestions.filter((item) => {
      const dedupeKey = `${prefixSign}tag:${item.path}`;
      if (excludeTagKeys?.has(dedupeKey)) return false;
      if ((scope === 'notes' || scope === 'tasks' || scope === 'drive') && countForScope(item) <= 0) {
        return false;
      }
      if (foldedPrefix === '') return true;
      return item.path === foldedPrefix
        || item.path.startsWith(foldedPrefix)
        || item.path.includes(`/${foldedPrefix}`);
    });

    if (matched.length === 0) {
      return { mode: 'none', suggestions: [] };
    }

    const toSuggestion = (item: SearchTagSuggestion): OperatorSuggestion => {
      const token = `${prefixSign}#${item.path}`;
      const visibleCount = countForScope(item);
      const countText = visibleCount === 1 ? '1 item' : `${visibleCount} items`;
      return {
        id: `op-tag-${token}`,
        label: token,
        description: activeTag.negated ? `Exclude tag · ${countText}` : `Tag · ${countText}`,
        insertText: `${token} `,
        replaceStart: activeTag.replaceStart,
        replaceEnd: activeTag.replaceEnd,
        complete: true,
        pillar: primary,
        isTag: true,
      };
    };

    const hasExactMatch = foldedPrefix !== '' && matched.some((item) => item.path === foldedPrefix);
    if (hasExactMatch) {
      const longer = matched.filter((item) => item.path !== foldedPrefix).slice(0, 8);
      if (longer.length === 0) {
        return { mode: 'none', suggestions: [] };
      }
      return {
        mode: 'key',
        suggestions: longer.map(toSuggestion),
      };
    }

    return {
      mode: 'value',
      suggestions: matched.slice(0, 8).map(toSuggestion),
    };
  }

  const tokens = lexSearchTokens(raw);
  const last = tokens.at(-1);
  if (!last || last.quoted) {
    return { mode: 'none', suggestions: [] };
  }

  const prefixSign = last.negated ? '-' : '';
  const colon = last.text.indexOf(':');

  // 2. Token contains `:` -> value completion for enum operators (`is:`, `has:`, `in:`, `type:`, `include:`).
  if (colon > 0) {
    const key = last.text.slice(0, colon).toLowerCase();
    const rawVal = last.text.slice(colon + 1);
    const leadingQuoteOnly = key === 'in' && rawVal.startsWith('"') && !rawVal.slice(1).includes('"');
    if (rawVal.includes('"') && !leadingQuoteOnly) {
      return { mode: 'none', suggestions: [] };
    }
    const spec = SPEC_BY_KEY.get(key);
    if (!spec || !spec.values) {
      return { mode: 'none', suggestions: [] };
    }

    const unquotedVal = leadingQuoteOnly ? rawVal.slice(1) : rawVal;
    const lowerVal = unquotedVal.toLowerCase();
    // If the typed token is ALREADY a valid complete operator for the backend,
    // do not show autocomplete so Enter immediately submits the search.
    if (lowerVal !== '' && !leadingQuoteOnly && classifyOperator(last, { mailAccounts, scope }) !== null) {
      return { mode: 'none', suggestions: [] };
    }

    if (key === 'in') {
      const suggestions: OperatorSuggestion[] = [];
      const emittedTokens = new Set<string>();

      // When unscoped (and not negated), show the 6 top-level apps FIRST.
      if (!scope && !last.negated && !leadingQuoteOnly) {
        for (const app of APP_SCOPE_SPECS) {
          if (!enabledSet.has(app.pillar)) continue;
          const matches = lowerVal === ''
            || app.value.startsWith(lowerVal)
            || Boolean(app.aliases?.some((alias) => alias.startsWith(lowerVal)));
          if (!matches) continue;
          const token = `in:${app.value}`;
          emittedTokens.add(token);
          suggestions.push({
            id: `op-scope-${app.pillar}`,
            label: token,
            description: `${PILLAR_LABELS[app.pillar]} · ${app.description}`,
            insertText: `${token} `,
            replaceStart: last.start,
            replaceEnd: last.end,
            complete: true,
            pillar: app.pillar,
            scopePillar: app.pillar,
          });
        }
      }

      // App-specific `in:` sub-filters (folder roles, archive, trash, anywhere, hidden).
      if (!leadingQuoteOnly) {
        const subCandidates = spec.values.filter((v) => {
          const supported = last.negated ? v.negatablePillars : v.pillars;
          if (!pillarAllowed(supported)) return false;
          return lowerVal === '' || v.value.startsWith(lowerVal);
        });
        const orderedSub = sortByPreferredPillar(
          subCandidates,
          (v) => (last.negated ? v.negatablePillars : v.pillars),
          scope ?? activePillar,
        );
        for (const v of orderedSub) {
          const supported = (last.negated ? v.negatablePillars : v.pillars).filter((p) => enabledSet.has(p));
          const primary = pickPrimaryPillar(supported, scope, activePillar);
          const token = `${prefixSign}in:${v.value}`;
          if (emittedTokens.has(token)) continue;
          emittedTokens.add(token);
          suggestions.push({
            id: `op-val-${token}`,
            label: token,
            description: `${PILLAR_LABELS[primary]} · ${v.description}`,
            insertText: `${token} `,
            replaceStart: last.start,
            replaceEnd: last.end,
            complete: true,
            pillar: primary,
          });
        }
      }

      // Connected Mail Accounts (`in:<accountname>` / `-in:<accountname>`).
      if (mailAccounts && mailAccounts.length > 0 && pillarAllowed(['mail'])) {
        const avoidAppScopes = !scope && !last.negated;
        for (const account of mailAccounts) {
          const { rawValue, tokenValue } = formatMailAccountInToken(account, mailAccounts, avoidAppScopes);
          const rawLower = rawValue.toLowerCase();
          const nameLower = account.name.trim().toLowerCase();
          const emailLower = account.email.trim().toLowerCase();
          const matches = lowerVal === ''
            || rawLower.startsWith(lowerVal)
            || (nameLower !== '' && nameLower.startsWith(lowerVal))
            || (emailLower !== '' && emailLower.startsWith(lowerVal));
          if (!matches) continue;
          const token = `${prefixSign}in:${tokenValue}`;
          if (emittedTokens.has(token)) continue;
          emittedTokens.add(token);
          const trimmedName = account.name.trim();
          const trimmedEmail = account.email.trim();
          const accountLabel = trimmedName && trimmedEmail && trimmedName.toLowerCase() !== trimmedEmail.toLowerCase()
            ? `${trimmedName} (${trimmedEmail})`
            : (trimmedName || trimmedEmail || account.id);
          suggestions.push({
            id: `op-val-${token}`,
            label: token,
            description: `Mail · ${last.negated ? 'Exclude ' : ''}${accountLabel}`,
            insertText: `${token} `,
            replaceStart: last.start,
            replaceEnd: last.end,
            complete: true,
            pillar: 'mail',
          });
        }
      }

      if (suggestions.length === 0) {
        return { mode: 'none', suggestions: [] };
      }
      return { mode: 'value', suggestions };
    }

    const candidates = spec.values.filter((v) => {
      const supported = last.negated ? v.negatablePillars : v.pillars;
      if (!pillarAllowed(supported)) return false;
      return lowerVal === '' || v.value.startsWith(lowerVal);
    });

    if (candidates.length === 0) {
      return { mode: 'none', suggestions: [] };
    }

    const ordered = sortByPreferredPillar(candidates, (v) => (last.negated ? v.negatablePillars : v.pillars), scope ?? activePillar);

    return {
      mode: 'value',
      suggestions: ordered.map((v) => {
        const supported = (last.negated ? v.negatablePillars : v.pillars).filter((p) => enabledSet.has(p));
        const primary = pickPrimaryPillar(supported, scope, activePillar);
        const token = `${prefixSign}${key}:${v.value}`;
        return {
          id: `op-val-${token}`,
          label: token,
          description: `${PILLAR_LABELS[primary]} · ${v.description}`,
          insertText: `${token} `,
          replaceStart: last.start,
          replaceEnd: last.end,
          complete: true,
          pillar: primary,
        };
      }),
    };
  }

  // 3. Partial key before `:` -> suggest matching operator keys (`fro` -> `from:`, `typ` -> `type:`).
  const partial = last.text.toLowerCase();
  const minLen = last.negated ? 1 : 2;
  if (partial.length < minLen || !/^[a-z]+$/.test(partial)) {
    return { mode: 'none', suggestions: [] };
  }

  const matchingKeys = OPERATOR_SPECS.filter((spec) => {
    if (spec.key === 'in' && !scope && !last.negated && searchablePillars.length > 0) {
      return spec.key.startsWith(partial);
    }
    const supported = last.negated ? spec.negatablePillars : spec.pillars;
    if (!pillarAllowed(supported)) return false;
    return spec.key.startsWith(partial);
  });

  if (matchingKeys.length === 0) {
    return { mode: 'none', suggestions: [] };
  }

  const orderedKeys = sortByPreferredPillar(
    matchingKeys,
    (spec) => (last.negated ? spec.negatablePillars : spec.pillars),
    scope ?? activePillar,
  );

  const suggestions: OperatorSuggestion[] = [];
  for (const spec of orderedKeys) {
    const supported = (last.negated ? spec.negatablePillars : spec.pillars).filter((p) => enabledSet.has(p));
    const primary = supported.length > 0
      ? pickPrimaryPillar(supported, scope, activePillar)
      : pickPrimaryPillar(searchablePillars, scope, activePillar);
    // For single-value operators like `has:`, offer `has:attachments` directly.
    if (spec.values && spec.values.length === 1) {
      const only = spec.values[0]!;
      const valSupported = (last.negated ? only.negatablePillars : only.pillars).filter((p) => enabledSet.has(p));
      if (valSupported.length > 0) {
        const token = `${prefixSign}${spec.key}:${only.value}`;
        suggestions.push({
          id: `op-key-${token}`,
          label: token,
          description: `${PILLAR_LABELS[primary]} · ${only.description}`,
          insertText: `${token} `,
          replaceStart: last.start,
          replaceEnd: last.end,
          complete: true,
          pillar: primary,
        });
        continue;
      }
    }
    const token = `${prefixSign}${spec.key}:`;
    const keyDescription = spec.key === 'in' && !scope && !last.negated
      ? 'Search in an app or folder'
      : `${PILLAR_LABELS[primary]} · ${spec.description}`;
    suggestions.push({
      id: `op-key-${token}`,
      label: spec.placeholder ? `${token}${spec.placeholder}` : token,
      description: keyDescription,
      insertText: token,
      replaceStart: last.start,
      replaceEnd: last.end,
      complete: false,
      pillar: primary,
    });
  }

  return { mode: 'key', suggestions };
}

function sortByPreferredPillar<T>(
  items: readonly T[],
  getPillars: (item: T) => readonly SearchPillar[],
  preferred: SearchPillar | undefined,
): T[] {
  if (!preferred) return [...items];
  const first: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (getPillars(item).includes(preferred)) first.push(item);
    else rest.push(item);
  }
  return [...first, ...rest];
}

/** Splices an autocomplete suggestion into the search string. */
export function applyOperatorSuggestion(raw: string, suggestion: OperatorSuggestion): string {
  const before = raw.slice(0, suggestion.replaceStart);
  const after = raw.slice(suggestion.replaceEnd);
  return `${before}${suggestion.insertText}${after}`;
}

/** Removes one exact parsed operator token from a query string cleanly. */
export function removeOperatorToken(raw: string, target: Pick<ParsedOperator, 'start' | 'end'>): string {
  const before = raw.slice(0, target.start).trimEnd();
  const after = raw.slice(target.end).trimStart();
  if (!before) return after;
  if (!after) return before;
  return `${before} ${after}`;
}

function matchesCanonicalOperator(
  op: ParsedOperator,
  key: string,
  canonicalValue: string,
  negated: boolean,
  pillar: SearchPillar,
): boolean {
  if (op.negated !== negated || !op.pillars.includes(pillar)) return false;
  if (pillar === 'drive' && key === 'in' && canonicalValue === 'trash') {
    return (op.key === 'in' || op.key === 'is' || op.key === 'include') && op.canonicalValue === 'trash';
  }
  if (pillar === 'drive' && key === 'include' && canonicalValue === 'hidden') {
    return (op.key === 'include' || op.key === 'in') && op.canonicalValue === 'hidden';
  }
  if (pillar === 'mail' && key === 'is' && canonicalValue === 'flagged') {
    return op.key === 'is' && (op.canonicalValue === 'flagged' || op.canonicalValue === 'starred');
  }
  return op.key === key && op.canonicalValue === canonicalValue;
}

/** Checks whether a canonical operator (e.g. `type:pdf`, `is:starred`, `include:hidden`) is present in `raw`. */
export function hasCanonicalOperator(raw: string, canonicalToken: string, pillar: SearchPillar): boolean {
  const parsedToken = parseQueryOperators(canonicalToken, [pillar]).operators[0];
  if (!parsedToken) return false;
  const { operators } = parseQueryOperators(raw, [pillar]);
  return operators.some((op) =>
    matchesCanonicalOperator(op, parsedToken.key, parsedToken.canonicalValue, parsedToken.negated, pillar),
  );
}

/** Removes all matching occurrences of a canonical operator from `raw`. */
export function removeCanonicalOperator(raw: string, canonicalToken: string, pillar: SearchPillar): string {
  const parsedToken = parseQueryOperators(canonicalToken, [pillar]).operators[0];
  if (!parsedToken) return raw;
  const { operators } = parseQueryOperators(raw, [pillar]);
  const toRemove = operators
    .filter((op) => matchesCanonicalOperator(op, parsedToken.key, parsedToken.canonicalValue, parsedToken.negated, pillar))
    .sort((a, b) => b.start - a.start);
  let next = raw;
  for (const op of toRemove) {
    next = removeOperatorToken(next, op);
  }
  return next;
}

/** Toggles a canonical operator (e.g. `type:pdf`, `is:starred`) in or out of `raw`. */
export function toggleOperatorToken(raw: string, canonicalToken: string, pillar: SearchPillar): string {
  if (hasCanonicalOperator(raw, canonicalToken, pillar)) {
    return removeCanonicalOperator(raw, canonicalToken, pillar);
  }
  const trimmed = raw.trim();
  return trimmed ? `${trimmed} ${canonicalToken}` : canonicalToken;
}

export function hasUnclosedQuote(text: string): boolean {
  let quotes = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') quotes++;
  }
  return quotes % 2 === 1;
}

export function filterPillDedupeKey(op: Pick<ParsedOperator, 'negated' | 'key' | 'canonicalValue'>): string {
  return `${op.negated ? '-' : ''}${op.key}:${op.canonicalValue.toLowerCase()}`;
}

export function canonicalizeFilterToken(op: ParsedOperator): string {
  if (op.key === 'has') {
    return op.negated ? '-has:attachments' : 'has:attachments';
  }
  if (op.key === 'tag') {
    return `${op.negated ? '-' : ''}#${op.canonicalValue}`;
  }
  return op.raw;
}

export function mergeFilterTokens(
  existing: readonly string[],
  incoming: readonly string[],
  searchablePillars?: readonly SearchPillar[],
  options?: ParseOperatorOptions,
): string[] {
  const next = [...existing];
  const seen = new Set<string>();
  for (const token of existing) {
    const parsed = parseQueryOperators(token, searchablePillars, options).operators[0];
    if (parsed) seen.add(filterPillDedupeKey(parsed));
  }
  for (const token of incoming) {
    const parsed = parseQueryOperators(token, searchablePillars, options).operators[0];
    if (!parsed) continue;
    const key = filterPillDedupeKey(parsed);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(canonicalizeFilterToken(parsed));
  }
  return next;
}

export function buildFilterPills(
  tokens: readonly string[],
  searchablePillars?: readonly SearchPillar[],
  options?: ParseOperatorOptions,
): SearchFilterPill[] {
  const pills: SearchFilterPill[] = [];
  const seen = new Set<string>();
  tokens.forEach((rawToken, index) => {
    const parsed = parseQueryOperators(rawToken, searchablePillars, options).operators[0];
    if (!parsed) return;
    const key = filterPillDedupeKey(parsed);
    if (seen.has(key)) return;
    seen.add(key);
    pills.push({
      id: `${key}-${index}`,
      token: canonicalizeFilterToken(parsed),
      label: formatOperatorChipLabel(parsed),
      operator: parsed,
    });
  });
  return pills;
}

/**
 * Extracts recognized operator tokens from `raw` into filter tokens + remaining text.
 * When `onlyFollowedByWhitespace` is true, only balanced tokens immediately followed
 * by whitespace are extracted (used on live typing/paste so Space-to-pill never cuts
 * off an operator mid-word).
 */
export function extractOperatorTokens(
  raw: string,
  searchablePillars?: readonly SearchPillar[],
  options?: ParseOperatorOptions & { onlyFollowedByWhitespace?: boolean },
): { tokens: string[]; rest: string } {
  const lexemes = lexSearchTokens(raw);
  const extracted: { start: number; end: number; token: string }[] = [];
  for (const lex of lexemes) {
    if (hasUnclosedQuote(lex.raw)) continue;
    if (options?.onlyFollowedByWhitespace) {
      const followedBySpace = lex.end < raw.length && /\s/.test(raw[lex.end]!);
      if (!followedBySpace) continue;
    }
    const op = classifyOperator(lex, options);
    if (!op) continue;
    if (searchablePillars && !op.pillars.some((p) => searchablePillars.includes(p))) {
      continue;
    }
    extracted.push({
      start: lex.start,
      end: lex.end,
      token: canonicalizeFilterToken(op),
    });
  }
  if (extracted.length === 0) {
    return { tokens: [], rest: raw };
  }
  const hadTrailingSpace = /\s$/.test(raw);
  let rest = raw;
  for (let i = extracted.length - 1; i >= 0; i--) {
    rest = removeOperatorToken(rest, extracted[i]!);
  }
  if (options?.onlyFollowedByWhitespace && hadTrailingSpace && rest !== '' && !/\s$/.test(rest)) {
    rest += ' ';
  }
  return {
    tokens: extracted.map((item) => item.token),
    rest,
  };
}

/**
 * Matches a trailing recognized operator right at the end of `raw` (used when
 * pressing Space with the caret at the end of the input).
 */
export function matchTrailingOperatorToken(
  raw: string,
  searchablePillars?: readonly SearchPillar[],
  options?: ParseOperatorOptions,
): { token: string; rest: string } | null {
  if (raw === '' || /\s$/.test(raw)) return null;
  const lexemes = lexSearchTokens(raw);
  const last = lexemes.at(-1);
  if (!last || last.end !== raw.length || hasUnclosedQuote(last.raw)) return null;
  const op = classifyOperator(last, options);
  if (!op) return null;
  if (searchablePillars && !op.pillars.some((p) => searchablePillars.includes(p))) {
    return null;
  }
  let rest = removeOperatorToken(raw, last);
  if (rest !== '') {
    rest += ' ';
  }
  return { token: canonicalizeFilterToken(op), rest };
}

export function filterOutPillarExclusiveTokens(
  tokens: readonly string[],
  pillar: SearchPillar,
  options?: ParseOperatorOptions,
): string[] {
  return tokens.filter((token) => {
    const op = parseQueryOperators(token, undefined, options).operators[0];
    return !op || op.exclusivePillar !== pillar;
  });
}

/**
 * Removes operators (and incomplete exclusive keys) that exclusively scope to
 * `pillar`, used when the User dismisses an auto-scoped `in:<pillar>` chip.
 */
export function stripPillarExclusiveOperators(
  raw: string,
  pillar: SearchPillar,
  options?: ParseOperatorOptions,
): string {
  const tokens = lexSearchTokens(raw);
  const toRemove: { start: number; end: number }[] = [];
  for (const lex of tokens) {
    const op = classifyOperator(lex, options);
    if (op) {
      if (op.exclusivePillar === pillar) {
        toRemove.push({ start: op.start, end: op.end });
      }
      continue;
    }
    const incomplete = classifyIncompleteKeyPillars(lex, undefined, options);
    if (incomplete && incomplete.length === 1 && incomplete[0] === pillar) {
      toRemove.push({ start: lex.start, end: lex.end });
    }
  }
  let next = raw;
  for (const span of toRemove.sort((a, b) => b.start - a.start)) {
    next = removeOperatorToken(next, span);
  }
  return next;
}

/** Formats any parsed operator as a unified lowercase no-space pill label (preserving non-ASCII casing). */
export function formatOperatorChipLabel(op: ParsedOperator, _pillar?: SearchPillar): string {
  const prefix = op.negated ? '-' : '';
  if (op.key === 'tag') {
    return `${prefix}#${op.canonicalValue}`;
  }
  const value = /^[\x00-\x7f]*$/.test(op.value) ? op.canonicalValue.toLowerCase() : op.value;
  const formatted = /\s/.test(value) ? `"${value}"` : value;
  return `${prefix}${op.key}:${formatted}`;
}
