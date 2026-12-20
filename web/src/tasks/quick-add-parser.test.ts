import { describe, expect, it } from 'vitest';
import {
  applyHashSuggestion,
  applyMentionSuggestion,
  applyWikiLinkSuggestion,
  findActiveHashTrigger,
  findActiveMentionTrigger,
  findActiveWikiLinkTrigger,
  normalizeTag,
  parseQuickAddInput,
  removeQuickAddChip,
  removeQuickAddChips,
} from './quick-add-parser';

// Reference date: Sunday, 2026-12-06
const TODAY = '2026-12-06';

describe('normalizeTag', () => {
  it('normalizes mixed case, leading hash, and nested paths', () => {
    expect(normalizeTag('#Work/Q2')).toBe('work/q2');
    expect(normalizeTag('Project/Outpost-v1_2')).toBe('project/outpost-v1_2');
    expect(normalizeTag('Café/Notes')).toBe('café/notes');
  });

  it('rejects empty, all-digit, malformed, and overly long tags', () => {
    expect(normalizeTag('')).toBeNull();
    expect(normalizeTag('#')).toBeNull();
    expect(normalizeTag('#123')).toBeNull();
    expect(normalizeTag('#2026/12')).toBeNull();
    expect(normalizeTag('#work//q2')).toBeNull();
    expect(normalizeTag('#/work')).toBeNull();
    expect(normalizeTag('#work/')).toBeNull();
    expect(normalizeTag('#bad tag')).toBeNull();
    expect(normalizeTag('a'.repeat(257))).toBeNull();
    expect(normalizeTag('é'.repeat(128))).toBe('é'.repeat(128));
    expect(normalizeTag('é'.repeat(129))).toBeNull();
    // 64 * 4-byte UTF-8 letters (U+10400 Deseret Capital Letter Long I) = 256 bytes
    expect(normalizeTag('𐐀'.repeat(64))).toBe('𐐨'.repeat(64));
    expect(normalizeTag('𐐀'.repeat(65))).toBeNull();
  });
});

