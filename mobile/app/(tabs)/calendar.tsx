import { CalendarDays } from 'lucide-react-native';
import React from 'react';

import { PlaceholderAppScreen } from '../../src/navigation';
import { syntheticCalendarEvents, syntheticSummary } from '../../src/synthetic';

export default function CalendarTabScreen() {
  return (
    <PlaceholderAppScreen
      testID="calendar-screen"
      icon={CalendarDays}
      title="Calendar"
      badgeLabel={`${syntheticSummary.todayEventCount} today`}
      summary="Full Calendar views arrive in Wave 2. Previewing synthetic studio events in the active Surface style."
      sectionTitle="Upcoming schedule"
      items={syntheticCalendarEvents.map((event) => ({
        id: event.id,
        title: event.summary,
        subtitle: event.location ? `${event.calendar_name} · ${event.location}` : event.calendar_name,
        meta: event.display_time,
      }))}
    />
  );
}
