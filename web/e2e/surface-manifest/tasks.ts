import type { SurfaceRow } from './index';

const tasks = {
  frame: { selector: '[data-testid="tasks-surface"]' },
  container: { selector: '.tasks-column', pending: 1008 },
};

export const tasksRows: SurfaceRow[] = [
  { route: '/tasks', ...tasks },
  // The Task opens in a dialog over the board.
  { route: '/tasks/$taskRef', seed: 'task', ready: '[data-testid="task-dialog-due-date"]', ...tasks },
];
