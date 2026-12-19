import {
  detectSuggestedFollowUp,
  evaluateSuggestedFollowUp,
  formatFollowUpSpecLabel,
} from './follow-up-detector';

describe('composer local follow-up suggestion detector', () => {
  // Monday, May 11, 2026 10:00 AM America/New_York (EDT, UTC-4)
  const mondayMorning = new Date('2026-05-11T14:00:00Z');
  const zone = 'America/New_York';

  it('suggests 9:00 AM on a referenced future meeting date', () => {
    const res = detectSuggestedFollowUp(
      'Can you review the deck before Thursday’s meeting?',
      { now: mondayMorning, zone },
    );
    expect(res).not.toBeNull();
    expect(res?.kind).toBe('meeting');
    // Thursday May 14, 2026 09:00 EDT = 13:00Z
    expect(res?.remindAt.toISOString()).toBe('2026-05-14T13:00:00.000Z');
  });

  it('ignores past meeting recaps', () => {
    const res = detectSuggestedFollowUp(
      'Thanks for the meeting on Thursday, here are the notes.',
      { now: mondayMorning, zone },
    );
    expect(res).toBeNull();
  });

  it('suggests next business day 9:00 AM after a concrete future deadline', () => {
    const res = detectSuggestedFollowUp(
      'Please send the signed contract by Friday.',
      { now: mondayMorning, zone },
    );
    expect(res).not.toBeNull();
    expect(res?.kind).toBe('deadline');
    // Friday May 15 -> next business day Monday May 18 09:00 EDT = 13:00Z
    expect(res?.remindAt.toISOString()).toBe('2026-05-18T13:00:00.000Z');
  });

  it('suggests +3 business days 9:00 AM on explicit reply ask and ignores bare question marks', () => {
    expect(
      detectSuggestedFollowUp('Did you see the game last night?', { now: mondayMorning, zone }),
    ).toBeNull();

    const ask = detectSuggestedFollowUp('Please let me know what you think.', {
      now: mondayMorning,
      zone,
    });
    expect(ask?.kind).toBe('reply_ask');
    // Monday + 3 business days = Thursday May 14 09:00 EDT = 13:00Z
    expect(ask?.remindAt.toISOString()).toBe('2026-05-14T13:00:00.000Z');
  });

  it('strips signatures and quoted replies, and honors enabled/armed/dismissed flags', () => {
    const quotedOnly = evaluateSuggestedFollowUp({
      enabled: true,
      armed: false,
      dismissed: false,
      plain: false,
      bodyHTML:
        '<p>Got it, thanks!</p>' +
        '<div data-signature=""><p>Please let me know anytime</p></div>' +
        '<blockquote><p>Due by 2026-05-20</p></blockquote>',
      bodyText: '',
      zone,
      now: mondayMorning,
    });
    expect(quotedOnly).toBeNull();

    const disabled = evaluateSuggestedFollowUp({
      enabled: false,
      armed: false,
      dismissed: false,
      plain: true,
      bodyHTML: '',
      bodyText: 'Please confirm by tomorrow.',
      zone,
      now: mondayMorning,
    });
    expect(disabled).toBeNull();

    const armed = evaluateSuggestedFollowUp({
      enabled: true,
      armed: true,
      dismissed: false,
      plain: true,
      bodyHTML: '',
      bodyText: 'Please confirm by tomorrow.',
      zone,
      now: mondayMorning,
    });
    expect(armed).toBeNull();
  });

  it('formats preset and fixed-time Follow-up Reminder specs cleanly', () => {
    expect(formatFollowUpSpecLabel({ preset: '2d' }, zone)).toBe('In 2 days');
    expect(formatFollowUpSpecLabel({ preset: '3d' }, zone)).toBe('In 3 days');
    expect(formatFollowUpSpecLabel({ preset: '1w' }, zone)).toBe('In 1 week');
    expect(formatFollowUpSpecLabel({ remind_at: '2026-05-14T13:00:00Z' }, zone)).toContain('May');
  });
});
