import {
  getSyntheticMailThreadById,
  getSyntheticNoteById,
  syntheticContacts,
  syntheticDriveItems,
  syntheticMailThreads,
  syntheticNoteFolders,
  syntheticNotes,
  syntheticSummary,
  syntheticUser,
} from './index';

describe('synthetic workspace dataset (Wave 3 Notes & Drive fixtures retained)', () => {
  it('provides deterministic fixtures for Notes, Drive, and offline fallback user profile', () => {
    expect(syntheticUser.display_name).toBe('Maya Lin');
    expect(syntheticMailThreads.length).toBeGreaterThanOrEqual(8);
    expect(syntheticNotes.length).toBeGreaterThanOrEqual(6);
    expect(syntheticNoteFolders).toHaveLength(3);
    expect(syntheticContacts.length).toBeGreaterThan(0);
    expect(syntheticDriveItems.length).toBeGreaterThan(0);
  });

  it('keeps relational IDs and summary counts internally consistent', () => {
    const unreadCount = syntheticMailThreads.reduce((sum, t) => sum + t.unread_count, 0);
    expect(syntheticSummary.unreadEmailCount).toBe(unreadCount);
    expect(syntheticSummary.driveItemCount).toBe(syntheticDriveItems.length);
    expect(syntheticSummary.noteCount).toBe(syntheticNotes.length);
    expect(syntheticSummary.todayEventCount).toBe(0);
    expect(syntheticSummary.openTaskCount).toBe(0);

    for (const thread of syntheticMailThreads) {
      expect(thread.message_count).toBe(thread.messages.length);
      expect(getSyntheticMailThreadById(thread.id)).toBe(thread);
    }

    for (const note of syntheticNotes) {
      expect(getSyntheticNoteById(note.id)).toBe(note);
      expect(syntheticNoteFolders.some((f) => f.id === note.note_folder_id)).toBe(true);
    }
  });
});
