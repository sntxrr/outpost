import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import type { AppStateStatus } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '../calendar-primitives/types';
import type { AddressBook } from '../screens/contacts/contacts-queries';
import { AppLockGate } from '../security/AppLockGate';
import { createAppLockController, type AppLockAppStateSource } from '../security/app-lock';
import { clearMonotonicProgressStore } from '../surfaces/AnimatedProgressBar';
import { resetToastStore } from '../surfaces/toast-store';
import { ThemeProvider } from '../theme';
import { openImportSheet, resetImportBus } from './import-bus';
import type { DurableIntakeStore } from './intake-storage';
import { OsImportSheetHost } from './OsImportSheetHost';

const TEST_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

const CALENDARS: CalendarResource[] = [
  {
    id: 'cal_personal',
    slug: 'personal',
    name: 'Personal',
    color: '#3b82f6',
    dav_exposed: true,
    etag: 'cal_etag_1',
    order: 0,
    hidden: false,
    read_only: false,
  },
  {
    id: 'cal_work',
    slug: 'work',
    name: 'Work',
    color: '#10b981',
    dav_exposed: false,
    etag: 'cal_etag_2',
    order: 1,
    hidden: false,
    read_only: false,
    sync_connection_id: 'sync_1',
  },
];

const BOOKS: AddressBook[] = [
  {
    id: 'ab_personal',
    slug: 'personal',
    name: 'Personal',
    color: '#3b82f6',
    dav_exposed: true,
    writable: true,
    photos_writable: true,
    contact_count: 5,
  },
  {
    id: 'ab_ro',
    slug: 'directory',
    name: 'Directory',
    color: '#f59e0b',
    dav_exposed: false,
    writable: false,
    photos_writable: false,
    sync_connection_id: 'sync_ro',
    contact_count: 50,
  },
];

function okResp<T>(data: T, status = 200) {
  return {
    data,
    response: new Response(JSON.stringify(data), { status }),
  };
}

