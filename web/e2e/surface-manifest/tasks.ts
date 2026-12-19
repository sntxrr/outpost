import type { SurfaceRow } from './index';

const tasks = {
  frame: { selector: '[data-testid="tasks-surface"]' },
  container: { selector: '.tasks-column' },
  // On phone, Tasks opens in its grouped List view.
  phoneContainer: { selector: '.tasks-list, .tasks-column' },
};

export const tasksRows: SurfaceRow[] = [
  { route: '/tasks', ...tasks },
  // The Task opens in a dialog over the board.
  { route: '/tasks/$taskRef', seed: 'task', ready: '[data-testid="task-dialog-due-date"]', ...tasks },
];
