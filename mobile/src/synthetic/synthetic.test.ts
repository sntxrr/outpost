import * as synthetic from './index';
import {
  getSyntheticMailThreadById,
  syntheticContacts,
  syntheticMailThreads,
  syntheticSummary,
  syntheticUser,
} from './index';

describe('synthetic workspace dataset (Wave 3 Note & Drive fixtures retired)', () => {
  it('retains offline preview user profile, mail, and contacts while retiring Note and Drive fixtures', () => {
    expect(syntheticUser.display_name).toBe('Maya Lin');
    expect(syntheticMailThreads.length).toBeGreaterThanOrEqual(8);
    expect(syntheticContacts.length).toBeGreaterThan(0);

    // Wave 0 synthetic Note & Drive fixtures and helpers are removed in Wave 3.
    expect('syntheticNotes' in synthetic).toBe(false);
    expect('syntheticNoteFolders' in synthetic).toBe(false);
    expect('getSyntheticNoteById' in synthetic).toBe(false);
    expect('syntheticDriveItems' in synthetic).toBe(false);
  });

  it('keeps relational IDs and summary counts internally consistent', () => {
    const unreadCount = syntheticMailThreads.reduce((sum, t) => sum + t.unread_count, 0);
    expect(syntheticSummary.unreadEmailCount).toBe(unreadCount);
    expect(syntheticSummary.contactCount).toBe(syntheticContacts.length);
    expect(syntheticSummary.driveItemCount).toBe(0);
    expect(syntheticSummary.noteCount).toBe(0);
    expect(syntheticSummary.todayEventCount).toBe(0);
    expect(syntheticSummary.openTaskCount).toBe(0);

    for (const thread of syntheticMailThreads) {
      expect(thread.message_count).toBe(thread.messages.length);
      expect(getSyntheticMailThreadById(thread.id)).toBe(thread);
    }
  });
});
