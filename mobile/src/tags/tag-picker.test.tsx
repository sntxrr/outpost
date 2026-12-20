import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Keyboard, StyleSheet } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  resetUnifiedSearchBus,
  subscribeUnifiedSearchRequests,
  type UnifiedSearchLaunchRequest,
} from '@/screens/search';
import {
  getPaletteTokens,
  ThemeProvider,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import {
  computePopoverPosition,
  TagPicker,
  TagPillList,
  type SharedTag,
} from './index';

function makeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
    clone() {
      return this;
    },
  } as unknown as Response;
}

function makeSharedTag(path: string, count = 1): SharedTag {
  return {
    path,
    count,
    note_count: 0,
    task_count: count,
    drive_count: 0,
  };
}

function mockViewport(
  width: number,
  height: number,
  insets: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number } = {
    top: 20,
    right: 0,
    bottom: 20,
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

function renderWithTheme(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly insets?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
    readonly mode?: ResolvedColorMode;
    readonly surface?: SurfaceStyle;
    readonly withQueryClient?: boolean;
  } = {},
) {
  const {
    width = 390,
    height = 844,
    insets,
    mode = 'light',
    surface = 'flat',
    withQueryClient = true,
  } = options;
  const initialMetrics = mockViewport(width, height, insets);
  const content = (
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode={mode} initialSurface={surface}>
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>
  );
  if (!withQueryClient) {
    return render(content);
  }
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>,
  );
}

