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
} from '@outpost/tasks-quick-add';

// Reference date: Sunday, 2026-12-06
const TODAY = '2026-12-06';

describe('@outpost/tasks-quick-add on mobile', () => {
  describe('normalizeTag', () => {
    it('normalizes mixed case, leading hashes, nested segments, and multi-byte UTF-8 boundaries', () => {
      expect(normalizeTag('#Work/Q2')).toBe('work/q2');
      expect(normalizeTag('Café/Notes')).toBe('café/notes');
      // 128 * 2-byte UTF-8 chars = 256 bytes (allowed); 129 * 2 = 258 bytes (rejected)
      expect(normalizeTag('é'.repeat(128))).toBe('é'.repeat(128));
      expect(normalizeTag('é'.repeat(129))).toBeNull();
      // 64 * 4-byte UTF-8 letters (U+10400 Deseret Capital Letter Long I) = 256 bytes
      expect(normalizeTag('𐐀'.repeat(64))).toBe('𐐨'.repeat(64));
      expect(normalizeTag('𐐀'.repeat(65))).toBeNull();
    });

    it('rejects empty, all-digit, and malformed tags', () => {
      expect(normalizeTag('')).toBeNull();
      expect(normalizeTag('#')).toBeNull();
      expect(normalizeTag('#123')).toBeNull();
      expect(normalizeTag('#2026/12')).toBeNull();
      expect(normalizeTag('#work//q2')).toBeNull();
      expect(normalizeTag('#bad tag')).toBeNull();
    });
  });

  describe('parseQuickAddInput', () => {
    it('extracts #tags, natural dates/times, @contacts, and [[links]] while stripping tokens from the title', () => {
      const res = parseQuickAddInput(
        'Review [[Launch Plan]] with @Dana Whitfield #Work/Q2 #work/q2 tomorrow 5pm',
        {
          today: TODAY,
          extensions: {
            knownContacts: [{ id: 'cnt_dana', label: 'Dana Whitfield' }],
            parseLink: (inner) =>
              inner === 'Launch Plan'
                ? {
                    label: 'Launch Plan',
                    linkTarget: 'note:itm_note_1',
                    linkKind: 'note',
                    targetId: 'itm_note_1',
                  }
                : null,
          },
        },
      );

      expect(res.title).toBe('Review with');
      expect(res.tags).toEqual(['work/q2']);
      expect(res.contacts).toEqual(['cnt_dana']);
      expect(res.links).toEqual(['note:itm_note_1']);
      expect(res.dueDate).toBe('2026-12-07');
      expect(res.dueTime).toBe('17:00');
      expect(res.tokenOnly).toBe(false);
      expect(res.chips.map((c) => c.kind)).toEqual(['link', 'contact', 'tag', 'tag', 'due']);
    });

    it('parses today, fri, next mon, in 3 days, and protects ordinary prose from false positives', () => {
      expect(parseQuickAddInput('Buy milk today', { today: TODAY })).toMatchObject({
        title: 'Buy milk',
        dueDate: '2026-12-06',
        dueTime: undefined,
      });
      expect(parseQuickAddInput('Ship release fri #work', { today: TODAY })).toMatchObject({
        title: 'Ship release',
        tags: ['work'],
        dueDate: '2026-12-11',
      });
      expect(parseQuickAddInput('Prep deck next mon', { today: '2026-12-09' })).toMatchObject({
        title: 'Prep deck',
        dueDate: '2026-12-14',
      });
      expect(parseQuickAddInput('Follow up in 3 days', { today: TODAY })).toMatchObject({
        title: 'Follow up',
        dueDate: '2026-12-09',
      });
      expect(parseQuickAddInput('Buy sun cream', { today: TODAY })).toMatchObject({
        title: 'Buy sun cream',
        dueDate: undefined,
      });
    });

    it('flags token-only input cleanly without misflagging whitespace-only input', () => {
      const extensions = {
        knownContacts: [{ id: 'cnt_alice', label: 'Alice' }],
        parseLink: (inner: string) => ({ label: inner, linkTarget: `note:${inner}` }),
      };

      for (const raw of ['#home', 'tomorrow 5pm', '@Alice', '[[Spec]]', '#home fri']) {
        const res = parseQuickAddInput(raw, { today: TODAY, extensions });
        expect(res.title).toBe('');
        expect(res.tokenOnly).toBe(true);
      }

      const blank = parseQuickAddInput('   ', { today: TODAY, extensions });
      expect(blank.title).toBe('');
      expect(blank.tokenOnly).toBe(false);
    });

    it('removes parsed chips cleanly using original offsets', () => {
      const raw = 'Call plumber #home tomorrow 5pm';
      const parsed = parseQuickAddInput(raw, { today: TODAY });
      const tagChip = parsed.chips.find((c) => c.kind === 'tag')!;
      const dueChip = parsed.chips.find((c) => c.kind === 'due')!;
      expect(removeQuickAddChip(raw, tagChip)).toBe('Call plumber tomorrow 5pm');
      expect(removeQuickAddChips(raw, [tagChip, dueChip])).toBe('Call plumber');
    });
  });

  describe('active trigger detection and suggestion application', () => {
    it('detects and applies #, @, and [[ autocomplete triggers', () => {
      const hashInput = 'Buy milk #out';
      const hashTrigger = findActiveHashTrigger(hashInput, hashInput.length);
      expect(hashTrigger).toEqual({ start: 9, end: 13, prefix: 'out' });
      expect(applyHashSuggestion(hashInput, hashTrigger!, 'project/outpost')).toEqual({
        value: 'Buy milk #project/outpost ',
        caret: 'Buy milk #project/outpost '.length,
      });

      const mentionInput = 'Call @dan';
      const mentionTrigger = findActiveMentionTrigger(mentionInput, mentionInput.length);
      expect(mentionTrigger).toEqual({ start: 5, end: 9, prefix: 'dan' });
      expect(applyMentionSuggestion(mentionInput, mentionTrigger!, 'Dana Whitfield')).toEqual({
        value: 'Call @Dana Whitfield ',
        caret: 'Call @Dana Whitfield '.length,
      });
      expect(findActiveMentionTrigger('Email dana@example.com', 15)).toBeNull();

      const wikiInput = 'Review [[Launch Pl';
      const wikiTrigger = findActiveWikiLinkTrigger(wikiInput, wikiInput.length);
      expect(wikiTrigger).toEqual({ start: 7, end: 18, prefix: 'Launch Pl' });
      expect(applyWikiLinkSuggestion(wikiInput, wikiTrigger!, 'Launch Plan')).toEqual({
        value: 'Review [[Launch Plan]] ',
        caret: 'Review [[Launch Plan]] '.length,
      });
    });
  });
});
