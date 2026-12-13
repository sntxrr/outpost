import { useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { validateCalendarSearch, type WeekStart } from '../calendar/dates';
import { MiniMonth } from '../components/ui/mini-month';
import { todayKey, useDateTimePreferences } from '../lib/date-time';

export function WorkbenchMiniCalendar({ userID }: { userID: string }) {
  const navigate = useNavigate();
  const { pathname, searchStr } = useLocation({
    select: (location) => ({ pathname: location.pathname, searchStr: location.searchStr }),
  });
  const dateTimePrefs = useDateTimePreferences(userID);

  const [instant, setInstant] = useState(() => new Date());
  useEffect(() => {
    const interval = window.setInterval(() => setInstant(new Date()), 30_000);
    const refresh = () => {
      if (!document.hidden) setInstant(new Date());
    };
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const today = todayKey(dateTimePrefs, instant);
  const weekStart: WeekStart = dateTimePrefs.weekStart;

  const calendarSearch = useMemo(() => {
    if (pathname !== '/calendar' || !searchStr) return {};
    const params = new URLSearchParams(searchStr);
    return validateCalendarSearch({
      date: params.get('date') ?? undefined,
      view: params.get('view') ?? undefined,
    });
  }, [pathname, searchStr]);
  const selectedDate = calendarSearch.date ?? today;

  return (
    <section
      className="workbench-mini-calendar"
      data-testid="workbench-mini-calendar"
      aria-label="Mini calendar"
    >
      <MiniMonth
        date={selectedDate}
        today={today}
        weekStart={weekStart}
        showWeekNumbers
        showTodayButton
        onDate={(day) => {
          void navigate({
            to: '/calendar',
            search: calendarSearch.view ? { date: day, view: calendarSearch.view } : { date: day },
          });
        }}
      />
    </section>
  );
}
