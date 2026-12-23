import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Alert, Dimensions, Pressable, StyleSheet, Text } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { getPaletteTokens, ThemeProvider } from '@/theme';

import {
  SwipeDismissSheet,
  SwipeDismissSheetFlatList,
  SwipeDismissSheetScrollView,
  confirmDiscardChanges,
  useSwipeDismissSheet,
  type SwipeDismissSheetProps,
} from './SwipeDismissSheet';
import {
  SHEET_DISMISS_MAX_DISTANCE,
  SHEET_DISMISS_MIN_DISTANCE,
  SHEET_EXPAND_DISTANCE,
  SHEET_FLICK_VELOCITY,
  SHEET_MIN_HEIGHT,
  SHEET_RUBBER_BAND_MAX,
  computeSheetDismissDistance,
  computeSheetDragFrame,
  computeSheetMaxHeight,
  resolveDetentHeights,
  resolveSheetRelease,
} from './swipe-dismiss-sheet-math';

type Handler = (...args: unknown[]) => void;

interface MockGesture {
  readonly config: Record<string, unknown>;
  readonly handlers: Partial<Record<'onBegin' | 'onStart' | 'onUpdate' | 'onEnd' | 'onFinalize', Handler>>;
}

function getMockGesture(testId: string): MockGesture {
  const mod = GestureHandler as unknown as {
    readonly __getMockGestureByTestId: (id: string) => MockGesture | undefined;
  };
  const found = mod.__getMockGestureByTestId(testId);
  if (!found) {
    throw new Error(`Expected mock gesture with testId "${testId}"`);
  }
  return found;
}

function yEvent(translationY: number, velocityY = 0) {
  return { x: 100, y: 40 + translationY, translationX: 0, translationY, velocityX: 0, velocityY };
}

/** Drives the sheet pan through begin → start → updates → end → finalize. */
async function dragSheet(
  testId: string,
  steps: {
    readonly updates: readonly number[];
    readonly end: number;
    readonly velocityY?: number;
    readonly success?: boolean;
    /** Runs after `onBegin`, before the drag moves (e.g. a scroll view claiming the touch). */
    readonly afterBegin?: () => void;
  },
) {
  const pan = getMockGesture(`${testId}-pan`);
  await act(async () => {
    pan.handlers.onBegin?.(yEvent(0));
    steps.afterBegin?.();
    pan.handlers.onStart?.(yEvent(0));
    for (const dy of steps.updates) {
      pan.handlers.onUpdate?.(yEvent(dy));
    }
    const end = yEvent(steps.end, steps.velocityY ?? 0);
    pan.handlers.onEnd?.(end, steps.success ?? true);
    pan.handlers.onFinalize?.(end, steps.success ?? true);
  });
}

async function renderSheet(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly mode?: 'light' | 'dark';
  } = {},
) {
  const { width = 390, height = 844, mode = 'light' } = options;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  const wrap = (node: React.ReactElement) => (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 47, right: 0, bottom: 34, left: 0 },
      }}
    >
      <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
        {node}
      </ThemeProvider>
    </SafeAreaProvider>
  );
  const view = await render(wrap(ui));
  return {
    ...view,
    rerenderSheet: (next: React.ReactElement) => view.rerender(wrap(next)),
  };
}

function Sheet(props: Partial<SwipeDismissSheetProps>) {
  return (
    <SwipeDismissSheet visible onDismiss={jest.fn()} testID="sheet" {...props}>
      {props.children ?? <Text>Sheet body</Text>}
    </SwipeDismissSheet>
  );
}

