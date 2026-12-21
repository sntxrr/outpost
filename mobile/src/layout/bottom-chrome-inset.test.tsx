import { act, render, screen } from '@testing-library/react-native';
import React, { useState } from 'react';
import { Text, View } from 'react-native';

import {
  BottomChromeInsetProvider,
  resolveBottomChromeClearance,
  useBottomChromeInset,
  useRegisterBottomChromeInset,
  useRegisteredBottomChromeInset,
  type BottomChromeInsetStore,
} from './bottom-chrome-inset';

describe('BottomChromeInsetProvider registry and clearance', () => {
  it('stacks distinct bottom chrome slots (tab-bar + bulk-action-bar) and removes them cleanly on unmount', async () => {
    function MockBottomTabBar({ height }: { readonly height: number }) {
      useRegisterBottomChromeInset('tab-bar', height, { consumesBottomSafeArea: true });
      return <View testID="mock-tab-bar" />;
    }

    function MockBulkActionBar({ height }: { readonly height: number }) {
      useRegisterBottomChromeInset('bulk-action-bar', height);
      return <View testID="mock-bulk-bar" />;
    }

    function Probe() {
      const registered = useRegisteredBottomChromeInset();
      const clearance = resolveBottomChromeClearance({
        ancestorInset: useBottomChromeInset(),
        registeredInset: registered,
        safeAreaBottom: 34,
        gap: 12,
      });
      return (
        <Text testID="clearance-probe">
          {`${registered.tabBarHeight}|${registered.bulkActionBarHeight}|${registered.totalHeight}|${registered.consumesBottomSafeArea}|${clearance}`}
        </Text>
      );
    }

    let setBulkVisible!: (v: boolean) => void;
    function Harness() {
      const [bulkVisible, setBulk] = useState(false);
      setBulkVisible = setBulk;
      return (
        <BottomChromeInsetProvider>
          <MockBottomTabBar height={88} />
          {bulkVisible ? <MockBulkActionBar height={56} /> : null}
          <Probe />
        </BottomChromeInsetProvider>
      );
    }

    await render(<Harness />);
    // Tab bar consumes safe area (34) so clearance is 88 + 12 = 100 (no double safe area).
    expect(screen.getByTestId('clearance-probe').props.children).toBe('88|0|88|true|100');

    await act(async () => {
      setBulkVisible(true);
    });
    // BulkActionBar stacks above BottomTabBar: 88 + 56 + 12 = 156.
    expect(screen.getByTestId('clearance-probe').props.children).toBe('88|56|144|true|156');

    await act(async () => {
      setBulkVisible(false);
    });
    expect(screen.getByTestId('clearance-probe').props.children).toBe('88|0|88|true|100');
  });

  it('auto-syncs nested shell BottomChromeInsetProvider stores up to root consumers without double-counting', async () => {
    let tabHeight: number | null = null;
    const tabListeners = new Set<() => void>();
    const measuredHeightStore: BottomChromeInsetStore = {
      getHeight: () => tabHeight,
      subscribe: (l) => {
        tabListeners.add(l);
        return () => tabListeners.delete(l);
      },
    };

    let minHeight: number | null = 0;
    const minListeners = new Set<() => void>();
    const extraHeightStore: BottomChromeInsetStore = {
      getHeight: () => minHeight,
      subscribe: (l) => {
        minListeners.add(l);
        return () => minListeners.delete(l);
      },
    };

    function RootToastProbe() {
      const registered = useRegisteredBottomChromeInset();
      const clearance = resolveBottomChromeClearance({
        ancestorInset: useBottomChromeInset(),
        registeredInset: registered,
        safeAreaBottom: 34,
        gap: 12,
      });
      return (
        <Text testID="root-probe">
          {`${registered.tabBarHeight}|${registered.minimizeBarHeight}|${clearance}`}
        </Text>
      );
    }

    await render(
      <BottomChromeInsetProvider>
        <BottomChromeInsetProvider
          height={84}
          consumesBottomSafeArea
          measuredHeightStore={measuredHeightStore}
          extraHeightStore={extraHeightStore}
        >
          <View />
        </BottomChromeInsetProvider>
        <RootToastProbe />
      </BottomChromeInsetProvider>,
    );

    // Base height 84 reported before layout measurement arrives.
    expect(screen.getByTestId('root-probe').props.children).toBe('84|0|96');

    await act(async () => {
      tabHeight = 92;
      for (const l of tabListeners) l();
    });
    expect(screen.getByTestId('root-probe').props.children).toBe('92|0|104');

    await act(async () => {
      minHeight = 44;
      for (const l of minListeners) l();
    });
    expect(screen.getByTestId('root-probe').props.children).toBe('92|44|148');
  });

  it('adds safeAreaBottom on tablets when no bottom chrome consumes safe area, and takes max within the same slot', async () => {
    function DuplicateTabBar({ height }: { readonly height: number }) {
      useRegisterBottomChromeInset('tab-bar', height, { consumesBottomSafeArea: true });
      return null;
    }

    function TabletProbe() {
      const clearance = resolveBottomChromeClearance({
        ancestorInset: useBottomChromeInset(),
        registeredInset: useRegisteredBottomChromeInset(),
        safeAreaBottom: 20,
        gap: 16,
      });
      return <Text testID="tablet-probe">{String(clearance)}</Text>;
    }

    const view = await render(
      <BottomChromeInsetProvider>
        <TabletProbe />
      </BottomChromeInsetProvider>,
    );
    expect(screen.getByTestId('tablet-probe').props.children).toBe('36');

    // Two overlapping tab-bar registrations take Math.max(80, 90) = 90, never 170.
    await view.rerender(
      <BottomChromeInsetProvider>
        <DuplicateTabBar height={80} />
        <DuplicateTabBar height={90} />
        <TabletProbe />
      </BottomChromeInsetProvider>,
    );
    expect(screen.getByTestId('tablet-probe').props.children).toBe('106');
  });

  it('suppresses hidden shell chrome while a full-screen isOverlayLayer covers it, and restores shell clearance on close', async () => {
    function ShellTabBar() {
      useRegisterBottomChromeInset('tab-bar', 88, { consumesBottomSafeArea: true });
      return null;
    }

    function OverlayBottomBar() {
      useRegisterBottomChromeInset('bulk-action-bar', 52);
      return null;
    }

    function Probe() {
      const clearance = resolveBottomChromeClearance({
        ancestorInset: useBottomChromeInset(),
        registeredInset: useRegisteredBottomChromeInset(),
        safeAreaBottom: 34,
        gap: 12,
      });
      return <Text testID="overlay-probe">{String(clearance)}</Text>;
    }

    let setOverlayOpen!: (open: boolean) => void;
    function Harness() {
      const [overlayOpen, setOpen] = useState(false);
      setOverlayOpen = setOpen;
      return (
        <BottomChromeInsetProvider>
          <ShellTabBar />
          {overlayOpen ? (
            <BottomChromeInsetProvider height={34} consumesBottomSafeArea isOverlayLayer>
              <OverlayBottomBar />
            </BottomChromeInsetProvider>
          ) : null}
          <Probe />
        </BottomChromeInsetProvider>
      );
    }

    await render(<Harness />);
    // Shell tab bar (88, consumes safe area) + 12 = 100.
    expect(screen.getByTestId('overlay-probe').props.children).toBe('100');

    await act(async () => {
      setOverlayOpen(true);
    });
    // Full-screen overlay covers hidden 88pt tab bar; only overlay bar (52) + safeArea (34) + gap (12) = 98!
    expect(screen.getByTestId('overlay-probe').props.children).toBe('98');

    await act(async () => {
      setOverlayOpen(false);
    });
    // Shell tab bar resumes cleanly once overlay closes.
    expect(screen.getByTestId('overlay-probe').props.children).toBe('100');
  });
});
