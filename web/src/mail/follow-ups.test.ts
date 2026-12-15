import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import {
  applyMailFollowUpCounts,
  followUpOwnerMessageID,
  isSentMessageEligibleForFollowUp,
  mailFollowUpCountsKey,
  newestEligibleSentMessageID,
  parseMailFollowUpCounts,
} from './follow-ups-api';
import { defaultFollowUpCustomParts, followUpPresets } from './follow-ups-times';
import { shouldGroupMailList } from './mail-list-groups';
import { mailListScope } from './search';
import { validateMailSearch } from './search-query';
import { followUpNavBadge, mailSelectionScopeKey } from './unified-nav';

describe('followUpPresets and defaultFollowUpCustomParts', () => {
  it('computes 2 days, 3 days, and 1 week presets matching backend offsets', () => {
    const now = new Date('2026-12-15T17:30:00.000Z');
    const presets = followUpPresets(now);
    expect(presets.map((p) => p.id)).toEqual(['2d', '3d', '1w']);
    expect(presets.map((p) => p.label)).toEqual(['2 days', '3 days', '1 week']);
    expect(presets[0]!.remindAt.toISOString()).toBe('2026-12-17T17:30:00.000Z');
    expect(presets[1]!.remindAt.toISOString()).toBe('2026-12-18T17:30:00.000Z');
    expect(presets[2]!.remindAt.toISOString()).toBe('2026-12-22T17:30:00.000Z');
  });

  it('defaults custom picker to tomorrow 9:00 AM in the User timezone when arming or rescheduling a due reminder', () => {
    const now = new Date('2026-12-15T22:15:00.000Z');
    // 22:15 UTC is still Dec 15 in America/New_York (17:15 EST), so tomorrow is Dec 16 09:00.
    expect(defaultFollowUpCustomParts(now, 'America/New_York')).toEqual({
      date: '2026-12-16',
      time: '09:00',
    });
    // 22:15 UTC is already Dec 16 in Asia/Tokyo (07:15 JST), so tomorrow is Dec 17 09:00.
    expect(defaultFollowUpCustomParts(now, 'Asia/Tokyo')).toEqual({
      date: '2026-12-17',
      time: '09:00',
    });
    // A past (due) remind_at resets to tomorrow 9:00 AM instead of prefilling an invalid past time.
    expect(defaultFollowUpCustomParts(now, 'America/New_York', '2026-12-14T14:00:00.000Z')).toEqual({
      date: '2026-12-16',
      time: '09:00',
    });
    // A still-future remind_at preserves its wall-clock parts in the User timezone.
    expect(defaultFollowUpCustomParts(now, 'America/New_York', '2026-12-20T19:30:00.000Z')).toEqual({
      date: '2026-12-20',
      time: '14:30',
    });
  });
});

describe('follow-up counts parsing and cache patching', () => {
  it('validates counts and patches mailFollowUpCountsKey in place', () => {
    expect(parseMailFollowUpCounts(null)).toBeNull();
    expect(parseMailFollowUpCounts({ due_count: -1, waiting_count: 0 })).toBeNull();
    expect(parseMailFollowUpCounts({ due_count: '2', waiting_count: 1 })).toBeNull();
    expect(parseMailFollowUpCounts({ due_count: 2, waiting_count: 5 })).toEqual({
      due_count: 2,
      waiting_count: 5,
    });

    const queryClient = new QueryClient();
    expect(applyMailFollowUpCounts(queryClient, 'usr_1', { due_count: 3, waiting_count: 1 })).toBe(true);
    expect(queryClient.getQueryData(mailFollowUpCountsKey('usr_1'))).toEqual({
      due_count: 3,
      waiting_count: 1,
    });
    expect(applyMailFollowUpCounts(queryClient, 'usr_1', 'invalid')).toBe(false);
    expect(queryClient.getQueryData(mailFollowUpCountsKey('usr_1'))).toEqual({
      due_count: 3,
      waiting_count: 1,
    });
  });
});

