import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { BackHandler, Dimensions, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { CalendarScreen } from '../screens/calendar/CalendarScreen';
import { openCacheDatabase, upsertTaskSearchItems } from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { ThemeProvider, type ResolvedColorMode, type SurfaceStyle } from '../theme';
import {
  closeAllOverlayDetails,
  emitOverlayOpenInApp,
  getOverlayDetailRenderer,
  getOverlayDetailStack,
  openInAppLink,
  registerOverlayDetailRenderer,
  resetLinkRouter,
  subscribeOverlayOpenInApp,
  updateOverlayDetailStatus,
  useOpenInAppTarget,
  type WorkspaceLinkTarget,
} from './link-router';
import {
  DeletedAppLinkChip,
  OverlayDetailHost,
  UnbuiltAppLinkChip,
  registerLazyWave2OverlayRenderers,
} from './OverlayDetailHost';

function mockViewport(
  width: number,
  height: number,
  insets: { top: number; right: number; bottom: number; left: number } = {
    top: 44,
    right: 0,
    bottom: 24,
    left: 0,
  },
) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets,
  };
}

describe('OverlayDetailHost & UnbuiltAppLinkChip', () => {
  afterEach(async () => {
    await cleanup();
    resetLinkRouter();
    jest.restoreAllMocks();
  });

  it('mounts full-screen on phones with Back + "Open in <App>", stacks nested links, and unwinds one at a time without unmounting the underlying screen', async () => {
    const initialMetrics = mockViewport(390, 844);
    const onNavigateToApp = jest.fn();
    let underlyingMounts = 0;
    let underlyingUnmounts = 0;

    function UnderlyingScreen() {
      React.useEffect(() => {
        underlyingMounts += 1;
        return () => {
          underlyingUnmounts += 1;
        };
      }, []);
      return <Text testID="underlying-scroll-screen">Underlying Screen Preserved</Text>;
    }

    registerOverlayDetailRenderer('email-thread', ({ target }) => (
      <Text testID={`rendered-email-${target.id}`}>{`Thread ${target.id}`}</Text>
    ));
    registerOverlayDetailRenderer('contact', ({ target }) => (
      <Text testID={`rendered-contact-${target.id}`}>{`Contact ${target.id}`}</Text>
    ));

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <View style={{ flex: 1 }}>
            <UnderlyingScreen />
            <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(underlyingMounts).toBe(1);
    expect(screen.queryByTestId('overlay-detail-host')).toBeNull();

    // Open Email thread link -> full-screen overlay on phone with Back + "Open in Email"
    await act(async () => {
      openInAppLink('com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_10', {
        label: 'Q4 Launch Plan',
      });
    });

    const host = screen.getByTestId('overlay-detail-host');
    expect(StyleSheet.flatten(host.props.style).position).toBe('absolute');
    expect(screen.getByTestId('overlay-detail-phone-screen')).toBeTruthy();
    expect(screen.getByTestId('overlay-detail-back-button')).toBeTruthy();
    expect(screen.getByText('Open in Email')).toBeTruthy();
    expect(screen.getByTestId('rendered-email-thr_10')).toBeTruthy();
    expect(
      screen.getByTestId('underlying-scroll-screen', { includeHiddenElements: true }),
    ).toBeTruthy();
    expect(underlyingUnmounts).toBe(0);

    // Stack nested Contact link on top of Email thread
    await act(async () => {
      openInAppLink('outpost-item://contact/cnt_20', { label: 'Maya Lin' });
    });

    expect(screen.getByTestId('rendered-contact-cnt_20')).toBeTruthy();
    expect(screen.getByText('Open in Contacts')).toBeTruthy();

    // Press Back once -> unwinds Contact, returning to Email thread underneath
    await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
    expect(screen.queryByTestId('rendered-contact-cnt_20')).toBeNull();
    expect(screen.getByTestId('rendered-email-thr_10')).toBeTruthy();
    expect(screen.getByText('Open in Email')).toBeTruthy();

    // Press Back again -> unwinds Email thread, returning to underlying screen (never unmounted!)
    await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
    expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
    expect(screen.getByTestId('underlying-scroll-screen')).toBeTruthy();
    expect(underlyingMounts).toBe(1);
    expect(underlyingUnmounts).toBe(0);
  });

  it('handles "Open in <App>" by closing the overlay stack, navigating to the target App, and notifying listeners', async () => {
    const initialMetrics = mockViewport(390, 844);
    const onNavigateToApp = jest.fn();
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsubscribe = subscribeOverlayOpenInApp((t) => openedTargets.push(t));

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openInAppLink('/mail/threads/thr_1');
      openInAppLink('/contacts/cnt_99', { label: 'Jordan Rivera' });
    });

    await fireEvent.press(screen.getByTestId('overlay-detail-open-in-app'));

    expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
    expect(onNavigateToApp).toHaveBeenCalledWith('contacts');
    expect(openedTargets).toHaveLength(1);
    expect(openedTargets[0]).toMatchObject({ kind: 'contact', appId: 'contacts', id: 'cnt_99' });

    unsubscribe();
  });

  it.each<{ surface: SurfaceStyle; mode: ResolvedColorMode }>([
    { surface: 'inset', mode: 'light' },
    { surface: 'inset', mode: 'dark' },
    { surface: 'hybrid', mode: 'light' },
    { surface: 'hybrid', mode: 'dark' },
    { surface: 'flat', mode: 'light' },
    { surface: 'flat', mode: 'dark' },
  ])(
    'renders large centered tablet modal sheet with Close + "Open in <App>" honoring $surface surface in $mode mode',
    async ({ surface, mode }) => {
      const initialMetrics = mockViewport(1024, 768);

      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode={mode} initialSurface={surface}>
            <OverlayDetailHost onNavigateToApp={jest.fn()} />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        openInAppLink('/mail/messages/msg_1', { label: 'Design review' });
        openInAppLink('/contacts/cnt_2', { label: 'Maya Lin' });
      });

      const sheet = screen.getByTestId('overlay-detail-tablet-sheet');
      expect(sheet).toBeTruthy();
      expect(screen.getByTestId('overlay-detail-backdrop')).toBeTruthy();
      expect(screen.getByTestId('overlay-detail-close-button')).toBeTruthy();
      expect(screen.getByText('Open in Contacts')).toBeTruthy();

      const sheetStyle = StyleSheet.flatten(sheet.props.style);
      expect(sheetStyle.borderWidth).toBe(1);
      if (surface === 'inset') {
        expect(sheetStyle.borderRadius).toBe(12);
      } else if (surface === 'hybrid') {
        expect(sheetStyle.borderRadius).toBe(10);
      } else {
        expect(sheetStyle.borderRadius).toBe(0);
      }

      // Close unwinds one sheet at a time on tablet too.
      await fireEvent.press(screen.getByTestId('overlay-detail-close-button'));
      expect(screen.getByText('Open in Email')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('overlay-detail-close-button'));
      expect(screen.queryByTestId('overlay-detail-tablet-sheet')).toBeNull();
    },
  );

  it.each([
    { status: 'moved' as const, movedToLabel: 'Archive', expectedCopy: /Moved to Archive/i },
    { status: 'trashed' as const, movedToLabel: undefined, expectedCopy: /in Trash/i },
    { status: 'deleted' as const, movedToLabel: undefined, expectedCopy: /no longer available/i },
    { status: 'offline' as const, movedToLabel: undefined, expectedCopy: /Can't open this offline/i },
  ])(
    'renders graceful fallback notice when overlay target status is $status',
    async ({ status, movedToLabel, expectedCopy }) => {
      const initialMetrics = mockViewport(390, 844);

      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <OverlayDetailHost />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      let entryId = '';
      await act(async () => {
        const res = openInAppLink('/mail/messages/msg_missing', { label: 'Old message' });
        if (res.handled && res.action === 'overlay') {
          entryId = res.entry.entryId;
        }
        updateOverlayDetailStatus(entryId, { status, movedToLabel });
      });

      expect(screen.getByTestId(`overlay-detail-status-${status}`)).toBeTruthy();
      expect(screen.getByText(expectedCopy)).toBeTruthy();
    },
  );

  it('renders unbuilt Wave 3 App links (Notes, Drive) as plain read-only chips and DeletedAppLinkChip as a greyed chip', async () => {
    const initialMetrics = mockViewport(390, 844);

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <View>
            <UnbuiltAppLinkChip appId="notes" label="Release notes" />
            <UnbuiltAppLinkChip appId="drive" label="Spec.pdf" />
            <DeletedAppLinkChip appId="calendar" label="Cancelled kickoff" />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    for (const [appId, label] of [
      ['notes', 'Release notes'],
      ['drive', 'Spec.pdf'],
    ] as const) {
      const chip = screen.getByTestId(`unbuilt-app-link-chip-${appId}`);
      expect(chip).toBeTruthy();
      // Plain read-only chip (never interactive button/link).
      expect(chip.props.accessibilityRole).toBe('text');
      expect(chip.props.onPress).toBeUndefined();
      expect(screen.getByText(label)).toBeTruthy();
    }

    const deletedChip = screen.getByTestId('deleted-app-link-chip-calendar');
    expect(deletedChip).toBeTruthy();
    expect(deletedChip.props.accessibilityRole).toBe('text');
    expect(deletedChip.props.onPress).toBeUndefined();
    expect(screen.getByText('Cancelled kickoff')).toBeTruthy();
  });

  it('buffers "Open in <App>" promotions until the lazy destination tab mounts (Spec #11) and keeps sideways phones in phone layout with all four safe-area insets respected', async () => {
    // Emit promotion BEFORE the Contacts tab has ever mounted.
    emitOverlayOpenInApp({
      kind: 'contact',
      appId: 'contacts',
      id: 'cnt_lazy_42',
      canonicalPath: '/contacts/cnt_lazy_42',
    });

    const received: WorkspaceLinkTarget[] = [];
    function LazyContactsTab() {
      useOpenInAppTarget('contacts', (target) => {
        received.push(target);
      });
      return <Text testID="lazy-contacts-mounted">Mounted</Text>;
    }

    // Sideways phone with Dynamic Island / notch on left & right: width=844 >= 768, height=390 < 600 -> isPhone=true!
    const metrics = mockViewport(844, 390, { top: 0, right: 47, bottom: 21, left: 47 });
    await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="dark" initialSurface="inset">
          <LazyContactsTab />
          <OverlayDetailHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(received).toHaveLength(1);
    expect(received[0]?.id).toBe('cnt_lazy_42');

    // Open a Task overlay link on the sideways phone -> stays full-screen phone look with all 4 safe-area insets!
    await act(async () => {
      openInAppLink('/tasks/T-42', { label: 'Sideways phone task' });
    });
    expect(screen.getByTestId('overlay-detail-phone-screen')).toBeTruthy();
    expect(screen.queryByTestId('overlay-detail-tablet-sheet')).toBeNull();

    const hostStyle = StyleSheet.flatten(screen.getByTestId('overlay-detail-host').props.style);
    expect(hostStyle.paddingBottom).toBe(21);

    const headerStyle = StyleSheet.flatten(screen.getByTestId('overlay-detail-header').props.style);
    expect(headerStyle.paddingTop).toBe(0);
    expect(headerStyle.paddingLeft).toBeGreaterThanOrEqual(47);
    expect(headerStyle.paddingRight).toBeGreaterThanOrEqual(47);

    const contentStyle = StyleSheet.flatten(screen.getByTestId('overlay-detail-content').props.style);
    expect(contentStyle.paddingLeft).toBe(47);
    expect(contentStyle.paddingRight).toBe(47);
  });

  it('stacks Calendar event and Task overlays, unwinds one at a time on Android hardware Back, and promotes "Open in Calendar" / "Open in Tasks"', async () => {
    const initialMetrics = mockViewport(390, 844);
    const onNavigateToApp = jest.fn();
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsubscribe = subscribeOverlayOpenInApp((t) => openedTargets.push(t));

    let hardwareBackCallback: (() => boolean | null | undefined) | null = null;
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_eventName, handler) => {
      hardwareBackCallback = () => handler({} as never);
      return { remove: jest.fn() };
    });

    registerOverlayDetailRenderer('calendar-event', ({ target }) => (
      <Text testID={`cal-overlay-${target.id}`}>{`Event ${target.id}`}</Text>
    ));
    registerOverlayDetailRenderer('task', ({ target }) => (
      <Text testID={`task-overlay-${target.id}`}>{`Task ${target.id}`}</Text>
    ));

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openInAppLink('outpost-item://event/evt_10?uid=standup%40example.test&date=2026-12-20', {
        label: 'Weekly Standup',
      });
      openInAppLink('outpost-item://task/T-15', { label: 'Prepare slides' });
    });

    expect(screen.getByTestId('task-overlay-T-15')).toBeTruthy();
    expect(screen.getByText('Open in Tasks')).toBeTruthy();

    // Android hardware Back unwinds Task overlay back to Calendar event overlay underneath
    await act(async () => {
      expect(hardwareBackCallback?.()).toBe(true);
    });
    expect(screen.queryByTestId('task-overlay-T-15')).toBeNull();
    expect(screen.getByTestId('cal-overlay-evt_10')).toBeTruthy();
    expect(screen.getByText('Open in Calendar')).toBeTruthy();

    // Tapping "Open in Calendar" closes stack, navigates to Calendar, and emits target
    await fireEvent.press(screen.getByTestId('overlay-detail-open-in-app'));
    expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
    expect(onNavigateToApp).toHaveBeenCalledWith('calendar');
    expect(openedTargets).toEqual([
      expect.objectContaining({
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_10',
        date: '2026-12-20',
      }),
    ]);

    // Open a Task overlay and tap "Open in Tasks"
    await act(async () => {
      openInAppLink('/tasks/T-88', { label: 'Finalize budget' });
    });
    await fireEvent.press(screen.getByTestId('overlay-detail-open-in-app'));
    expect(onNavigateToApp).toHaveBeenCalledWith('tasks');
    expect(openedTargets[1]).toMatchObject({
      kind: 'task',
      appId: 'tasks',
      id: 'T-88',
    });

    unsubscribe();
  });

  it('registers lazy Wave 2 Calendar & Task renderers without invoking loaders at startup, handles UID healing, In Trash toast+jump, deleted greyed chip, offline cache vs unavailable, and closes overlays on #tag tap', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-overlay-host-'));
    const openedCache = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    const onNavigateToApp = jest.fn();
    const onPressTag = jest.fn();
    const promoted: WorkspaceLinkTarget[] = [];
    const unsubPromoted = subscribeOverlayOpenInApp((t) => promoted.push(t));

    const loadCalendarSpy = jest.fn(async () => ({
      default: function FakeCalendarPane(props: {
        readonly eventDocument?: components['schemas']['CalendarEventDocument'] | null;
        readonly eventId?: string | null;
      }) {
        return (
          <Text testID="lazy-calendar-pane-rendered">
            {`${props.eventDocument?.id ?? props.eventId}:${props.eventDocument?.summary ?? ''}`}
          </Text>
        );
      },
    }));

    const loadTaskSpy = jest.fn(async () => ({
      default: function FakeTaskPane(props: {
        readonly task?: components['schemas']['TaskResource'] | null;
        readonly onPressTag?: (tag: string) => void;
      }) {
        return (
          <View testID="lazy-task-pane-rendered">
            <Text testID="lazy-task-pane-title">{props.task?.title ?? ''}</Text>
            <Pressable
              testID="lazy-task-pane-tag-pill"
              onPress={() => props.onPressTag?.('release')}
            >
              <Text>#release</Text>
            </Pressable>
          </View>
        );
      },
    }));

    const apiClient = {
      GET: jest.fn(async (routePath: string, init?: { params?: { path?: { id?: string } } }) => {
        const id = init?.params?.path?.id;
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_moved_old') {
          return { response: { status: 404, ok: false }, error: { status: 404, detail: 'Not found' } };
        }
        if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_moved_healed') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'evt_moved_healed',
              calendar_id: 'cal_work',
              summary: 'Healed Standup',
              start: '2026-12-22T09:00:00Z',
              end: '2026-12-22T09:30:00Z',
              availability: 'busy',
              wall_start: '2026-12-22T09:00:00',
              editable_start: true,
              recurring: false,
              etag: '"h1"',
              icalendar: '',
              alarm_offsets: null,
              other_alarms: 0,
              attendees: null,
              can_counter: false,
            },
          };
        }
        if (routePath === '/api/v1/calendar/trash') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'evt_in_trash',
                  calendar_id: 'cal_work',
                  calendar_name: 'Work',
                  calendar_color: '#3b82f6',
                  summary: 'Trashed Retro',
                  starts_at: '2026-12-23T14:00:00Z',
                  deleted_at: '2026-12-19T12:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
          };
        }
        if (routePath === '/api/v1/tasks/{id}' && id === 'T-77') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'tsk_77',
              task_number: 77,
              ref: 'T-77',
              column_id: 'col_inbox',
              title: 'Live Task 77',
              description: '',
              priority: 'none',
              position: '10',
              has_recurrence: false,
              tags: ['release'],
              created_at: '2026-12-18T00:00:00Z',
              updated_at: '2026-12-19T00:00:00Z',
              version: 1,
              etag: '"t77"',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404, detail: 'Not found' } };
      }),
      POST: jest.fn(async (routePath: string, init?: { body?: { kind?: string; target_id?: string } }) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          if (init?.body?.target_id === 'evt_moved_old') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'event',
                target_id: 'evt_moved_healed',
                title: 'Healed Standup',
                canonical_uri: 'outpost-item://event/evt_moved_healed?uid=heal%40example.test',
                calendar_id: 'cal_work',
                uid: 'heal@example.test',
                date: '2026-12-22',
              },
            };
          }
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'deleted',
              kind: init?.body?.kind ?? 'event',
              target_id: init?.body?.target_id ?? '',
              title: '',
              canonical_uri: '',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    let offlineFlag = false;
    const unregister = registerLazyWave2OverlayRenderers({
      loadCalendarEventDetailPane: loadCalendarSpy,
      loadTaskDetailPane: loadTaskSpy,
      apiClient,
      cacheStore: openedCache.store,
      getIsOffline: () => offlineFlag,
      onPressTag,
    });

    try {
      // Eagerly registered, yet ZERO lazy loaders called at cold startup!
      expect(getOverlayDetailRenderer('calendar-event')).toBeDefined();
      expect(getOverlayDetailRenderer('task')).toBeDefined();
      expect(loadCalendarSpy).not.toHaveBeenCalled();
      expect(loadTaskSpy).not.toHaveBeenCalled();

      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="hybrid">
              <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      expect(loadCalendarSpy).not.toHaveBeenCalled();
      expect(loadTaskSpy).not.toHaveBeenCalled();

      // 1) UID-healed Calendar event opens healed copy + moved notice
      await act(async () => {
        openInAppLink('outpost-item://event/evt_moved_old?uid=heal%40example.test', {
          label: 'Standup',
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('lazy-calendar-pane-rendered')).toBeTruthy();
      });
      expect(loadCalendarSpy).toHaveBeenCalledTimes(1);
      expect(loadTaskSpy).not.toHaveBeenCalled();
      expect(screen.getByText('evt_moved_healed:Healed Standup')).toBeTruthy();
      expect(screen.getByTestId('overlay-detail-status-moved')).toBeTruthy();

      // 2) In Trash Calendar event -> toast + "Open Calendar Trash" jump
      await act(async () => {
        closeAllOverlayDetails();
        openInAppLink('outpost-item://event/evt_in_trash', { label: 'Trashed Retro' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-open-trash-button')).toBeTruthy();
      });
      expect(screen.getByTestId('overlay-detail-toast')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('overlay-detail-open-trash-button'));
      expect(onNavigateToApp).toHaveBeenCalledWith('calendar');
      expect(promoted.at(-1)).toMatchObject({
        kind: 'calendar-event',
        appId: 'calendar',
        view: 'trash',
      });

      // 3) Permanently deleted Calendar event -> greyed chip + clear deleted notice, no Open in App button
      await act(async () => {
        openInAppLink('outpost-item://event/evt_deleted_forever', { label: 'Vanished Sync' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-status-deleted')).toBeTruthy();
      });
      expect(screen.getByTestId('overlay-detail-deleted-chip')).toBeTruthy();
      expect(screen.queryByTestId('overlay-detail-open-in-app')).toBeNull();

      // 4) Live Task overlay -> tapping #tag pill closes overlays cleanly and calls onPressTag!
      await act(async () => {
        closeAllOverlayDetails();
        openInAppLink('outpost-item://task/T-77', { label: 'Live Task 77' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('lazy-task-pane-rendered')).toBeTruthy();
      });
      expect(loadTaskSpy).toHaveBeenCalledTimes(1);
      await fireEvent.press(screen.getByTestId('lazy-task-pane-tag-pill'));
      expect(getOverlayDetailStack()).toHaveLength(0);
      expect(onPressTag).toHaveBeenCalledWith('release');

      // 5) Offline Task cached in cache.db FTS5 -> renders cached copy + cached banner; uncached -> "Can't open this offline"
      offlineFlag = true;
      await upsertTaskSearchItems(openedCache.store, [
        {
          taskId: 'tsk_cached_offline',
          taskNumber: 90,
          ref: 'T-90',
          columnId: 'col_inbox',
          columnName: 'Inbox',
          title: 'Offline Cached Task',
          description: 'Available offline',
          priority: 'high',
          tags: [],
          hasRecurrence: false,
          isBlocked: false,
          etag: '"c90"',
          updatedAt: '2026-12-19T10:00:00Z',
        },
      ]);

      await act(async () => {
        openInAppLink('outpost-item://task/T-90', { label: 'Offline Cached Task' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-offline-cached-banner')).toBeTruthy();
      });
      expect(screen.getByTestId('lazy-task-pane-title').props.children).toBe('Offline Cached Task');

      await act(async () => {
        closeAllOverlayDetails();
        openInAppLink('outpost-item://task/T-404', { label: 'Uncached Task' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-status-offline')).toBeTruthy();
      });
      expect(screen.getByText("Can't open this offline")).toBeTruthy();
    } finally {
      await cleanup();
      unregister();
      unsubPromoted();
      queryClient.clear();
      await openedCache.store.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('wires tapping a Tasks calendar chip in CalendarScreen to open that Task in the Task overlay, and routes "Open Calendar Trash" / "Open in Calendar" back to CalendarScreen', async () => {
    const initialMetrics = mockViewport(390, 844);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const onSelectTask = jest.fn();

    const apiClient = {
      GET: jest.fn(async (routePath: string) => {
        if (routePath === '/api/v1/calendars') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'cal_work',
                  name: 'Work',
                  color: '#3b82f6',
                  hidden: false,
                  read_only: false,
                },
              ],
            },
          };
        }
        if (routePath === '/api/v1/calendar/occurrences') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'evt_target',
                  calendar_id: 'cal_work',
                  summary: 'Release Review',
                  start: '2026-12-15T14:00:00Z',
                  end: '2026-12-15T15:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"e1"',
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (routePath === '/api/v1/calendar/birthdays') {
          return { response: { status: 200, ok: true }, data: { items: [] } };
        }
        if (routePath === '/api/v1/tasks') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'tsk_cal_chip',
                  task_number: 55,
                  ref: 'T-55',
                  column_id: 'col_inbox',
                  title: 'Submit Q4 budget',
                  description: '',
                  priority: 'high',
                  position: '10',
                  due_date: '2026-12-09',
                  has_recurrence: false,
                  created_at: '2026-12-08T00:00:00Z',
                  updated_at: '2026-12-08T00:00:00Z',
                  version: 1,
                  etag: '"t55"',
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (routePath === '/api/v1/calendar/trash') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                {
                  id: 'evt_trashed_cal',
                  calendar_id: 'cal_work',
                  calendar_name: 'Work',
                  calendar_color: '#3b82f6',
                  summary: 'Old Kickoff',
                  starts_at: '2026-12-10T10:00:00Z',
                  deleted_at: '2026-12-09T09:00:00Z',
                },
              ],
              has_more: false,
              next_cursor: null,
              retention_days: 30,
            },
          };
        }
        if (routePath === '/api/v1/sync/connections') {
          return {
            response: { status: 200, ok: true },
            data: { items: [], has_more: false, next_cursor: null },
          };
        }
        if (routePath === '/api/v1/me/preferences') {
          return {
            response: { status: 200, ok: true },
            data: {
              calendar_timezone: 'UTC',
              calendar_tasks_enabled: true,
              calendar_tasks_visible: true,
              calendar_birthdays_enabled: false,
              calendar_birthdays_visible: false,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    registerOverlayDetailRenderer('task', ({ target }) => (
      <Text testID={`calendar-opened-task-overlay-${target.id}`}>{`Overlay Task ${target.label}`}</Text>
    ));

    try {
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
              <View style={{ flex: 1 }}>
                <CalendarScreen
                  apiClient={apiClient}
                  queryClient={queryClient}
                  now={new Date('2026-12-09T12:00:00Z')}
                  deviceTimeZone="UTC"
                  initialView="agenda"
                  onSelectTask={onSelectTask}
                />
                <OverlayDetailHost />
              </View>
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      const chip = await screen.findByTestId('calendar-agenda-task-chip-T-55');
      await fireEvent.press(chip);

      // Tapping a Tasks calendar chip opens that Task in the Task overlay sheet via link-router!
      expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
      expect(screen.getByTestId('calendar-opened-task-overlay-tsk_cal_chip')).toBeTruthy();
      expect(screen.getByText('Open in Tasks')).toBeTruthy();
      expect(onSelectTask).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Submit Q4 budget' }),
      );

      // Close Task overlay, then emit a Calendar Trash promotion -> CalendarScreen enters Trash view!
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      expect(screen.queryByTestId('overlay-detail-host')).toBeNull();

      await act(async () => {
        emitOverlayOpenInApp({
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_trashed_cal',
          view: 'trash',
          canonicalPath: '/calendar/events/evt_trashed_cal',
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId('calendar-trash-view')).toBeTruthy();
      });

      // Emit "Open in Calendar" for a live event -> exits Trash, jumps to event date, and opens its detail!
      await act(async () => {
        emitOverlayOpenInApp({
          kind: 'calendar-event',
          appId: 'calendar',
          id: 'evt_target',
          date: '2026-12-15',
          label: 'Release Review',
          canonicalPath: '/calendar/events/evt_target?date=2026-12-15',
        });
      });

      await waitFor(() => {
        expect(screen.queryByTestId('calendar-trash-view')).toBeNull();
        expect(screen.getByTestId('calendar-event-detail-modal')).toBeTruthy();
      });
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });

  it('surfaces In Trash toast + "Open Tasks Trash" jump for trashed Tasks', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const onNavigateToApp = jest.fn();
    const promoted: WorkspaceLinkTarget[] = [];
    const unsubPromoted = subscribeOverlayOpenInApp((t) => promoted.push(t));

    const apiClient = {
      GET: jest.fn(async (routePath: string) => {
        if (routePath === '/api/v1/tasks/{id}') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'tsk_trashed_40',
              task_number: 40,
              ref: 'T-40',
              column_id: 'col_inbox',
              title: 'Discarded draft task',
              description: '',
              priority: 'none',
              position: '10',
              has_recurrence: false,
              deleted_at: '2026-12-19T12:00:00Z',
              created_at: '2026-12-18T00:00:00Z',
              updated_at: '2026-12-19T12:00:00Z',
              version: 1,
              etag: '"t40"',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    const unregister = registerLazyWave2OverlayRenderers({
      loadCalendarEventDetailPane: jest.fn(async () => ({
        default: () => null,
      })),
      loadTaskDetailPane: jest.fn(async () => ({
        default: () => null,
      })),
      apiClient,
      isOffline: false,
    });

    try {
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="dark" initialSurface="inset">
              <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        openInAppLink('outpost-item://task/T-40', { label: 'Discarded draft task' });
      });

      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-open-trash-button')).toBeTruthy();
      });
      expect(screen.getByTestId('overlay-detail-toast')).toBeTruthy();
      expect(screen.getByText('Open Tasks Trash')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('overlay-detail-open-trash-button'));
      expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
      expect(onNavigateToApp).toHaveBeenCalledWith('tasks');
      expect(promoted.at(-1)).toMatchObject({
        kind: 'task',
        appId: 'tasks',
        view: 'trash',
      });
    } finally {
      await cleanup();
      unregister();
      unsubPromoted();
      queryClient.clear();
    }
  });

  it.each<{
    label: string;
    width: number;
    height: number;
    insets: { top: number; right: number; bottom: number; left: number };
    mode: ResolvedColorMode;
    surface: SurfaceStyle;
  }>([
    {
      label: 'upright phone light',
      width: 390,
      height: 844,
      insets: { top: 47, right: 0, bottom: 34, left: 0 },
      mode: 'light',
      surface: 'inset',
    },
    {
      label: 'upright phone dark',
      width: 390,
      height: 844,
      insets: { top: 47, right: 0, bottom: 34, left: 0 },
      mode: 'dark',
      surface: 'flat',
    },
    {
      label: 'sideways phone light',
      width: 844,
      height: 390,
      insets: { top: 0, right: 47, bottom: 21, left: 47 },
      mode: 'light',
      surface: 'hybrid',
    },
    {
      label: 'sideways phone dark',
      width: 844,
      height: 390,
      insets: { top: 0, right: 47, bottom: 21, left: 47 },
      mode: 'dark',
      surface: 'inset',
    },
  ])(
    'respects Phone look safe-area insets (top/bottom/left/right) for Task & Calendar overlays on $label',
    async ({ width, height, insets, mode, surface }) => {
      const initialMetrics = mockViewport(width, height, insets);

      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode={mode} initialSurface={surface}>
            <OverlayDetailHost />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        openInAppLink('/calendar/events/evt_safe', { label: 'Safe Area Check' });
      });

      expect(screen.getByTestId('overlay-detail-phone-screen')).toBeTruthy();
      expect(screen.queryByTestId('overlay-detail-tablet-sheet')).toBeNull();

      const hostStyle = StyleSheet.flatten(screen.getByTestId('overlay-detail-host').props.style);
      const headerStyle = StyleSheet.flatten(screen.getByTestId('overlay-detail-header').props.style);
      const contentStyle = StyleSheet.flatten(screen.getByTestId('overlay-detail-content').props.style);

      expect(hostStyle.paddingBottom).toBe(insets.bottom);
      expect(headerStyle.paddingTop).toBe(insets.top);
      expect(headerStyle.paddingLeft).toBeGreaterThanOrEqual(insets.left);
      expect(headerStyle.paddingRight).toBeGreaterThanOrEqual(insets.right);
      expect(contentStyle.paddingLeft).toBe(insets.left);
      expect(contentStyle.paddingRight).toBe(insets.right);
    },
  );

  it('keeps mobile/app/(tabs)/_layout.tsx cold startup free of static Markdown parser / TaskDetailPane / CalendarEventDetailPane imports', async () => {
    const layoutPath = path.resolve(__dirname, '../../app/(tabs)/_layout.tsx');
    const source = await readFile(layoutPath, 'utf8');

    // Must eagerly register Wave 2 lazy overlay renderers via registerLazyWave2OverlayRenderers
    expect(source).toContain('registerLazyWave2OverlayRenderers');
    expect(source).toContain("import('../../src/screens/calendar/CalendarEventDetailPane')");
    expect(source).toContain("import('../../src/screens/tasks/TaskDetailPane')");

    // Must NEVER statically import Markdown editor/parser or heavy Wave 2 detail panes at top level!
    expect(source).not.toMatch(/^\s*import\s+.*markdown-editor/m);
    expect(source).not.toMatch(/^\s*import\s+.*notes-editor-core/m);
    expect(source).not.toMatch(/^\s*import\s+.*TaskDetailPane/m);
    expect(source).not.toMatch(/^\s*import\s+.*CalendarEventDetailPane/m);
  });
});