describe('TagPillList', () => {
  afterEach(() => {
    resetUnifiedSearchBus();
    jest.restoreAllMocks();
  });

  it('normalizes and deduplicates tags, shows +N overflow, and routes pill taps to Unified Search (All, #tag)', async () => {
    const requests: UnifiedSearchLaunchRequest[] = [];
    const unsubscribe = subscribeUnifiedSearchRequests((req) => {
      requests.push(req);
    });

    await renderWithTheme(
      <TagPillList
        tags={['#Work/Q2', 'work/q2', '  Urgent ', '#123', 'home', 'finance']}
        maxVisible={3}
        testID="task-tags"
      />,
    );

    expect(screen.getByTestId('task-tags-pill-work/q2')).toHaveTextContent('#work/q2');
    expect(screen.getByTestId('task-tags-pill-urgent')).toHaveTextContent('#urgent');
    expect(screen.getByTestId('task-tags-pill-home')).toHaveTextContent('#home');
    expect(screen.queryByTestId('task-tags-pill-finance')).toBeNull();
    expect(screen.queryByText('#123')).toBeNull();
    expect(screen.getByTestId('task-tags-overflow')).toHaveTextContent('+1');

    await fireEvent.press(screen.getByTestId('task-tags-pill-work/q2'));
    await fireEvent.press(screen.getByTestId('task-tags-pill-urgent'));

    expect(requests).toEqual([
      { scope: 'all', query: '#work/q2' },
      { scope: 'all', query: '#urgent' },
    ]);

    unsubscribe();
  });

  it('supports custom onTagPress and onRemoveTag callbacks without triggering Unified Search', async () => {
    const requests: UnifiedSearchLaunchRequest[] = [];
    const unsubscribe = subscribeUnifiedSearchRequests((req) => {
      requests.push(req);
    });
    const onTagPress = jest.fn();
    const onRemoveTag = jest.fn();

    await renderWithTheme(
      <TagPillList
        tags={['project/outpost', 'design']}
        onTagPress={onTagPress}
        onRemoveTag={onRemoveTag}
        testID="editable-tags"
      />,
    );

    await fireEvent.press(screen.getByTestId('editable-tags-pill-project/outpost'));
    expect(onTagPress).toHaveBeenCalledWith('project/outpost');
    expect(requests).toEqual([]);

    await fireEvent.press(screen.getByTestId('editable-tags-pill-design-remove'));
    expect(onRemoveTag).toHaveBeenCalledWith('design');
    expect(onTagPress).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('returns null when tags are empty or all invalid', async () => {
    await renderWithTheme(<TagPillList tags={['', '   ', '#999']} testID="empty-tags" />);
    expect(screen.queryByTestId('empty-tags')).toBeNull();
  });
});

describe('TagPicker — GET /api/v1/tags suggestions & live search', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fetches recent tags from GET /api/v1/tags on open and queries by prefix on live search', async () => {
    const getMock = jest.fn().mockImplementation(async (_path: string, init?: { params?: { query?: { prefix?: string; limit?: number } } }) => {
      const prefix = init?.params?.query?.prefix ?? '';
      if (prefix === 'work') {
        return {
          data: {
            items: [
              makeSharedTag('work', 5),
              makeSharedTag('work/q2', 3),
            ],
          },
          response: makeResponse(200, {}),
        };
      }
      return {
        data: {
          items: [
            makeSharedTag('urgent', 4),
            makeSharedTag('home', 2),
          ],
        },
        response: makeResponse(200, {}),
      };
    });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={[]}
        onChange={jest.fn()}
        onClose={jest.fn()}
        apiClient={apiClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-option-urgent')).toBeTruthy();
      expect(screen.getByTestId('tag-picker-option-home')).toBeTruthy();
    });

    expect(getMock).toHaveBeenCalledWith(
      '/api/v1/tags',
      expect.objectContaining({
        params: { query: { limit: 8 } },
      }),
    );

    await fireEvent.changeText(screen.getByTestId('tag-picker-search'), '#work');

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-option-work')).toBeTruthy();
      expect(screen.getByTestId('tag-picker-option-work/q2')).toBeTruthy();
    });

    expect(getMock).toHaveBeenCalledWith(
      '/api/v1/tags',
      expect.objectContaining({
        params: { query: { prefix: 'work', limit: 8 } },
      }),
    );
  });

  it('shows retry UI on GET /api/v1/tags error and recovers on retry', async () => {
    let attempt = 0;
    const getMock = jest.fn().mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          error: { title: 'Unavailable', detail: 'Temporary failure', status: 503 },
          response: makeResponse(503, {}),
        };
      }
      return {
        data: { items: [makeSharedTag('recovered', 7)] },
        response: makeResponse(200, {}),
      };
    });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={[]}
        onChange={jest.fn()}
        onClose={jest.fn()}
        apiClient={apiClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-error')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('tag-picker-retry'));

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-option-recovered')).toBeTruthy();
    });
  });

  it('skips network requests when offline and still renders offline hint and selected tags', async () => {
    const getMock = jest.fn();
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithTheme(
      <TagPicker
        visible
        isOffline
        selectedTags={['offline-tag']}
        onChange={jest.fn()}
        onClose={jest.fn()}
        apiClient={apiClient}
      />,
    );

    expect(getMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('tag-picker-offline-note')).toBeTruthy();
    expect(screen.getByTestId('tag-picker-option-offline-tag')).toBeTruthy();
  });

  it('fetches GET /api/v1/tags even when rendered standalone without QueryClientProvider', async () => {
    const getMock = jest.fn().mockResolvedValue({
      data: { items: [makeSharedTag('standalone', 2)] },
      response: makeResponse(200, {}),
    });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={[]}
        onChange={jest.fn()}
        onClose={jest.fn()}
        apiClient={apiClient}
      />,
      { withQueryClient: false },
    );

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-option-standalone')).toBeTruthy();
    });
  });

  it('keeps previous suggestions visible while next prefix query is in flight (no blank-list flash)', async () => {
    let resolveWorkQuery: ((value: unknown) => void) | null = null;
    const getMock = jest.fn().mockImplementation(
      (_path: string, init?: { params?: { query?: { prefix?: string } } }) => {
        const prefix = init?.params?.query?.prefix ?? '';
        if (prefix === 'work') {
          return new Promise((resolve) => {
            resolveWorkQuery = resolve;
          });
        }
        return Promise.resolve({
          data: {
            items: [makeSharedTag('urgent', 4), makeSharedTag('home', 2)],
          },
          response: makeResponse(200, {}),
        });
      },
    );
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={[]}
        onChange={jest.fn()}
        onClose={jest.fn()}
        apiClient={apiClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-option-urgent')).toBeTruthy();
      expect(screen.getByTestId('tag-picker-option-home')).toBeTruthy();
    });

    // Type next prefix while network response stays pending
    await fireEvent.changeText(screen.getByTestId('tag-picker-search'), 'work');

    // Previous suggestions remain visible (no loading flash / blank list)
    expect(screen.getByTestId('tag-picker-option-urgent')).toBeTruthy();
    expect(screen.getByTestId('tag-picker-option-home')).toBeTruthy();
    expect(screen.queryByTestId('tag-picker-loading')).toBeNull();
    expect(screen.queryByTestId('tag-picker-empty')).toBeNull();

    // Once the prefix response arrives, the list updates cleanly
    await act(async () => {
      resolveWorkQuery?.({
        data: { items: [makeSharedTag('work/q2', 3)] },
        response: makeResponse(200, {}),
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('tag-picker-option-work/q2')).toBeTruthy();
      expect(screen.queryByTestId('tag-picker-option-urgent')).toBeNull();
    });
  });
});

