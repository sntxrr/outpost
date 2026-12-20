import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider, type ResolvedColorMode, type SurfaceStyle } from '../theme';
import {
  emitOverlayOpenInApp,
  openInAppLink,
  registerOverlayDetailRenderer,
  resetLinkRouter,
  subscribeOverlayOpenInApp,
  updateOverlayDetailStatus,
  useOpenInAppTarget,
  type WorkspaceLinkTarget,
} from './link-router';
import { OverlayDetailHost, UnbuiltAppLinkChip } from './OverlayDetailHost';

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 44, right: 0, bottom: 24, left: 0 },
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
    { status: 'offline' as const, movedToLabel: undefined, expectedCopy: /Unavailable offline/i },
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

  it('renders unbuilt Wave 2/3 App links (Tasks, Calendar, Notes, Drive) as plain read-only chips', async () => {
    const initialMetrics = mockViewport(390, 844);

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <View>
            <UnbuiltAppLinkChip appId="tasks" label="T-14 Review budget" />
            <UnbuiltAppLinkChip appId="calendar" label="Design sync" />
            <UnbuiltAppLinkChip appId="notes" label="Release notes" />
            <UnbuiltAppLinkChip appId="drive" label="Spec.pdf" />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    for (const [appId, label] of [
      ['tasks', 'T-14 Review budget'],
      ['calendar', 'Design sync'],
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
  });

  it('buffers "Open in <App>" promotions until the lazy destination tab mounts (Spec #11) and keeps sideways phones in phone layout (Standards #4)', async () => {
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

    // Sideways phone: width=844 >= 768, height=390 < 600 -> shortSide=390 => isPhone=true!
    const metrics = mockViewport(844, 390);
    await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
          <LazyContactsTab />
          <OverlayDetailHost />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(received).toHaveLength(1);
    expect(received[0]?.id).toBe('cnt_lazy_42');

    // Open an overlay link on the sideways phone -> must stay full-screen phone sheet (not tablet modal).
    await act(async () => {
      openInAppLink('/contacts/cnt_lazy_42', { label: 'Ada' });
    });
    expect(screen.getByTestId('overlay-detail-phone-screen')).toBeTruthy();
    expect(screen.queryByTestId('overlay-detail-tablet-modal')).toBeNull();
  });
});
