import { syntheticMailThreads } from './mail';
import { syntheticNotes } from './notes';
import { syntheticTasks } from './tasks';
import type {
  SyntheticMailThread,
  SyntheticNote,
  SyntheticTask,
  SyntheticTaskColumnId,
} from './types';

export { syntheticMailThreads } from './mail';
export { syntheticNoteFolders, syntheticNotes } from './notes';
export { syntheticTaskColumns, syntheticTaskLists, syntheticTasks } from './tasks';
export {
  syntheticCalendarEvents,
  syntheticContacts,
  syntheticDriveItems,
  syntheticSummary,
  syntheticUser,
  syntheticWorkbench,
} from './workspace';
export type {
  SyntheticCalendarEvent,
  SyntheticContact,
  SyntheticDriveItem,
  SyntheticMailAddress,
  SyntheticMailAttachment,
  SyntheticMailMessage,
  SyntheticMailThread,
  SyntheticNote,
  SyntheticNoteFolder,
  SyntheticTask,
  SyntheticTaskColumn,
  SyntheticTaskColumnId,
  SyntheticTaskList,
  SyntheticTaskPriority,
  SyntheticTaskSubtask,
  SyntheticUserProfile,
  SyntheticWorkbenchData,
  SyntheticWorkspaceSummary,
} from './types';

export function getSyntheticMailThreadById(id: string): SyntheticMailThread | undefined {
  return syntheticMailThreads.find((thread) => thread.id === id);
}

export function getSyntheticNoteById(id: string): SyntheticNote | undefined {
  return syntheticNotes.find((note) => note.id === id);
}

export function getSyntheticTasksByColumn(
  columnId: SyntheticTaskColumnId,
): readonly SyntheticTask[] {
  return syntheticTasks.filter((task) => task.column_id === columnId);
}