describe('parseQuickAddInput', () => {
  it('extracts and strips #tags including nested tags and deduplicates case-insensitively', () => {
    const res = parseQuickAddInput('Call plumber #Home #Work/Q2 #home', { today: TODAY });
    expect(res.title).toBe('Call plumber');
    expect(res.tags).toEqual(['home', 'work/q2']);
    expect(res.tokenOnly).toBe(false);
    expect(res.chips.filter((c) => c.kind === 'tag').map((c) => c.tag)).toEqual(['home', 'work/q2', 'home']);
  });

  it('does not treat C#, mid-word hashes, URL fragments, or numeric #123 as tags', () => {
    const res = parseQuickAddInput('Fix C# bug #123 see https://example.com#top', { today: TODAY });
    expect(res.title).toBe('Fix C# bug #123 see https://example.com#top');
    expect(res.tags).toEqual([]);
    expect(res.tokenOnly).toBe(false);
  });

  it('parses relative dates and optional clock times (today, tomorrow, fri, next mon, tomorrow 5pm)', () => {
    expect(parseQuickAddInput('Buy milk today', { today: TODAY })).toMatchObject({
      title: 'Buy milk',
      dueDate: '2026-12-06',
      dueTime: undefined,
      tokenOnly: false,
    });

    expect(parseQuickAddInput('Call dentist tomorrow 5pm', { today: TODAY })).toMatchObject({
      title: 'Call dentist',
      dueDate: '2026-12-07',
      dueTime: '17:00',
      tokenOnly: false,
    });

    expect(parseQuickAddInput('Submit invoice tomorrow at 9:30 am #finance', { today: TODAY })).toMatchObject({
      title: 'Submit invoice',
      tags: ['finance'],
      dueDate: '2026-12-07',
      dueTime: '09:30',
      tokenOnly: false,
    });

    // Sunday 2026-12-06 -> fri = Friday 2026-12-11
    expect(parseQuickAddInput('Ship release fri #work/q2', { today: TODAY })).toMatchObject({
      title: 'Ship release',
      tags: ['work/q2'],
      dueDate: '2026-12-11',
      dueTime: undefined,
      tokenOnly: false,
    });

    // Wednesday 2026-12-09 -> fri = 2026-12-11, next mon = 2026-12-14, next fri = 2026-12-18
    expect(parseQuickAddInput('Prep deck next mon', { today: '2026-12-09' })).toMatchObject({
      title: 'Prep deck',
      dueDate: '2026-12-14',
    });
    expect(parseQuickAddInput('Retro next fri 14:30', { today: '2026-12-09' })).toMatchObject({
      title: 'Retro',
      dueDate: '2026-12-18',
      dueTime: '14:30',
    });
    expect(parseQuickAddInput('Sync this wed', { today: '2026-12-09' })).toMatchObject({
      title: 'Sync',
      dueDate: '2026-12-09',
    });
  });

  it('parses month/day, ISO dates, relative offsets, and standalone clock times', () => {
    expect(parseQuickAddInput('Renew lease dec 15', { today: TODAY })).toMatchObject({
      title: 'Renew lease',
      dueDate: '2026-12-15',
    });

    // Past month/day rolls to next year when year is omitted.
    expect(parseQuickAddInput('Tax prep jan 10th 10am', { today: TODAY })).toMatchObject({
      title: 'Tax prep',
      dueDate: '2027-01-10',
      dueTime: '10:00',
    });

    // Explicit year is honored.
    expect(parseQuickAddInput('Conference mar 3, 2028', { today: TODAY })).toMatchObject({
      title: 'Conference',
      dueDate: '2028-03-03',
    });

    // ISO date + 24h time
    expect(parseQuickAddInput('Deploy 2026-12-20 18:45', { today: TODAY })).toMatchObject({
      title: 'Deploy',
      dueDate: '2026-12-20',
      dueTime: '18:45',
    });

    // Relative offset "in N days" / "in N weeks"
    expect(parseQuickAddInput('Follow up in 3 days', { today: TODAY })).toMatchObject({
      title: 'Follow up',
      dueDate: '2026-12-09',
    });
    expect(parseQuickAddInput('Check shipment in 2 weeks', { today: TODAY })).toMatchObject({
      title: 'Check shipment',
      dueDate: '2026-12-20',
    });

    // Standalone clock time defaults to today
    expect(parseQuickAddInput('Call Dana 5pm', { today: TODAY })).toMatchObject({
      title: 'Call Dana',
      dueDate: TODAY,
      dueTime: '17:00',
    });
    expect(parseQuickAddInput('Midnight backup 12am', { today: TODAY })).toMatchObject({
      title: 'Midnight backup',
      dueDate: TODAY,
      dueTime: '00:00',
    });
    expect(parseQuickAddInput('Lunch 12pm', { today: TODAY })).toMatchObject({
      title: 'Lunch',
      dueDate: TODAY,
      dueTime: '12:00',
    });
  });

  it('ignores impossible calendar dates and avoids false positives on ordinary prose', () => {
    expect(parseQuickAddInput('Check feb 30 report', { today: TODAY })).toMatchObject({
      title: 'Check feb 30 report',
      dueDate: undefined,
    });
    expect(parseQuickAddInput('May I buy 5 apples', { today: TODAY })).toMatchObject({
      title: 'May I buy 5 apples',
      dueDate: undefined,
      dueTime: undefined,
    });
    // Short weekday abbreviations inside ordinary prose must not become due dates.
    expect(parseQuickAddInput('Buy sun cream', { today: TODAY })).toMatchObject({
      title: 'Buy sun cream',
      dueDate: undefined,
    });
    expect(parseQuickAddInput('We sat on the porch', { today: TODAY })).toMatchObject({
      title: 'We sat on the porch',
      dueDate: undefined,
    });
    // Trailing short weekdays, short weekdays with tags, with explicit times, or with this/next still parse.
    expect(parseQuickAddInput('Buy milk fri #home', { today: TODAY })).toMatchObject({
      title: 'Buy milk',
      tags: ['home'],
      dueDate: '2026-12-11',
    });
    expect(parseQuickAddInput('Call mom fri 5pm about trip', { today: TODAY })).toMatchObject({
      title: 'Call mom about trip',
      dueDate: '2026-12-11',
      dueTime: '17:00',
    });
    expect(parseQuickAddInput('Meet next mon about budget', { today: TODAY })).toMatchObject({
      title: 'Meet about budget',
      dueDate: '2026-12-07',
    });
  });

  it('rejects token-only input cleanly without creating an untitled task', () => {
    for (const raw of ['#home', '#work/q2 #urgent', 'tomorrow', 'tomorrow 5pm', '#home fri']) {
      const res = parseQuickAddInput(raw, { today: TODAY });
      expect(res.title, `input ${raw}`).toBe('');
      expect(res.tokenOnly, `input ${raw}`).toBe(true);
    }

    const blank = parseQuickAddInput('   ', { today: TODAY });
    expect(blank.title).toBe('');
    expect(blank.tokenOnly).toBe(false);
  });

  it('supports extension hooks for @contact and [[link]] chips (#596)', () => {
    const res = parseQuickAddInput('Review [[Q2 Plan]] with @dana #work tomorrow', {
      today: TODAY,
      extensions: {
        parseContact: (raw) => ({ label: raw, contactQuery: raw.slice(1) }),
        parseLink: (inner) => ({ label: inner, linkTarget: inner }),
      },
    });
    expect(res.title).toBe('Review with');
    expect(res.tags).toEqual(['work']);
    expect(res.contacts).toEqual(['dana']);
    expect(res.links).toEqual(['Q2 Plan']);
    expect(res.dueDate).toBe('2026-12-07');
    expect(res.chips.map((c) => c.kind)).toEqual(['link', 'contact', 'tag', 'due']);
  });

  it('strips multi-word known @Contact names, keeps unknown @text plain, and rejects token-only @contact / [[link]] inputs', () => {
    const knownContacts = [
      { id: 'cnt_1', label: 'Dana Whitfield' },
      { id: 'cnt_2', label: 'Alice' },
    ];
    const knownLinks = new Map([
      ['launch plan', { kind: 'note' as const, targetId: 'itm_note_1', label: 'Launch Plan' }],
    ]);
    const extensions = {
      knownContacts,
      parseLink: (inner: string) => {
        const match = knownLinks.get(inner.trim().toLowerCase());
        if (!match) return null;
        return {
          label: match.label,
          linkTarget: `${match.kind}:${match.targetId}`,
          linkKind: match.kind,
          targetId: match.targetId,
        };
      },
    };

    const withKnownAndUnknown = parseQuickAddInput(
      'Follow up with @Dana Whitfield and @stranger on [[Launch Plan]]',
      { today: TODAY, extensions },
    );
    expect(withKnownAndUnknown.title).toBe('Follow up with and @stranger on');
    expect(withKnownAndUnknown.contacts).toEqual(['cnt_1']);
    expect(withKnownAndUnknown.links).toEqual(['note:itm_note_1']);
    expect(withKnownAndUnknown.tokenOnly).toBe(false);

    // Unknown @text stays plain text and does not produce a contact chip.
    const unknownOnly = parseQuickAddInput('Email @unknownperson tomorrow', {
      today: TODAY,
      extensions,
    });
    expect(unknownOnly.title).toBe('Email @unknownperson');
    expect(unknownOnly.contacts).toEqual([]);
    expect(unknownOnly.dueDate).toBe('2026-12-07');

    // Token-only @contact and [[link]] inputs are rejected cleanly.
    for (const raw of ['@Alice', '@Dana Whitfield', '[[Launch Plan]]', '@Alice [[Launch Plan]] #home']) {
      const res = parseQuickAddInput(raw, { today: TODAY, extensions });
      expect(res.title, `input ${raw}`).toBe('');
      expect(res.tokenOnly, `input ${raw}`).toBe(true);
    }
  });

  it('removes single and duplicate parsed chips cleanly even with leading/double whitespace', () => {
    const raw = 'Call plumber #home tomorrow 5pm';
    const parsed = parseQuickAddInput(raw, { today: TODAY });
    const tagChip = parsed.chips.find((c) => c.kind === 'tag')!;
    expect(removeQuickAddChip(raw, tagChip)).toBe('Call plumber tomorrow 5pm');
    const dueChip = parsed.chips.find((c) => c.kind === 'due')!;
    expect(removeQuickAddChip(raw, dueChip)).toBe('Call plumber #home');

    const dupRaw = '  #work   Ship   sync  #WORK  tomorrow';
    const dupParsed = parseQuickAddInput(dupRaw, { today: TODAY });
    const workChips = dupParsed.chips.filter((c) => c.kind === 'tag' && c.tag === 'work');
    expect(workChips).toHaveLength(2);
    expect(removeQuickAddChips(dupRaw, workChips)).toBe('Ship sync tomorrow');
  });
});

