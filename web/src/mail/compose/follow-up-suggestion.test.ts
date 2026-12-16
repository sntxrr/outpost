import { describe, expect, it } from 'vitest';
import { wallClockParts } from '../time-presets';
import { detectSuggestedFollowUp, evaluateSuggestedFollowUp } from './follow-up-suggestion';

// Wednesday, Dec 16, 2026 at 10:30 AM in America/New_York (EST, UTC-5).
const WED_NY = new Date('2026-12-16T15:30:00Z');
// Thursday, Dec 17, 2026 at 10:30 AM in America/New_York.
const THU_NY = new Date('2026-12-17T15:30:00Z');
// Friday, Dec 18, 2026 at 10:30 AM in America/New_York.
const FRI_NY = new Date('2026-12-18T15:30:00Z');

describe('detectSuggestedFollowUp', () => {
  describe('concrete future deadlines -> next business day 9:00 AM', () => {
    it('suggests Monday 9:00 AM after a Friday deadline ("by Friday")', () => {
      const suggestion = detectSuggestedFollowUp('Could you send the signed contract by Friday?', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(suggestion).not.toBeNull();
      expect(suggestion!.kind).toBe('deadline');
      expect(wallClockParts(suggestion!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-21',
        time: '09:00',
      });
    });

    it('suggests next business day 9:00 AM after a mid-week deadline ("due Thursday")', () => {
      const suggestion = detectSuggestedFollowUp('The budget sheet is due Thursday.', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(suggestion).not.toBeNull();
      expect(suggestion!.kind).toBe('deadline');
      expect(wallClockParts(suggestion!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-18',
        time: '09:00',
      });
    });

    it('handles "by EOD" and "by end of week" skipping weekends', () => {
      const eod = detectSuggestedFollowUp('Need the final copy by EOD.', {
        now: FRI_NY,
        zone: 'America/New_York',
      });
      expect(eod?.kind).toBe('deadline');
      expect(wallClockParts(eod!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-21',
        time: '09:00',
      });

      const eow = detectSuggestedFollowUp('Please wrap this up by end of week.', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(eow?.kind).toBe('deadline');
      expect(wallClockParts(eow!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-21',
        time: '09:00',
      });
    });

    it('handles explicit month/day and ISO deadlines', () => {
      const monthDay = detectSuggestedFollowUp('Please submit revisions by Dec 22.', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(monthDay?.kind).toBe('deadline');
      expect(wallClockParts(monthDay!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-23',
        time: '09:00',
      });

      const iso = detectSuggestedFollowUp('Deadline is 2026-12-25 for vendor sign-off.', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(iso?.kind).toBe('deadline');
      // Dec 25, 2026 is a Friday -> next business day is Monday Dec 28.
      expect(wallClockParts(iso!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-28',
        time: '09:00',
      });
    });

    it('rolls year-less future month over New Year and ignores explicit past dates', () => {
      const rollover = detectSuggestedFollowUp('Please return the form by Jan 4.', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(rollover?.kind).toBe('deadline');
      // Jan 4, 2027 is Monday -> next business day is Tue Jan 5, 2027.
      expect(wallClockParts(rollover!.remindAt, 'America/New_York')).toEqual({
        date: '2027-01-05',
        time: '09:00',
      });

      expect(
        detectSuggestedFollowUp('That was due 2025-05-10.', {
          now: WED_NY,
          zone: 'America/New_York',
        }),
      ).toBeNull();
      expect(
        detectSuggestedFollowUp('Completed by May 1, 2020.', {
          now: WED_NY,
          zone: 'America/New_York',
        }),
      ).toBeNull();
    });
  });

  describe('referenced meeting dates -> 9:00 AM on meeting date', () => {
    it('suggests 9:00 AM on the referenced future meeting date', () => {
      const meeting = detectSuggestedFollowUp('Can we align before our meeting on Friday?', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(meeting?.kind).toBe('meeting');
      expect(wallClockParts(meeting!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-18',
        time: '09:00',
      });

      const possessive = detectSuggestedFollowUp("Sending notes ahead of Thursday's call.", {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(possessive?.kind).toBe('meeting');
      expect(wallClockParts(possessive!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-17',
        time: '09:00',
      });

      const isoMeeting = detectSuggestedFollowUp('Sharing prep materials for our demo on 2026-12-22.', {
        now: WED_NY,
        zone: 'America/New_York',
      });
      expect(isoMeeting?.kind).toBe('meeting');
      expect(wallClockParts(isoMeeting!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-22',
        time: '09:00',
      });
    });

    it('ignores past-recap references to meetings', () => {
      expect(
        detectSuggestedFollowUp('Thanks for the meeting on Monday — great chatting.', {
          now: WED_NY,
          zone: 'America/New_York',
        }),
      ).toBeNull();
      expect(
        detectSuggestedFollowUp('Here are the notes from our call on Tuesday.', {
          now: WED_NY,
          zone: 'America/New_York',
        }),
      ).toBeNull();
      expect(
        detectSuggestedFollowUp('The call Friday was cancelled and we can review Friday later.', {
          now: WED_NY,
          zone: 'America/New_York',
        }),
      ).toBeNull();
    });
  });

  describe('explicit reply / action ask phrases -> +3 business days 9:00 AM', () => {
    it.each([
      'Let me know if this looks good.',
      'Please confirm your shipping address.',
      'Could you send the updated invoice?',
      'Waiting on your feedback before we publish.',
      'Can you share the design files?',
      'Looking forward to hearing from you.',
    ])('detects explicit ask %j and suggests +3 business days at 9:00 AM', (body) => {
      const suggestion = detectSuggestedFollowUp(body, {
        now: THU_NY,
        zone: 'America/New_York',
      });
      expect(suggestion).not.toBeNull();
      expect(suggestion!.kind).toBe('reply_ask');
      // Thu Dec 17 + 3 business days -> Fri 18 (1), Mon 21 (2), Tue 22 (3).
      expect(wallClockParts(suggestion!.remindAt, 'America/New_York')).toEqual({
        date: '2026-12-22',
        time: '09:00',
      });
    });

    it('respects the User timezone when computing 9:00 AM', () => {
      // 2026-12-16 20:00 UTC is already Thursday Dec 17 05:00 in Asia/Tokyo!
      const suggestion = detectSuggestedFollowUp('Please confirm receipt.', {
        now: new Date('2026-12-16T20:00:00Z'),
        zone: 'Asia/Tokyo',
      });
      expect(suggestion?.kind).toBe('reply_ask');
      expect(wallClockParts(suggestion!.remindAt, 'Asia/Tokyo')).toEqual({
        date: '2026-12-22',
        time: '09:00',
      });
    });
  });

  describe('plain ? questions are ignored', () => {
    it.each([
      'How are you?',
      'Did you see the game last night?',
      'What time does lunch start?',
      'Are you available?',
      'Is that the right link?',
    ])('ignores plain question %j', (body) => {
      expect(detectSuggestedFollowUp(body, { now: WED_NY, zone: 'America/New_York' })).toBeNull();
    });
  });
});

describe('evaluateSuggestedFollowUp (signature/quote stripping & gating)', () => {
  it('ignores ask phrases and deadlines inside signatures and quoted replies', () => {
    const plainWithQuotedAsk = [
      'Sounds good!',
      '',
      'On Tue, Dec 15, 2026 at 10:00 AM, Bob wrote:',
      '> Please send the deck by Friday.',
      '> Let me know before our meeting on Thursday.',
      '',
      '-- ',
      'Alice · Let me know if you need anything by Friday',
    ].join('\n');
    expect(
      evaluateSuggestedFollowUp({
        enabled: true,
        armed: false,
        dismissed: false,
        plain: true,
        bodyHTML: '',
        bodyText: plainWithQuotedAsk,
        zone: 'America/New_York',
        now: WED_NY,
      }),
    ).toBeNull();
  });

  it('hides suggestions when disabled, already armed, or dismissed for the session', () => {
    const base = {
      plain: true,
      bodyHTML: '',
      bodyText: 'Please confirm by Friday.',
      zone: 'America/New_York',
      now: WED_NY,
    };
    expect(evaluateSuggestedFollowUp({ ...base, enabled: true, armed: false, dismissed: false })).not.toBeNull();
    expect(evaluateSuggestedFollowUp({ ...base, enabled: false, armed: false, dismissed: false })).toBeNull();
    expect(evaluateSuggestedFollowUp({ ...base, enabled: true, armed: true, dismissed: false })).toBeNull();
    expect(evaluateSuggestedFollowUp({ ...base, enabled: true, armed: false, dismissed: true })).toBeNull();
  });
});
