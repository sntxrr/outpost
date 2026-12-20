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
} from '@outpost/tasks-quick-add';

// Full parser edge-case coverage lives in web/src/tasks/quick-add-parser.test.ts;
// this suite verifies mobile Jest/RN resolution and runtime parity for @outpost/tasks-quick-add.
describe('@outpost/tasks-quick-add mobile integration', () => {
  const today = '2026-12-06';

  it('normalizes tags and enforces UTF-8 byte limits without host TextEncoder', () => {
    expect(normalizeTag('#Work/Q2')).toBe('work/q2');
    expect(normalizeTag('𐐀'.repeat(64))).toBe('𐐨'.repeat(64));
    expect(normalizeTag('𐐀'.repeat(65))).toBeNull();
    expect(normalizeTag('#123')).toBeNull();
  });

  it('parses shorthand tokens, rejects token-only input, and removes chips', () => {
    const raw = 'Review [[Launch Plan]] with @Dana Whitfield #Work/Q2 tomorrow 5pm';
    const parsed = parseQuickAddInput(raw, {
      today,
      extensions: {
        knownContacts: [{ id: 'cnt_dana', label: 'Dana Whitfield' }],
        parseLink: (inner) => ({ label: inner, linkTarget: `note:${inner}` }),
      },
    });

    expect(parsed).toMatchObject({
      title: 'Review with',
      tags: ['work/q2'],
      contacts: ['cnt_dana'],
      links: ['note:Launch Plan'],
      dueDate: '2026-12-07',
      dueTime: '17:00',
      tokenOnly: false,
    });

    const dueChip = parsed.chips.find((c) => c.kind === 'due')!;
    expect(removeQuickAddChip(raw, dueChip)).toBe(
      'Review [[Launch Plan]] with @Dana Whitfield #Work/Q2',
    );

    expect(parseQuickAddInput('#home tomorrow', { today })).toMatchObject({
      title: '',
      tokenOnly: true,
    });
  });

  it('detects and applies #, @, and [[ autocomplete triggers', () => {
    const hashTrigger = findActiveHashTrigger('Buy milk #out', 13)!;
    expect(applyHashSuggestion('Buy milk #out', hashTrigger, 'project/outpost').value).toBe(
      'Buy milk #project/outpost ',
    );

    const mentionTrigger = findActiveMentionTrigger('Call @dan', 9)!;
    expect(applyMentionSuggestion('Call @dan', mentionTrigger, 'Dana Whitfield').value).toBe(
      'Call @Dana Whitfield ',
    );

    const wikiTrigger = findActiveWikiLinkTrigger('See [[Plan', 10)!;
    expect(applyWikiLinkSuggestion('See [[Plan', wikiTrigger, 'Launch Plan').value).toBe(
      'See [[Launch Plan]] ',
    );
  });
});
