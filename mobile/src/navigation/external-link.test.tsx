import type { components } from '@outpost/api-client';
import { fireEvent, render, screen } from '@testing-library/react-native';
import * as WebBrowser from 'expo-web-browser';
import React from 'react';
import { Linking } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '../calendar-primitives';
import { RootProviders, type AuthSessionProvider } from '../core';
import { MailHtmlReader, prepareMailHtmlDocument } from '../mail';
import { NativeMarkdownView } from '../markdown-editor';
import { CalendarEventDetailPane } from '../screens/calendar/CalendarEventDetailPane';
import { resolveDualTimeZoneContext } from '../screens/calendar/calendar-projection';
import { resetToastStore } from '../surfaces/toast-store';
import { resetComposerBus, subscribeComposerRequests, type ComposerSeed } from './composer-bus';
import {
  openExternalLink,
  parseSignedInInstanceWorkspaceUrl,
} from './external-link';
import {
  getOverlayDetailStack,
  resetLinkRouter,
} from './link-router';

function createSignedInAuthSession(instanceUrl: string): AuthSessionProvider {
  return {
    state: {
      status: 'signed_in',
      instanceUrl,
      familyId: 'fam_1',
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: () => 'tok_test',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_test',
      accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
    signOut: async () => undefined,
  };
}

describe('shared in-app external-link helper (#1238)', () => {
  beforeEach(() => {
    resetLinkRouter();
    resetComposerBus();
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('matches signed-in Instance https:// Workspace routes while excluding /s/<token>, /settings, /admin, and http://', () => {
    const instance = 'https://outpost.example.com/';

    expect(
      parseSignedInInstanceWorkspaceUrl('https://OUTPOST.EXAMPLE.COM:443/tasks/T-42', instance),
    ).toMatchObject({
      type: 'workspace-item',
      target: { kind: 'task', appId: 'tasks', id: 'T-42' },
    });
    expect(
      parseSignedInInstanceWorkspaceUrl('https://outpost.example.com/mail/threads/thr_9', instance),
    ).toMatchObject({
      type: 'workspace-item',
      target: { kind: 'email-thread', appId: 'email', id: 'thr_9' },
    });
    expect(
      parseSignedInInstanceWorkspaceUrl('https://outpost.example.com/contacts?contact=cnt_5', instance),
    ).toMatchObject({
      type: 'workspace-item',
      target: { kind: 'contact', appId: 'contacts', id: 'cnt_5' },
    });
    expect(
      parseSignedInInstanceWorkspaceUrl('https://outpost.example.com/calendar?event=evt_3', instance),
    ).toMatchObject({
      type: 'workspace-item',
      target: { kind: 'calendar-event', appId: 'calendar', id: 'evt_3' },
    });
    expect(
      parseSignedInInstanceWorkspaceUrl('https://outpost.example.com/notes/note_8', instance),
    ).toMatchObject({
      type: 'workspace-item',
      target: { kind: 'note', appId: 'notes', id: 'note_8' },
    });
    expect(
      parseSignedInInstanceWorkspaceUrl('https://outpost.example.com/drive/files/drv_4', instance),
    ).toMatchObject({
      type: 'workspace-item',
      target: { kind: 'drive-file', appId: 'drive', id: 'drv_4' },
    });
    expect(
      parseSignedInInstanceWorkspaceUrl('https://outpost.example.com/calendar', instance),
    ).toMatchObject({
      type: 'workspace-app',
      appId: 'calendar',
    });

    // Must NOT intercept Share Links, web-only Settings/Admin/Auth, other hosts, or http://
    for (const nonWorkspace of [
      'https://outpost.example.com/s/pub_token_123',
      'https://outpost.example.com/S/UPPER_TOKEN',
      'https://outpost.example.com/s',
      'https://outpost.example.com/settings/mail',
      'https://outpost.example.com/settings/calendar-contacts/sync_1',
      'https://outpost.example.com/admin/users',
      'https://outpost.example.com/login',
      'https://outpost.example.com/oauth/authorize',
      'https://outpost.example.com/',
      'http://outpost.example.com/tasks/T-42',
      'https://other.example.com/tasks/T-42',
      'https://user:pass@outpost.example.com/tasks/T-42',
    ]) {
      expect(parseSignedInInstanceWorkspaceUrl(nonWorkspace, instance)).toBeNull();
    }
  });

  it('intercepts signed-in Instance Workspace links in-app, keeps /s/<token> in system browser, and routes mailto: to composer', async () => {
    const openBrowser = jest.fn(async () => undefined);
    const navigateToApp = jest.fn();
    const onToast = jest.fn();
    const seeds: ComposerSeed[] = [];
    const unsub = subscribeComposerRequests((req) => seeds.push(req.seed));

    try {
      const inAppItem = await openExternalLink('https://outpost.example.com/tasks/T-42', {
        instanceUrl: 'https://outpost.example.com',
        openBrowser,
        onNavigateToApp: navigateToApp,
        onToast,
      });
      expect(inAppItem).toMatchObject({
        handled: true,
        action: 'in_app_item',
        target: { kind: 'task', appId: 'tasks', id: 'T-42' },
      });
      expect(getOverlayDetailStack()).toHaveLength(1);
      expect(openBrowser).not.toHaveBeenCalled();

      const inAppRoot = await openExternalLink('https://outpost.example.com/notes', {
        instanceUrl: 'https://outpost.example.com',
        openBrowser,
        onNavigateToApp: navigateToApp,
      });
      expect(inAppRoot).toMatchObject({
        handled: true,
        action: 'in_app_app',
        appId: 'notes',
      });
      expect(navigateToApp).toHaveBeenCalledWith('notes', undefined);
      expect(openBrowser).not.toHaveBeenCalled();

      // Public Share Link on the same Instance MUST stay in system browser
      const shareLink = await openExternalLink('https://outpost.example.com/s/share_tok_99', {
        instanceUrl: 'https://outpost.example.com',
        openBrowser,
      });
      expect(shareLink).toEqual({
        handled: true,
        action: 'browser',
        url: 'https://outpost.example.com/s/share_tok_99',
      });
      expect(openBrowser).toHaveBeenCalledWith('https://outpost.example.com/s/share_tok_99');

      // mailto: routes into native Mail composer
      const mailtoRes = await openExternalLink('mailto:alice@example.com?subject=Hi', {
        instanceUrl: 'https://outpost.example.com',
        openBrowser,
      });
      expect(mailtoRes).toMatchObject({
        handled: true,
        action: 'composer',
        seed: {
          mode: 'new',
          to: [{ email: 'alice@example.com' }],
          subject: 'Hi',
        },
      });
      expect(seeds).toHaveLength(1);

      // Mismatched instance on outpost://open shows toast and refuses to open
      const mismatch = await openExternalLink(
        'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-9&instance=https%3A%2F%2Fother.example.com',
        {
          instanceUrl: 'https://outpost.example.com',
          openBrowser,
          onToast,
        },
      );
      expect(mismatch).toMatchObject({
        handled: false,
        action: 'instance_mismatch',
        expectedOrigin: 'https://other.example.com',
        actualOrigin: 'https://outpost.example.com',
      });
      expect(onToast).toHaveBeenCalledWith(
        expect.objectContaining({
          tone: 'error',
          message: expect.stringContaining('other.example.com'),
        }),
      );

      // Unsafe schemes are rejected without opening browser
      const unsafe = await openExternalLink('javascript:alert(1)', {
        instanceUrl: 'https://outpost.example.com',
        openBrowser,
      });
      expect(unsafe).toEqual({ handled: false, action: 'rejected' });
    } finally {
      unsub();
    }
  });

  it('wires MailHtmlReader to intercept signed-in Instance Workspace links in-app while keeping /s/<token> in system browser', async () => {
    const browserSpy = jest
      .spyOn(WebBrowser, 'openBrowserAsync')
      .mockResolvedValue({ type: 'opened' } as never);
    const doc = prepareMailHtmlDocument(
      {
        id: 'msg_1',
        html: '<p><a href="https://outpost.example.com/tasks/T-55">Task</a></p>',
        content_security_policy: "default-src 'none'; img-src data:",
        remote_content_blocked: false,
        blocked_remote_count: 0,
        inline_images: [],
        remote_images_loaded: false,
        remote_image_count: 0,
        sender_address: 'alice@example.com',
        sender_always_loads: false,
      },
      { instanceUrl: 'https://outpost.example.com' },
    );

    await render(
      <RootProviders authSession={createSignedInAuthSession('https://outpost.example.com')}>
        <MailHtmlReader document={doc} />
      </RootProviders>,
    );

    const webView = screen.getByTestId('mail-html-webview');
    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'https://outpost.example.com/tasks/T-55', scheme: 'https' },
    });
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target).toMatchObject({
      kind: 'task',
      appId: 'tasks',
      id: 'T-55',
    });
    expect(browserSpy).not.toHaveBeenCalled();

    await fireEvent(webView, 'linkPress', {
      nativeEvent: { url: 'https://outpost.example.com/s/public_share_abc', scheme: 'https' },
    });
    expect(browserSpy).toHaveBeenCalledWith('https://outpost.example.com/s/public_share_abc');
  });

  it('wires NativeMarkdownView to intercept signed-in Instance Workspace links in-app while keeping /s/<token> in system browser', async () => {
    const browserSpy = jest
      .spyOn(WebBrowser, 'openBrowserAsync')
      .mockResolvedValue({ type: 'opened' } as never);
    const linkingSpy = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);

    const md =
      'Check [this note](https://outpost.example.com/notes/note_42) and [public share](https://outpost.example.com/s/tok_pub).';

    await render(
      <RootProviders authSession={createSignedInAuthSession('https://outpost.example.com')}>
        <NativeMarkdownView markdown={md} />
      </RootProviders>,
    );

    await fireEvent.press(
      screen.getByTestId('native-md-external-link-https://outpost.example.com/notes/note_42'),
    );
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target).toMatchObject({
      kind: 'note',
      appId: 'notes',
      id: 'note_42',
    });
    expect(browserSpy).not.toHaveBeenCalled();
    expect(linkingSpy).not.toHaveBeenCalled();

    await fireEvent.press(
      screen.getByTestId('native-md-external-link-https://outpost.example.com/s/tok_pub'),
    );
    expect(browserSpy).toHaveBeenCalledWith('https://outpost.example.com/s/tok_pub');
  });

  it('wires CalendarEventDetailPane to intercept signed-in Instance Workspace links in-app while keeping /s/<token> in system browser', async () => {
    const openBrowser = jest.fn(async () => undefined);
    const workCal: CalendarResource = {
      id: 'cal_work',
      name: 'Work',
      slug: 'work',
      color: '#4c8dff',
      order: 0,
      hidden: false,
      read_only: false,
      dav_exposed: true,
      etag: '"cal-work-1"',
    };
    const dualTimeZone = resolveDualTimeZoneContext({
      deviceTimeZone: 'America/New_York',
      settingsTimeZone: 'America/New_York',
      at: new Date('2026-12-22T14:00:00Z'),
    });
    const eventDoc: components['schemas']['CalendarEventDocument'] = {
      id: 'evt_1',
      calendar_id: 'cal_work',
      summary: 'Wave 5 Review',
      start: '2026-12-22T15:00:00Z',
      end: '2026-12-22T16:00:00Z',
      wall_start: '2026-12-22T10:00:00',
      wall_end: '2026-12-22T11:00:00',
      timezone: 'America/New_York',
      url: 'https://outpost.example.com/drive/files/drv_9',
      location: 'Share https://outpost.example.com/s/pub_cal',
      availability: 'busy',
      editable_start: true,
      recurring: false,
      etag: '"evt-1"',
      icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
      alarm_offsets: [],
      other_alarms: 0,
      can_counter: false,
      attendees: [],
      attendee_statuses: [],
      following_task_count: 0,
    };

    await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 44, left: 0, right: 0, bottom: 34 },
        }}
      >
        <RootProviders authSession={createSignedInAuthSession('https://outpost.example.com')}>
          <CalendarEventDetailPane
            eventDocument={eventDoc}
            calendars={[workCal]}
            dualTimeZone={dualTimeZone}
            openWebBrowser={openBrowser}
          />
        </RootProviders>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('calendar-detail-event-url-link'));
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target).toMatchObject({
      kind: 'drive-file',
      appId: 'drive',
      id: 'drv_9',
    });
    expect(openBrowser).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('calendar-detail-location-link-0'));
    expect(openBrowser).toHaveBeenCalledWith('https://outpost.example.com/s/pub_cal');
  });

  it('routes in-app webcal:// and webcals:// links to the Subscribe to Calendar handler (#1240)', async () => {
    const onSubscribeCalendarFeed = jest.fn();
    const openBrowser = jest.fn();

    const res1 = await openExternalLink('webcal://calendar.example.com/holidays.ics', {
      instanceUrl: 'https://outpost.example.com',
      openBrowser,
      onSubscribeCalendarFeed,
    });
    const res2 = await openExternalLink('webcals://calendar.example.com/team.ics', {
      instanceUrl: 'https://outpost.example.com',
      openBrowser,
      onSubscribeCalendarFeed,
    });

    expect(res1).toEqual({
      handled: true,
      action: 'calendar_subscription',
      url: 'webcal://calendar.example.com/holidays.ics',
    });
    expect(res2).toEqual({
      handled: true,
      action: 'calendar_subscription',
      url: 'webcals://calendar.example.com/team.ics',
    });
    expect(onSubscribeCalendarFeed).toHaveBeenCalledTimes(2);
    expect(openBrowser).not.toHaveBeenCalled();
  });
});
