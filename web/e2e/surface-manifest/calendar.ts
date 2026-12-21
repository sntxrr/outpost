import type { SurfaceRow } from './index';

export const calendarRows: SurfaceRow[] = [
  {
    route: '/calendar',
    frame: { selector: '.work-surface.calendar-workspace' },
    // The grid of whichever view is open.
    container: { selector: '.calendar-time-scroll, .calendar-month-grid' },
    // On phone, Calendar defaults to Agenda view (or its empty placeholder when no events exist).
    phoneContainer: { selector: '.calendar-agenda, .calendar-empty, .calendar-time-scroll, .calendar-month-grid' },
  },
  {
    route: '/calendar',
    search: 'view=month',
    frame: { selector: '.work-surface.calendar-workspace' },
    container: { selector: '.calendar-month-grid' },
  },
];
