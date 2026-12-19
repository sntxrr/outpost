import {
  candidateDismissKey,
  detectEmptySubject,
  detectForgottenAttachment,
  detectRelativeDaySchedule,
  evaluateSendChecks,
  extractNamedRecipientCandidates,
  normalizeForRecipientMatch,
} from './send-checks';
import type { RecipientSuggestion } from './types';

describe('composer local send checks', () => {
  const sarahSuggestion: RecipientSuggestion = {
    address: 'sarah.chen@example.com',
    name: 'Sarah Chen',
    source: 'contact',
  };
  const davidSuggestion: RecipientSuggestion = {
    address: 'david.kim@example.com',
    name: 'David Kim',
    source: 'correspondent',
  };

  describe('forgotten_attachment', () => {
    it('flags attachment intent when no files, inline images, or invite exist', () => {
      expect(detectForgottenAttachment('Please see the attached Q3 report.', false)).toBe(true);
      expect(detectForgottenAttachment("I'll attach the slides shortly.", false)).toBe(true);
      expect(detectForgottenAttachment('Enclosed is the signed form.', false)).toBe(true);
    });

    it('ignores negated phrases and idiomatic emotional usage', () => {
      expect(detectForgottenAttachment('No attachment needed for this update.', false)).toBe(false);
      expect(detectForgottenAttachment('Sent without attachments.', false)).toBe(false);
      expect(detectForgottenAttachment('No strings attached to this offer.', false)).toBe(false);
      expect(detectForgottenAttachment("I'm not emotionally attached to this idea.", false)).toBe(false);
    });

    it('clears when satisfied by an attachment, inline image, or filled calendar invite', () => {
      const base = {
        enabled: true,
        phase: 'live' as const,
        plain: false,
        bodyHTML: '<p>See the attached file.</p>',
        bodyText: '',
        subject: 'Report',
        existingRecipients: ['alice@example.com'],
        ownIdentities: [],
        ownName: 'Maya Lin',
        hasRegularAttachments: false,
        hasPendingUploads: false,
        hasFilledCalendarInvite: false,
        suggestionsByCandidate: new Map(),
        dismissedKeys: new Set<string>(),
        zone: 'America/New_York',
      };

      expect(evaluateSendChecks(base).map((c) => c.kind)).toContain('forgotten_attachment');
      expect(
        evaluateSendChecks({ ...base, hasRegularAttachments: true }).map((c) => c.kind),
      ).not.toContain('forgotten_attachment');
      expect(
        evaluateSendChecks({ ...base, hasFilledCalendarInvite: true }).map((c) => c.kind),
      ).not.toContain('forgotten_attachment');
      expect(
        evaluateSendChecks({
          ...base,
          bodyHTML: '<p>See the attached photo:</p><img src="/api/v1/mail/drafts/drf_1/attachments/att_1">',
        }).map((c) => c.kind),
      ).not.toContain('forgotten_attachment');
    });

    it('ignores attachment words inside signature or quoted reply blocks', () => {
      const checks = evaluateSendChecks({
        enabled: true,
        phase: 'live',
        plain: false,
        bodyHTML:
          '<p>Sounds great, thanks!</p>' +
          '<div data-signature=""><p>See my attached vCard</p></div>' +
          '<p>On Mon, Bob wrote:</p><blockquote><p>Please review the attached invoice.</p></blockquote>',
        bodyText: '',
        subject: 'Re: Invoice',
        existingRecipients: ['bob@example.com'],
        ownIdentities: [],
        ownName: 'Maya Lin',
        hasRegularAttachments: false,
        hasPendingUploads: false,
        hasFilledCalendarInvite: false,
        suggestionsByCandidate: new Map(),
        dismissedKeys: new Set(),
        zone: 'America/New_York',
      });
      expect(checks).toEqual([]);
    });
  });

  describe('missing_recipient', () => {
    it('extracts explicit add/CC candidates and skips greetings or casual mentions', () => {
      expect(extractNamedRecipientCandidates('Adding Sarah Chen and looping in David.')).toEqual([
        'Sarah Chen',
        'David',
      ]);
      expect(extractNamedRecipientCandidates('Hi Sarah, I spoke with David yesterday.')).toEqual([]);
      expect(extractNamedRecipientCandidates('Not adding Sarah to this thread.')).toEqual([]);
    });

    it('surfaces matching contacts not yet on To/Cc/Bcc and excludes existing or own addresses', () => {
      const suggestions = new Map<string, readonly RecipientSuggestion[]>([
        [normalizeForRecipientMatch('Sarah'), [sarahSuggestion]],
        [normalizeForRecipientMatch('David'), [davidSuggestion]],
      ]);

      const checks = evaluateSendChecks({
        enabled: true,
        phase: 'live',
        plain: false,
        bodyHTML: '<p>Looping in Sarah and cc’ing David on this.</p>',
        bodyText: '',
        subject: 'Sync',
        existingRecipients: ['David Kim <david.kim@example.com>'],
        ownIdentities: [{ email: 'maya@example.com', display_name: 'Maya Lin' }],
        ownName: 'Maya Lin',
        hasRegularAttachments: false,
        hasPendingUploads: false,
        hasFilledCalendarInvite: false,
        suggestionsByCandidate: suggestions,
        dismissedKeys: new Set(),
        zone: 'America/New_York',
      });

      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        kind: 'missing_recipient',
        candidateName: 'Sarah',
        dismissKey: candidateDismissKey('Sarah'),
        matches: [sarahSuggestion],
      });
    });
  });

  describe('empty_subject', () => {
    it('only triggers at send or schedule phase, never during live typing', () => {
      expect(detectEmptySubject('   ')).toBe(true);
      expect(detectEmptySubject('Hello')).toBe(false);

      const base = {
        enabled: true,
        plain: true,
        bodyHTML: '',
        bodyText: 'Quick note.',
        subject: '   ',
        existingRecipients: ['alice@example.com'],
        ownIdentities: [],
        ownName: 'Maya Lin',
        hasRegularAttachments: false,
        hasPendingUploads: false,
        hasFilledCalendarInvite: false,
        suggestionsByCandidate: new Map(),
        dismissedKeys: new Set<string>(),
        zone: 'America/New_York',
      };

      expect(evaluateSendChecks({ ...base, phase: 'live' })).toEqual([]);
      expect(evaluateSendChecks({ ...base, phase: 'send' }).map((c) => c.kind)).toEqual([
        'empty_subject',
      ]);
      expect(evaluateSendChecks({ ...base, phase: 'schedule' }).map((c) => c.kind)).toEqual([
        'empty_subject',
      ]);
    });
  });

  describe('relative_day_schedule', () => {
    it('flags relative-day wording when deliverAt falls on a different calendar day', () => {
      const now = new Date('2026-05-11T14:00:00Z'); // 10:00 AM EDT
      const tomorrow = new Date('2026-05-12T13:00:00Z'); // 09:00 AM EDT next day
      const laterToday = new Date('2026-05-11T21:00:00Z'); // 05:00 PM EDT same day

      expect(
        detectRelativeDaySchedule({
          text: 'Let us meet tomorrow morning.',
          deliverAt: tomorrow,
          zone: 'America/New_York',
          now,
        }),
      ).toMatchObject({ matchedPhrase: 'tomorrow', nowDate: '2026-05-11', deliverDate: '2026-05-12' });

      expect(
        detectRelativeDaySchedule({
          text: 'Let us meet tomorrow morning.',
          deliverAt: laterToday,
          zone: 'America/New_York',
          now,
        }),
      ).toBeNull();
    });

    it('respects dismissed keys and enabled=false toggle', () => {
      const now = new Date('2026-05-11T14:00:00Z');
      const tomorrow = new Date('2026-05-12T13:00:00Z');
      const base = {
        enabled: true,
        phase: 'schedule' as const,
        plain: true,
        bodyHTML: '',
        bodyText: 'See you tonight!',
        subject: 'Dinner',
        existingRecipients: ['alice@example.com'],
        ownIdentities: [],
        ownName: 'Maya Lin',
        hasRegularAttachments: false,
        hasPendingUploads: false,
        hasFilledCalendarInvite: false,
        suggestionsByCandidate: new Map(),
        dismissedKeys: new Set<string>(),
        deliverAt: tomorrow,
        zone: 'America/New_York',
        now,
      };

      expect(evaluateSendChecks(base).map((c) => c.kind)).toEqual(['relative_day_schedule']);
      expect(
        evaluateSendChecks({ ...base, dismissedKeys: new Set(['relative_day_schedule']) }),
      ).toEqual([]);
      expect(evaluateSendChecks({ ...base, enabled: false })).toEqual([]);
    });
  });
});
