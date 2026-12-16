import { describe, expect, it } from 'vitest';
import { jobName } from '../admin/job-names';
import {
  formatMailRuleRunAppliedSummary,
  formatMailRuleRunMatchSummary,
} from './rule-run-dialog';
import {
  effectiveMailRuleViewName,
  summarizeMailRuleOutcome,
} from './rule-summary';

describe('MailRuleRunDialog summary formatting', () => {
  it('formats synchronous and truncated dry_run match summaries', () => {
    expect(formatMailRuleRunMatchSummary({ matched_count: 0, truncated: false })).toBe(
      'No current Inbox messages match this rule.',
    );
    expect(formatMailRuleRunMatchSummary({ matched_count: 1, truncated: false })).toBe(
      'This rule matches 1 message currently in Inbox.',
    );
    expect(formatMailRuleRunMatchSummary({ matched_count: 14, truncated: false })).toBe(
      'This rule matches 14 messages currently in Inbox.',
    );
    expect(formatMailRuleRunMatchSummary({ matched_count: 0, truncated: true })).toBe(
      '0 of the newest 2,000 Inbox messages match this rule. Older Inbox messages may still match.',
    );
    expect(formatMailRuleRunMatchSummary({ matched_count: 42, truncated: true })).toBe(
      'Matches 42 of the newest 2,000 Inbox messages.',
    );
  });

  it('formats synchronous and background apply toast summaries', () => {
    expect(
      formatMailRuleRunAppliedSummary('Receipts', {
        applied_count: 0,
        skipped_count: 0,
        background: true,
      }),
    ).toEqual({
      message: 'Running "Receipts" on Inbox in the background…',
      detail: 'You’ll be notified in the bell when it finishes.',
    });
    expect(
      formatMailRuleRunAppliedSummary('Receipts', {
        applied_count: 1,
        skipped_count: 0,
        background: false,
      }),
    ).toEqual({
      message: 'Applied "Receipts" to 1 message',
    });
    expect(
      formatMailRuleRunAppliedSummary('Receipts', {
        applied_count: 5,
        skipped_count: 2,
        background: false,
      }),
    ).toEqual({
      message: 'Applied "Receipts" to 5 messages (2 skipped)',
    });
  });

  it('formats Rule-backed Mail View summaries and Admin job label', () => {
    const emptyFolders = new Map<string, { display_name: string; imap_name: string }>();
    expect(effectiveMailRuleViewName({ name: 'Receipts', view_name: '' })).toBe('Receipts');
    expect(effectiveMailRuleViewName({ name: 'Receipts', view_name: '  Tax Receipts  ' })).toBe('Tax Receipts');

    expect(
      summarizeMailRuleOutcome(
        { name: 'Receipts', actions: [], show_as_view: true, view_name: '' },
        emptyFolders,
      ),
    ).toBe('Show as view "Receipts"');

    expect(
      summarizeMailRuleOutcome(
        {
          name: 'Receipts',
          actions: [{ type: 'archive' }],
          show_as_view: true,
          view_name: 'Tax Receipts',
        },
        emptyFolders,
      ),
    ).toBe('Archive · Show as view "Tax Receipts"');

    expect(jobName('maintenance.mail_rule_view_backfill')).toBe('Update a rule mail view');
  });
});
