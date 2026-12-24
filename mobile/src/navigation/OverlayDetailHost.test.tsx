import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { BackHandler, Dimensions, Pressable, StyleSheet, Text, View } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { BottomChromeInsetProvider, useRegisterBottomChromeInset } from '../layout';
import { DriveOverlayPreview } from '../screens/drive/DriveOverlayPreview';
import { CalendarScreen } from '../screens/calendar/CalendarScreen';
import { TasksScreen } from '../screens/tasks/TasksScreen';
import {
  openCacheDatabase,
  upsertDriveSearchItems,
  upsertTaskSearchItems,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { TOAST_BOTTOM_GAP, ToastHost, resetToastStore } from '../surfaces';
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
  type OverlayTaskResource,
  type WorkspaceLinkTarget,
} from './link-router';
import {
  DeletedAppLinkChip,
  OverlayDetailFlatList,
  OverlayDetailHost,
  OverlayDetailScrollView,
  registerLazyWave2OverlayRenderers,
  registerLazyWave3OverlayRenderers,
  type DriveOverlayComponentProps,
  type NoteOverlayComponentProps,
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

describe('OverlayDetailHost & DeletedAppLinkChip', () => {
  afterEach(async () => {
    await cleanup();
    resetLinkRouter();
    resetToastStore();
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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

  it.each<{ mode: ResolvedColorMode }>([
    { mode: 'light' },
    { mode: 'dark' },
  ])(
    'renders large centered Flat Architectural tablet modal sheet with Close + "Open in <App>" in $mode mode',
    async ({ mode }) => {
      const initialMetrics = mockViewport(1024, 768);

      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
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
      expect(sheetStyle.borderRadius).toBe(0);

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
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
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

  it('renders DeletedAppLinkChip as a greyed read-only chip (and unbuilt-App chips are retired)', async () => {
    const initialMetrics = mockViewport(390, 844);

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <View>
            <DeletedAppLinkChip appId="calendar" label="Cancelled kickoff" />
            <DeletedAppLinkChip appId="notes" label="Deleted Note" />
            <DeletedAppLinkChip appId="drive" label="Deleted Spec.pdf" />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    for (const [appId, label] of [
      ['calendar', 'Cancelled kickoff'],
      ['notes', 'Deleted Note'],
      ['drive', 'Deleted Spec.pdf'],
    ] as const) {
      const deletedChip = screen.getByTestId(`deleted-app-link-chip-${appId}`);
      expect(deletedChip).toBeTruthy();
      expect(deletedChip.props.accessibilityRole).toBe('text');
      expect(deletedChip.props.onPress).toBeUndefined();
      expect(screen.getByText(label)).toBeTruthy();
    }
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
        <ThemeProvider initialPaletteId="graphite" initialMode="dark">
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
        readonly task?: OverlayTaskResource | null;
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
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
              <ToastHost />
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
      // N5: Moved event shows the banner once without a duplicate toast banner.
      expect(screen.queryByTestId('overlay-detail-toast')).toBeNull();
      expect(screen.queryByTestId('toast-item', { includeHiddenElements: true })).toBeNull();

      // 2) In Trash Calendar event -> global ToastHost notice + distinct body guidance + "Open Calendar Trash" jump
      await act(async () => {
        closeAllOverlayDetails();
        openInAppLink('outpost-item://event/evt_in_trash', { label: 'Trashed Retro' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-open-trash-button')).toBeTruthy();
      });
      expect(screen.queryByTestId('overlay-detail-toast')).toBeNull();
      expect(screen.getByTestId('toast-item', { includeHiddenElements: true })).toBeTruthy();
      expect(
        screen.getByTestId('toast-message', { includeHiddenElements: true }).props.children,
      ).toBe('This event is in Trash.');
      expect(screen.getByText('Open Calendar Trash to view or restore it.')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('overlay-detail-open-trash-button'));
      expect(screen.queryByTestId('toast-item', { includeHiddenElements: true })).toBeNull();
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
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
            <ThemeProvider initialPaletteId="graphite" initialMode="dark">
              <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
              <ToastHost />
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
      expect(screen.queryByTestId('overlay-detail-toast')).toBeNull();
      expect(screen.getByTestId('toast-item', { includeHiddenElements: true })).toBeTruthy();
      expect(
        screen.getByTestId('toast-message', { includeHiddenElements: true }).props.children,
      ).toBe('This task is in Trash.');
      expect(screen.getByText('Open Tasks Trash')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('overlay-detail-open-trash-button'));
      expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
      expect(screen.queryByTestId('toast-item', { includeHiddenElements: true })).toBeNull();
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
          <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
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

  it('routes "Open in Tasks", "Open Tasks Trash", and archived task promotions directly into TasksScreen (B1)', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const sampleTask: components['schemas']['TaskResource'] = {
      id: 'tsk_promo_12',
      task_number: 12,
      ref: 'T-12',
      column_id: 'col_inbox',
      title: 'Promoted Task T-12',
      description: 'Opened directly in Tasks',
      priority: 'medium',
      position: '10',
      has_recurrence: false,
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-19T00:00:00Z',
      version: 1,
      etag: '"p12"',
    };

    const apiClient = {
      GET: jest.fn(async (routePath: string, init?: { params?: { query?: { view?: string } } }) => {
        if (routePath === '/api/v1/tasks/columns') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                { id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 0, task_count: 1 },
                { id: 'col_done', name: 'Done', role: 'done', position: 1, task_count: 0 },
              ],
            },
          };
        }
        if (routePath === '/api/v1/tasks/counts') {
          return {
            response: { status: 200, ok: true },
            data: { overdue: 0, today: 0, upcoming: 0, inbox: 1, total_open: 1 },
          };
        }
        if (routePath === '/api/v1/tasks/tags') {
          return { response: { status: 200, ok: true }, data: { items: [] } };
        }
        if (routePath === '/api/v1/me/preferences') {
          return { response: { status: 200, ok: true }, data: { calendar_timezone: 'UTC' } };
        }
        if (routePath === '/api/v1/tasks') {
          const view = init?.params?.query?.view;
          if (view === 'trash') {
            return {
              response: { status: 200, ok: true },
              data: {
                items: [
                  {
                    ...sampleTask,
                    id: 'tsk_trashed_40',
                    task_number: 40,
                    ref: 'T-40',
                    title: 'Trashed Task 40',
                    deleted_at: '2026-12-19T12:00:00Z',
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (view === 'archive') {
            return {
              response: { status: 200, ok: true },
              data: {
                items: [
                  {
                    ...sampleTask,
                    id: 'tsk_arch_50',
                    task_number: 50,
                    ref: 'T-50',
                    title: 'Archived Task 50',
                    archived_at: '2026-12-19T12:00:00Z',
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          return {
            response: { status: 200, ok: true },
            data: { items: [sampleTask], has_more: false, next_cursor: null },
          };
        }
        if (routePath === '/api/v1/tasks/{id}') {
          return { response: { status: 200, ok: true }, data: sampleTask };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    try {
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <TasksScreen
                apiClient={apiClient}
                timezone="UTC"
                now={() => new Date('2026-12-19T12:00:00Z')}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // 1) "Open Tasks Trash" switches TasksScreen directly into Trash view!
      await act(async () => {
        emitOverlayOpenInApp({
          kind: 'task',
          appId: 'tasks',
          id: 'tsk_trashed_40',
          view: 'trash',
          canonicalPath: '/tasks/tsk_trashed_40',
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId('tasks-trash-view')).toBeTruthy();
      });

      // 2) Archived task promotion switches TasksScreen into Archive view!
      await act(async () => {
        emitOverlayOpenInApp({
          kind: 'task',
          appId: 'tasks',
          id: 'tsk_arch_50',
          view: 'archive',
          canonicalPath: '/tasks/tsk_arch_50',
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId('tasks-archive-view')).toBeTruthy();
      });

      // 3) "Open in Tasks" opens the targeted Task detail panel by T-n ref!
      await act(async () => {
        emitOverlayOpenInApp({
          kind: 'task',
          appId: 'tasks',
          id: 'T-12',
          canonicalPath: '/tasks/T-12',
        });
      });
      await waitFor(() => {
        expect(screen.getByTestId('tasks-detail-tablet-panel')).toBeTruthy();
      });
      expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-12');
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });

  it('pops strictly ONE overlay when deleting a Task on a 2-deep stack, preserves lower overlay state across stack/unwind, and keeps mounted overlay alive when flipping offline (S2 + S3 + S4)', async () => {
    const initialMetrics = mockViewport(390, 844);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let eventMounts = 0;
    let eventUnmounts = 0;
    let taskUnmounts = 0;
    let eventFetches = 0;

    const apiClient = {
      GET: jest.fn(async (routePath: string) => {
        if (routePath === '/api/v1/calendar/events/{id}') {
          eventFetches += 1;
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'evt_base',
              calendar_id: 'cal_work',
              summary: 'Base Event',
              start: '2026-12-20T10:00:00Z',
              end: '2026-12-20T11:00:00Z',
              wall_start: '2026-12-20T10:00:00',
              availability: 'busy',
              editable_start: true,
              recurring: false,
              etag: '"e_base"',
              icalendar: '',
              alarm_offsets: null,
              other_alarms: 0,
              attendees: null,
              can_counter: false,
            },
          };
        }
        if (routePath === '/api/v1/tasks/{id}') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'tsk_top',
              task_number: 88,
              ref: 'T-88',
              column_id: 'col_inbox',
              title: 'Top Overlay Task',
              description: '',
              priority: 'none',
              position: '10',
              has_recurrence: false,
              created_at: '2026-12-18T00:00:00Z',
              updated_at: '2026-12-19T00:00:00Z',
              version: 1,
              etag: '"t_top"',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    let offlineState = false;
    const unregister = registerLazyWave2OverlayRenderers({
      loadCalendarEventDetailPane: async () => ({
        default: function TrackedCalendarPane({
          eventDocument,
        }: {
          readonly eventDocument?: components['schemas']['CalendarEventDocument'] | null;
        }) {
          React.useEffect(() => {
            eventMounts += 1;
            return () => {
              eventUnmounts += 1;
            };
          }, []);
          return <Text testID="tracked-calendar-pane">{eventDocument?.summary ?? ''}</Text>;
        },
      }),
      loadTaskDetailPane: async () => ({
        default: function TrackedTaskPane({
          task,
          onTaskDeleted,
          onClose,
        }: {
          readonly task?: OverlayTaskResource | null;
          readonly onTaskDeleted?: (t: OverlayTaskResource) => void;
          readonly onClose?: () => void;
        }) {
          React.useEffect(() => {
            return () => {
              taskUnmounts += 1;
            };
          }, []);
          return (
            <View testID="tracked-task-pane">
              <Text testID="tracked-task-title">{task?.title ?? ''}</Text>
              <Pressable
                testID="tracked-task-delete-trigger"
                onPress={() => {
                  // Simulate real TaskDetailPane.tsx:2168-2172 calling BOTH onTaskDeleted and onClose
                  if (task) {
                    onTaskDeleted?.(task);
                  }
                  onClose?.();
                }}
              >
                <Text>Delete Task</Text>
              </Pressable>
            </View>
          );
        },
      }),
      apiClient,
      getIsOffline: () => offlineState,
    });

    const renderHost = () => (
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <OverlayDetailHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    try {
      const view = await render(renderHost());

      // Open base Calendar event overlay
      await act(async () => {
        openInAppLink('outpost-item://event/evt_base', { label: 'Base Event' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('tracked-calendar-pane')).toBeTruthy();
      });
      expect(eventMounts).toBe(1);
      expect(eventUnmounts).toBe(0);
      expect(eventFetches).toBe(1);

      // Push Task overlay on top -> base Calendar event stays mounted underneath (0 unmounts!)
      await act(async () => {
        openInAppLink('outpost-item://task/T-88', { label: 'Top Overlay Task' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('tracked-task-pane')).toBeTruthy();
      });
      expect(eventUnmounts).toBe(0);

      // S3: Flip offline while mounted -> Task pane stays alive, zero unmount, zero "Can't open this offline"
      offlineState = true;
      await view.rerender(renderHost());
      expect(screen.getByTestId('tracked-task-pane')).toBeTruthy();
      expect(screen.queryByTestId('overlay-detail-status-offline')).toBeNull();
      expect(taskUnmounts).toBe(0);

      // S2 + S4: Deleting Task pops strictly ONE overlay, revealing preserved base Calendar event (no remount, no re-fetch!)
      await fireEvent.press(screen.getByTestId('tracked-task-delete-trigger'));
      expect(getOverlayDetailStack()).toHaveLength(1);
      expect(screen.getByTestId('tracked-calendar-pane')).toBeTruthy();
      expect(eventMounts).toBe(1);
      expect(eventUnmounts).toBe(0);
      expect(eventFetches).toBe(1);
    } finally {
      await cleanup();
      unregister();
      queryClient.clear();
    }
  });

  it('lazily loads Wave 3 Note & Drive overlay renderers, handles moved/trashed/deleted/offline targets, and supports "Open in Notes" / "Open in Drive" on phone & tablet', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const onNavigateToApp = jest.fn();
    const promoted: WorkspaceLinkTarget[] = [];
    const unsubOpen = subscribeOverlayOpenInApp((t) => promoted.push(t));

    let noteLoaderCalls = 0;
    let driveLoaderCalls = 0;
    let offlineState = false;

    const FakeNotePane = ({ noteId, initialTitle, onOpenNote }: NoteOverlayComponentProps) => (
      <View testID={`fake-note-pane-${noteId}`}>
        <Text>{`Note:${noteId}:${initialTitle ?? ''}`}</Text>
        <Pressable
          testID={`fake-note-open-nested-${noteId}`}
          onPress={() => onOpenNote('nte_nested')}
        >
          <Text>Open Nested Note</Text>
        </Pressable>
      </View>
    );

    const FakeDrivePane = ({ item, onOpenNestedItem }: DriveOverlayComponentProps) => (
      <View testID={`fake-drive-pane-${item.kind}-${item.id}`}>
        <Text>{`Drive:${item.kind}:${item.name}`}</Text>
        {item.kind === 'folder' ? (
          <Pressable
            testID={`fake-drive-open-child-${item.id}`}
            onPress={() =>
              onOpenNestedItem({
                id: 'drv_child_pdf',
                name: 'Roadmap.pdf',
                path: '/Projects/Roadmap.pdf',
                kind: 'file',
                size_bytes: 512,
                starred: false,
                hidden: false,
                parent_id: item.id,
              })
            }
          >
            <Text>Open Child File</Text>
          </Pressable>
        ) : null}
      </View>
    );

    const fakeApiClient = {
      GET: jest.fn(async (routePath: string, init?: { params?: { path?: { id?: string } } }) => {
        const id = init?.params?.path?.id;
        if (routePath === '/api/v1/drive/items/{id}' && id === 'fld_proj') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'fld_proj',
              name: 'Projects',
              path: '/Projects',
              kind: 'folder',
              size_bytes: 0,
              starred: false,
              hidden: false,
            },
          };
        }
        if (routePath === '/api/v1/drive/items/{id}' && id === 'drv_child_pdf') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'drv_child_pdf',
              name: 'Roadmap.pdf',
              path: '/Projects/Roadmap.pdf',
              kind: 'file',
              size_bytes: 512,
              starred: false,
              hidden: false,
              parent_id: 'fld_proj',
            },
          };
        }
        if (routePath === '/api/v1/drive/items/{id}' && id === 'itm_moved_to_drive') {
          return {
            response: { status: 200, ok: true },
            data: {
              id: 'itm_moved_to_drive',
              name: 'External.md',
              path: '/Archive/External.md',
              kind: 'file',
              size_bytes: 400,
              starred: false,
              hidden: false,
              parent_id: 'fld_archive',
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
      POST: jest.fn(async (routePath: string, init?: { body?: { kind?: string; target_id?: string } }) => {
        if (routePath === '/api/v1/notes/resolve-item-link') {
          const { kind, target_id } = init?.body ?? {};
          if (kind === 'note' && target_id === 'nte_live') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'nte_live',
                title: 'Wave 3 Plan',
                canonical_uri: 'outpost-item://note/nte_live',
                in_note_folder: true,
              },
            };
          }
          if (kind === 'note' && target_id === 'nte_nested') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'nte_nested',
                title: 'Nested Spec',
                canonical_uri: 'outpost-item://note/nte_nested',
                in_note_folder: true,
              },
            };
          }
          if (kind === 'note' && target_id === 'itm_moved_to_drive') {
            // Go omits `in_note_folder` and `is_folder` (`omitempty`) when false.
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'note',
                target_id: 'itm_moved_to_drive',
                title: 'External.md',
                canonical_uri: 'outpost-item://note/itm_moved_to_drive',
                parent_id: 'fld_archive',
              },
            };
          }
          if (kind === 'note' && target_id === 'nte_trash') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'note',
                target_id: 'nte_trash',
                title: 'Trashed Note',
                canonical_uri: 'outpost-item://note/nte_trash',
                in_note_folder: true,
              },
            };
          }
          if (kind === 'file' && target_id === 'fld_proj') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'fld_proj',
                title: 'Projects',
                canonical_uri: 'outpost-item://file/fld_proj',
                is_folder: true,
              },
            };
          }
          if (kind === 'file' && target_id === 'drv_child_pdf') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'live',
                kind: 'file',
                target_id: 'drv_child_pdf',
                title: 'Roadmap.pdf',
                canonical_uri: 'outpost-item://file/drv_child_pdf',
                parent_id: 'fld_proj',
              },
            };
          }
          if (kind === 'file' && target_id === 'drv_trash') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'trashed',
                kind: 'file',
                target_id: 'drv_trash',
                title: 'Old Deck.pdf',
                canonical_uri: 'outpost-item://file/drv_trash',
                is_folder: false,
              },
            };
          }
          if (kind === 'file' && target_id === 'drv_gone') {
            return {
              response: { status: 200, ok: true },
              data: {
                status: 'deleted',
                kind: 'file',
                target_id: 'drv_gone',
                title: '',
                canonical_uri: 'outpost-item://file/drv_gone',
              },
            };
          }
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    const unregister = registerLazyWave3OverlayRenderers({
      loadNoteOverlayPane: async () => {
        noteLoaderCalls += 1;
        return { default: FakeNotePane };
      },
      loadDriveOverlayPreview: async () => {
        driveLoaderCalls += 1;
        return { default: FakeDrivePane };
      },
      apiClient: fakeApiClient,
      getIsOffline: () => offlineState,
    });

    try {
      // Cold startup: neither Note nor Drive lazy loader has fired yet.
      expect(noteLoaderCalls).toBe(0);
      expect(driveLoaderCalls).toBe(0);

      // Tablet centered sheet presentation with "Open in Notes" & "Open in Drive".
      const tabletMetrics = mockViewport(1024, 768);
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={tabletMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <OverlayDetailHost onNavigateToApp={onNavigateToApp} />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // 1. Live Note -> renders NoteOverlayPane in tablet sheet with "Open in Notes"
      await act(async () => {
        openInAppLink('outpost-item://note/nte_live', { label: 'Wave 3 Plan' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('fake-note-pane-nte_live')).toBeTruthy();
      });
      expect(noteLoaderCalls).toBe(1);
      expect(driveLoaderCalls).toBe(0);
      expect(screen.getByTestId('overlay-detail-tablet-sheet')).toBeTruthy();
      expect(screen.getByText('Open in Notes')).toBeTruthy();

      // 2. Stack a Drive folder on top, then a nested Drive file from inside the folder
      await act(async () => {
        openInAppLink('outpost-item://file/fld_proj', { label: 'Projects' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('fake-drive-pane-folder-fld_proj')).toBeTruthy();
      });
      expect(driveLoaderCalls).toBe(1);
      expect(screen.getByText('Open in Drive')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('fake-drive-open-child-fld_proj'));
      await waitFor(() => {
        expect(screen.getByTestId('fake-drive-pane-file-drv_child_pdf')).toBeTruthy();
      });
      expect(getOverlayDetailStack()).toHaveLength(3);

      // Unwind Back: Drive file -> Drive folder -> Note
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      expect(getOverlayDetailStack()).toHaveLength(2);
      expect(screen.getByTestId('fake-drive-pane-folder-fld_proj')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      expect(getOverlayDetailStack()).toHaveLength(1);
      expect(screen.getByTestId('fake-note-pane-nte_live')).toBeTruthy();

      // "Open in Notes" closes stack, navigates to notes, and emits target promotion
      await fireEvent.press(screen.getByTestId('overlay-detail-open-in-app'));
      expect(getOverlayDetailStack()).toHaveLength(0);
      expect(onNavigateToApp).toHaveBeenCalledWith('notes');
      expect(promoted.at(-1)).toMatchObject({ kind: 'note', appId: 'notes', id: 'nte_live' });

      // 3. Note moved out of Notes into Drive -> shows Moved banner & updates header to "Open in Drive"
      await act(async () => {
        openInAppLink('outpost-item://note/itm_moved_to_drive', { label: 'Moved' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('fake-drive-pane-file-itm_moved_to_drive')).toBeTruthy();
      });
      expect(screen.getByTestId('overlay-detail-status-moved')).toBeTruthy();
      expect(screen.getByText('Open in Drive')).toBeTruthy();
      await act(async () => {
        closeAllOverlayDetails();
      });

      // 4. Trashed Note -> shows "Open Notes Trash" button and navigates to notes trash
      await act(async () => {
        openInAppLink('outpost-item://note/nte_trash', { label: 'Trashed Note' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-status-trashed')).toBeTruthy();
      });
      expect(screen.getByText('Open Notes Trash')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('overlay-detail-open-trash-button'));
      expect(onNavigateToApp).toHaveBeenCalledWith('notes');
      expect(promoted.at(-1)).toMatchObject({ appId: 'notes', view: 'trash' });

      // 5. Trashed Drive file -> shows "Open Drive Trash" button
      await act(async () => {
        openInAppLink('outpost-item://file/drv_trash', { label: 'Old Deck.pdf' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-status-trashed')).toBeTruthy();
      });
      expect(screen.getByText('Open Drive Trash')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('overlay-detail-open-trash-button'));
      expect(onNavigateToApp).toHaveBeenCalledWith('drive');
      expect(promoted.at(-1)).toMatchObject({ appId: 'drive', view: 'trash' });

      // 6. Deleted Drive file -> hides "Open in Drive" and shows deleted chip
      await act(async () => {
        openInAppLink('outpost-item://file/drv_gone', { label: 'Gone.pdf' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-status-deleted')).toBeTruthy();
      });
      expect(screen.queryByTestId('overlay-detail-open-in-app')).toBeNull();
      await act(async () => {
        closeAllOverlayDetails();
      });

      // 7. Offline uncached Note -> shows "Can't open this offline"
      offlineState = true;
      await act(async () => {
        openInAppLink('outpost-item://note/nte_offline_miss', { label: 'Uncached Note' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-status-offline')).toBeTruthy();
      });
      expect(screen.getByText("Can't open this offline")).toBeTruthy();
    } finally {
      unsubOpen();
      await cleanup();
      unregister();
      queryClient.clear();
    }
  });

  it('saves a Note overlay before it closes: the lazy Note pane gets the beforeClose guard and Back waits for its flush', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const flushed: string[] = [];
    let releaseFlush: (() => void) | null = null;

    const SavingNotePane = ({ noteId, onRegisterBeforeClose }: NoteOverlayComponentProps) => {
      React.useEffect(() => {
        onRegisterBeforeClose?.(
          () =>
            new Promise<boolean>((resolve) => {
              releaseFlush = () => {
                flushed.push(noteId);
                resolve(true);
              };
            }),
        );
        return () => onRegisterBeforeClose?.(null);
      }, [noteId, onRegisterBeforeClose]);
      return <Text testID={`saving-note-pane-${noteId}`}>{noteId}</Text>;
    };

    const fakeApiClient = {
      GET: jest.fn(async () => ({ response: { status: 404, ok: false }, error: { status: 404 } })),
      POST: jest.fn(async (routePath: string, init?: { body?: { kind?: string; target_id?: string } }) => {
        if (routePath === '/api/v1/notes/resolve-item-link' && init?.body?.target_id === 'nte_save') {
          return {
            response: { status: 200, ok: true },
            data: {
              status: 'live',
              kind: 'note',
              target_id: 'nte_save',
              title: 'Draft',
              canonical_uri: 'outpost-item://note/nte_save',
              in_note_folder: true,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    const unregister = registerLazyWave3OverlayRenderers({
      loadNoteOverlayPane: async () => ({ default: SavingNotePane }),
      loadDriveOverlayPreview: async () => ({ default: () => null }),
      apiClient: fakeApiClient,
      getIsOffline: () => false,
    });

    try {
      const phoneMetrics = mockViewport(390, 844);
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={phoneMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <OverlayDetailHost />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );
      await act(async () => {
        openInAppLink('outpost-item://note/nte_save', { label: 'Draft' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('saving-note-pane-nte_save')).toBeTruthy();
      });

      // Back asks the Note to save; the overlay stays until the save finishes.
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      await waitFor(() => expect(releaseFlush).not.toBeNull());
      expect(getOverlayDetailStack()).toHaveLength(1);
      expect(flushed).toEqual([]);

      await act(async () => {
        releaseFlush?.();
      });
      await waitFor(() => expect(getOverlayDetailStack()).toHaveLength(0));
      expect(flushed).toEqual(['nte_save']);
    } finally {
      await cleanup();
      unregister();
      queryClient.clear();
    }
  });

  it('renders DriveOverlayPreview folder children from SQLite offline (networkMode: always) and renders phone swipe-dismiss handle', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-overlay-folder-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(dir, 'cache.db'),
    });

    const unregister = registerLazyWave3OverlayRenderers({
      loadNoteOverlayPane: async () => ({ default: () => null }),
      loadDriveOverlayPreview: async () => ({ default: DriveOverlayPreview }),
      cacheStore: opened.store,
      isOffline: true,
    });

    try {
      await upsertDriveSearchItems(opened.store, [
        {
          itemId: 'fld_off',
          parentId: null,
          kind: 'folder',
          name: 'Offline Folder',
          path: '/Offline Folder',
          mediaType: '',
          sizeBytes: 0,
          starred: false,
          hidden: false,
          tags: [],
          modifiedAt: '2026-12-20T10:00:00Z',
          etag: '"e1"',
        },
        {
          itemId: 'drv_child_1',
          parentId: 'fld_off',
          kind: 'file',
          name: 'Notes.txt',
          path: '/Offline Folder/Notes.txt',
          mediaType: 'text/plain',
          sizeBytes: 128,
          starred: false,
          hidden: false,
          tags: [],
          modifiedAt: '2026-12-20T10:05:00Z',
          etag: '"e2"',
        },
      ]);

      const phoneMetrics = mockViewport(390, 844);
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={phoneMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <OverlayDetailHost />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await act(async () => {
        openInAppLink('/drive/folders/fld_off', { label: 'Offline Folder' });
      });

      await waitFor(() => {
        expect(screen.getByTestId('drive-folder-overlay-item-drv_child_1')).toBeTruthy();
      });
      expect(screen.getByTestId('overlay-detail-phone-swipe-handle')).toBeTruthy();
      expect(screen.getByTestId('overlay-detail-offline-cached-banner')).toBeTruthy();
      expect(screen.getByText('Notes.txt')).toBeTruthy();

      // Tapping a child file inside the folder overlay stacks a nested Drive file overlay
      await fireEvent.press(screen.getByTestId('drive-folder-overlay-item-drv_child_1'));
      await waitFor(() => {
        expect(getOverlayDetailStack()).toHaveLength(2);
      });
      expect(getOverlayDetailStack()[1]?.target).toMatchObject({
        kind: 'drive-file',
        id: 'drv_child_1',
        label: 'Notes.txt',
      });
    } finally {
      await cleanup();
      unregister();
      await opened.store.close();
      await rm(dir, { recursive: true, force: true });
      queryClient.clear();
    }
  });

  it('dismisses strictly one phone overlay on downward swipe or velocity flick, springs back on short drag, and honors beforeClose guards', async () => {
    interface MockPanGesture {
      readonly handlers: {
        readonly onUpdate?: (event: { translationY: number; velocityY: number }) => void;
        readonly onEnd?: (event: { translationY: number; velocityY: number }, success?: boolean) => void;
      };
    }
    const getPan = () =>
      (
        GestureHandler as unknown as {
          readonly __getMockGestureByTestId: (id: string) => MockPanGesture | undefined;
        }
      ).__getMockGestureByTestId('overlay-detail-phone-swipe-pan');

    let allowClose = false;
    const guardCalls: number[] = [];

    function GuardedNoteOverlay({
      onRegisterBeforeClose,
    }: {
      readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
    }) {
      React.useEffect(() => {
        onRegisterBeforeClose?.(() => {
          guardCalls.push(1);
          return allowClose;
        });
        return () => onRegisterBeforeClose?.(null);
      }, [onRegisterBeforeClose]);
      return <Text testID="guarded-note-body">Guarded Body</Text>;
    }

    registerOverlayDetailRenderer('note', ({ onRegisterBeforeClose }) => (
      <GuardedNoteOverlay onRegisterBeforeClose={onRegisterBeforeClose} />
    ));
    registerOverlayDetailRenderer('drive-file', ({ target }) => (
      <Text testID={`plain-drive-${target.id}`}>{target.id}</Text>
    ));

    const phoneMetrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <OverlayDetailHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openInAppLink('/notes/nte_guard', { label: 'Guarded Note' });
      openInAppLink('/drive/files/drv_top', { label: 'Top File' });
    });
    expect(getOverlayDetailStack()).toHaveLength(2);

    // 1. Short drag (40pt, low velocity) does NOT pop the top overlay.
    const pan1 = getPan();
    expect(pan1).toBeDefined();
    await act(async () => {
      pan1!.handlers.onUpdate?.({ translationY: 40, velocityY: 100 });
      pan1!.handlers.onEnd?.({ translationY: 40, velocityY: 100 }, true);
    });
    expect(getOverlayDetailStack()).toHaveLength(2);

    // 2. Long downward drag (>= 96pt) pops strictly ONE overlay (leaving the guarded Note).
    await act(async () => {
      const pan2 = getPan()!;
      pan2.handlers.onUpdate?.({ translationY: 120, velocityY: 200 });
      pan2.handlers.onEnd?.({ translationY: 120, velocityY: 200 }, true);
    });
    await waitFor(() => {
      expect(getOverlayDetailStack()).toHaveLength(1);
    });
    expect(getOverlayDetailStack()[0]?.target.id).toBe('nte_guard');

    // 3. Fast downward flick on the guarded Note invokes beforeClose; when it returns false, overlay stays open!
    await act(async () => {
      const pan3 = getPan()!;
      pan3.handlers.onUpdate?.({ translationY: 30, velocityY: 1200 });
      pan3.handlers.onEnd?.({ translationY: 30, velocityY: 1200 }, true);
    });
    await waitFor(() => {
      expect(guardCalls.length).toBe(1);
    });
    expect(getOverlayDetailStack()).toHaveLength(1);

    // 4. Once guard allows closing, fast flick pops the remaining overlay cleanly.
    allowClose = true;
    await act(async () => {
      const pan4 = getPan()!;
      pan4.handlers.onUpdate?.({ translationY: 30, velocityY: 1200 });
      pan4.handlers.onEnd?.({ translationY: 30, velocityY: 1200 }, true);
    });
    await waitFor(() => {
      expect(getOverlayDetailStack()).toHaveLength(0);
    });
  });

  it('uses velocity-preserving critically damped springs (never withTiming) for open, settle, and close transitions and honors Reduced Motion', async () => {
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;
    const withTimingMock = Reanimated.withTiming as unknown as jest.Mock;
    const cancelAnimationMock = Reanimated.cancelAnimation as unknown as jest.Mock;
    withSpringMock.mockClear();
    withTimingMock.mockClear();
    cancelAnimationMock.mockClear();

    interface MockPanGesture {
      readonly handlers: {
        readonly onBegin?: (event: { translationY: number; velocityY: number }) => void;
        readonly onStart?: (event: { translationY: number; velocityY: number }) => void;
        readonly onUpdate?: (event: { translationY: number; velocityY: number }) => void;
        readonly onEnd?: (event: { translationY: number; velocityY: number }, success?: boolean) => void;
        readonly onFinalize?: (event: { translationY: number; velocityY: number }, success?: boolean) => void;
      };
    }
    const getPan = (id: string) =>
      (
        GestureHandler as unknown as {
          readonly __getMockGestureByTestId: (testId: string) => MockPanGesture | undefined;
        }
      ).__getMockGestureByTestId(id);

    const phoneMetrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <OverlayDetailHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // 1. Opening springs to 0 with overshootClamping: true and ReduceMotion.System.
    await act(async () => {
      openInAppLink('/tasks/T-501', { label: 'Fluid Task' });
    });
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    // 2. Dragging down far then flinging back up (reverse velocity <= -200) cancels dismissal and springs back.
    withSpringMock.mockClear();
    withTimingMock.mockClear();
    await act(async () => {
      const pan = getPan('overlay-detail-phone-swipe-pan')!;
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: 160, velocityY: 0 });
      pan.handlers.onEnd?.({ translationY: 160, velocityY: -450 }, true);
      pan.handlers.onFinalize?.({ translationY: 160, velocityY: -450 }, true);
    });
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(withTimingMock).not.toHaveBeenCalled();
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        velocity: -450,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    // 3. Downward flick carries release velocity into critically damped close spring (zero withTiming).
    withSpringMock.mockClear();
    withTimingMock.mockClear();
    await act(async () => {
      const pan = getPan('overlay-detail-phone-swipe-pan')!;
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: 48, velocityY: 1150 });
      pan.handlers.onEnd?.({ translationY: 48, velocityY: 1150 }, true);
      pan.handlers.onFinalize?.({ translationY: 48, velocityY: 1150 }, true);
    });
    expect(getOverlayDetailStack()).toHaveLength(0);
    expect(withTimingMock).not.toHaveBeenCalled();
    expect(withSpringMock).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        overshootClamping: true,
        velocity: 1150,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
      expect.any(Function),
    );

    // 4. Re-opening with reduceMotion override propagates ReduceMotion.Always on open and Back close.
    await cleanup();
    withSpringMock.mockClear();
    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <OverlayDetailHost reduceMotion />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    await act(async () => {
      openInAppLink('/tasks/T-502', { label: 'Reduced Motion Task' });
    });
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
    );

    withSpringMock.mockClear();
    await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
    expect(getOverlayDetailStack()).toHaveLength(0);
    expect(withTimingMock).not.toHaveBeenCalled();
    expect(withSpringMock).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
      expect.any(Function),
    );
  });

  it('supports scroll-at-top body swipe-down on phones (including continuous scroll-to-top drag) while keeping header swipe working when scrolled', async () => {
    interface MockGesture {
      readonly config: Record<string, unknown>;
      readonly handlers: {
        readonly onBegin?: (event: Record<string, unknown>) => void;
        readonly onStart?: (event: Record<string, unknown>) => void;
        readonly onUpdate?: (event: Record<string, unknown>) => void;
        readonly onEnd?: (event: Record<string, unknown>, success?: boolean) => void;
        readonly onFinalize?: (event: Record<string, unknown>, success?: boolean) => void;
      };
    }
    const getGesture = (id: string) =>
      (
        GestureHandler as unknown as {
          readonly __getMockGestureByTestId: (testId: string) => MockGesture | undefined;
        }
      ).__getMockGestureByTestId(id);

    registerOverlayDetailRenderer('task', ({ target }) => (
      <OverlayDetailScrollView
        testID={`overlay-scroll-${target.id}`}
        gestureTestID={`overlay-scroll-native-${target.id}`}
      >
        <Text>{`Scrollable body ${target.id}`}</Text>
      </OverlayDetailScrollView>
    ));
    registerOverlayDetailRenderer('drive-file', ({ target }) => (
      <OverlayDetailFlatList
        testID={`overlay-list-${target.id}`}
        gestureTestID={`overlay-list-native-${target.id}`}
        data={['Row A', 'Row B']}
        keyExtractor={(item) => item}
        renderItem={({ item }) => <Text>{item}</Text>}
      />
    ));

    const phoneMetrics = mockViewport(390, 844);
    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <OverlayDetailHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openInAppLink('/tasks/T-601', { label: 'Base Scroll Task' });
      openInAppLink('/drive/files/drv_602', { label: 'Top List File' });
    });
    expect(getOverlayDetailStack()).toHaveLength(2);

    const listPan = getGesture('overlay-detail-phone-swipe-pan')!;
    const listNative = getGesture('overlay-list-native-drv_602')!;
    expect(listNative).toBeDefined();
    expect(listPan.config.simultaneousWith).toContain(listNative);

    // 1. Inner FlatList scrolled down (y=240): dragging inside body does NOT dismiss.
    await fireEvent.scroll(screen.getByTestId('overlay-list-drv_602'), {
      nativeEvent: { contentOffset: { x: 0, y: 240 } },
    });
    await act(async () => {
      listPan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      listNative.handlers.onBegin?.({});
      listPan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      listPan.handlers.onUpdate?.({ translationY: 160, velocityY: 200 });
      listPan.handlers.onEnd?.({ translationY: 160, velocityY: 200 }, true);
      listPan.handlers.onFinalize?.({ translationY: 160, velocityY: 200 }, true);
      listNative.handlers.onFinalize?.({});
    });
    expect(getOverlayDetailStack()).toHaveLength(2);

    // 2. Scrolled back to top (y=0): body swipe-down dismisses strictly ONE overlay!
    await fireEvent.scroll(screen.getByTestId('overlay-list-drv_602'), {
      nativeEvent: { contentOffset: { x: 0, y: 0 } },
    });
    await act(async () => {
      const pan = getGesture('overlay-detail-phone-swipe-pan')!;
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      listNative.handlers.onBegin?.({});
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: 140, velocityY: 250 });
      pan.handlers.onEnd?.({ translationY: 140, velocityY: 250 }, true);
      pan.handlers.onFinalize?.({ translationY: 140, velocityY: 250 }, true);
      listNative.handlers.onFinalize?.({});
    });
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target.id).toBe('T-601');

    // 3. On the remaining ScrollView overlay, continuous drag scrolling from y=200 -> y=0 then pulling down dismisses!
    const scrollNative = getGesture('overlay-scroll-native-T-601')!;
    expect(scrollNative).toBeDefined();
    const scrollTo = (y: number) =>
      screen
        .getByTestId('overlay-scroll-T-601')
        .props.onScroll({ nativeEvent: { contentOffset: { x: 0, y } } });

    await act(async () => {
      scrollTo(200);
      const pan = getGesture('overlay-detail-phone-swipe-pan')!;
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      scrollNative.handlers.onBegin?.({});
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: 100, velocityY: 0 });
      // Reaches top mid-drag, then pulls another 130pt down.
      scrollTo(0);
      pan.handlers.onUpdate?.({ translationY: 230, velocityY: 300 });
      pan.handlers.onEnd?.({ translationY: 230, velocityY: 300 }, true);
      pan.handlers.onFinalize?.({ translationY: 230, velocityY: 300 }, true);
      scrollNative.handlers.onFinalize?.({});
    });
    expect(getOverlayDetailStack()).toHaveLength(0);

    // 4. Re-open scrolled down: swiping directly on the header (no native scroll onBegin) still dismisses!
    await act(async () => {
      openInAppLink('/tasks/T-603', { label: 'Header Swipe Task' });
    });
    await fireEvent.scroll(screen.getByTestId('overlay-scroll-T-603'), {
      nativeEvent: { contentOffset: { x: 0, y: 300 } },
    });
    await act(async () => {
      const pan = getGesture('overlay-detail-phone-swipe-pan')!;
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: 130, velocityY: 300 });
      pan.handlers.onEnd?.({ translationY: 130, velocityY: 300 }, true);
      pan.handlers.onFinalize?.({ translationY: 130, velocityY: 300 }, true);
    });
    expect(getOverlayDetailStack()).toHaveLength(0);
  });

  it('supports swipe-to-dismiss with spring physics, scroll-at-top coordination, and beforeClose guard on tablet overlay sheets', async () => {
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;
    const withTimingMock = Reanimated.withTiming as unknown as jest.Mock;
    const cancelAnimationMock = Reanimated.cancelAnimation as unknown as jest.Mock;

    interface MockGesture {
      readonly config: Record<string, unknown>;
      readonly handlers: {
        readonly onBegin?: (event: Record<string, unknown>) => void;
        readonly onStart?: (event: Record<string, unknown>) => void;
        readonly onUpdate?: (event: Record<string, unknown>) => void;
        readonly onEnd?: (event: Record<string, unknown>, success?: boolean) => void;
        readonly onFinalize?: (event: Record<string, unknown>, success?: boolean) => void;
      };
    }
    const getGesture = (id: string) =>
      (
        GestureHandler as unknown as {
          readonly __getMockGestureByTestId: (testId: string) => MockGesture | undefined;
        }
      ).__getMockGestureByTestId(id);

    let allowClose = false;
    function GuardedTabletScrollPane({
      onRegisterBeforeClose,
    }: {
      readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
    }) {
      React.useEffect(() => {
        onRegisterBeforeClose?.(() => allowClose);
        return () => onRegisterBeforeClose?.(null);
      }, [onRegisterBeforeClose]);
      return (
        <OverlayDetailScrollView
          testID="tablet-overlay-scroll"
          gestureTestID="tablet-overlay-scroll-native"
        >
          <Text>Tablet sheet scrollable content</Text>
        </OverlayDetailScrollView>
      );
    }

    registerOverlayDetailRenderer('contact', ({ onRegisterBeforeClose }) => (
      <GuardedTabletScrollPane onRegisterBeforeClose={onRegisterBeforeClose} />
    ));

    const tabletMetrics = mockViewport(1024, 768);
    withSpringMock.mockClear();
    withTimingMock.mockClear();

    await render(
      <SafeAreaProvider initialMetrics={tabletMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <OverlayDetailHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await act(async () => {
      openInAppLink('/contacts/cnt_tab_1', { label: 'Tablet Contact' });
    });
    expect(screen.getByTestId('overlay-detail-tablet-sheet')).toBeTruthy();
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    const tabletPan = getGesture('overlay-detail-tablet-swipe-pan');
    const tabletScroll = getGesture('tablet-overlay-scroll-native');
    expect(tabletPan).toBeDefined();
    expect(tabletScroll).toBeDefined();
    expect(tabletPan!.config.simultaneousWith).toContain(tabletScroll);

    // 1. Scrolled down on tablet body -> does not dismiss.
    await fireEvent.scroll(screen.getByTestId('tablet-overlay-scroll'), {
      nativeEvent: { contentOffset: { x: 0, y: 180 } },
    });
    await act(async () => {
      tabletPan!.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      tabletScroll!.handlers.onBegin?.({});
      tabletPan!.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      tabletPan!.handlers.onUpdate?.({ translationY: 160, velocityY: 300 });
      tabletPan!.handlers.onEnd?.({ translationY: 160, velocityY: 300 }, true);
      tabletPan!.handlers.onFinalize?.({ translationY: 160, velocityY: 300 }, true);
      tabletScroll!.handlers.onFinalize?.({});
    });
    expect(getOverlayDetailStack()).toHaveLength(1);

    // 2. Scrolled to top + flick down while guard returns false -> stays open!
    await fireEvent.scroll(screen.getByTestId('tablet-overlay-scroll'), {
      nativeEvent: { contentOffset: { x: 0, y: 0 } },
    });
    await act(async () => {
      const pan = getGesture('overlay-detail-tablet-swipe-pan')!;
      pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
      tabletScroll!.handlers.onBegin?.({});
      pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
      pan.handlers.onUpdate?.({ translationY: 130, velocityY: 950 });
      pan.handlers.onEnd?.({ translationY: 130, velocityY: 950 }, true);
      pan.handlers.onFinalize?.({ translationY: 130, velocityY: 950 }, true);
      tabletScroll!.handlers.onFinalize?.({});
    });
    expect(getOverlayDetailStack()).toHaveLength(1);

    // 3. Guard allows close + hold close spring in flight -> ignores mid-close grabs, then dismisses cleanly!
    allowClose = true;
    const originalSpring = withSpringMock.getMockImplementation();
    const heldCallbacks: ((finished: boolean) => void)[] = [];
    withSpringMock.mockImplementation(
      (
        toValue: number,
        config?: { overshootClamping?: boolean },
        callback?: (finished: boolean) => void,
      ) => {
        if (config?.overshootClamping && callback) {
          heldCallbacks.push(callback);
          return toValue;
        }
        callback?.(true);
        return toValue;
      },
    );
    try {
      withTimingMock.mockClear();
      await act(async () => {
        const pan = getGesture('overlay-detail-tablet-swipe-pan')!;
        pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
        pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
        pan.handlers.onUpdate?.({ translationY: 40, velocityY: 1050 });
        pan.handlers.onEnd?.({ translationY: 40, velocityY: 1050 }, true);
        pan.handlers.onFinalize?.({ translationY: 40, velocityY: 1050 }, true);
      });
      await waitFor(() => expect(heldCallbacks).toHaveLength(1));
      expect(withTimingMock).not.toHaveBeenCalled();

      // Mid-close grab does not cancel the in-flight close spring.
      cancelAnimationMock.mockClear();
      await act(async () => {
        const pan = getGesture('overlay-detail-tablet-swipe-pan')!;
        pan.handlers.onBegin?.({ translationY: 0, velocityY: 0 });
        pan.handlers.onStart?.({ translationY: 0, velocityY: 0 });
        pan.handlers.onUpdate?.({ translationY: 60, velocityY: 100 });
        pan.handlers.onEnd?.({ translationY: 60, velocityY: 100 }, true);
      });
      expect(cancelAnimationMock).not.toHaveBeenCalled();
      expect(getOverlayDetailStack()).toHaveLength(1);

      // Finish close spring -> tablet overlay sheet dismisses cleanly!
      await act(async () => {
        heldCallbacks[0]?.(true);
      });
      expect(getOverlayDetailStack()).toHaveLength(0);
      expect(screen.queryByTestId('overlay-detail-tablet-sheet')).toBeNull();
    } finally {
      withSpringMock.mockImplementation(originalSpring);
    }
  });

  it('routes overlay toast notices through global ToastHost while preserving phone isOverlayLayer bottom-chrome clearance', async () => {
    const phoneMetrics = mockViewport(390, 844, { top: 47, right: 0, bottom: 34, left: 0 });

    function UnderlyingTabBarMock() {
      // Underlying shell tab bar registers 84pt (includes 34pt safe area).
      useRegisterBottomChromeInset('tab-bar', 84, { consumesBottomSafeArea: true });
      return null;
    }

    await render(
      <SafeAreaProvider initialMetrics={phoneMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BottomChromeInsetProvider>
            <UnderlyingTabBarMock />
            <OverlayDetailHost />
            <ToastHost />
          </BottomChromeInsetProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    let firstEntryId = '';
    await act(async () => {
      const opened = openInAppLink('/notes/nte_toast_1', { label: 'Trashed Note' });
      if (opened.handled && opened.action === 'overlay') {
        firstEntryId = opened.entry.entryId;
      }
      updateOverlayDetailStatus(firstEntryId, {
        status: 'trashed',
        trashView: 'notes',
        toastMessage: 'This note is in Trash.',
      });
    });

    // Rendered exclusively via global ToastHost (bespoke overlay-detail-toast is retired).
    expect(screen.queryByTestId('overlay-detail-toast')).toBeNull();
    expect(screen.getAllByTestId('toast-item', { includeHiddenElements: true })).toHaveLength(1);
    expect(
      screen.getByTestId('toast-message', { includeHiddenElements: true }).props.children,
    ).toBe('This note is in Trash.');

    // Phone OverlayDetailHost keeps isOverlayLayer intact: underlying 84pt tab-bar is suppressed,
    // so ToastHost clears only insets.bottom (34) + TOAST_BOTTOM_GAP (12) = 46 (never 84 + 12 = 96).
    expect(
      StyleSheet.flatten(
        screen.getByTestId('toast-host', { includeHiddenElements: true }).props.style,
      ).bottom,
    ).toBe(phoneMetrics.insets.bottom + TOAST_BOTTOM_GAP);

    // Updating toastMessage on the same overlay updates in place without stacking duplicates.
    await act(async () => {
      updateOverlayDetailStatus(firstEntryId, {
        status: 'trashed',
        trashView: 'notes',
        toastMessage: 'Note restored from Trash.',
      });
    });
    expect(screen.getAllByTestId('toast-item', { includeHiddenElements: true })).toHaveLength(1);
    expect(
      screen.getByTestId('toast-message', { includeHiddenElements: true }).props.children,
    ).toBe('Note restored from Trash.');

    // Dismissing the overlay clears its overlay toast cleanly.
    await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
    expect(getOverlayDetailStack()).toHaveLength(0);
    expect(screen.queryByTestId('toast-item', { includeHiddenElements: true })).toBeNull();
  });

  it('keeps mobile/app/(tabs)/_layout.tsx cold startup transitively free of static Markdown parser / TaskDetailPane / CalendarEventDetailPane / NoteOverlayPane / DriveOverlayPreview imports (N9)', async () => {
    const mobileRoot = path.resolve(__dirname, '../..');
    const layoutPath = path.resolve(mobileRoot, 'app/(tabs)/_layout.tsx');
    const layoutSource = await readFile(layoutPath, 'utf8');

    // Must eagerly register Wave 2 & Wave 3 lazy overlay renderers via dynamic import()
    expect(layoutSource).toContain('registerLazyWave2OverlayRenderers');
    expect(layoutSource).toContain("import('../../src/screens/calendar/CalendarEventDetailPane')");
    expect(layoutSource).toContain("import('../../src/screens/tasks/TaskDetailPane')");
    expect(layoutSource).toContain('registerLazyWave3OverlayRenderers');
    expect(layoutSource).toContain("import('../../src/screens/notes/NoteOverlayPane')");
    expect(layoutSource).toContain("import('../../src/screens/drive/DriveOverlayPreview')");

    const repoRoot = path.resolve(mobileRoot, '..');
    const pureNotesCoreSubpaths: Readonly<Record<string, string>> = {
      '@outpost/notes-editor-core/tags': path.join(repoRoot, 'packages/notes-editor-core/src/tags.ts'),
      '@outpost/notes-editor-core/session': path.join(repoRoot, 'packages/notes-editor-core/src/note-session.ts'),
    };
    const resolveLocalModule = (fromFile: string, specifier: string): string | null => {
      if (specifier in pureNotesCoreSubpaths) {
        return pureNotesCoreSubpaths[specifier]!;
      }
      let base: string;
      if (specifier.startsWith('@/')) {
        base = path.resolve(mobileRoot, 'src', specifier.slice(2));
      } else if (specifier.startsWith('.')) {
        base = path.resolve(path.dirname(fromFile), specifier);
      } else {
        return null;
      }
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        path.join(base, 'index.ts'),
        path.join(base, 'index.tsx'),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return candidate;
        }
      }
      return null;
    };

    const extractStaticSpecifiers = (code: string): string[] => {
      // Strip block comments and line comments so commented imports never cause false positives.
      const stripped = code
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      const specifiers: string[] = [];
      // Match static `import ... from '...'` and `export ... from '...'` (excluding `import type` / `export type`).
      const staticFromRe =
        /^\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
      let match: RegExpExecArray | null;
      while ((match = staticFromRe.exec(stripped)) !== null) {
        if (match[1]) {
          specifiers.push(match[1]);
        }
      }
      return specifiers;
    };

    const visited = new Set<string>();
    const queue: string[] = [layoutPath];
    const forbiddenHits: string[] = [];
    // Pure-TS `@outpost/notes-editor-core/tags` and `/session` subpaths are walked
    // above to prove they stay transitively free of CodeMirror / Lezer parsers;
    // the root barrel and all other `notes-editor-core` subpaths remain forbidden.
    const forbiddenPattern =
      /(?:markdown-editor|TaskDetailPane|CalendarEventDetailPane|NoteOverlayPane|NoteEditorPane|DriveOverlayPreview|DriveNativePreview|@codemirror\/|@lezer\/markdown)/;
    const isForbiddenSpecifier = (spec: string): boolean => {
      if (spec in pureNotesCoreSubpaths) {
        return false;
      }
      if (spec.includes('notes-editor-core')) {
        return true;
      }
      return forbiddenPattern.test(spec);
    };

    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) {
        continue;
      }
      visited.add(current);
      const code = await readFile(current, 'utf8');
      for (const spec of extractStaticSpecifiers(code)) {
        if (isForbiddenSpecifier(spec)) {
          forbiddenHits.push(`${path.relative(mobileRoot, current)} -> ${spec}`);
        }
        const resolved = resolveLocalModule(current, spec);
        if (resolved && !visited.has(resolved)) {
          const relPath = path.relative(mobileRoot, resolved);
          if (forbiddenPattern.test(relPath)) {
            forbiddenHits.push(
              `${path.relative(mobileRoot, current)} -> ${relPath}`,
            );
          }
          queue.push(resolved);
        }
      }
    }

    expect(visited.size).toBeGreaterThan(10);
    expect(forbiddenHits).toEqual([]);
  });
});
