import type { SurfaceRow } from './index';

const frame = { selector: '.work-surface.drive-browser' };
// The table shows only when the folder has something in it, so both rows seed a folder.
const container = { selector: '.drive-table-scroll' };

export const driveRows: SurfaceRow[] = [
  { route: '/drive', seed: 'driveFolder', frame, container },
  { route: '/drive', search: 'view=trash', seed: 'trashedDriveFolder', frame, container },
];