describe('OsImportSheetHost — .ics, .vcf, and webcal:// flows (#1240)', () => {
  beforeEach(() => {
    resetImportBus();
    clearMonotonicProgressStore();
    resetToastStore();
  });

  it('imports an .ics file via preview, WritableCalendarPicker, duplicate policy update + expected_etags, 202 polling, and Calendar refresh', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const announceToast = jest.fn();

    const getMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/calendars') {
        return okResp({ items: CALENDARS, next_cursor: null });
      }
      if (path === '/api/v1/jobs/{id}') {
        return okResp({
          id: 'job_ics_1',
          kind: 'calendar_import',
          status: 'succeeded',
          attempts: 1,
          max_attempts: 3,
          progress: {
            total: 2,
            processed: 2,
            created: 1,
            updated: 1,
            skipped: 0,
            conflicts: 0,
            warnings: 0,
          },
          created_at: '2026-12-22T09:00:00Z',
          run_at: '2026-12-22T09:00:00Z',
          updated_at: '2026-12-22T09:00:01Z',
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    const postMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/calendar/imports/preview') {
        return okResp({
          events: 2,
          components: 2,
          collisions: [{ entry: 1, uid: 'uid-existing-1', etag: '"etag-1"' }],
          warnings: [],
        });
      }
      if (path === '/api/v1/calendar/imports') {
        return okResp({ job_id: 'job_ics_1' }, 202);
      }
      throw new Error(`Unexpected POST ${path}`);
    });

    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={TEST_METRICS}>
          <ThemeProvider initialMode="light">
            <OsImportSheetHost
              apiClient={apiClient}
              pollIntervalMs={50}
              announceToast={announceToast}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      openImportSheet({
        kind: 'ics',
        originalName: 'launch.ics',
        content: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n',
      });
    });

    await waitFor(() => {
      expect(screen.getByText('Import to Calendar')).toBeTruthy();
      expect(screen.getByText(/2 events/)).toBeTruthy();
    });

    // Pick duplicate policy "Update existing" so expected_etags is forwarded.
    await fireEvent.press(screen.getByTestId('os-import-policy-update'));

    await fireEvent.press(screen.getByTestId('os-import-sheet-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('os-import-sheet-complete')).toBeTruthy();
    });

    const commitCall = postMock.mock.calls.find((c) => c[0] === '/api/v1/calendar/imports');
    expect(commitCall?.[1]?.body).toMatchObject({
      calendar_id: 'cal_personal',
      duplicate_policy: 'update',
      expected_etags: { 'uid-existing-1': '"etag-1"' },
    });
    expect(commitCall?.[1]?.params?.header?.['Idempotency-Key']).toBeTruthy();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar'] });
    expect(announceToast).toHaveBeenCalledWith({
      message: expect.stringMatching(/1 imported, 1 updated/),
    });
  });

  it('imports a .vcf file via preview, WritableAddressBookPicker, 202 polling, and Contacts refresh', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const announceToast = jest.fn();

    const getMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/address-books') {
        return okResp({ items: BOOKS, next_cursor: null });
      }
      if (path === '/api/v1/jobs/{id}') {
        return okResp({
          id: 'job_vcf_1',
          kind: 'contacts_import',
          status: 'succeeded',
          attempts: 1,
          max_attempts: 3,
          progress: { phase: 'complete', total: 3, created: 3, updated: 0, skipped: 0, malformed: 0 },
          created_at: '2026-12-22T09:00:00Z',
          run_at: '2026-12-22T09:00:00Z',
          updated_at: '2026-12-22T09:00:01Z',
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    const postMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/contacts/import/preview') {
        return okResp({
          contacts: 3,
          groups: 0,
          malformed: 0,
          collisions: 0,
          entries: [],
        });
      }
      if (path === '/api/v1/contacts/import') {
        return okResp({ job_id: 'job_vcf_1', address_book_id: 'ab_personal' }, 202);
      }
      throw new Error(`Unexpected POST ${path}`);
    });

    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={TEST_METRICS}>
          <ThemeProvider initialMode="light">
            <OsImportSheetHost
              apiClient={apiClient}
              pollIntervalMs={50}
              announceToast={announceToast}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      openImportSheet({
        kind: 'vcf',
        originalName: 'team.vcf',
        content: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nEND:VCARD\r\n',
      });
    });

    await waitFor(() => {
      expect(screen.getByText('Import to Contacts')).toBeTruthy();
      expect(screen.getByText(/3 Contacts/)).toBeTruthy();
    });

    expect(screen.getByTestId('os-import-address-book-picker-trigger')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('os-import-sheet-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('os-import-sheet-complete')).toBeTruthy();
    });

    const commitCall = postMock.mock.calls.find((c) => c[0] === '/api/v1/contacts/import');
    expect(commitCall?.[1]?.body).toMatchObject({
      address_book_id: 'ab_personal',
      duplicate_policy: 'skip',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['contacts'] });
    expect(announceToast).toHaveBeenCalledWith({
      message: expect.stringMatching(/3 imported/),
    });
  });

  it('tests and subscribes to a webcal:// feed with editable name, 202 polling, and Calendar refresh', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const announceToast = jest.fn();

    const getMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/jobs/{id}') {
        return okResp({
          id: 'job_feed_1',
          kind: 'calendar_feed',
          status: 'succeeded',
          attempts: 1,
          max_attempts: 3,
          created_at: '2026-12-22T09:00:00Z',
          run_at: '2026-12-22T09:00:00Z',
          updated_at: '2026-12-22T09:00:01Z',
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });

    const postMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/sync/connections/calendar-feed/test') {
        return okResp({ events: 14 });
      }
      if (path === '/api/v1/sync/connections/calendar-feed') {
        return okResp({ job_id: 'job_feed_1' }, 202);
      }
      throw new Error(`Unexpected POST ${path}`);
    });

    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={TEST_METRICS}>
          <ThemeProvider initialMode="light">
            <OsImportSheetHost
              apiClient={apiClient}
              pollIntervalMs={50}
              announceToast={announceToast}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      openImportSheet({
        kind: 'webcal',
        url: 'webcal://calendar.example.com/holidays/us-holidays.ics',
      });
    });

    await waitFor(() => {
      expect(screen.getByText('Subscribe to Calendar')).toBeTruthy();
      expect(screen.getByText(/14 events/)).toBeTruthy();
    });

    await fireEvent.changeText(screen.getByTestId('os-import-feed-name'), 'US Holidays');
    await fireEvent.press(screen.getByTestId('os-import-sheet-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('os-import-sheet-complete')).toBeTruthy();
    });

    const subscribeCall = postMock.mock.calls.find(
      (c) => c[0] === '/api/v1/sync/connections/calendar-feed',
    );
    expect(subscribeCall?.[1]?.body).toEqual({
      name: 'US Holidays',
      url: 'webcal://calendar.example.com/holidays/us-holidays.ics',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar'] });
    expect(announceToast).toHaveBeenCalledWith({
      message: expect.stringMatching(/US Holidays/),
    });
  });

  it('defers cold-launch staged .ics recovery while App Lock is locked and opens automatically right after unlock', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const getMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/calendars') {
        return okResp({ items: CALENDARS, next_cursor: null });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const postMock = jest.fn().mockImplementation(async (path: string) => {
      if (path === '/api/v1/calendar/imports/preview') {
        return okResp({
          events: 1,
          components: 1,
          collisions: [],
          warnings: [],
        });
      }
      throw new Error(`Unexpected POST ${path}`);
    });
    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;

    const listPendingIntakeFiles = jest.fn(async () => [
      {
        id: 'intake_locked_ics',
        kind: 'ics' as const,
        originalName: 'flight.ics',
        filePath: '/tmp/outpost-intake/intake_locked_ics.ics',
        byteSize: 48,
        stagedAt: '2026-12-22T09:00:00.000Z',
        instanceUrl: 'https://outpost.example.com',
        userId: 'usr_1',
      },
    ]);
    const listActiveImportJobs = jest.fn(async () => []);
    const readStagedContent = jest.fn(
      async () => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n',
    );
    const intakeStore = {
      listActiveImportJobs,
      listPendingIntakeFiles,
      readStagedContent,
      deleteStagedRecord: jest.fn(async () => undefined),
      deleteActiveImportJob: jest.fn(async () => undefined),
      saveActiveImportJob: jest.fn(async () => undefined),
    } as unknown as DurableIntakeStore;

    let resolveUnlock!: (res: { success: boolean }) => void;
    const appStateSource: AppLockAppStateSource = {
      getCurrentState: (): AppStateStatus => 'active',
      subscribe: () => () => undefined,
    };
    const appLock = createAppLockController({
      authenticator: {
        getEnrolledLevel: async () => 2,
        authenticate: () =>
          new Promise<{ success: boolean }>((resolve) => {
            resolveUnlock = resolve;
          }),
      },
      isSignedIn: () => true,
      initialState: {
        hydrated: true,
        enabled: true,
        timeoutSeconds: 0,
        locked: true,
        shieldVisible: true,
      },
    });

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={TEST_METRICS}>
          <ThemeProvider initialMode="light">
            <AppLockGate controller={appLock} signedIn appStateSource={appStateSource}>
              <OsImportSheetHost apiClient={apiClient} intakeStore={intakeStore} />
            </AppLockGate>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // While locked on cold launch: recovery MUST NOT run and import sheet MUST NOT appear.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('app-lock-privacy-shield')).toBeTruthy();
    expect(listPendingIntakeFiles).not.toHaveBeenCalled();
    expect(screen.queryByText('Import to Calendar')).toBeNull();

    // Unlock App Lock -> recovery runs immediately and opens the staged `.ics` import sheet!
    await act(async () => {
      resolveUnlock({ success: true });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('app-lock-privacy-shield')).toBeNull();
      expect(listPendingIntakeFiles).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Import to Calendar')).toBeTruthy();
      expect(screen.getByText('flight.ics')).toBeTruthy();
    });
  });
});