describe('active # trigger & suggestion application', () => {
  it('detects bare # and partial nested prefixes at caret', () => {
    expect(findActiveHashTrigger('Buy milk #', 10)).toEqual({ start: 9, end: 10, prefix: '' });
    expect(findActiveHashTrigger('Buy milk #out', 13)).toEqual({ start: 9, end: 13, prefix: 'out' });
    expect(findActiveHashTrigger('#work/q2 tomorrow', 8)).toEqual({ start: 0, end: 8, prefix: 'work/q2' });
    expect(findActiveHashTrigger('Fix C#', 6)).toBeNull();
    expect(findActiveHashTrigger('Plain text', 5)).toBeNull();
  });

  it('applies suggestion cleanly with trailing space and updated caret', () => {
    const input = 'Buy milk #out';
    const trigger = findActiveHashTrigger(input, input.length)!;
    expect(applyHashSuggestion(input, trigger, 'project/outpost')).toEqual({
      value: 'Buy milk #project/outpost ',
      caret: 'Buy milk #project/outpost '.length,
    });
  });
});

describe('active @ mention and [[ link triggers (#596)', () => {
  it('detects bare @ and partial prefixes while ignoring email addresses', () => {
    expect(findActiveMentionTrigger('Call @', 6)).toEqual({ start: 5, end: 6, prefix: '' });
    expect(findActiveMentionTrigger('Call @dan', 9)).toEqual({ start: 5, end: 9, prefix: 'dan' });
    expect(findActiveMentionTrigger('@alice tomorrow', 6)).toEqual({ start: 0, end: 6, prefix: 'alice' });
    expect(findActiveMentionTrigger('Email dana@example.com', 15)).toBeNull();
    expect(findActiveMentionTrigger('Call @Dana Whitfield ', 21)).toBeNull();
  });

  it('applies @mention suggestion cleanly with trailing space', () => {
    const input = 'Call @dan';
    const trigger = findActiveMentionTrigger(input, input.length)!;
    expect(applyMentionSuggestion(input, trigger, 'Dana Whitfield')).toEqual({
      value: 'Call @Dana Whitfield ',
      caret: 'Call @Dana Whitfield '.length,
    });
  });

  it('detects open [[ triggers with spaces and ignores closed [[...]] tokens', () => {
    expect(findActiveWikiLinkTrigger('Review [[', 9)).toEqual({ start: 7, end: 9, prefix: '' });
    expect(findActiveWikiLinkTrigger('Review [[Launch Pl', 18)).toEqual({
      start: 7,
      end: 18,
      prefix: 'Launch Pl',
    });
    expect(findActiveWikiLinkTrigger('Review [[Launch Plan]] done', 27)).toBeNull();
    expect(findActiveWikiLinkTrigger('Review [[Launch]] and [[T-0', 27)).toEqual({
      start: 22,
      end: 27,
      prefix: 'T-0',
    });
  });

  it('applies [[link]] suggestion cleanly with closing brackets and trailing space', () => {
    const input = 'Review [[Launch Pl';
    const trigger = findActiveWikiLinkTrigger(input, input.length)!;
    expect(applyWikiLinkSuggestion(input, trigger, 'Launch Plan')).toEqual({
      value: 'Review [[Launch Plan]] ',
      caret: 'Review [[Launch Plan]] '.length,
    });
  });
});
