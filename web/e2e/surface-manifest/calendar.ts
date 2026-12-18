import type { SurfaceRow } from './index';

export const calendarRows: SurfaceRow[] = [
  {
    route: '/calendar',
    frame: { selector: '.work-surface.calendar-workspace' },
    // The grid of whichever view is open.
    container: { selector: '.calendar-time-scroll, .calendar-month-grid', pending: 1009 },
  },
];