describe('swipe-dismiss-sheet-math', () => {
  it('stays open for short drags and dismisses past the distance threshold or on a flick', () => {
    const base = { velocityY: 0, sheetHeight: 400, detentIndex: 0, detentCount: 0, canSwipeUp: false };
    const threshold = computeSheetDismissDistance(400);
    expect(threshold).toBe(100);

    expect(resolveSheetRelease({ ...base, translationY: threshold - 1 }).action).toBe('stay');
    expect(resolveSheetRelease({ ...base, translationY: threshold }).action).toBe('dismiss');
    // A quick flick dismisses even when short.
    expect(
      resolveSheetRelease({ ...base, translationY: 20, velocityY: SHEET_FLICK_VELOCITY }).action,
    ).toBe('dismiss');
    // Dragged far down, then flung back up: stays open.
    expect(resolveSheetRelease({ ...base, translationY: 300, velocityY: -600 }).action).toBe('stay');
  });

  it('clamps the dismiss distance for tiny and huge sheets', () => {
    expect(computeSheetDismissDistance(100)).toBe(SHEET_DISMISS_MIN_DISTANCE);
    expect(computeSheetDismissDistance(2000)).toBe(SHEET_DISMISS_MAX_DISTANCE);
  });

  it('walks hierarchical detents one level per swipe and only dismisses from the first', () => {
    const base = { velocityY: 0, sheetHeight: 700, detentCount: 2, canSwipeUp: false };
    expect(resolveSheetRelease({ ...base, detentIndex: 0, translationY: -SHEET_EXPAND_DISTANCE })).toEqual({
      action: 'expand',
      targetIndex: 1,
    });
    expect(resolveSheetRelease({ ...base, detentIndex: 1, translationY: 400 })).toEqual({
      action: 'collapse',
      targetIndex: 0,
    });
    expect(resolveSheetRelease({ ...base, detentIndex: 0, translationY: 400 }).action).toBe('dismiss');
    // At the top detent, swiping up only does something when onSwipeUp is wired.
    expect(resolveSheetRelease({ ...base, detentIndex: 1, translationY: -200 }).action).toBe('stay');
    expect(
      resolveSheetRelease({ ...base, detentIndex: 1, translationY: -200, canSwipeUp: true }).action,
    ).toBe('swipe-up');
    // An upward drag released while moving back down stays put.
    expect(
      resolveSheetRelease({ ...base, detentIndex: 0, translationY: -200, velocityY: 500 }).action,
    ).toBe('stay');
  });

  it('frames drags: 1:1 down at rest, shrinks then rubber-bands toward a lower detent, grows toward a taller one', () => {
    expect(computeSheetDragFrame({ translationY: 80, baseHeight: null, prevHeight: null, nextHeight: null })).toEqual({
      translateY: 80,
      height: null,
    });

    // From 700 toward 320: shrinks first, then only a bounded stretch past 320.
    const shrinking = computeSheetDragFrame({ translationY: 200, baseHeight: 700, prevHeight: 320, nextHeight: null });
    expect(shrinking).toEqual({ translateY: 0, height: 500 });
    const past = computeSheetDragFrame({ translationY: 900, baseHeight: 700, prevHeight: 320, nextHeight: null });
    expect(past.height).toBe(320);
    expect(past.translateY).toBeGreaterThan(0);
    expect(past.translateY).toBeLessThan(SHEET_RUBBER_BAND_MAX);

    const growing = computeSheetDragFrame({ translationY: -100, baseHeight: 320, prevHeight: null, nextHeight: 700 });
    expect(growing).toEqual({ translateY: 0, height: 420 });

    // Content-sized sheet pulled up only lifts a little.
    const lifted = computeSheetDragFrame({ translationY: -500, baseHeight: null, prevHeight: null, nextHeight: null });
    expect(lifted.translateY).toBeLessThan(0);
    expect(lifted.translateY).toBeGreaterThan(-SHEET_RUBBER_BAND_MAX);
  });

  it('keeps the sheet above the keyboard and resolves detent heights', () => {
    const open = computeSheetMaxHeight({ windowHeight: 844, topInset: 47, keyboardHeight: 0 });
    const withKeyboard = computeSheetMaxHeight({ windowHeight: 844, topInset: 47, keyboardHeight: 336 });
    expect(open).toBe(Math.round(844 * 0.9));
    expect(withKeyboard).toBe(844 - 47 - 336 - 12);
    expect(computeSheetMaxHeight({ windowHeight: 300, topInset: 20, keyboardHeight: 250 })).toBe(SHEET_MIN_HEIGHT);

    expect(resolveDetentHeights([320, 'max'], 600)).toEqual([320, 600]);
    expect(resolveDetentHeights([900], 600)).toEqual([600]);
    expect(resolveDetentHeights(undefined, 600)).toEqual([]);
  });
});

