import { syntheticMailThreads } from './mail';
import type { SyntheticMailThread } from './types';

export { syntheticMailThreads } from './mail';
export {
  syntheticContacts,
  syntheticSummary,
  syntheticUser,
} from './workspace';
export type {
  SyntheticContact,
  SyntheticMailAddress,
  SyntheticMailAttachment,
  SyntheticMailMessage,
  SyntheticMailThread,
  SyntheticTask,
  SyntheticTaskColumn,
  SyntheticTaskColumnId,
  SyntheticTaskList,
  SyntheticTaskPriority,
  SyntheticTaskSubtask,
  SyntheticUserProfile,
  SyntheticWorkspaceSummary,
} from './types';

export function getSyntheticMailThreadById(id: string): SyntheticMailThread | undefined {
  return syntheticMailThreads.find((thread) => thread.id === id);
}