describe('sent message eligibility and owner resolution', () => {
  it('accepts sent copies and own-identity messages outside drafts/trash/spam and rejects incoming mail', () => {
    const own = new Set(['maya@example.test', 'alias@example.test']);
    expect(isSentMessageEligibleForFollowUp({ folderRole: 'sent' })).toBe(true);
    expect(isSentMessageEligibleForFollowUp({ isSent: true, folderRole: 'inbox' })).toBe(true);
    expect(
      isSentMessageEligibleForFollowUp({
        folderRole: 'inbox',
        fromAddress: 'Alias@Example.Test',
        ownAddresses: own,
      }),
    ).toBe(true);

    // Rejects drafts, trash, spam, and incoming messages from other senders.
    expect(isSentMessageEligibleForFollowUp({ isDraft: true, folderRole: 'sent' })).toBe(false);
    expect(isSentMessageEligibleForFollowUp({ isSent: true, folderRole: 'drafts' })).toBe(false);
    expect(isSentMessageEligibleForFollowUp({ isSent: true, folderRole: 'trash' })).toBe(false);
    expect(isSentMessageEligibleForFollowUp({ isSent: true, folderRole: 'spam' })).toBe(false);
    expect(
      isSentMessageEligibleForFollowUp({
        folderRole: 'inbox',
        fromAddress: 'other@partner.test',
        ownAddresses: own,
      }),
    ).toBe(false);
  });

  it('resolves the owning sent message by sent_message_id, copy_ids, or newest is_sent fallback', () => {
    const messages = [
      { id: 'msg_in', is_sent: false, is_draft: false },
      { id: 'msg_sent_2', copy_ids: ['msg_sent_2', 'msg_sent_2_copy'], is_sent: true, is_draft: false },
      { id: 'msg_sent_1', is_sent: true, is_draft: false },
    ];
    expect(
      followUpOwnerMessageID(messages, {
        id: 'mfu_1',
        remind_at: '2026-12-20T09:00:00Z',
        status: 'pending',
        sent_message_id: 'msg_sent_1',
      }),
    ).toBe('msg_sent_1');
    expect(
      followUpOwnerMessageID(messages, {
        id: 'mfu_2',
        remind_at: '2026-12-20T09:00:00Z',
        status: 'due',
        sent_message_id: 'msg_sent_2_copy',
      }),
    ).toBe('msg_sent_2');
    expect(
      followUpOwnerMessageID(messages, {
        id: 'mfu_3',
        remind_at: '2026-12-20T09:00:00Z',
        status: 'pending',
      }),
    ).toBe('msg_sent_2');
    expect(
      followUpOwnerMessageID([{ id: 'msg_only_in', is_sent: false }], {
        id: 'mfu_4',
        remind_at: '2026-12-20T09:00:00Z',
        status: 'due',
      }),
    ).toBeNull();
  });

  it('resolves the newest eligible sent message in a conversation even when the latest reply is incoming or trashed', () => {
    const roles = new Map([
      ['mfl_inbox', 'inbox'],
      ['mfl_sent', 'sent'],
      ['mfl_trash', 'trash'],
      ['mfl_drafts', 'drafts'],
    ]);
    // Newest is an incoming reply; next is a trashed sent copy; third is an active sent message.
    expect(
      newestEligibleSentMessageID(
        [
          { id: 'msg_incoming', folder_id: 'mfl_inbox', is_sent: false, is_draft: false },
          { id: 'msg_trashed_sent', folder_id: 'mfl_trash', is_sent: true, is_draft: false },
          { id: 'msg_draft_sent', folder_id: 'mfl_drafts', is_sent: true, is_draft: true },
          { id: 'msg_real_sent', folder_id: 'mfl_sent', is_sent: true, is_draft: false },
        ],
        roles,
      ),
    ).toBe('msg_real_sent');

    // Conversation with only incoming messages returns null (strict no-op).
    expect(
      newestEligibleSentMessageID(
        [{ id: 'msg_incoming', folder_id: 'mfl_inbox', is_sent: false, is_draft: false }],
        roles,
      ),
    ).toBeNull();
  });
});

describe('App Drawer Follow-ups badge_mode and route validation', () => {
  it('shows Follow-ups badge only when dueCount > 0 and honors badge_mode', () => {
    expect(followUpNavBadge(0, 'dot')).toEqual({ kind: 'none' });
    expect(followUpNavBadge(0, 'count')).toEqual({ kind: 'none' });
    expect(followUpNavBadge(0, 'off')).toEqual({ kind: 'none' });
    expect(followUpNavBadge(2, 'off')).toEqual({ kind: 'none' });
    expect(followUpNavBadge(2, 'dot')).toEqual({ kind: 'dot', ariaLabel: '2 due' });
    expect(followUpNavBadge(2, 'count')).toEqual({ kind: 'count', text: '2', ariaLabel: '2 due' });
    expect(followUpNavBadge(120, 'count')).toEqual({ kind: 'count', text: '99+', ariaLabel: '120 due' });
  });

  it('validates /mail?view=follow_ups and excludes Follow-ups from message list grouping and search scope', () => {
    expect(validateMailSearch({ view: 'follow_ups' })).toEqual({
      q: undefined,
      message: undefined,
      folder: undefined,
      view: 'follow_ups',
    });
    expect(
      shouldGroupMailList({
        searchActive: false,
        outboxOpen: false,
        selection: { kind: 'follow_ups' },
      }),
    ).toBe(false);
    expect(mailListScope({ kind: 'follow_ups' }, [])).toBeNull();
    expect(
      mailSelectionScopeKey({
        validPickedSelection: { kind: 'follow_ups' },
        selection: { kind: 'follow_ups' },
        searchActive: false,
        filtersOnList: false,
        filter: '',
        grouping: true,
      }),
    ).toBe('follow_ups');
  });
});