describe('SwipeDismissSheet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders the single phone look with a grab handle and dismisses from the backdrop', async () => {
    const onDismiss = jest.fn();
    await renderSheet(<Sheet onDismiss={onDismiss} />);

    const sheet = screen.getByTestId('sheet-sheet');
    const style = StyleSheet.flatten(sheet.props.style);
    const colors = getPaletteTokens('graphite', 'light').colors;
    expect(style.width).toBe('100%');
    expect(style.borderTopLeftRadius).toBe(16);
    expect(style.borderBottomLeftRadius).toBe(0);
    expect(style.backgroundColor).toBe(colors.bgCanvas);
    expect(screen.getByTestId('sheet-grab-handle')).toBeTruthy();
    expect(screen.getByText('Sheet body')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('sheet-backdrop'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('dismisses on a long swipe down, but springs back on a short one or a cancelled gesture', async () => {
    const onDismiss = jest.fn();
    await renderSheet(<Sheet onDismiss={onDismiss} />);

    await dragSheet('sheet', { updates: [20, 40], end: 40 });
    expect(onDismiss).not.toHaveBeenCalled();

    await dragSheet('sheet', { updates: [80, 200], end: 200, success: false });
    expect(onDismiss).not.toHaveBeenCalled();

    await dragSheet('sheet', { updates: [80, 200], end: 200 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('asks the unsaved-changes guard before any dismissal and stays open when it says no', async () => {
    const onDismiss = jest.fn();
    const confirmDismiss = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await renderSheet(<Sheet onDismiss={onDismiss} confirmDismiss={confirmDismiss} />);

    await dragSheet('sheet', { updates: [200], end: 200 });
    expect(confirmDismiss).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByTestId('sheet-sheet')).toBeTruthy();

    // Android Back goes through the same guard.
    await fireEvent(screen.getByTestId('sheet'), 'requestClose');
    expect(confirmDismiss).toHaveBeenCalledTimes(2);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('confirmDiscardChanges resolves true only when Discard is chosen', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');

    const discarded = confirmDiscardChanges();
    const buttons = alertSpy.mock.calls[0]?.[2] ?? [];
    expect(alertSpy.mock.calls[0]?.[0]).toBe('Discard changes?');
    buttons.find((b) => b.text === 'Discard')?.onPress?.();
    await expect(discarded).resolves.toBe(true);

    const kept = confirmDiscardChanges({ keepLabel: 'Keep' });
    const keepButtons = alertSpy.mock.calls[1]?.[2] ?? [];
    keepButtons.find((b) => b.text === 'Keep')?.onPress?.();
    await expect(kept).resolves.toBe(false);
  });

  it('only follows a downward drag inside scrollable content once it is scrolled to the top', async () => {
    const onDismiss = jest.fn();
    await renderSheet(
      <Sheet onDismiss={onDismiss}>
        <SwipeDismissSheetScrollView testID="sheet-scroll" gestureTestID="sheet-scroll-native">
          <Text>Long content</Text>
        </SwipeDismissSheetScrollView>
      </Sheet>,
    );

    const native = getMockGesture('sheet-scroll-native');
    // The sheet pan recognizes alongside the scroll view.
    expect(getMockGesture('sheet-pan').config.simultaneousWith).toContain(native);

    // Content scrolled down: the drag scrolls content back up and never moves the sheet.
    await fireEvent.scroll(screen.getByTestId('sheet-scroll'), {
      nativeEvent: { contentOffset: { x: 0, y: 240 } },
    });
    await dragSheet('sheet', {
      afterBegin: () => native.handlers.onBegin?.({}),
      updates: [60, 160, 260],
      end: 260,
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // Scrolled to the top: the same drag now pulls the sheet down and dismisses it.
    await fireEvent.scroll(screen.getByTestId('sheet-scroll'), {
      nativeEvent: { contentOffset: { x: 0, y: 0 } },
    });
    await dragSheet('sheet', {
      afterBegin: () => native.handlers.onBegin?.({}),
      updates: [60, 160, 260],
      end: 260,
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('moves between hierarchical detents and fires onSwipeUp past the top', async () => {
    const onDismiss = jest.fn();
    const onDetentIndexChange = jest.fn();
    const onSwipeUp = jest.fn();
    await renderSheet(
      <Sheet
        onDismiss={onDismiss}
        detents={[320, 'max']}
        onDetentIndexChange={onDetentIndexChange}
        onSwipeUp={onSwipeUp}
      />,
    );
    expect(StyleSheet.flatten(screen.getByTestId('sheet-sheet').props.style).height).toBe(320);

    // Quick Create → Full editor.
    await dragSheet('sheet', { updates: [-40, -120], end: -120 });
    expect(onDetentIndexChange).toHaveBeenLastCalledWith(1);

    // Full editor → back to Quick Create, without dismissing.
    await dragSheet('sheet', { updates: [200, 420], end: 420 });
    expect(onDetentIndexChange).toHaveBeenLastCalledWith(0);
    expect(onDismiss).not.toHaveBeenCalled();

    // Up to the top again, then one more swipe up goes past it.
    await dragSheet('sheet', { updates: [-120], end: -120 });
    await dragSheet('sheet', { updates: [-120], end: -120 });
    expect(onSwipeUp).toHaveBeenCalledTimes(1);

    // Down twice: Full → Quick Create → dismissed.
    await dragSheet('sheet', { updates: [420], end: 420 });
    await dragSheet('sheet', { updates: [200], end: 200 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('lets content dismiss through the guard and unmounts after the parent closes', async () => {
    const onDismiss = jest.fn();
    function DoneButton() {
      const sheet = useSwipeDismissSheet();
      return (
        <Pressable testID="done" onPress={() => sheet?.dismiss()}>
          <Text>Done</Text>
        </Pressable>
      );
    }
    const view = await renderSheet(
      <Sheet onDismiss={onDismiss}>
        <DoneButton />
      </Sheet>,
    );

    await fireEvent.press(screen.getByTestId('done'));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    await view.rerenderSheet(
      <Sheet visible={false} onDismiss={onDismiss}>
        <DoneButton />
      </Sheet>,
    );
    expect(screen.queryByTestId('sheet-sheet')).toBeNull();

    await view.rerenderSheet(
      <Sheet visible onDismiss={onDismiss}>
        <DoneButton />
      </Sheet>,
    );
    expect(screen.getByTestId('sheet-sheet')).toBeTruthy();
  });

  it('ignores a grab while it is closing, and can be dismissed again if the close is interrupted', async () => {
    const mocked = Reanimated as unknown as {
      readonly withSpring: jest.Mock;
      readonly cancelAnimation: jest.Mock;
    };
    const original = mocked.withSpring.getMockImplementation();
    const heldCloses: ((finished: boolean) => void)[] = [];
    mocked.withSpring.mockImplementation(
      (toValue: number, config?: { overshootClamping?: boolean }, callback?: (finished: boolean) => void) => {
        if (config?.overshootClamping && callback) {
          // Hold the close spring "in flight".
          heldCloses.push(callback);
          return toValue;
        }
        callback?.(true);
        return toValue;
      },
    );
    try {
      const onDismiss = jest.fn();
      await renderSheet(<Sheet onDismiss={onDismiss} />);

      await fireEvent.press(screen.getByTestId('sheet-backdrop'));
      expect(heldCloses).toHaveLength(1);

      // Grabbing the sheet mid-close must not cancel the close spring.
      mocked.cancelAnimation.mockClear();
      await dragSheet('sheet', { updates: [40, 200], end: 200 });
      expect(mocked.cancelAnimation).not.toHaveBeenCalled();
      expect(onDismiss).not.toHaveBeenCalled();

      // Something else interrupts the close: the sheet can still be dismissed afterwards.
      await act(async () => {
        heldCloses[0]?.(false);
      });
      mocked.withSpring.mockImplementation(original);
      await fireEvent.press(screen.getByTestId('sheet-backdrop'));
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      mocked.withSpring.mockImplementation(original);
    }
  });

  it('never calls onDismiss when the parent closes the sheet while the unsaved-changes prompt is up', async () => {
    const onDismiss = jest.fn();
    let answer: (ok: boolean) => void = () => {};
    const confirmDismiss = jest.fn(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    const view = await renderSheet(<Sheet onDismiss={onDismiss} confirmDismiss={confirmDismiss} />);

    await dragSheet('sheet', { updates: [200], end: 200 });
    expect(confirmDismiss).toHaveBeenCalledTimes(1);

    await view.rerenderSheet(<Sheet visible={false} onDismiss={onDismiss} confirmDismiss={confirmDismiss} />);
    await act(async () => {
      answer(true);
    });
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('follows one continuous drag that scrolls content to the top and then pulls the sheet down', async () => {
    const onDetentIndexChange = jest.fn();
    await renderSheet(
      <Sheet detents={[320, 'max']} initialDetentIndex={1} onDetentIndexChange={onDetentIndexChange}>
        <SwipeDismissSheetScrollView testID="sheet-scroll" gestureTestID="sheet-scroll-native">
          <Text>Long content</Text>
        </SwipeDismissSheetScrollView>
      </Sheet>,
    );
    const native = getMockGesture('sheet-scroll-native');
    const pan = getMockGesture('sheet-pan');
    const scrollTo = (y: number) =>
      screen.getByTestId('sheet-scroll').props.onScroll({ nativeEvent: { contentOffset: { x: 0, y } } });

    await act(async () => {
      scrollTo(240);
      pan.handlers.onBegin?.(yEvent(0));
      native.handlers.onBegin?.({});
      pan.handlers.onStart?.(yEvent(0));
      // The first part of the drag scrolls the content back to the top.
      pan.handlers.onUpdate?.(yEvent(60));
      pan.handlers.onUpdate?.(yEvent(120));
      scrollTo(0);
      // From here the sheet follows, and a stray scroll report no longer freezes it.
      pan.handlers.onUpdate?.(yEvent(200));
      scrollTo(10);
      pan.handlers.onUpdate?.(yEvent(520));
      const end = yEvent(520);
      pan.handlers.onEnd?.(end, true);
      pan.handlers.onFinalize?.(end, true);
    });
    expect(onDetentIndexChange).toHaveBeenLastCalledWith(0);
  });

  it('lets a FlatList inside the sheet hand a top-of-list drag to the sheet', async () => {
    const onDismiss = jest.fn();
    await renderSheet(
      <Sheet onDismiss={onDismiss}>
        <SwipeDismissSheetFlatList
          testID="sheet-list"
          gestureTestID="sheet-list-native"
          data={['a', 'b']}
          keyExtractor={(item) => item}
          renderItem={({ item }) => <Text>{item}</Text>}
        />
      </Sheet>,
    );
    const native = getMockGesture('sheet-list-native');
    expect(getMockGesture('sheet-pan').config.simultaneousWith).toContain(native);

    await dragSheet('sheet', {
      afterBegin: () => native.handlers.onBegin?.({}),
      updates: [80, 220],
      end: 220,
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('springs back to the controlled detent when the parent keeps the old index', async () => {
    const onDetentIndexChange = jest.fn();
    const view = await renderSheet(
      <Sheet detents={[320, 'max']} detentIndex={0} onDetentIndexChange={onDetentIndexChange} />,
    );

    await dragSheet('sheet', { updates: [-40, -120], end: -120 });
    expect(onDetentIndexChange).toHaveBeenLastCalledWith(1);

    await view.rerenderSheet(
      <Sheet detents={[320, 'max']} detentIndex={0} onDetentIndexChange={onDetentIndexChange} />,
    );
    expect(StyleSheet.flatten(screen.getByTestId('sheet-sheet').props.style).height).toBe(320);
  });

  it.each<['light' | 'dark']>([['light'], ['dark']])(
    'renders a centered Flat Architectural card on tablets (%s)',
    async (mode) => {
      await renderSheet(<Sheet />, { width: 1024, height: 768, mode });
      const style = StyleSheet.flatten(screen.getByTestId('sheet-sheet').props.style);
      const colors = getPaletteTokens('graphite', mode).colors;
      expect(style.borderWidth).toBe(1);
      expect(style.borderRadius).toBe(0);
      expect(style.backgroundColor).toBe(colors.bgCanvas);
      expect(style.borderColor).toBe(colors.borderStrong);
      expect(StyleSheet.flatten(screen.getByTestId('sheet').props.style).justifyContent).toBe('center');
    },
  );

  it('uses critically damped velocity-carrying springs for open, detent-snap, settle, and close, clamping reverse lift-off jitter', async () => {
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;
    withSpringMock.mockClear();

    const onDismiss = jest.fn();
    const onDetentIndexChange = jest.fn();
    await renderSheet(
      <Sheet
        onDismiss={onDismiss}
        detents={[320, 'max']}
        onDetentIndexChange={onDetentIndexChange}
      />,
    );

    // Open spring: critically damped, ReduceMotion.System
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    // Expand upward with flick velocity (-900 pt/s): carries +900 pt/s into height growth
    withSpringMock.mockClear();
    await dragSheet('sheet', { updates: [-40, -100], end: -100, velocityY: -900 });
    expect(onDetentIndexChange).toHaveBeenLastCalledWith(1);
    expect(withSpringMock).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        overshootClamping: true,
        velocity: 900,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    // Collapse downward with slight upward lift-off jitter (-50 pt/s): clamped to 0, never pulls taller
    withSpringMock.mockClear();
    await dragSheet('sheet', { updates: [120, 320], end: 320, velocityY: -50 });
    expect(onDetentIndexChange).toHaveBeenLastCalledWith(0);
    expect(withSpringMock).toHaveBeenCalledWith(
      320,
      expect.objectContaining({
        overshootClamping: true,
        velocity: 0,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
    );

    // Dismiss downward past distance threshold with slight upward lift-off jitter (-60 pt/s):
    // close velocity clamped to 0 so sheet never jerks upward before leaving screen
    withSpringMock.mockClear();
    await dragSheet('sheet', { updates: [100, 220], end: 220, velocityY: -60 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(withSpringMock).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        overshootClamping: true,
        velocity: 0,
        reduceMotion: Reanimated.ReduceMotion.System,
      }),
      expect.any(Function),
    );
  });

  it('honors reduceMotion override across open, settle, and close springs', async () => {
    const withSpringMock = Reanimated.withSpring as unknown as jest.Mock;
    withSpringMock.mockClear();

    const onDismiss = jest.fn();
    await renderSheet(<Sheet onDismiss={onDismiss} reduceMotion />);

    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
    );

    // Short drag settles back with ReduceMotion.Always
    withSpringMock.mockClear();
    await dragSheet('sheet', { updates: [20], end: 20, velocityY: 120 });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(withSpringMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        overshootClamping: true,
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
    );

    // Flick dismiss closes with ReduceMotion.Always and carries downward velocity
    withSpringMock.mockClear();
    await dragSheet('sheet', { updates: [40], end: 40, velocityY: 1100 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(withSpringMock).toHaveBeenCalledWith(
      expect.any(Number),
      expect.objectContaining({
        overshootClamping: true,
        velocity: 1100,
        reduceMotion: Reanimated.ReduceMotion.Always,
      }),
      expect.any(Function),
    );
  });

  it('invokes onSwipeHorizontal for left/right drags while preserving vertical dismiss, swipe-up, and backdrop dismiss', async () => {
    const onDismiss = jest.fn();
    const onSwipeUp = jest.fn();
    const onSwipeHorizontal = jest.fn();

    await renderSheet(
      <Sheet onDismiss={onDismiss} onSwipeUp={onSwipeUp} onSwipeHorizontal={onSwipeHorizontal} />,
    );

    const horizontalPan = getMockGesture('sheet-horizontal-pan');
    expect(horizontalPan.config.enabled).toBe(true);
    expect(horizontalPan.config.activeOffsetX).toEqual([-20, 20]);
    expect(horizontalPan.config.failOffsetY).toEqual([-14, 14]);

    // Left swipe -> +1 (next)
    await act(async () => {
      horizontalPan.handlers.onEnd?.(
        { translationX: -80, translationY: 6, velocityX: -300, velocityY: 0 },
        true,
      );
    });
    expect(onSwipeHorizontal).toHaveBeenLastCalledWith(1);
    expect(onDismiss).not.toHaveBeenCalled();

    // Right swipe -> -1 (previous)
    await act(async () => {
      horizontalPan.handlers.onEnd?.(
        { translationX: 72, translationY: -4, velocityX: 280, velocityY: 0 },
        true,
      );
    });
    expect(onSwipeHorizontal).toHaveBeenLastCalledWith(-1);

    // Short or cancelled horizontal swipe -> ignored
    await act(async () => {
      horizontalPan.handlers.onEnd?.(
        { translationX: -20, translationY: 0, velocityX: -50, velocityY: 0 },
        true,
      );
      horizontalPan.handlers.onEnd?.(
        { translationX: -120, translationY: 0, velocityX: -600, velocityY: 0 },
        false,
      );
    });
    expect(onSwipeHorizontal).toHaveBeenCalledTimes(2);

    // Vertical swipe-up still fires onSwipeUp
    await dragSheet('sheet', { updates: [-40, -100], end: -100, velocityY: -200 });
    expect(onSwipeUp).toHaveBeenCalledTimes(1);

    // Vertical swipe-down still dismisses
    await dragSheet('sheet', { updates: [80, 200], end: 200 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
