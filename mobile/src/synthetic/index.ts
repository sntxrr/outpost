import { syntheticMailThreads } from './mail';
import { syntheticNotes } from './notes';
import type { SyntheticMailThread, SyntheticNote } from './types';

export { syntheticMailThreads } from './mail';
export { syntheticNoteFolders, syntheticNotes } from './notes';
export {
  syntheticContacts,
  syntheticDriveItems,
  syntheticSummary,
  syntheticUser,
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
