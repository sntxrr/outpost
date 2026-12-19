import { describe, expect, it } from 'vitest';
import type { SearchPillar } from './search-entries';
import {
  applyOperatorSuggestion,
  buildFilterPills,
  extractOperatorTokens,
  formatOperatorChipLabel,
  getActiveTagQuery,
  getOperatorSuggestions,
  hasBarePositiveIntegerToken,
  hasUnclosedQuote,
  lexSearchTokens,
  matchLeadingAppScope,
  matchTrailingOperatorToken,
  mergeFilterTokens,
  parseQueryOperators,
  removeOperatorToken,
  stripPillarExclusiveOperators,
  toggleOperatorToken,
  type SearchMailAccount,
  type SearchTagSuggestion,
} from './search-operators';

const ALL_PILLARS: SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];
const SAMPLE_ACCOUNTS: SearchMailAccount[] = [
  { id: 'mac_personal', name: 'Personal', email: 'alice@example.test' },
  { id: 'mac_work', name: 'Work Mail', email: 'alice@work.example' },
];

describe('search-operators', () => {
  describe('lexSearchTokens', () => {
    it('tokenizes words, quoted phrases, negations, and operators with quoted values while preserving offsets', () => {
      const raw = 'from:"Samira Chen" -is:unread "is:flagged permit" -folder:"Project notes" hazelnut';
      const tokens = lexSearchTokens(raw);
      expect(tokens).toEqual([
        { raw: 'from:"Samira Chen"', text: 'from:"Samira Chen"', quoted: false, negated: false, start: 0, end: 18 },
        { raw: '-is:unread', text: 'is:unread', quoted: false, negated: true, start: 19, end: 29 },
        { raw: '"is:flagged permit"', text: 'is:flagged permit', quoted: true, negated: false, start: 30, end: 49 },
        { raw: '-folder:"Project notes"', text: 'folder:"Project notes"', quoted: false, negated: true, start: 50, end: 73 },
        { raw: 'hazelnut', text: 'hazelnut', quoted: false, negated: false, start: 74, end: 82 },
      ]);
      for (const token of tokens) {
        expect(raw.slice(token.start, token.end)).toBe(token.raw);
      }
    });

    it('treats a standalone hyphen as plain text rather than a negation prefix', () => {
      expect(lexSearchTokens('a - b')).toEqual([
        { raw: 'a', text: 'a', quoted: false, negated: false, start: 0, end: 1 },
        { raw: '-', text: '-', quoted: false, negated: false, start: 2, end: 3 },
        { raw: 'b', text: 'b', quoted: false, negated: false, start: 4, end: 5 },
      ]);
    });
  });

  describe('parseQueryOperators', () => {
    it('parses Mail operators and auto-scopes to mail', () => {
      const parsed = parseQueryOperators(
        'from:samira to:devon has:attachment has:attachments is:unread is:flagged account:Personal before:2026-12-01 after:2026/01/15 in:sent permit',
        ALL_PILLARS,
      );
      expect(parsed.operators.map((op) => `${op.key}:${op.canonicalValue}`)).toEqual([
        'from:samira',
        'to:devon',
        'has:attachments',
        'has:attachments',
        'is:unread',
        'is:flagged',
        'account:Personal',
        'before:2026-12-01',
        'after:2026/01/15',
        'in:sent',
      ]);
      expect(parsed.autoScope).toBe('mail');
      expect(parsed.allowedPillars).toEqual(['mail']);
    });

    it('parses in:<accountname> for connected Mail accounts including quoted names and negation', () => {
      const parsed = parseQueryOperators('in:personal -in:"work mail" permit', ALL_PILLARS, {
        mailAccounts: SAMPLE_ACCOUNTS,
      });
      expect(parsed.operators.map((op) => `${op.negated ? '-' : ''}${op.key}:${op.canonicalValue}`)).toEqual([
        'in:personal',
        '-in:work mail',
      ]);
      expect(parsed.autoScope).toBe('mail');
      expect(parsed.allowedPillars).toEqual(['mail']);

      // Unscoped top-level app scopes do not auto-scope to mail even if an account shares their name.
      const collidingAccounts: SearchMailAccount[] = [
        ...SAMPLE_ACCOUNTS,
        { id: 'mac_notes', name: 'Notes', email: 'notes@example.test' },
      ];
      expect(parseQueryOperators('in:notes', ALL_PILLARS, { mailAccounts: collidingAccounts }).operators).toEqual([]);
      // Inside mail scope, the colliding account name matches as a Mail account filter.
      const scopedNotes = parseQueryOperators('in:notes', ALL_PILLARS, {
        mailAccounts: collidingAccounts,
        scope: 'mail',
      });
      expect(scopedNotes.operators.map((op) => `${op.key}:${op.canonicalValue}`)).toEqual(['in:notes']);
    });

    it('parses Drive operators and auto-scopes to drive', () => {
      const parsed = parseQueryOperators(
        'type:pdf ext:.md folder:Reports include:hidden is:hidden in:hidden beacon',
        ALL_PILLARS,
      );
      expect(parsed.operators.map((op) => `${op.key}:${op.canonicalValue}`)).toEqual([
        'type:pdf',
        'ext:md',
        'folder:Reports',
        'include:hidden',
        'is:hidden',
        'in:hidden',
      ]);
      expect(parsed.autoScope).toBe('drive');
      expect(parsed.allowedPillars).toEqual(['drive']);
    });

    it('normalizes Drive type aliases and accepts MIME types', () => {
      const parsed = parseQueryOperators('type:photos type:docs type:image/png', ALL_PILLARS);
      expect(parsed.operators.map((op) => op.canonicalValue)).toEqual(['image', 'document', 'image/png']);
      expect(parsed.autoScope).toBe('drive');
    });

    it('parses shared tag: and #tag / -#tag shorthand across Notes, Tasks, and Drive', () => {
      const parsed = parseQueryOperators('tag:#field/wood -tag:archive #Project-Alpha -#Old/Draft roadmap', ALL_PILLARS);
      expect(parsed.operators).toHaveLength(4);
      expect(parsed.operators[0]).toMatchObject({ key: 'tag', canonicalValue: 'field/wood', negated: false, pillars: ['notes', 'tasks', 'drive'] });
      expect(parsed.operators[1]).toMatchObject({ key: 'tag', canonicalValue: 'archive', negated: true, pillars: ['notes', 'tasks', 'drive'] });
      expect(parsed.operators[2]).toMatchObject({ key: 'tag', canonicalValue: 'project-alpha', negated: false, pillars: ['notes', 'tasks', 'drive'] });
      expect(parsed.operators[3]).toMatchObject({ key: 'tag', canonicalValue: 'old/draft', negated: true, pillars: ['notes', 'tasks', 'drive'] });
      expect(parsed.allowedPillars).toEqual(['notes', 'tasks', 'drive']);
      expect(parsed.autoScope).toBeUndefined();
      // When only one tag-capable pillar is enabled, tag:/#tag auto-scopes to it.
      expect(parseQueryOperators('tag:alpha', ['mail', 'notes']).autoScope).toBe('notes');
      expect(parseQueryOperators('#alpha', ['mail', 'drive']).autoScope).toBe('drive');
      expect(parseQueryOperators('#alpha', ['mail', 'tasks']).autoScope).toBe('tasks');
      // Combining #tag with a Drive-only operator auto-scopes to Drive.
      expect(parseQueryOperators('#alpha type:pdf', ALL_PILLARS).autoScope).toBe('drive');
      // Unicode case folding matches backend NormalizeTag.
      expect(parseQueryOperators('#Straße', ALL_PILLARS).operators[0]).toMatchObject({
        key: 'tag',
        canonicalValue: 'strasse',
      });
    });

    it('keeps numeric #828, invalid #foo!, double-hash ##heading, and quoted "#tag" as plain text', () => {
      const parsed = parseQueryOperators('#828 -#828 #foo! ##heading --#tag "#project" -"#archive" tag:828 tag:foo! tag:##bad', ALL_PILLARS);
      expect(parsed.operators).toEqual([]);
      expect(parsed.allowedPillars).toBeUndefined();
      expect(parsed.autoScope).toBeUndefined();
    });

    it('parses Tasks operators and auto-scopes to tasks', () => {
      const parsed = parseQueryOperators(
        'column:"In Progress" priority:high due:today due:2026-12-20 is:open is:recurring before:today after:2026-12-01 in:archive boiler',
        ALL_PILLARS,
      );
      expect(parsed.operators.map((op) => `${op.key}:${op.canonicalValue}`)).toEqual([
        'column:In Progress',
        'priority:high',
        'due:today',
        'due:2026-12-20',
        'is:open',
        'is:recurring',
        'before:today',
        'after:2026-12-01',
        'in:archive',
      ]);
      expect(parsed.autoScope).toBe('tasks');
      expect(parsed.allowedPillars).toEqual(['tasks']);

      // Tasks negations supported for column:, priority:, due:, is:open|done|blocked|recurring, in:archive|trash.
      const taskNeg = parseQueryOperators(
        '-column:Done -priority:none -due:overdue -is:done -is:blocked -in:archive',
        ALL_PILLARS,
      );
      expect(taskNeg.operators).toHaveLength(6);
      expect(taskNeg.operators.every((op) => op.negated && op.pillars.includes('tasks'))).toBe(true);
      expect(taskNeg.autoScope).toBe('tasks');
    });

    it('handles negation rules accurately across Mail, Drive, and Tasks', () => {
      // Mail negations supported
      const mailNeg = parseQueryOperators('-from:bob -is:unread -has:attachment -before:2026-05-01 -in:sent', ALL_PILLARS);
      expect(mailNeg.operators).toHaveLength(5);
      expect(mailNeg.operators.every((op) => op.negated && op.pillars.includes('mail'))).toBe(true);
      expect(mailNeg.autoScope).toBe('mail');

      // -in:anywhere is NOT accepted by Mail backend
      expect(parseQueryOperators('-in:anywhere', ALL_PILLARS).operators).toEqual([]);

      // -in:trash is supported by Mail and Tasks (Drive ignores negated in:/is:)
      const negTrash = parseQueryOperators('-in:trash', ALL_PILLARS);
      expect(negTrash.operators[0]).toMatchObject({ key: 'in', canonicalValue: 'trash', negated: true, pillars: ['mail', 'tasks'] });
      expect(negTrash.allowedPillars).toEqual(['mail', 'tasks']);
      expect(negTrash.autoScope).toBeUndefined();

      const negStarred = parseQueryOperators('-is:starred', ALL_PILLARS);
      expect(negStarred.operators[0]).toMatchObject({ key: 'is', canonicalValue: 'starred', negated: true, pillars: ['mail'] });
      expect(negStarred.autoScope).toBe('mail');

      // Drive negations for type:, ext:, folder:
      const driveNeg = parseQueryOperators('-type:image -ext:tmp -folder:Archive', ALL_PILLARS);
      expect(driveNeg.operators).toHaveLength(3);
      expect(driveNeg.operators.every((op) => op.negated)).toBe(true);
      expect(driveNeg.autoScope).toBe('drive');

      // Drive does not support negated include:hidden or is:hidden
      expect(parseQueryOperators('-include:hidden -is:hidden', ALL_PILLARS).operators).toEqual([]);
    });

    it('narrows allowedPillars for shared operators without forcing a single autoScope', () => {
      const trash = parseQueryOperators('in:trash invoice', ALL_PILLARS);
      expect(trash.autoScope).toBeUndefined();
      expect(trash.allowedPillars).toEqual(['mail', 'drive', 'tasks']);

      const archive = parseQueryOperators('in:archive invoice', ALL_PILLARS);
      expect(archive.autoScope).toBeUndefined();
      expect(archive.allowedPillars).toEqual(['mail', 'tasks']);

      const beforeDate = parseQueryOperators('before:2026-12-10', ALL_PILLARS);
      expect(beforeDate.autoScope).toBeUndefined();
      expect(beforeDate.allowedPillars).toEqual(['mail', 'tasks']);

      const folder = parseQueryOperators('folder:Reports', ALL_PILLARS);
      expect(folder.autoScope).toBeUndefined();
      expect(folder.allowedPillars).toEqual(['mail', 'drive', 'notes']);

      // Intersecting a shared operator with an exclusive operator auto-scopes to that pillar.
      const combined = parseQueryOperators('in:trash type:pdf', ALL_PILLARS);
      expect(combined.autoScope).toBe('drive');
      expect(combined.allowedPillars).toEqual(['drive']);

      const combinedTasks = parseQueryOperators('in:archive priority:high', ALL_PILLARS);
      expect(combinedTasks.autoScope).toBe('tasks');
      expect(combinedTasks.allowedPillars).toEqual(['tasks']);

      // If only one supporting pillar is enabled, shared operator auto-scopes to it.
      const driveOnly = parseQueryOperators('in:trash', ['drive', 'notes']);
      expect(driveOnly.autoScope).toBe('drive');
      expect(driveOnly.allowedPillars).toEqual(['drive']);
    });

    it('never parses quoted phrases as operators and ignores invalid values', () => {
      const quoted = parseQueryOperators('"from:samira is:unread type:pdf priority:high"', ALL_PILLARS);
      expect(quoted.operators).toEqual([]);
      expect(quoted.autoScope).toBeUndefined();

      const invalid = parseQueryOperators('with:no-at-sign before:2026-02-31 has:nothing is:bogus priority:urgent due:someday unknown:foo', ALL_PILLARS);
      expect(invalid.operators).toEqual([]);
      expect(invalid.autoScope).toBeUndefined();
    });

    it('auto-scopes incomplete exclusive operator keys while typing (e.g. from:, type:, priority:, due:, column:)', () => {
      expect(parseQueryOperators('from:', ALL_PILLARS).autoScope).toBe('mail');
      expect(parseQueryOperators('has:', ALL_PILLARS).autoScope).toBe('mail');
      expect(parseQueryOperators('type:', ALL_PILLARS).autoScope).toBe('drive');
      expect(parseQueryOperators('ext:', ALL_PILLARS).autoScope).toBe('drive');
      expect(parseQueryOperators('include:', ALL_PILLARS).autoScope).toBe('drive');
      expect(parseQueryOperators('column:', ALL_PILLARS).autoScope).toBe('tasks');
      expect(parseQueryOperators('priority:', ALL_PILLARS).autoScope).toBe('tasks');
      expect(parseQueryOperators('due:', ALL_PILLARS).autoScope).toBe('tasks');
      expect(parseQueryOperators('is:op', ALL_PILLARS).autoScope).toBe('tasks');
      expect(parseQueryOperators('before:tod', ALL_PILLARS).autoScope).toBe('tasks');
      // Shared keys do not force a single autoScope when multiple supporting pillars are enabled
      expect(parseQueryOperators('in:', ALL_PILLARS).autoScope).toBeUndefined();
      expect(parseQueryOperators('is:', ALL_PILLARS).autoScope).toBeUndefined();
      expect(parseQueryOperators('folder:', ALL_PILLARS).autoScope).toBeUndefined();
      expect(parseQueryOperators('before:', ALL_PILLARS).autoScope).toBeUndefined();
      expect(parseQueryOperators('tag:', ALL_PILLARS).autoScope).toBeUndefined();
    });

    it('returns undefined autoScope when conflicting exclusive operators appear together', () => {
      const conflict = parseQueryOperators('from:samira type:pdf', ALL_PILLARS);
      expect(conflict.autoScope).toBeUndefined();
      expect(conflict.allowedPillars).toBeUndefined();
    });

    it('respects searchablePillars when deciding autoScope', () => {
      expect(parseQueryOperators('from:samira', ['drive', 'notes']).autoScope).toBeUndefined();
      expect(parseQueryOperators('type:pdf', ['mail']).autoScope).toBeUndefined();
    });
  });

  describe('getOperatorSuggestions & applyOperatorSuggestion', () => {
    it('suggests enum values when typing key: or partial key:val and marks mode as value', () => {
      const isAll = getOperatorSuggestions('is:', { searchablePillars: ALL_PILLARS, scope: 'mail' });
      expect(isAll.mode).toBe('value');
      expect(isAll.suggestions.map((s) => s.insertText)).toEqual([
        'is:unread ',
        'is:read ',
        'is:flagged ',
      ]);

      const isPartial = getOperatorSuggestions('permit is:un', { searchablePillars: ALL_PILLARS });
      expect(isPartial.mode).toBe('value');
      expect(isPartial.suggestions.map((s) => s.insertText)).toEqual(['is:unread ']);
      expect(applyOperatorSuggestion('permit is:un', isPartial.suggestions[0]!)).toBe('permit is:unread ');

      const hasEmpty = getOperatorSuggestions('has:', { searchablePillars: ALL_PILLARS });
      expect(hasEmpty.mode).toBe('value');
      expect(hasEmpty.suggestions.map((s) => s.insertText)).toEqual(['has:attachments ']);

      const typePartial = getOperatorSuggestions('type:p', { searchablePillars: ALL_PILLARS });
      expect(typePartial.mode).toBe('value');
      expect(typePartial.suggestions.map((s) => s.insertText)).toEqual(['type:pdf ', 'type:presentation ']);
    });

    it('shows the 6 top-level app scopes first when unscoped in: is typed, with in:email alias and app-scoped sub-filters', () => {
      const unscoped = getOperatorSuggestions('in:', {
        searchablePillars: ALL_PILLARS,
        activePillar: 'mail',
        mailAccounts: SAMPLE_ACCOUNTS,
      });
      expect(unscoped.mode).toBe('value');
      expect(unscoped.suggestions.slice(0, 6).map((s) => ({
        label: s.label,
        scopePillar: s.scopePillar,
      }))).toEqual([
        { label: 'in:mail', scopePillar: 'mail' },
        { label: 'in:calendar', scopePillar: 'calendar' },
        { label: 'in:contacts', scopePillar: 'contacts' },
        { label: 'in:tasks', scopePillar: 'tasks' },
        { label: 'in:drive', scopePillar: 'drive' },
        { label: 'in:notes', scopePillar: 'notes' },
      ]);

      // in:email alias matches in:mail.
      const emailAlias = getOperatorSuggestions('in:email', { searchablePillars: ALL_PILLARS });
      expect(emailAlias.mode).toBe('value');
      expect(emailAlias.suggestions[0]).toMatchObject({ label: 'in:mail', scopePillar: 'mail' });

      // Partial prefix `in:dr` shows `in:drive` before `in:drafts` without prematurely auto-scoping to mail.
      expect(parseQueryOperators('in:dr', ALL_PILLARS).autoScope).toBeUndefined();
      const driveOrDrafts = getOperatorSuggestions('in:dr', { searchablePillars: ALL_PILLARS });
      expect(driveOrDrafts.suggestions.map((s) => s.label)).toEqual(['in:drive', 'in:drafts']);

      // Scoped inside Email (`scope: 'mail'`), `in:` shows Mail folders + connected accounts, not top-level apps.
      const mailScoped = getOperatorSuggestions('in:', {
        searchablePillars: ALL_PILLARS,
        scope: 'mail',
        mailAccounts: SAMPLE_ACCOUNTS,
      });
      expect(mailScoped.mode).toBe('value');
      expect(mailScoped.suggestions.some((s) => s.scopePillar !== undefined)).toBe(false);
      expect(mailScoped.suggestions.map((s) => s.label)).toEqual([
        'in:inbox',
        'in:sent',
        'in:drafts',
        'in:archive',
        'in:trash',
        'in:spam',
        'in:snoozed',
        'in:anywhere',
        'in:personal',
        'in:"work mail"',
      ]);

      // Negated `-in:` in Email excludes `anywhere` and offers negated accounts.
      const mailNeg = getOperatorSuggestions('-in:', {
        searchablePillars: ALL_PILLARS,
        scope: 'mail',
        mailAccounts: SAMPLE_ACCOUNTS,
      });
      expect(mailNeg.suggestions.map((s) => s.label)).toContain('-in:personal');
      expect(mailNeg.suggestions.map((s) => s.label)).toContain('-in:"work mail"');
      expect(mailNeg.suggestions.some((s) => s.label.includes('anywhere'))).toBe(false);

      // Scoped inside Tasks and Drive: only their own `in:` sub-filters.
      expect(
        getOperatorSuggestions('in:', { searchablePillars: ALL_PILLARS, scope: 'tasks', mailAccounts: SAMPLE_ACCOUNTS })
          .suggestions.map((s) => s.label),
      ).toEqual(['in:archive', 'in:trash']);
      expect(
        getOperatorSuggestions('in:', { searchablePillars: ALL_PILLARS, scope: 'drive', mailAccounts: SAMPLE_ACCOUNTS })
          .suggestions.map((s) => s.label),
      ).toEqual(['in:trash', 'in:hidden']);

      // Account whose name collides with a Mail folder role or Drive `hidden` falls back to its email address,
      // and non-ASCII account names preserve original casing so SQLite COLLATE NOCASE matches them.
      const specialAccounts: SearchMailAccount[] = [
        { id: 'mac_inbox', name: 'Inbox', email: 'inboxacct@example.test' },
        { id: 'mac_hidden', name: 'Hidden', email: 'hiddenacct@example.test' },
        { id: 'mac_unicode', name: 'Ärbeit', email: 'arbeit@example.test' },
      ];
      const specialSuggestions = getOperatorSuggestions('in:', {
        searchablePillars: ALL_PILLARS,
        scope: 'mail',
        mailAccounts: specialAccounts,
      });
      expect(specialSuggestions.suggestions.map((s) => s.label)).toContain('in:inboxacct@example.test');
      expect(specialSuggestions.suggestions.map((s) => s.label)).toContain('in:hiddenacct@example.test');
      expect(specialSuggestions.suggestions.map((s) => s.label)).toContain('in:Ärbeit');

      // Typing lowercase `in:ä` still suggests `in:Ärbeit` instead of falsely completing as a valid filter.
      const unicodePartial = getOperatorSuggestions('in:ä', {
        searchablePillars: ALL_PILLARS,
        scope: 'mail',
        mailAccounts: specialAccounts,
      });
      expect(unicodePartial.suggestions.map((s) => s.label)).toEqual(['in:Ärbeit']);
      const unicodeParsed = parseQueryOperators('in:Ärbeit', ALL_PILLARS, { mailAccounts: specialAccounts });
      expect(unicodeParsed.autoScope).toBe('mail');
      expect(formatOperatorChipLabel(unicodeParsed.operators[0]!, 'mail')).toBe('in:Ärbeit');
    });

    it('matches leading app scope tokens case-insensitively when enabled', () => {
      expect(matchLeadingAppScope('in:contacts', ALL_PILLARS, false)).toEqual({ pillar: 'contacts', rest: '' });
      expect(matchLeadingAppScope('IN:Mail', ALL_PILLARS, false)).toEqual({ pillar: 'mail', rest: '' });
      expect(matchLeadingAppScope('in:email ', ALL_PILLARS, true)).toEqual({ pillar: 'mail', rest: '' });
      expect(matchLeadingAppScope('in:calendar standup', ALL_PILLARS, true)).toEqual({ pillar: 'calendar', rest: 'standup' });
      expect(matchLeadingAppScope('in:contacts', ALL_PILLARS, true)).toBeNull();
      expect(matchLeadingAppScope('in:email', ['drive', 'notes'], false)).toBeNull();
      expect(matchLeadingAppScope('in:inbox ', ALL_PILLARS, true)).toBeNull();
    });

    it('does not hijack completed operators so Enter opens full results', () => {
      expect(getOperatorSuggestions('is:unread', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('has:attachment', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('has:attachments', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('type:pdf', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('from:samira', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('in:trash', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('in:personal', { searchablePillars: ALL_PILLARS, mailAccounts: SAMPLE_ACCOUNTS }).suggestions).toEqual([]);
      expect(getOperatorSuggestions('beacon', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
    });

    it('filters negated suggestions to backend-supported negations only', () => {
      const negIs = getOperatorSuggestions('-is:', { searchablePillars: ALL_PILLARS });
      expect(negIs.mode).toBe('value');
      expect(negIs.suggestions.map((s) => s.insertText)).toEqual([
        '-is:unread ',
        '-is:read ',
        '-is:flagged ',
        '-is:open ',
        '-is:done ',
        '-is:blocked ',
        '-is:recurring ',
      ]);

      const negIn = getOperatorSuggestions('-in:', { searchablePillars: ALL_PILLARS });
      expect(negIn.suggestions.some((s) => s.insertText.includes('anywhere'))).toBe(false);
      expect(negIn.suggestions.some((s) => s.insertText.includes('hidden'))).toBe(false);
      expect(negIn.suggestions.some((s) => s.insertText === '-in:sent ')).toBe(true);

      const negInclude = getOperatorSuggestions('-include:', { searchablePillars: ALL_PILLARS });
      expect(negInclude.suggestions).toEqual([]);
    });

    it('suggests Tasks enum values for priority:, due:, and is: in Tasks scope', () => {
      const prio = getOperatorSuggestions('priority:', { searchablePillars: ALL_PILLARS });
      expect(prio.mode).toBe('value');
      expect(prio.suggestions.map((s) => s.insertText)).toEqual([
        'priority:high ',
        'priority:medium ',
        'priority:low ',
        'priority:none ',
      ]);

      const due = getOperatorSuggestions('due:to', { searchablePillars: ALL_PILLARS });
      expect(due.mode).toBe('value');
      expect(due.suggestions.map((s) => s.insertText)).toEqual([
        'due:today ',
        'due:tomorrow ',
      ]);

      const taskIs = getOperatorSuggestions('is:', { searchablePillars: ALL_PILLARS, scope: 'tasks' });
      expect(taskIs.mode).toBe('value');
      expect(taskIs.suggestions.map((s) => s.insertText)).toEqual([
        'is:open ',
        'is:done ',
        'is:blocked ',
        'is:recurring ',
      ]);
    });

    it('suggests operator keys for partial prefixes in key mode and inserts without trailing space for value keys', () => {
      const fro = getOperatorSuggestions('fro', { searchablePillars: ALL_PILLARS });
      expect(fro.mode).toBe('key');
      expect(fro.suggestions[0]?.insertText).toBe('from:');
      expect(applyOperatorSuggestion('fro', fro.suggestions[0]!)).toBe('from:');

      const typ = getOperatorSuggestions('beacon typ', { searchablePillars: ALL_PILLARS });
      expect(typ.mode).toBe('key');
      expect(typ.suggestions[0]?.insertText).toBe('type:');
      expect(applyOperatorSuggestion('beacon typ', typ.suggestions[0]!)).toBe('beacon type:');
    });

    it('offers starter filter suggestions when scoped to Mail, Drive, or Notes with an empty input', () => {
      const mailStarters = getOperatorSuggestions('', { searchablePillars: ALL_PILLARS, scope: 'mail' });
      expect(mailStarters.mode).toBe('starter');
      expect(mailStarters.suggestions.some((s) => s.insertText === 'from:')).toBe(true);
      expect(mailStarters.suggestions.some((s) => s.insertText === 'has:attachments ')).toBe(true);
      expect(mailStarters.suggestions.some((s) => s.insertText === 'is:unread ')).toBe(true);

      const driveStarters = getOperatorSuggestions('', { searchablePillars: ALL_PILLARS, scope: 'drive' });
      expect(driveStarters.mode).toBe('starter');
      expect(driveStarters.suggestions.some((s) => s.insertText === 'type:pdf ')).toBe(true);
      expect(driveStarters.suggestions.some((s) => s.insertText === 'tag:')).toBe(true);
      expect(driveStarters.suggestions.some((s) => s.insertText === 'is:starred ')).toBe(true);

      const notesStarters = getOperatorSuggestions('', { searchablePillars: ALL_PILLARS, scope: 'notes' });
      expect(notesStarters.mode).toBe('starter');
      expect(notesStarters.suggestions.some((s) => s.insertText === 'tag:')).toBe(true);

      const tasksStarters = getOperatorSuggestions('', { searchablePillars: ALL_PILLARS, scope: 'tasks' });
      expect(tasksStarters.mode).toBe('starter');
      expect(tasksStarters.suggestions.some((s) => s.insertText === 'due:today ')).toBe(true);
      expect(tasksStarters.suggestions.some((s) => s.insertText === 'priority:high ')).toBe(true);
      expect(tasksStarters.suggestions.some((s) => s.insertText === 'column:' && s.description === 'Filter by Board Stage')).toBe(true);
      const colKeySuggestions = getOperatorSuggestions('col', { searchablePillars: ALL_PILLARS, scope: 'tasks' });
      expect(colKeySuggestions.suggestions).toContainEqual(
        expect.objectContaining({ label: 'column:stage', insertText: 'column:', description: 'Tasks · Filter by Board Stage' }),
      );
      expect(tasksStarters.suggestions.some((s) => s.insertText === 'in:archive ')).toBe(true);

      // Unscoped empty input does not emit starter suggestions (leaves room for Recent + Quick links).
      expect(getOperatorSuggestions('', { searchablePillars: ALL_PILLARS }).suggestions).toEqual([]);
    });
  });

  describe('hasBarePositiveIntegerToken', () => {
    it('detects unquoted, non-negated positive integers and ignores T- refs, quoted strings, and zero', () => {
      expect(hasBarePositiveIntegerToken('12')).toBe(true);
      expect(hasBarePositiveIntegerToken('01')).toBe(true);
      expect(hasBarePositiveIntegerToken('plumber 12')).toBe(true);
      expect(hasBarePositiveIntegerToken('T-12')).toBe(false);
      expect(hasBarePositiveIntegerToken('"12"')).toBe(false);
      expect(hasBarePositiveIntegerToken('-12')).toBe(false);
      expect(hasBarePositiveIntegerToken('0')).toBe(false);
      expect(hasBarePositiveIntegerToken('priority:high')).toBe(false);
    });
  });

  describe('operator token editing helpers', () => {
    it('removes a single operator cleanly without touching quoted phrases or other words', () => {
      const raw = 'from:samira "from:samira" permit is:unread';
      const parsed = parseQueryOperators(raw, ALL_PILLARS);
      expect(removeOperatorToken(raw, parsed.operators[0]!)).toBe('"from:samira" permit is:unread');
      expect(removeOperatorToken(raw, parsed.operators[1]!)).toBe('from:samira "from:samira" permit');
    });

    it('toggles canonical Drive/Mail operators in and out of a query string', () => {
      expect(toggleOperatorToken('beacon', 'type:pdf', 'drive')).toBe('beacon type:pdf');
      expect(toggleOperatorToken('beacon type:pdf', 'type:pdf', 'drive')).toBe('beacon');
      expect(toggleOperatorToken('beacon type:pdfs', 'type:pdf', 'drive')).toBe('beacon');
      expect(toggleOperatorToken('beacon', 'is:starred', 'drive')).toBe('beacon is:starred');
      expect(toggleOperatorToken('beacon is:starred', 'is:starred', 'drive')).toBe('beacon');
      expect(toggleOperatorToken('', 'type:pdf', 'drive')).toBe('type:pdf');
    });

    it('strips only exclusive operators for a pillar when dismissing auto-scope', () => {
      expect(stripPillarExclusiveOperators('from:samira invoice', 'mail')).toBe('invoice');
      expect(stripPillarExclusiveOperators('from:samira has:attachment', 'mail')).toBe('');
      expect(stripPillarExclusiveOperators('type:pdf beacon', 'drive')).toBe('beacon');
      expect(stripPillarExclusiveOperators('from:samira folder:Work', 'mail')).toBe('folder:Work');
    });

    it('formats every filter pill label as a unified lowercase no-space operator token', () => {
      const mailOps = parseQueryOperators(
        'from:samira -from:bob is:unread -is:unread is:flagged -is:flagged is:starred has:attachment -has:attachments in:inbox -in:sent in:anywhere in:personal -in:"Work Mail" before:2026-12-01',
        ALL_PILLARS,
        { mailAccounts: SAMPLE_ACCOUNTS, scope: 'mail' },
      ).operators;
      expect(mailOps.map((op) => formatOperatorChipLabel(op, 'mail'))).toEqual([
        'from:samira',
        '-from:bob',
        'is:unread',
        '-is:unread',
        'is:flagged',
        '-is:flagged',
        'is:starred',
        'has:attachments',
        '-has:attachments',
        'in:inbox',
        '-in:sent',
        'in:anywhere',
        'in:personal',
        '-in:"work mail"',
        'before:2026-12-01',
      ]);

      const driveOps = parseQueryOperators('type:pdf -type:image ext:txt folder:Reports is:starred include:hidden in:trash in:hidden', ALL_PILLARS).operators;
      expect(driveOps.map((op) => formatOperatorChipLabel(op, 'drive'))).toEqual([
        'type:pdf',
        '-type:image',
        'ext:txt',
        'folder:reports',
        'is:starred',
        'include:hidden',
        'in:trash',
        'in:hidden',
      ]);

      const notesOps = parseQueryOperators('tag:field/wood -tag:archive #Project-ID -#Old folder:Journal', ALL_PILLARS).operators;
      expect(notesOps.map((op) => formatOperatorChipLabel(op, 'notes'))).toEqual([
        '#field/wood',
        '-#archive',
        '#project-id',
        '-#old',
        'folder:journal',
      ]);

      const taskOps = parseQueryOperators(
        'column:"In Progress" -column:Done priority:high -priority:none due:today due:overdue due:week due:none due:2026-12-20 is:open -is:done is:blocked is:recurring in:archive in:trash before:2026-12-10 after:today tag:ops',
        ALL_PILLARS,
      ).operators;
      expect(taskOps.map((op) => formatOperatorChipLabel(op, 'tasks'))).toEqual([
        'column:"in progress"',
        '-column:done',
        'priority:high',
        '-priority:none',
        'due:today',
        'due:overdue',
        'due:week',
        'due:none',
        'due:2026-12-20',
        'is:open',
        '-is:done',
        'is:blocked',
        'is:recurring',
        'in:archive',
        'in:trash',
        'before:2026-12-10',
        'after:today',
        '#ops',
      ]);
    });

    it('extracts and matches trailing filter tokens without splitting inside unclosed quotes', () => {
      expect(hasUnclosedQuote('in:"work')).toBe(true);
      expect(hasUnclosedQuote('in:"work mail"')).toBe(false);
      expect(hasUnclosedQuote('in:personal')).toBe(false);

      expect(matchTrailingOperatorToken('in:"work', ALL_PILLARS, { mailAccounts: SAMPLE_ACCOUNTS })).toBeNull();
      expect(matchTrailingOperatorToken('in:"Work Mail"', ALL_PILLARS, { mailAccounts: SAMPLE_ACCOUNTS })).toEqual({
        token: 'in:"Work Mail"',
        rest: '',
      });
      expect(matchTrailingOperatorToken('permit has:attachment', ALL_PILLARS)).toEqual({
        token: 'has:attachments',
        rest: 'permit ',
      });
      expect(matchTrailingOperatorToken('"from:samira"', ALL_PILLARS)).toBeNull();

      expect(extractOperatorTokens('from:Samira has:attachment permit', ALL_PILLARS)).toEqual({
        tokens: ['from:Samira', 'has:attachments'],
        rest: 'permit',
      });
      expect(extractOperatorTokens('from:Samira is:un', ALL_PILLARS, { onlyFollowedByWhitespace: true })).toEqual({
        tokens: ['from:Samira'],
        rest: 'is:un',
      });

      const merged = mergeFilterTokens(['has:attachments'], ['has:attachment', 'in:"Work Mail"'], ALL_PILLARS, {
        mailAccounts: SAMPLE_ACCOUNTS,
        scope: 'mail',
      });
      expect(merged).toEqual(['has:attachments', 'in:"Work Mail"']);
      expect(buildFilterPills(merged, ALL_PILLARS, { mailAccounts: SAMPLE_ACCOUNTS, scope: 'mail' }).map((p) => p.label)).toEqual([
        'has:attachments',
        'in:"work mail"',
      ]);
    });

    it('extracts, deduplicates, and canonicalizes #tag, -#tag, tag:, and -tag: while ignoring numeric/invalid/quoted tokens', () => {
      expect(matchTrailingOperatorToken('#project', ALL_PILLARS)).toEqual({
        token: '#project',
        rest: '',
      });
      expect(matchTrailingOperatorToken('roadmap -#archive', ALL_PILLARS)).toEqual({
        token: '-#archive',
        rest: 'roadmap ',
      });
      expect(matchTrailingOperatorToken('tag:Project/Alpha', ALL_PILLARS)).toEqual({
        token: '#project/alpha',
        rest: '',
      });
      expect(matchTrailingOperatorToken('-tag:Archive', ALL_PILLARS)).toEqual({
        token: '-#archive',
        rest: '',
      });
      expect(matchTrailingOperatorToken('#828', ALL_PILLARS)).toBeNull();
      expect(matchTrailingOperatorToken('#foo!', ALL_PILLARS)).toBeNull();
      expect(matchTrailingOperatorToken('"#project"', ALL_PILLARS)).toBeNull();

      expect(extractOperatorTokens('#Project tag:project -#Archive #828 "#quoted" #bad! roadmap', ALL_PILLARS)).toEqual({
        tokens: ['#project', '#project', '-#archive'],
        rest: '#828 "#quoted" #bad! roadmap',
      });

      const merged = mergeFilterTokens(['#project'], ['tag:PROJECT', '-tag:archive', '-#archive'], ALL_PILLARS);
      expect(merged).toEqual(['#project', '-#archive']);
      expect(buildFilterPills(merged, ALL_PILLARS).map((p) => ({ label: p.label, token: p.token, key: p.operator.key }))).toEqual([
        { label: '#project', token: '#project', key: 'tag' },
        { label: '-#archive', token: '-#archive', key: 'tag' },
      ]);
    });
  });

  describe('live #tag / tag: autocomplete helpers', () => {
    const SAMPLE_TAGS: SearchTagSuggestion[] = [
      { path: 'project', count: 3, note_count: 1, task_count: 1, drive_count: 1 },
      { path: 'project/alpha', count: 2, note_count: 1, task_count: 0, drive_count: 1 },
      { path: 'urgent', count: 1, note_count: 0, task_count: 1, drive_count: 0 },
    ];

    it('detects active #, -#, tag:, and -tag: tokens while ignoring quoted, invalid, and non-tag scopes', () => {
      expect(getActiveTagQuery('#', { searchablePillars: ALL_PILLARS })).toEqual({
        prefix: '',
        negated: false,
        trigger: 'hash',
        replaceStart: 0,
        replaceEnd: 1,
      });
      expect(getActiveTagQuery('roadmap -#pro', { searchablePillars: ALL_PILLARS })).toEqual({
        prefix: 'pro',
        negated: true,
        trigger: 'hash',
        replaceStart: 8,
        replaceEnd: 13,
      });
      expect(getActiveTagQuery('tag:', { searchablePillars: ALL_PILLARS, scope: 'drive' })).toEqual({
        prefix: '',
        negated: false,
        trigger: 'operator',
        replaceStart: 0,
        replaceEnd: 4,
      });
      expect(getActiveTagQuery('-tag:#work/', { searchablePillars: ALL_PILLARS, scope: 'notes' })).toEqual({
        prefix: 'work/',
        negated: true,
        trigger: 'operator',
        replaceStart: 0,
        replaceEnd: 11,
      });

      expect(getActiveTagQuery('# ', { searchablePillars: ALL_PILLARS })).toBeNull();
      expect(getActiveTagQuery('"#pro"', { searchablePillars: ALL_PILLARS })).toBeNull();
      expect(getActiveTagQuery('#foo!', { searchablePillars: ALL_PILLARS })).toBeNull();
      expect(getActiveTagQuery('##heading', { searchablePillars: ALL_PILLARS })).toBeNull();
      expect(getActiveTagQuery('#pro', { searchablePillars: ALL_PILLARS, scope: 'mail' })).toBeNull();
      expect(getActiveTagQuery('tag:pro', { searchablePillars: ALL_PILLARS, scope: 'calendar' })).toBeNull();
      expect(getActiveTagQuery('#pro', { searchablePillars: ['mail', 'contacts'] })).toBeNull();
    });

    it('suggests matching tags for #, -#, tag:, and -tag: and yields on exact leaf matches', () => {
      const bare = getOperatorSuggestions('#', {
        searchablePillars: ALL_PILLARS,
        tagSuggestions: SAMPLE_TAGS,
      });
      expect(bare.mode).toBe('value');
      expect(bare.suggestions.map((s) => ({ label: s.label, insertText: s.insertText, complete: s.complete }))).toEqual([
        { label: '#project', insertText: '#project ', complete: true },
        { label: '#project/alpha', insertText: '#project/alpha ', complete: true },
        { label: '#urgent', insertText: '#urgent ', complete: true },
      ]);

      const partialNeg = getOperatorSuggestions('-tag:alp', {
        searchablePillars: ALL_PILLARS,
        scope: 'drive',
        tagSuggestions: SAMPLE_TAGS,
      });
      expect(partialNeg.mode).toBe('value');
      expect(partialNeg.suggestions.map((s) => s.insertText)).toEqual(['-#project/alpha ']);

      // Exact match with no longer children yields mode: 'none' so Enter submits immediately.
      expect(getOperatorSuggestions('#urgent', {
        searchablePillars: ALL_PILLARS,
        tagSuggestions: SAMPLE_TAGS,
      })).toEqual({ mode: 'none', suggestions: [] });

      // Exact match that also has nested children keeps children in key mode (below hits).
      const exactWithChild = getOperatorSuggestions('#project', {
        searchablePillars: ALL_PILLARS,
        tagSuggestions: SAMPLE_TAGS,
      });
      expect(exactWithChild.mode).toBe('key');
      expect(exactWithChild.suggestions.map((s) => s.label)).toEqual(['#project/alpha']);

      // Numeric #828 with no matching tags produces zero suggestions.
      expect(getOperatorSuggestions('#828', {
        searchablePillars: ALL_PILLARS,
        tagSuggestions: SAMPLE_TAGS,
      })).toEqual({ mode: 'none', suggestions: [] });

      // Already-committed tags of the same polarity are excluded from suggestions.
      const excluded = getOperatorSuggestions('#', {
        searchablePillars: ALL_PILLARS,
        tagSuggestions: SAMPLE_TAGS,
        excludeTagKeys: new Set(['tag:project']),
      });
      expect(excluded.suggestions.map((s) => s.label)).toEqual(['#project/alpha', '#urgent']);
    });

    it('filters # autocomplete to tags present in the active app scope and displays that app count', () => {
      const driveScoped = getOperatorSuggestions('#', {
        searchablePillars: ALL_PILLARS,
        scope: 'drive',
        tagSuggestions: SAMPLE_TAGS,
      });
      expect(driveScoped.mode).toBe('value');
      expect(driveScoped.suggestions.map((s) => ({ label: s.label, description: s.description }))).toEqual([
        { label: '#project', description: 'Tag · 1 item' },
        { label: '#project/alpha', description: 'Tag · 1 item' },
      ]);

      const tasksScoped = getOperatorSuggestions('#', {
        searchablePillars: ALL_PILLARS,
        scope: 'tasks',
        tagSuggestions: SAMPLE_TAGS,
      });
      expect(tasksScoped.mode).toBe('value');
      expect(tasksScoped.suggestions.map((s) => ({ label: s.label, description: s.description }))).toEqual([
        { label: '#project', description: 'Tag · 1 item' },
        { label: '#urgent', description: 'Tag · 1 item' },
      ]);

      const unscoped = getOperatorSuggestions('#', {
        searchablePillars: ALL_PILLARS,
        tagSuggestions: SAMPLE_TAGS,
      });
      expect(unscoped.suggestions.map((s) => ({ label: s.label, description: s.description }))).toEqual([
        { label: '#project', description: 'Tag · 3 items' },
        { label: '#project/alpha', description: 'Tag · 2 items' },
        { label: '#urgent', description: 'Tag · 1 item' },
      ]);
    });
  });
});
