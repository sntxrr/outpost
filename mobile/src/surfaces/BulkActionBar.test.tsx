import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Copy, FolderInput, Mail, Pin, Reply, Trash2 } from 'lucide-react-native';
import React, { useState } from 'react';
import { Dimensions, StyleSheet, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  BottomChromeInsetProvider,
  useRegisteredBottomChromeInset,
} from '../layout';
import { AppShell } from '../navigation/AppShell';
import { computePhoneBottomBarHeight } from '../navigation/bottom-bar-metrics';
import { ThemeProvider } from '../theme';
import {
  BULK_ACTION_BAR_MIN_HEIGHT,
  BulkActionBar,
  DEFAULT_MAX_PRIMARY_BULK_ACTIONS,
  TOAST_BOTTOM_GAP,
  ToastHost,
  isBulkActionApplicable,
  resetToastStore,
  resolveBulkActions,
  resolveBulkSelectionMode,
  showToast,
  type BulkActionItem,
  type BulkActionSpec,
} from './index';

const PHONE_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

const TABLET_METRICS = {
  frame: { x: 0, y: 0, width: 1024, height: 768 },
  insets: { top: 24, right: 0, bottom: 20, left: 0 },
};

function mockWindow(width: number, height: number) {
  return jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
}

function renderWithProviders(
  ui: React.ReactElement,
  metrics = PHONE_METRICS,
) {
  return render(
    <SafeAreaProvider initialMetrics={metrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

interface TestAction extends BulkActionSpec {
  readonly id: string;
}

describe('resolveBulkActions (declarative single-vs-batch action model)', () => {
  const sampleActions: readonly TestAction[] = [
    { id: 'pin', scope: 'both', placement: 'primary' },
    { id: 'move', scope: 'both', placement: 'primary' },
    { id: 'reply', scope: 'single', placement: 'primary' },
    { id: 'delete', scope: 'both', placement: 'primary' },
    { id: 'rename', scope: 'single', placement: 'overflow' },
    { id: 'duplicate', scope: 'single' },
    { id: 'email-selected', scope: 'batch', placement: 'overflow' },
    { id: 'tag', scope: 'both', placement: 'overflow' },
    { id: 'hidden-single', scope: 'single', placement: 'primary', visible: false },
    { id: 'hidden-batch', scope: 'batch', placement: 'overflow', visible: false },
  ];

  it('returns null mode and empty lists when zero or negative items are selected', () => {
    expect(resolveBulkSelectionMode(0)).toBeNull();
    expect(resolveBulkSelectionMode(-2)).toBeNull();
    expect(resolveBulkSelectionMode(Number.NaN)).toBeNull();

    expect(resolveBulkActions(sampleActions, 0)).toEqual({
      mode: null,
      actions: [],
      primary: [],
      overflow: [],
    });
  });

  it('resolves single selection (count === 1) to single + both actions, capping primary slots and spilling extras to overflow', () => {
    expect(resolveBulkSelectionMode(1)).toBe('single');
    expect(isBulkActionApplicable('single', 'single')).toBe(true);
    expect(isBulkActionApplicable('both', 'single')).toBe(true);
    expect(isBulkActionApplicable('batch', 'single')).toBe(false);

    const resolved = resolveBulkActions(sampleActions, 1);

    expect(resolved.mode).toBe('single');
    expect(resolved.actions.map((a) => a.id)).toEqual([
      'pin',
      'move',
      'reply',
      'delete',
      'rename',
      'duplicate',
      'tag',
    ]);
    // Default cap is 3 primary slots; 4th primary (`delete`) spills to the front of overflow.
    expect(DEFAULT_MAX_PRIMARY_BULK_ACTIONS).toBe(3);
    expect(resolved.primary.map((a) => a.id)).toEqual(['pin', 'move', 'reply']);
    expect(resolved.overflow.map((a) => a.id)).toEqual([
      'delete',
      'rename',
      'duplicate',
      'tag',
    ]);
  });

  it('resolves batch selection (count >= 2) to batch + both actions, omitting single-only actions', () => {
    expect(resolveBulkSelectionMode(2)).toBe('batch');
    expect(resolveBulkSelectionMode(25)).toBe('batch');
    expect(isBulkActionApplicable('single', 'batch')).toBe(false);
    expect(isBulkActionApplicable('both', 'batch')).toBe(true);
    expect(isBulkActionApplicable('batch', 'batch')).toBe(true);

    const resolved = resolveBulkActions(sampleActions, 3);

    expect(resolved.mode).toBe('batch');
    expect(resolved.actions.map((a) => a.id)).toEqual([
      'pin',
      'move',
      'delete',
      'email-selected',
      'tag',
    ]);
    expect(resolved.primary.map((a) => a.id)).toEqual(['pin', 'move', 'delete']);
    expect(resolved.overflow.map((a) => a.id)).toEqual(['email-selected', 'tag']);
  });

  it('respects custom maxPrimaryActions including 0 (all overflow)', () => {
    const allOverflow = resolveBulkActions(sampleActions, 2, {
      maxPrimaryActions: 0,
    });
    expect(allOverflow.primary).toEqual([]);
    expect(allOverflow.overflow.map((a) => a.id)).toEqual([
      'pin',
      'move',
      'delete',
      'email-selected',
      'tag',
    ]);

    const fourPrimary = resolveBulkActions(sampleActions, 1, {
      maxPrimaryActions: 4,
    });
    expect(fourPrimary.primary.map((a) => a.id)).toEqual([
      'pin',
      'move',
      'reply',
      'delete',
    ]);
    expect(fourPrimary.overflow.map((a) => a.id)).toEqual([
      'rename',
      'duplicate',
      'tag',
    ]);
  });
});

describe('BulkActionBar', () => {
  beforeEach(() => {
    resetToastStore();
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.restoreAllMocks();
  });

  function buildSampleBarActions(handlers: {
    onPin?: jest.Mock;
    onMove?: jest.Mock;
    onDelete?: jest.Mock;
    onReply?: jest.Mock;
    onDuplicate?: jest.Mock;
    onEmailSelected?: jest.Mock;
  } = {}): readonly BulkActionItem[] {
    return [
      {
        id: 'pin',
        label: 'Pin',
        scope: 'both',
        placement: 'primary',
        icon: Pin,
        onPress: handlers.onPin ?? jest.fn(),
      },
      {
        id: 'move',
        label: 'Move',
        scope: 'both',
        placement: 'primary',
        icon: FolderInput,
        onPress: handlers.onMove ?? jest.fn(),
      },
      {
        id: 'delete',
        label: 'Delete',
        scope: 'both',
        placement: 'primary',
        icon: Trash2,
        tone: 'danger',
        onPress: handlers.onDelete ?? jest.fn(),
      },
      {
        id: 'reply',
        label: 'Reply',
        scope: 'single',
        placement: 'overflow',
        icon: Reply,
        onPress: handlers.onReply ?? jest.fn(),
      },
      {
        id: 'duplicate',
        label: 'Duplicate',
        scope: 'single',
        placement: 'overflow',
        icon: Copy,
        onPress: handlers.onDuplicate ?? jest.fn(),
      },
      {
        id: 'email-selected',
        label: 'Email selected',
        scope: 'batch',
        placement: 'overflow',
        icon: Mail,
        onPress: handlers.onEmailSelected ?? jest.fn(),
      },
    ];
  }

  it('renders nothing when selectedCount is 0', async () => {
    mockWindow(390, 844);
    await renderWithProviders(
      <BulkActionBar
        selectedCount={0}
        actions={buildSampleBarActions()}
        onClear={jest.fn()}
      />,
    );

    expect(screen.queryByTestId('bulk-action-bar')).toBeNull();
  });

  it('renders clear button, selection count, optional subtitle, and Select all based on totalCount', async () => {
    mockWindow(390, 844);
    const onClear = jest.fn();
    const onSelectAll = jest.fn();

    const view = await renderWithProviders(
      <BulkActionBar
        selectedCount={2}
        totalCount={5}
        itemLabel={{ singular: 'note', plural: 'notes' }}
        subtitle="Move: Needs connection"
        actions={buildSampleBarActions()}
        onClear={onClear}
        onSelectAll={onSelectAll}
      />,
    );

    const bar = screen.getByTestId('bulk-action-bar');
    expect(bar.props.accessibilityRole).toBe('toolbar');
    expect(bar.props.accessibilityLabel).toBe('2 notes selected');
    expect(screen.getByTestId('bulk-action-bar-count').props.children).toBe('2 selected');
    expect(screen.getByText('Move: Needs connection')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('bulk-action-bar-select-all'));
    expect(onSelectAll).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('bulk-action-bar-clear'));
    expect(onClear).toHaveBeenCalledTimes(1);

    // Once all items are selected, Select all hides cleanly.
    await view.rerender(
      <SafeAreaProvider initialMetrics={PHONE_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BulkActionBar
            selectedCount={5}
            totalCount={5}
            itemLabel={{ singular: 'note', plural: 'notes' }}
            actions={buildSampleBarActions()}
            onClear={onClear}
            onSelectAll={onSelectAll}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('bulk-action-bar-select-all')).toBeNull();
  });

  it('filters primary actions by single vs. batch scope and honors disabled and busy states', async () => {
    mockWindow(390, 844);
    const onReply = jest.fn();
    const onMove = jest.fn();
    const onEmailSelected = jest.fn();

    const actions: readonly BulkActionItem[] = [
      {
        id: 'reply',
        label: 'Reply',
        scope: 'single',
        placement: 'primary',
        icon: Reply,
        onPress: onReply,
      },
      {
        id: 'move',
        label: 'Move',
        scope: 'both',
        placement: 'primary',
        icon: FolderInput,
        onPress: onMove,
      },
      {
        id: 'email-selected',
        label: 'Email selected',
        scope: 'batch',
        placement: 'primary',
        icon: Mail,
        onPress: onEmailSelected,
      },
    ];

    const view = await renderWithProviders(
      <BulkActionBar
        selectedCount={1}
        actions={actions}
        onClear={jest.fn()}
      />,
    );

    // Single selection exposes single + both primary actions, not batch-only.
    expect(screen.getByTestId('bulk-action-bar-action-reply')).toBeTruthy();
    expect(screen.getByTestId('bulk-action-bar-action-move')).toBeTruthy();
    expect(screen.queryByTestId('bulk-action-bar-action-email-selected')).toBeNull();
    // No overflow actions remain -> overflow trigger is hidden.
    expect(screen.queryByTestId('bulk-action-bar-overflow-trigger')).toBeNull();

    await fireEvent.press(screen.getByTestId('bulk-action-bar-action-reply'));
    expect(onReply).toHaveBeenCalledTimes(1);

    // Switching to 2 selected hides single-only `reply` and surfaces batch-only `email-selected`.
    await view.rerender(
      <SafeAreaProvider initialMetrics={PHONE_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BulkActionBar
            selectedCount={2}
            actions={actions}
            onClear={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('bulk-action-bar-action-reply')).toBeNull();
    expect(screen.getByTestId('bulk-action-bar-action-move')).toBeTruthy();
    expect(screen.getByTestId('bulk-action-bar-action-email-selected')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('bulk-action-bar-action-email-selected'));
    expect(onEmailSelected).toHaveBeenCalledTimes(1);

    // When busy, action presses are blocked.
    await view.rerender(
      <SafeAreaProvider initialMetrics={PHONE_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BulkActionBar
            selectedCount={2}
            busy
            actions={actions}
            onClear={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('bulk-action-bar-action-move'));
    expect(onMove).not.toHaveBeenCalled();
  });

  it('opens the SwipeDismissSheet overflow menu with scope-filtered actions, runs selection, and closes cleanly', async () => {
    mockWindow(390, 844);
    const onReply = jest.fn();
    const onDuplicate = jest.fn();
    const onEmailSelected = jest.fn();
    const onDisabledOverflow = jest.fn();

    const actions: readonly BulkActionItem[] = [
      ...buildSampleBarActions({ onReply, onDuplicate, onEmailSelected }),
      {
        id: 'offline-only',
        label: 'Share link',
        detail: 'Needs connection',
        scope: 'single',
        placement: 'overflow',
        disabled: true,
        onPress: onDisabledOverflow,
      },
    ];

    const view = await renderWithProviders(
      <BulkActionBar
        selectedCount={1}
        overflowTitle="Note actions"
        actions={actions}
        onClear={jest.fn()}
      />,
    );

    // Overflow sheet starts closed.
    expect(screen.queryByTestId('bulk-action-bar-overflow-menu')).toBeNull();

    // Tap `⋯` to open the SwipeDismissSheet overflow menu in single mode.
    await fireEvent.press(screen.getByTestId('bulk-action-bar-overflow-trigger'));

    expect(screen.getByTestId('bulk-action-bar-overflow-menu')).toBeTruthy();
    expect(screen.getByText('Note actions')).toBeTruthy();
    expect(screen.getByTestId('bulk-action-bar-overflow-reply')).toBeTruthy();
    expect(screen.getByTestId('bulk-action-bar-overflow-duplicate')).toBeTruthy();
    expect(screen.getByText('Needs connection')).toBeTruthy();
    // Batch-only overflow action must not appear in single selection.
    expect(screen.queryByTestId('bulk-action-bar-overflow-email-selected')).toBeNull();

    // Disabled overflow row does not fire or close the menu.
    await fireEvent.press(screen.getByTestId('bulk-action-bar-overflow-offline-only'));
    expect(onDisabledOverflow).not.toHaveBeenCalled();
    expect(screen.getByTestId('bulk-action-bar-overflow-menu')).toBeTruthy();

    // Tapping an enabled overflow action triggers its handler and dismisses the sheet.
    await fireEvent.press(screen.getByTestId('bulk-action-bar-overflow-duplicate'));
    expect(onDuplicate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('bulk-action-bar-overflow-menu')).toBeNull();

    // Switching to batch selection (2 items) narrows overflow to batch-applicable actions.
    await view.rerender(
      <SafeAreaProvider initialMetrics={PHONE_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BulkActionBar
            selectedCount={2}
            overflowTitle="Note actions"
            actions={actions}
            onClear={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('bulk-action-bar-overflow-trigger'));
    expect(screen.queryByTestId('bulk-action-bar-overflow-reply')).toBeNull();
    expect(screen.queryByTestId('bulk-action-bar-overflow-duplicate')).toBeNull();
    expect(screen.getByTestId('bulk-action-bar-overflow-email-selected')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('bulk-action-bar-overflow-email-selected'));
    expect(onEmailSelected).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('bulk-action-bar-overflow-menu')).toBeNull();
  });

  it('delegates overflow button press when onOverflowPress override is provided', async () => {
    mockWindow(390, 844);
    const onOverflowPress = jest.fn();

    await renderWithProviders(
      <BulkActionBar
        selectedCount={2}
        actions={buildSampleBarActions()}
        onClear={jest.fn()}
        onOverflowPress={onOverflowPress}
      />,
    );

    await fireEvent.press(screen.getByTestId('bulk-action-bar-overflow-trigger'));
    expect(onOverflowPress).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('bulk-action-bar-overflow-menu')).toBeNull();
  });

  it('does not double-apply insets.bottom inside AppShell on phones and registers height so ToastHost clears both bars', async () => {
    mockWindow(390, 844);
    const expectedTabBarHeight = computePhoneBottomBarHeight(PHONE_METRICS.insets.bottom);

    function RegisteredProbe() {
      const registered = useRegisteredBottomChromeInset();
      return (
        <Text testID="registered-chrome-probe">
          {`${registered.tabBarHeight}|${registered.bulkActionBarHeight}|${registered.consumesBottomSafeArea}`}
        </Text>
      );
    }

    let setSelectedCount!: (count: number) => void;
    function Harness() {
      const [count, setCount] = useState(2);
      setSelectedCount = setCount;
      return (
        <BottomChromeInsetProvider>
          <AppShell activeRoute="notes" onNavigate={jest.fn()}>
            <BulkActionBar
              selectedCount={count}
              totalCount={10}
              actions={buildSampleBarActions()}
              onClear={() => setCount(0)}
              onSelectAll={() => setCount(10)}
            />
          </AppShell>
          <RegisteredProbe />
          <ToastHost />
        </BottomChromeInsetProvider>
      );
    }

    await renderWithProviders(<Harness />, PHONE_METRICS);

    // Inside AppShell above BottomTabBar (consumesBottomSafeArea === true):
    // BulkActionBar must NOT apply insets.bottom (34); it uses standard 8pt bottom padding.
    const bar = screen.getByTestId('bulk-action-bar');
    const barStyle = StyleSheet.flatten(bar.props.style);
    expect(barStyle.paddingBottom).toBe(8);
    expect(barStyle.margin).toBe(0);
    expect(barStyle.borderRadius).toBe(0);

    // Immediately registers fallback height under `'bulk-action-bar'` slot before onLayout.
    expect(screen.getByTestId('registered-chrome-probe').props.children).toBe(
      `${expectedTabBarHeight}|${BULK_ACTION_BAR_MIN_HEIGHT}|true`,
    );

    await act(async () => {
      showToast({ message: 'Moved 2 notes to Trash', duration: 0 });
    });
    expect(StyleSheet.flatten(screen.getByTestId('toast-host').props.style).bottom).toBe(
      expectedTabBarHeight + BULK_ACTION_BAR_MIN_HEIGHT + TOAST_BOTTOM_GAP,
    );

    // Live onLayout measurement updates the `'bulk-action-bar'` registration and ToastHost clearance.
    await act(async () => {
      fireEvent(bar, 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 64 } },
      });
    });
    expect(screen.getByTestId('registered-chrome-probe').props.children).toBe(
      `${expectedTabBarHeight}|64|true`,
    );
    expect(StyleSheet.flatten(screen.getByTestId('toast-host').props.style).bottom).toBe(
      expectedTabBarHeight + 64 + TOAST_BOTTOM_GAP,
    );

    // Clearing selection unregisters `'bulk-action-bar'` so ToastHost drops right back above BottomTabBar.
    await act(async () => {
      setSelectedCount(0);
    });
    expect(screen.queryByTestId('bulk-action-bar')).toBeNull();
    expect(screen.getByTestId('registered-chrome-probe').props.children).toBe(
      `${expectedTabBarHeight}|0|true`,
    );
    expect(StyleSheet.flatten(screen.getByTestId('toast-host').props.style).bottom).toBe(
      expectedTabBarHeight + TOAST_BOTTOM_GAP,
    );
  });

  it('applies insets.bottom outside AppShell on phones and marks consumesBottomSafeArea so ToastHost does not double-pad', async () => {
    mockWindow(390, 844);

    await renderWithProviders(
      <BottomChromeInsetProvider>
        <BulkActionBar
          selectedCount={1}
          actions={buildSampleBarActions()}
          onClear={jest.fn()}
        />
        <ToastHost />
      </BottomChromeInsetProvider>,
      PHONE_METRICS,
    );

    const bar = screen.getByTestId('bulk-action-bar');
    const barStyle = StyleSheet.flatten(bar.props.style);
    // Outside AppShell, no ancestor consumes insets.bottom (34), so BulkActionBar applies it directly.
    expect(barStyle.paddingBottom).toBe(PHONE_METRICS.insets.bottom);

    await act(async () => {
      fireEvent(bar, 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 82 } },
      });
      showToast({ message: 'Saved', duration: 0 });
    });

    // ToastHost clears BulkActionBar (82, which already includes 34pt safe area) + 12pt gap = 94 (never 128).
    expect(StyleSheet.flatten(screen.getByTestId('toast-host').props.style).bottom).toBe(
      82 + TOAST_BOTTOM_GAP,
    );
  });

  it('renders consistently in Flat Architectural framing on tablets without floating card margins or shadows', async () => {
    mockWindow(1024, 768);

    // Tablet inside AppShell (NavigationRail on left, no bottom tab bar -> respects iPad home indicator).
    const view = await renderWithProviders(
      <BottomChromeInsetProvider>
        <AppShell activeRoute="notes" onNavigate={jest.fn()}>
          <BulkActionBar
            selectedCount={2}
            totalCount={10}
            actions={buildSampleBarActions()}
            onClear={jest.fn()}
            onSelectAll={jest.fn()}
          />
        </AppShell>
        <ToastHost />
      </BottomChromeInsetProvider>,
      TABLET_METRICS,
    );

    const bar = screen.getByTestId('bulk-action-bar');
    const barStyle = StyleSheet.flatten(bar.props.style);
    // Flat Architectural: full-bleed 0pt margin, 0pt radius, hairline/strong top edge, no drop shadow.
    expect(barStyle.margin).toBe(0);
    expect(barStyle.borderRadius).toBe(0);
    expect(barStyle.borderTopWidth).toBe(1);
    expect(barStyle.paddingHorizontal).toBe(16);
    expect(barStyle.paddingBottom).toBe(TABLET_METRICS.insets.bottom);
    expect(barStyle.shadowOpacity).toBeUndefined();
    expect(barStyle.elevation).toBeUndefined();

    // Primary action button uses Flat Architectural sharp xs radius (4pt).
    const pinButtonStyle = StyleSheet.flatten(
      screen.getByTestId('bulk-action-bar-action-pin').props.style,
    );
    expect(pinButtonStyle.borderRadius).toBe(4);

    // ToastHost clears tablet BulkActionBar without double-counting iPad's 20pt bottom inset.
    await act(async () => {
      fireEvent(bar, 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 968, height: 68 } },
      });
      showToast({ message: 'Pinned 2 notes', duration: 0 });
    });
    expect(StyleSheet.flatten(screen.getByTestId('toast-host').props.style).bottom).toBe(
      68 + TOAST_BOTTOM_GAP,
    );

    // When a tablet ancestor already consumes bottom safe area, BulkActionBar does not double-pad.
    await view.rerender(
      <SafeAreaProvider initialMetrics={TABLET_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BottomChromeInsetProvider height={20} consumesBottomSafeArea>
            <BulkActionBar
              selectedCount={2}
              actions={buildSampleBarActions()}
              onClear={jest.fn()}
            />
          </BottomChromeInsetProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(
      StyleSheet.flatten(screen.getByTestId('bulk-action-bar').props.style).paddingBottom,
    ).toBe(8);
  });
});

