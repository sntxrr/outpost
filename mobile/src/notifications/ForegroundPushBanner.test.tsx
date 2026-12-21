import { getPaletteTokens } from '@outpost/design-tokens';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  createMemoryOutpostPushBridge,
  type ForegroundPushAlertEvent,
} from '../../modules/outpost-push/src';
import { ToastHost, resetToastStore } from '../surfaces';
import { getToastSnapshot } from '../surfaces/toast-store';
import { ThemeProvider } from '../theme';
import {
  ForegroundPushBanner,
  ForegroundPushBannerHost,
  NOTIFICATION_TAP_TOAST_ID,
  showNotificationTapToast,
} from './ForegroundPushBanner';
import type {
  NotificationTapEvent,
  NotificationTapResult,
  NotificationTapRouter,
} from './tap-router';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function makeAlert(overrides: Partial<ForegroundPushAlertEvent> = {}): ForegroundPushAlertEvent {
  return {
    reference: 'prf_banner_test_1',
    collapseId: 'op_banner_collapse_1',
    eventType: 'mail',
    title: 'Alice Chen',
    body: 'Quarterly launch checklist is ready for review',
    url: '/mail?message=thr_101',
    targetKind: 'mail',
    targetId: 'thr_101',
    receivedAt: '2026-12-20T15:00:00Z',
    ...overrides,
  };
}

