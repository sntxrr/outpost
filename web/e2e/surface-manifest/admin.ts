import type { SurfaceRow } from './index';

// The Admin frame looks the same in every Surface style until #1006.
const frame = { selector: '[data-testid="admin-layout"] > .section-layout-content', pending: 1006 };
const row = (route: string, selector: string, pending?: number, record?: Pick<SurfaceRow, 'seed' | 'ready'>): SurfaceRow => ({
  route, ...record, frame, container: { selector, pending },
});

export const adminRows: SurfaceRow[] = [
  // The list route shows Users & invites beside the list.
  row('/admin', '.admin-users-table-wrap', 1012),
  row('/admin/users', '.admin-users-table-wrap', 1012),
  // The User opens in a sheet over the list.
  row('/admin/users/$userId', '.admin-users-table-wrap', 1012, { seed: 'adminUser', ready: '[data-testid="admin-user-sheet"]' }),
  row('/admin/general', '.admin-setting-rows', 1012),
  row('/admin/sign-in', '.admin-setting-rows', 1012),
  row('/admin/connected-accounts', '.admin-setup-intro', 1012),
  row('/admin/storage', '.admin-setting-rows', 1012),
  row('/admin/email', '.admin-setup-intro', 1012),
  row('/admin/ai', '.admin-ai-card'),
  row('/admin/system', '.admin-system-panel'),
  row('/admin/jobs', '.admin-jobs-panel'),
  row('/admin/backups', '.admin-backups-panel'),
  row('/admin/logs', '.admin-logs-panel'),
  row('/admin/audit', '.admin-audit-panel'),
];
