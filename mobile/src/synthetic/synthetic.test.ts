import {
  getSyntheticMailThreadById,
  getSyntheticNoteById,
  getSyntheticTasksByColumn,
  syntheticCalendarEvents,
  syntheticContacts,
  syntheticDriveItems,
  syntheticMailThreads,
  syntheticNoteFolders,
  syntheticNotes,
  syntheticSummary,
  syntheticTaskColumns,
  syntheticTasks,
  syntheticUser,
  syntheticWorkbench,
} from './index';

describe('synthetic workspace dataset', () => {
  it('provides rich deterministic fixtures across Email, Tasks, Notes, and Workbench', () => {
    expect(syntheticUser.display_name).toBe('Maya Lin');
    expect(syntheticMailThreads.length).toBeGreaterThanOrEqual(8);
    expect(syntheticTasks.length).toBeGreaterThanOrEqual(12);
    expect(syntheticNotes.length).toBeGreaterThanOrEqual(6);
    expect(syntheticNoteFolders).toHaveLength(3);
    expect(syntheticTaskColumns.map((c) => c.id)).toEqual(['todo', 'in_progress', 'done']);
    expect(syntheticCalendarEvents.length).toBeGreaterThan(0);
    expect(syntheticContacts.length).toBeGreaterThan(0);
    expect(syntheticDriveItems.length).toBeGreaterThan(0);
    expect(syntheticWorkbench.scratchpad.length).toBeGreaterThan(0);
  });

  it('keeps relational IDs and summary counts internally consistent', () => {
    const unreadCount = syntheticMailThreads.reduce((sum, t) => sum + t.unread_count, 0);
    expect(syntheticSummary.unreadEmailCount).toBe(unreadCount);
    expect(syntheticSummary.openTaskCount).toBe(
      syntheticTasks.filter((t) => t.column_id !== 'done').length,
    );
    expect(syntheticSummary.noteCount).toBe(syntheticNotes.length);

    for (const thread of syntheticMailThreads) {
      expect(thread.message_count).toBe(thread.messages.length);
      expect(getSyntheticMailThreadById(thread.id)).toBe(thread);
    }

    for (const note of syntheticNotes) {
      expect(getSyntheticNoteById(note.id)).toBe(note);
      expect(syntheticNoteFolders.some((f) => f.id === note.note_folder_id)).toBe(true);
    }

    for (const col of syntheticTaskColumns) {
      expect(getSyntheticTasksByColumn(col.id).length).toBeGreaterThan(0);
    }
  });
});