describe('ForegroundPushBanner (#1182)', () => {
  afterEach(async () => {
    await cleanup();
    resetToastStore();
  });

  it('renders nothing when event is null', async () => {
    const onPress = jest.fn();
    const onDismiss = jest.fn();

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <ForegroundPushBanner event={null} onPress={onPress} onDismiss={onDismiss} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('foreground-push-banner')).toBeNull();
  });

  it('renders interactive non-blocking alert styled with light and dark design tokens and routes tap or dismiss cleanly', async () => {
    const onPress = jest.fn();
    const onDismiss = jest.fn();
    const alert = makeAlert();

    const lightView = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <ForegroundPushBanner
            event={alert}
            onPress={onPress}
            onDismiss={onDismiss}
            autoDismissMs={0}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Outer overlay wrapper must be box-none so the underlying app stays non-blocking.
    expect(screen.getByTestId('foreground-push-banner-overlay').props.pointerEvents).toBe(
      'box-none',
    );
    expect(screen.getByTestId('foreground-push-banner-kicker').props.children).toBe('New mail');
    expect(screen.getByTestId('foreground-push-banner-title').props.children).toBe('Alice Chen');
    expect(screen.getByTestId('foreground-push-banner-body').props.children).toBe(
      'Quarterly launch checklist is ready for review',
    );

    const lightTokens = getPaletteTokens('graphite', 'light');
    expect(screen.getByTestId('foreground-push-banner')).toHaveStyle({
      backgroundColor: lightTokens.colors.bgElevated,
      borderColor: lightTokens.colors.borderStrong,
    });

    // Tapping dismiss calls onDismiss without firing onPress.
    await fireEvent.press(screen.getByTestId('foreground-push-banner-dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onPress).not.toHaveBeenCalled();

    // Tapping the banner body calls onPress with the alert event.
    await fireEvent.press(screen.getByTestId('foreground-push-banner-pressable'));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onPress).toHaveBeenCalledWith(alert);

    await lightView.unmount();

    // Verify dark mode design tokens apply cleanly.
    const darkTokens = getPaletteTokens('graphite', 'dark');
    expect(darkTokens.colors.bgElevated).not.toBe(lightTokens.colors.bgElevated);
    const announceSpy = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    const origOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    try {
      const darkView = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="dark">
            <ForegroundPushBanner
              event={makeAlert({
                eventType: 'calendar_reminder',
                title: 'Design sync',
                body: 'Starts in 10 minutes',
              })}
              onPress={onPress}
              onDismiss={onDismiss}
              autoDismissMs={0}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByTestId('foreground-push-banner')).toHaveStyle({
        backgroundColor: darkTokens.colors.bgElevated,
        borderColor: darkTokens.colors.borderStrong,
      });
      expect(screen.getByTestId('foreground-push-banner-kicker').props.children).toBe(
        'Calendar reminder',
      );
      expect(screen.getByTestId('foreground-push-banner-title').props.children).toBe('Design sync');
      expect(announceSpy).toHaveBeenCalledWith('Calendar reminder. Design sync. Starts in 10 minutes');

      await darkView.unmount();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: origOs, configurable: true });
      announceSpy.mockRestore();
    }
  });

  it('subscribes to native foreground push alerts, records arrival, routes taps through tap-router, and dismisses cleanly', async () => {
    const pushBridge = createMemoryOutpostPushBridge();
    const handledTaps: NotificationTapEvent[] = [];
    const tapRouter: Pick<NotificationTapRouter, 'handleTap'> = {
      handleTap: jest.fn(async (event: NotificationTapEvent): Promise<NotificationTapResult> => {
        handledTaps.push(event);
        return {
          status: 'opened_item',
          target: {
            kind: 'task',
            appId: 'tasks',
            id: 'tsk_42',
            canonicalPath: '/tasks/tsk_42',
          },
          hydratedInForeground: false,
          launchMode: 'warm_tap',
        };
      }),
    };
    const recordPushArrived = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <ForegroundPushBannerHost
            pushBridge={pushBridge}
            tapRouter={tapRouter}
            pushManager={{ recordPushArrived }}
            autoDismissMs={0}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('foreground-push-banner')).toBeNull();

    const incoming = makeAlert({
      eventType: 'task_reminder',
      title: 'Ship Wave 4 checklist',
      body: 'Due at 5:00 PM',
      url: '/tasks/tsk_42',
      targetKind: 'task',
      targetId: 'tsk_42',
      receivedAt: '2026-12-20T16:45:00Z',
    });

    await act(async () => {
      pushBridge.emitForegroundPushAlert(incoming);
    });

    expect(recordPushArrived).toHaveBeenCalledWith('2026-12-20T16:45:00Z');
    expect(screen.getByTestId('foreground-push-banner-kicker').props.children).toBe(
      'Task reminder',
    );
    expect(screen.getByTestId('foreground-push-banner-title').props.children).toBe(
      'Ship Wave 4 checklist',
    );

    // Tapping the banner dismisses it immediately and forwards to tap-router.
    await fireEvent.press(screen.getByTestId('foreground-push-banner-pressable'));

    expect(screen.queryByTestId('foreground-push-banner')).toBeNull();
    expect(handledTaps).toHaveLength(1);
    expect(handledTaps[0]).toMatchObject({
      source: 'foreground_banner',
      launchMode: 'warm_tap',
      eventType: 'task_reminder',
      targetKind: 'task',
      targetId: 'tsk_42',
      url: '/tasks/tsk_42',
    });

    await view.unmount();
  });

  it('auto-dismisses after autoDismissMs using deterministic fake timers without leaking timers', async () => {
    jest.useFakeTimers();
    try {
      const pushBridge = createMemoryOutpostPushBridge();
      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <ForegroundPushBannerHost
              pushBridge={pushBridge}
              autoDismissMs={5_000}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        pushBridge.emitForegroundPushAlert(
          makeAlert({
            eventType: 'mail_followup',
            title: 'Follow-up reminder',
            body: 'Open Outpost to view.',
          }),
        );
      });

      expect(screen.getByTestId('foreground-push-banner')).toBeTruthy();

      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });

      expect(screen.queryByTestId('foreground-push-banner')).toBeNull();
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('routes notification-tap notices through global ToastHost/showToast() with in-place replacement, manual dismiss, and 5s auto-dismiss', async () => {
    jest.useFakeTimers();
    try {
      const onCloseFirst = jest.fn();
      const onCloseSecond = jest.fn();
      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <ForegroundPushBannerHost />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        showNotificationTapToast(
          {
            appId: 'email',
            reason: 'deleted_or_moved',
            message: 'This message is no longer available.',
          },
          { onClose: onCloseFirst },
        );
      });

      // Must NOT render Wave 4's hand-rolled notification-tap-toast overlay.
      expect(screen.queryByTestId('notification-tap-toast-overlay')).toBeNull();
      expect(screen.queryByTestId('notification-tap-toast')).toBeNull();

      // Must surface via global ToastHost with id="notification-tap".
      expect(screen.getByTestId('toast-host')).toBeTruthy();
      expect(screen.getByTestId('toast-message').props.children).toBe(
        'This message is no longer available.',
      );
      expect(getToastSnapshot()).toEqual([
        expect.objectContaining({
          id: NOTIFICATION_TAP_TOAST_ID,
          message: 'This message is no longer available.',
        }),
      ]);

      // A second notification-tap toast replaces the first in place without stacking and resets the 5s timer.
      await act(async () => {
        jest.advanceTimersByTime(3_000);
        showNotificationTapToast(
          {
            appId: 'tasks',
            reason: 'deleted_or_moved',
            message: 'This task is no longer available.',
          },
          { onClose: onCloseSecond },
        );
      });

      expect(getToastSnapshot()).toHaveLength(1);
      expect(screen.getByTestId('toast-message').props.children).toBe(
        'This task is no longer available.',
      );
      expect(onCloseFirst).not.toHaveBeenCalled();

      // Still open at 4s after replacement (old Wave 4 duration), closes at ADR-0038 5s default.
      await act(async () => {
        jest.advanceTimersByTime(4_000);
      });
      expect(onCloseSecond).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(1_000);
      });
      expect(onCloseSecond).toHaveBeenCalledTimes(1);

      // Manual dismiss via ToastHost closes immediately.
      const onManualClose = jest.fn();
      await act(async () => {
        showNotificationTapToast(
          {
            appId: 'calendar',
            reason: 'deleted_or_moved',
            message: 'This event is no longer available.',
          },
          { onClose: onManualClose },
        );
      });
      expect(screen.getByTestId('toast-message').props.children).toBe(
        'This event is no longer available.',
      );
      await fireEvent.press(screen.getByTestId('toast-dismiss'));
      expect(onManualClose).toHaveBeenCalledTimes(1);

      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });
});
