import type { SurfaceRow } from './index';

const frame = { selector: '[data-testid="admin-layout"] > .section-layout-content' };
const row = (route: string, selector: string, record?: Pick<SurfaceRow, 'seed' | 'ready'>): SurfaceRow => ({
  route, ...record, frame, container: { selector },
});

export const adminRows: SurfaceRow[] = [
  // The list route shows Users & invites beside the list on desktop, and the section list on phone.
  {
    ...row('/admin', '.admin-users-table-wrap'),
    phoneFrame: { selector: '[data-testid="admin-layout"] > .section-layout-nav' },
    phoneContainer: { selector: '[data-testid="admin-layout"] .section-layout-group' },
  },
  row('/admin/users', '.admin-users-table-wrap'),
  // The User opens in a sheet over the list.
  row('/admin/users/$userId', '.admin-users-table-wrap', { seed: 'adminUser', ready: '[data-testid="admin-user-sheet"]' }),
  row('/admin/general', '.admin-setting-rows'),
  row('/admin/sign-in', '.admin-setting-rows'),
  row('/admin/connected-accounts', '.admin-connected-provider'),
  row('/admin/storage', '.admin-setting-rows'),
  row('/admin/email', '.admin-setup-intro'),
  row('/admin/ai', '.admin-ai-card'),
  row('/admin/system', '.admin-system-panel'),
  row('/admin/jobs', '.admin-jobs-panel'),
  row('/admin/backups', '.admin-backups-panel'),
  row('/admin/logs', '.admin-logs-panel'),
  row('/admin/audit', '.admin-audit-panel'),
];
