import type { SurfaceRow } from './index';

const frame = { selector: '[data-testid="settings-layout"] > .section-layout-content' };
const container = { selector: '.settings-group' };
const row = (route: string, seed?: SurfaceRow['seed']): SurfaceRow => ({ route, seed, frame, container });

export const settingsRows: SurfaceRow[] = [
  // The list route shows Profile & Appearance beside the list on desktop, and the section list on phone.
  {
    ...row('/settings'),
    phoneFrame: { selector: '[data-testid="settings-layout"] > .section-layout-nav' },
    phoneContainer: { selector: '[data-testid="settings-layout"] .section-layout-group' },
  },
  row('/settings/profile'),
  row('/settings/security'),
  row('/settings/security/activity'),
  row('/settings/connected-apps'),
  row('/settings/mail'),
  row('/settings/mail/$accountId', 'mailAccount'),
  row('/settings/calendar'),
  row('/settings/calendar-contacts'),
  row('/settings/calendar-contacts/$connectionId', 'syncConnection'),
  row('/settings/tasks'),
  row('/settings/notes'),
  row('/settings/date-time'),
  row('/settings/notifications'),
  row('/settings/storage'),
  row('/settings/shortcuts'),
];
