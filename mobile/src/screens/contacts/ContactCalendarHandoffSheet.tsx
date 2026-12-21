import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import React, { Suspense, useCallback, useMemo } from 'react';

import {
  calendarDateTimePrefsFromServer,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { collectOwnCalendarEmails } from '@/screens/calendar/calendar-event-guests';
import {
  CALENDAR_QUERY_KEYS,
  useCalendarCalendarsQuery,
  useCalendarPreferencesQuery,
  useCalendarSendingIdentitiesQuery,
  useCalendarSyncConnectionsQuery,
} from '@/screens/calendar/calendar-queries';
import type { CacheStore } from '@/storage';
import { showToast } from '@/surfaces';

import { isValidEmailAddress } from './contacts-queries';

const LazyCalendarCreateEventSheet = React.lazy(async () => {
  try {
    const mod = await import('@/screens/calendar/CalendarCreateEventSheet');
    return { default: mod.CalendarCreateEventSheet };
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@/screens/calendar/CalendarCreateEventSheet') as typeof import('@/screens/calendar/CalendarCreateEventSheet');
    return { default: mod.CalendarCreateEventSheet };
  }
});

export interface ContactCalendarHandoffSeed {
  readonly displayName: string;
  readonly email?: string | null;
}

export interface ContactCalendarHandoffSheetProps {
  readonly contact: ContactCalendarHandoffSeed | null;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly instanceUrl?: string | null;
  readonly isOffline?: boolean;
  readonly onClose: () => void;
  readonly testID?: string;
}

/**
 * Contacts -> Calendar quick handoff sheet (#1222):
 * Lazily hydrates calendars/preferences only while open and hosts Calendar's
 * unified multi-detent `CalendarCreateEventSheet` (`detents={[460, 'max']}`)
 * pre-filled with the contact's name and email as initial attendee.
 */
export function ContactCalendarHandoffSheet(props: ContactCalendarHandoffSheetProps) {
  if (!props.contact) {
    return null;
  }
  return <ContactCalendarHandoffSheetHost {...props} contact={props.contact} />;
}

function ContactCalendarHandoffSheetHost({
  contact,
  apiClient,
  cacheStore,
  instanceUrl: instanceUrlProp,
  isOffline: isOfflineProp,
  onClose,
  testID = 'contact-calendar-create-sheet',
}: Omit<ContactCalendarHandoffSheetProps, 'contact'> & {
  readonly contact: ContactCalendarHandoffSeed;
}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();

  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';

  const instanceUrl =
    instanceUrlProp !== undefined
      ? instanceUrlProp
      : coreRuntime?.authSession.state.status === 'signed_in'
        ? coreRuntime.authSession.state.instanceUrl
        : null;

  const calendarsQuery = useCalendarCalendarsQuery(apiClient, {
    enabled: true,
    isOffline,
    cacheStore,
  });
  const preferencesQuery = useCalendarPreferencesQuery(apiClient, {
    enabled: true,
    isOffline,
  });
  const sendingIdentitiesQuery = useCalendarSendingIdentitiesQuery(apiClient, !isOffline);
  const syncConnectionsQuery = useCalendarSyncConnectionsQuery(apiClient, !isOffline);

  const calendars = useMemo(() => calendarsQuery.data ?? [], [calendarsQuery.data]);
  const serverPrefs = preferencesQuery.data;

  const dateTimePrefs = useMemo<CalendarDateTimePreferences>(
    () => calendarDateTimePrefsFromServer(serverPrefs),
    [serverPrefs],
  );

  const ownEmails = useMemo(
    () =>
      collectOwnCalendarEmails(
        sendingIdentitiesQuery.data ?? [],
        syncConnectionsQuery.data ?? [],
      ),
    [sendingIdentitiesQuery.data, syncConnectionsQuery.data],
  );

  const trimmedName = contact.displayName.trim();
  const initialSummary =
    trimmedName && trimmedName !== 'Unnamed contact' ? `Meeting with ${trimmedName}` : '';
  const initialAttendees = useMemo<readonly string[] | undefined>(() => {
    const trimmedEmail = contact.email?.trim() ?? '';
    if (!trimmedEmail || !isValidEmailAddress(trimmedEmail)) {
      return undefined;
    }
    return [trimmedEmail];
  }, [contact.email]);

  const handleSaved = useCallback(
    (info: { readonly queuedOffline: boolean }) => {
      onClose();
      void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
      showToast({
        message: info.queuedOffline ? 'Event saved · Offline' : 'Event created',
      });
    },
    [onClose, queryClient],
  );

  return (
    <Suspense fallback={null}>
      <LazyCalendarCreateEventSheet
        visible
        initialSummary={initialSummary}
        initialAttendees={initialAttendees}
        defaultCalendarId={serverPrefs?.calendar_default_id ?? null}
        calendars={calendars}
        dateTimePrefs={dateTimePrefs}
        apiClient={apiClient}
        cacheStore={cacheStore}
        instanceUrl={instanceUrl}
        queueEngine={mobileRuntime?.queueEngine ?? null}
        wave2StagingStore={mobileRuntime?.wave2StagingStore ?? null}
        isOffline={isOffline}
        ownEmails={ownEmails}
        onSaved={handleSaved}
        onClose={onClose}
        testID={testID}
      />
    </Suspense>
  );
}