describe('TagPicker — toggling ticked tags, canonical normalization & Create #x', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows ticks on selected tags, toggles tags on and off, and keeps selected tags outside top-8 suggestions toggleable', async () => {
    function StatefulHarness() {
      const [selected, setSelected] = React.useState<string[]>(['#Pinned/Local', 'work']);
      return (
        <TagPicker
          visible
          selectedTags={selected}
          onChange={setSelected}
          onClose={jest.fn()}
          suggestions={[
            makeSharedTag('work', 5),
            makeSharedTag('urgent', 3),
          ]}
        />
      );
    }

    await renderWithTheme(<StatefulHarness />);

    // Already-selected tags are canonically normalized and ticked (even 'pinned/local' absent from suggestions)
    const pinnedRow = screen.getByTestId('tag-picker-option-pinned/local');
    const workRow = screen.getByTestId('tag-picker-option-work');
    const urgentRow = screen.getByTestId('tag-picker-option-urgent');

    expect(pinnedRow.props.accessibilityState).toEqual({ checked: true });
    expect(workRow.props.accessibilityState).toEqual({ checked: true });
    expect(urgentRow.props.accessibilityState).toEqual({ checked: false });
    expect(screen.getByTestId('tag-picker-check-pinned/local')).toBeTruthy();
    expect(screen.getByTestId('tag-picker-check-work')).toBeTruthy();
    expect(screen.queryByTestId('tag-picker-check-urgent')).toBeNull();
    expect(screen.getByTestId('tag-picker-count-work')).toHaveTextContent('5');

    // Tap unselected suggestion -> becomes ticked
    await fireEvent.press(urgentRow);
    expect(screen.getByTestId('tag-picker-option-urgent').props.accessibilityState).toEqual({
      checked: true,
    });
    expect(screen.getByTestId('tag-picker-check-urgent')).toBeTruthy();

    // Tap ticked tag -> becomes unticked
    await fireEvent.press(screen.getByTestId('tag-picker-option-work'));
    expect(screen.getByTestId('tag-picker-option-work').props.accessibilityState).toEqual({
      checked: false,
    });
    expect(screen.queryByTestId('tag-picker-check-work')).toBeNull();
  });

  it('normalizes input canonically via @outpost/tasks-quick-add, creates via "Create #x", avoids duplicate Create, and validates invalid tags', async () => {
    const onChange = jest.fn();
    const onToggleTag = jest.fn();

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={['existing']}
        onChange={onChange}
        onToggleTag={onToggleTag}
        onClose={jest.fn()}
        suggestions={[makeSharedTag('work', 4)]}
      />,
    );

    const input = screen.getByTestId('tag-picker-search');
    expect(input.props.submitBehavior).toBe('submit');

    // Leading # + mixed case + nested path + decomposed Unicode NFC normalization
    await fireEvent.changeText(input, '  #Project/Cafe\u0301  ');
    const createBtn = screen.getByTestId('tag-picker-create-project/café');
    expect(createBtn).toHaveTextContent('Create #project/café');
    expect(screen.queryByTestId('tag-picker-invalid-hint')).toBeNull();

    // Tapping "Create #project/café" emits canonical sorted tags, calls onToggleTag, and clears search
    await fireEvent.press(createBtn);
    expect(onChange).toHaveBeenCalledWith(['existing', 'project/café']);
    expect(onToggleTag).toHaveBeenCalledWith('project/café', true);
    expect(screen.getByTestId('tag-picker-search').props.value).toBe('');

    // Exact match to an existing suggestion (different casing + #) must NOT offer a duplicate Create row
    await fireEvent.changeText(input, '#WORK');
    expect(screen.queryByTestId('tag-picker-create-work')).toBeNull();

    // Exact match to an already-selected tag must NOT offer a duplicate Create row
    await fireEvent.changeText(input, '#EXISTING');
    expect(screen.queryByTestId('tag-picker-create-existing')).toBeNull();

    // Partial trailing slash while typing nested tag should NOT flash a premature error
    await fireEvent.changeText(input, 'work/');
    expect(screen.queryByTestId('tag-picker-invalid-hint')).toBeNull();
    expect(screen.queryByTestId('tag-picker-create-work/')).toBeNull();

    // Pressing submit on incomplete trailing slash shows the validation hint
    await fireEvent(input, 'submitEditing');
    expect(screen.getByTestId('tag-picker-invalid-hint')).toBeTruthy();

    // All-digit tag (#123) and spaces are rejected by canonical normalizeTag
    await fireEvent.changeText(input, '#123');
    expect(screen.getByTestId('tag-picker-invalid-hint')).toBeTruthy();
    expect(screen.queryByTestId('tag-picker-create-123')).toBeNull();

    await fireEvent.changeText(input, 'bad tag!');
    expect(screen.getByTestId('tag-picker-invalid-hint')).toBeTruthy();

    // Bare '#' does not flash an error
    await fireEvent.changeText(input, '#');
    expect(screen.queryByTestId('tag-picker-invalid-hint')).toBeNull();
  });

  it('enforces maxTags cap with an inline warning when limit is reached', async () => {
    const onChange = jest.fn();

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={['alpha', 'beta']}
        maxTags={2}
        onChange={onChange}
        onClose={jest.fn()}
        suggestions={[makeSharedTag('gamma', 1)]}
      />,
    );

    await fireEvent.press(screen.getByTestId('tag-picker-option-gamma'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('tag-picker-limit-hint')).toHaveTextContent(
      'Maximum 2 tags per item.',
    );
  });

  it('closes by swiping down or tapping the backdrop (no close button) and resets search and warning state on reopen', async () => {
    const onClose = jest.fn();

    const view = await renderWithTheme(
      <TagPicker
        visible
        selectedTags={['alpha']}
        maxTags={1}
        onChange={jest.fn()}
        onClose={onClose}
        suggestions={[makeSharedTag('beta', 1)]}
      />,
    );

    await fireEvent.changeText(screen.getByTestId('tag-picker-search'), '#123');
    expect(screen.getByTestId('tag-picker-invalid-hint')).toBeTruthy();

    // Swipe-dismissible sheet: the redundant X button is gone.
    expect(screen.queryByTestId('tag-picker-close')).toBeNull();
    expect(screen.queryByLabelText('Close tag picker', { exact: true })).toBeTruthy();

    // A deliberate swipe down on the sheet dismisses it.
    const pan = (
      GestureHandler as unknown as {
        readonly __getMockGestureByTestId: (id: string) =>
          | { readonly handlers: Record<string, (...args: unknown[]) => void> }
          | undefined;
      }
    ).__getMockGestureByTestId('tag-picker-pan');
    expect(pan).toBeDefined();
    await act(async () => {
      const move = (translationY: number) => ({ translationX: 0, translationY, velocityX: 0, velocityY: 0 });
      pan?.handlers.onBegin?.(move(0));
      pan?.handlers.onStart?.(move(0));
      pan?.handlers.onUpdate?.(move(220));
      pan?.handlers.onEnd?.(move(220), true);
      pan?.handlers.onFinalize?.(move(220), true);
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('tag-picker-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Parent closes and reopens -> fresh state with empty search & no stale alert
    await view.rerender(
      <SafeAreaProvider initialMetrics={mockViewport(390, 844)}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <TagPicker
            visible={false}
            selectedTags={['alpha']}
            maxTags={1}
            onChange={jest.fn()}
            onClose={onClose}
            suggestions={[makeSharedTag('beta', 1)]}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('tag-picker-bottom-sheet')).toBeNull();

    await view.rerender(
      <SafeAreaProvider initialMetrics={mockViewport(390, 844)}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <TagPicker
            visible
            selectedTags={['alpha']}
            maxTags={1}
            onChange={jest.fn()}
            onClose={onClose}
            suggestions={[makeSharedTag('beta', 1)]}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('tag-picker-search').props.value).toBe('');
    expect(screen.queryByTestId('tag-picker-invalid-hint')).toBeNull();
  });
});

describe('TagPicker & TagPillList — responsive framing and 3 Surface styles in Light & Dark modes', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<{
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly insets?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
    readonly surface: SurfaceStyle;
    readonly mode: ResolvedColorMode;
  }>([
    { label: 'upright phone inset light', width: 390, height: 844, surface: 'inset', mode: 'light' },
    { label: 'upright phone hybrid dark', width: 390, height: 844, surface: 'hybrid', mode: 'dark' },
    { label: 'upright phone flat light', width: 390, height: 844, surface: 'flat', mode: 'light' },
    {
      label: 'sideways phone inset dark',
      width: 844,
      height: 390,
      insets: { top: 0, right: 44, bottom: 21, left: 44 },
      surface: 'inset',
      mode: 'dark',
    },
  ])(
    'renders phone bottom sheet in single Phone look ($label), ignoring saved Surface style',
    async ({ width, height, insets, surface, mode }) => {
      const expectedColors = getPaletteTokens('graphite', mode).colors;

      await renderWithTheme(
        <>
          <TagPillList tags={['urgent']} testID="phone-pills" />
          <TagPicker
            visible
            selectedTags={['urgent']}
            onChange={jest.fn()}
            onClose={jest.fn()}
            suggestions={[makeSharedTag('urgent', 2), makeSharedTag('home', 1)]}
          />
        </>,
        { width, height, insets, surface, mode },
      );

      // Bottom sheet framing on both upright and sideways phones (never tablet popover)
      const sheet = screen.getByTestId('tag-picker-bottom-sheet');
      expect(sheet).toBeTruthy();
      expect(screen.queryByTestId('tag-picker-popover')).toBeNull();
      expect(screen.getByTestId('tag-picker-grab-handle')).toBeTruthy();
      expect(screen.queryByTestId('tag-picker-close')).toBeNull();

      // Single-line search stays vertically centered: no inherited multi-line lineHeight.
      const searchStyle = StyleSheet.flatten(screen.getByTestId('tag-picker-search').props.style);
      expect(searchStyle.lineHeight).toBeUndefined();
      expect(searchStyle.alignSelf).toBe('stretch');

      const sheetStyle = StyleSheet.flatten(sheet.props.style);
      expect(sheetStyle.width).toBe('100%');
      expect(sheetStyle.borderTopLeftRadius).toBe(16);
      expect(sheetStyle.borderTopRightRadius).toBe(16);
      expect(sheetStyle.borderBottomLeftRadius).toBe(0);
      expect(sheetStyle.borderBottomRightRadius).toBe(0);
      expect(sheetStyle.backgroundColor).toBe(expectedColors.bgCanvas);
      expect(sheetStyle.paddingLeft).toBe(insets?.left ?? 0);
      expect(sheetStyle.paddingRight).toBe(insets?.right ?? 0);

      // Single Phone look: flat hairline rows with tight 12pt horizontal padding (never cards)
      const rowStyle = StyleSheet.flatten(
        screen.getByTestId('tag-picker-option-home').props.style,
      );
      expect(rowStyle.borderRadius).toBe(0);
      expect(rowStyle.marginHorizontal).toBe(0);
      expect(rowStyle.paddingHorizontal).toBe(12);

      // Pill uses unified Phone look pill radius & badge tokens regardless of saved surface
      const pillWrap = screen.getByTestId('phone-pills-pill-urgent').parent;
      const pillStyle = StyleSheet.flatten(pillWrap?.props.style);
      expect(pillStyle.borderRadius).toBe(999);
      expect(pillStyle.backgroundColor).toBe(expectedColors.badgeBg);
    },
  );

  it.each<{ readonly surface: SurfaceStyle; readonly mode: ResolvedColorMode }>([
    { surface: 'inset', mode: 'light' },
    { surface: 'inset', mode: 'dark' },
    { surface: 'hybrid', mode: 'light' },
    { surface: 'hybrid', mode: 'dark' },
    { surface: 'flat', mode: 'light' },
    { surface: 'flat', mode: 'dark' },
  ])(
    'renders tablet anchored popover and TagPillList honoring $surface Surface style in $mode mode',
    async ({ surface, mode }) => {
      const expectedColors = getPaletteTokens('graphite', mode).colors;

      await renderWithTheme(
        <>
          <TagPillList tags={['urgent']} testID="tablet-pills" />
          <TagPicker
            visible
            selectedTags={['urgent']}
            onChange={jest.fn()}
            onClose={jest.fn()}
            anchorRect={{ x: 640, y: 120, width: 110, height: 36 }}
            suggestions={[makeSharedTag('urgent', 2), makeSharedTag('home', 1)]}
          />
        </>,
        { width: 1024, height: 768, surface, mode },
      );

      // Anchored popover framing on tablets (never phone bottom sheet)
      const popover = screen.getByTestId('tag-picker-popover');
      expect(popover).toBeTruthy();
      expect(screen.queryByTestId('tag-picker-bottom-sheet')).toBeNull();
      expect(screen.queryByTestId('tag-picker-grab-handle')).toBeNull();

      const popoverStyle = StyleSheet.flatten(popover.props.style);
      expect(popoverStyle.position).toBe('absolute');
      expect(popoverStyle.top).toBe(162); // anchor.y (120) + height (36) + gap (6)
      expect(popoverStyle.left).toBe(640);
      expect(popoverStyle.borderWidth).toBe(1);

      const rowStyle = StyleSheet.flatten(
        screen.getByTestId('tag-picker-option-home').props.style,
      );
      const pillWrap = screen.getByTestId('tablet-pills-pill-urgent').parent;
      const pillStyle = StyleSheet.flatten(pillWrap?.props.style);

      if (surface === 'inset') {
        expect(popoverStyle.borderRadius).toBe(12);
        expect(popoverStyle.backgroundColor).toBe(expectedColors.bgSubtle);
        expect(popoverStyle.borderColor).toBe(expectedColors.borderHairline);
        expect(rowStyle.borderRadius).toBe(6);
        expect(rowStyle.marginHorizontal).toBe(8);
        expect(rowStyle.backgroundColor).toBe(expectedColors.bgElevated);
        expect(pillStyle.borderRadius).toBe(999);
        expect(pillStyle.backgroundColor).toBe(expectedColors.bgElevated);
      } else if (surface === 'hybrid') {
        expect(popoverStyle.borderRadius).toBe(10);
        expect(popoverStyle.backgroundColor).toBe(expectedColors.bgCanvas);
        expect(popoverStyle.borderColor).toBe(expectedColors.borderHairline);
        expect(rowStyle.borderRadius).toBe(0);
        expect(rowStyle.marginHorizontal).toBe(0);
        expect(rowStyle.backgroundColor).toBe(expectedColors.bgCanvas);
        expect(pillStyle.borderRadius).toBe(6);
        expect(pillStyle.backgroundColor).toBe(expectedColors.badgeBg);
      } else {
        expect(popoverStyle.borderRadius).toBe(0);
        expect(popoverStyle.backgroundColor).toBe(expectedColors.bgCanvas);
        expect(popoverStyle.borderColor).toBe(expectedColors.borderStrong);
        expect(rowStyle.borderRadius).toBe(0);
        expect(rowStyle.marginHorizontal).toBe(0);
        expect(rowStyle.backgroundColor).toBe(expectedColors.bgCanvas);
        expect(pillStyle.borderRadius).toBe(4);
        expect(pillStyle.backgroundColor).toBe(expectedColors.bgSubtle);
        expect(pillStyle.borderColor).toBe(expectedColors.borderStrong);
      }
    },
  );

  it('flips tablet popover above the anchor when near the bottom edge or when the software keyboard opens', async () => {
    const pos = computePopoverPosition(
      { x: 900, y: 690, width: 100, height: 36 },
      { width: 1024, height: 768 },
      { top: 20, right: 0, bottom: 20, left: 0 },
    );
    expect(pos.placement).toBe('above');
    expect(pos.top + pos.maxHeight).toBeLessThanOrEqual(690);
    expect(pos.left + pos.width).toBeLessThanOrEqual(1024 - 12);

    // Pure geometry with keyboardHeight: mid-screen anchor flips above when keyboard covers bottom half
    const keyboardPos = computePopoverPosition(
      { x: 300, y: 380, width: 120, height: 36 },
      { width: 1024, height: 768 },
      { top: 20, right: 0, bottom: 20, left: 0 },
      340,
      420,
      320,
    );
    expect(keyboardPos.placement).toBe('above');
    expect(keyboardPos.top + keyboardPos.maxHeight).toBeLessThanOrEqual(380);

    // Live Keyboard event flips a rendered tablet popover above the anchor cleanly
    const listeners = new Map<string, (event?: { endCoordinates?: { height: number } }) => void>();
    jest.spyOn(Keyboard, 'addListener').mockImplementation(((eventName: string, cb: (event?: { endCoordinates?: { height: number } }) => void) => {
      listeners.set(eventName, cb);
      return { remove: jest.fn() };
    }) as typeof Keyboard.addListener);

    await renderWithTheme(
      <TagPicker
        visible
        selectedTags={[]}
        onChange={jest.fn()}
        onClose={jest.fn()}
        anchorRect={{ x: 300, y: 380, width: 120, height: 36 }}
        suggestions={[makeSharedTag('work', 2)]}
      />,
      { width: 1024, height: 768, surface: 'flat', mode: 'light' },
    );

    const beforeStyle = StyleSheet.flatten(screen.getByTestId('tag-picker-popover').props.style);
    expect(beforeStyle.top).toBe(422); // below anchor: 380 + 36 + 6

    const showHandler = listeners.get('keyboardWillShow') ?? listeners.get('keyboardDidShow');
    expect(showHandler).toBeDefined();
    await act(async () => {
      showHandler?.({ endCoordinates: { height: 320 } });
    });

    const afterStyle = StyleSheet.flatten(screen.getByTestId('tag-picker-popover').props.style);
    expect(afterStyle.top).toBeLessThan(380);
    expect((afterStyle.top as number) + (afterStyle.maxHeight as number)).toBeLessThanOrEqual(380);
  });
});
