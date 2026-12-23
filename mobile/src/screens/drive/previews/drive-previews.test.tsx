import { createOutpostClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Platform, StyleSheet, Text } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MobileRuntimeProvider, type MobileRuntimeContextValue } from '@/core';
import {
  BottomChromeInsetProvider,
  useRegisterBottomChromeInset,
  type BottomChromeInset,
  type RegisteredBottomChromeInset,
} from '@/layout';
import {
  DRIVE_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  driveItemQueueKey,
  registerDriveReplayRules,
  type DriveFileEditPayload,
} from '@/queue';
import { createDurableDriveStagingStore, openDurableDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { invalidateQueriesForOperationalEvent } from '@/sync/invalidation';
import { ThemeProvider } from '@/theme';

import type { DriveItem } from '../drive-logic';
import {
  DrivePreviewHost,
  registerDrivePreviewRenderer,
  resetDrivePreviewRenderers,
  type DrivePreviewItemActions,
} from '../preview-host';
import { DrivePreviewEnvProvider } from './preview-env';
import { createFakeEnv, driveFile, fakeResponse, offlineFile } from './preview-test-utils';

const mockFile = {
  canPreview: jest.fn(async () => true),
  preview: jest.fn(async () => undefined),
};
jest.mock('expo-file-system', () => {
  const File = jest.fn().mockImplementation((uri: string) => ({ uri }));
  Object.assign(File, {
    canPreview: (...args: unknown[]) => (mockFile.canPreview as (...a: unknown[]) => unknown)(...args),
    preview: (...args: unknown[]) => (mockFile.preview as (...a: unknown[]) => unknown)(...args),
  });
  return { File, Directory: jest.fn(), Paths: { cache: 'file:///cache' } };
});

const mockSharing = {
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
};
jest.mock('expo-sharing', () => ({
  isAvailableAsync: (...args: unknown[]) => (mockSharing.isAvailableAsync as (...a: unknown[]) => unknown)(...args),
  shareAsync: (...args: unknown[]) => (mockSharing.shareAsync as (...a: unknown[]) => unknown)(...args),
}));

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));

const mockAudioPlayer = {
  play: jest.fn(),
  pause: jest.fn(),
  seekTo: jest.fn(async () => undefined),
  setActiveForLockScreen: jest.fn(),
  updateLockScreenMetadata: jest.fn(),
  clearLockScreenControls: jest.fn(),
  replace: jest.fn(),
};
const PLAYING = { playing: true, currentTime: 30, duration: 200, didJustFinish: false, error: null as string | null };
const mockAudioStatus = jest.fn(() => PLAYING);
const mockUseAudioPlayer = jest.fn((_source: unknown, _options?: unknown) => mockAudioPlayer);
const mockSetAudioMode = jest.fn(async (_mode: unknown) => undefined);
jest.mock('expo-audio', () => ({
  useAudioPlayer: (source: unknown, options: unknown) => mockUseAudioPlayer(source, options),
  useAudioPlayerStatus: () => mockAudioStatus(),
  setAudioModeAsync: (mode: unknown) => mockSetAudioMode(mode),
}));

const mockVideoPlayer = { play: jest.fn(), status: 'readyToPlay' };
const mockUseVideoPlayer = jest.fn((_source: unknown, setup?: (player: typeof mockVideoPlayer) => void) => {
  setup?.(mockVideoPlayer);
  return mockVideoPlayer;
});
jest.mock('expo-video', () => {
  const { View } = jest.requireActual('react-native');
  return {
    useVideoPlayer: (source: unknown, setup: never) => mockUseVideoPlayer(source, setup),
    VideoView: (props: Record<string, unknown>) => <View {...props} />,
  };
});
jest.mock('expo', () => ({
  ...jest.requireActual('expo'),
  useEvent: (_player: unknown, _name: string, initial: unknown) => initial,
}));

jest.mock('../../../../modules/outpost-pdf-viewer/src', () => {
  const { View } = jest.requireActual('react-native');
  return {
    isOutpostPdfViewerAvailable: () => true,
    OutpostPdfViewer: (props: Record<string, unknown>) => <View testID="drive-pdf-viewer" {...props} />,
  };
});

const mockOpenInAppLink = jest.fn((_uri: string, _options?: unknown) => ({ handled: true }));
jest.mock('@/navigation', () => ({
  openInAppLink: (uri: string, options?: unknown) => mockOpenInAppLink(uri, options),
}));

const mockEditorProps: Record<string, unknown>[] = [];
const mockEditorBottomChromeInsets: BottomChromeInset[] = [];
const mockEditorRegisteredInsets: RegisteredBottomChromeInset[] = [];
const mockHostOptions: Record<string, unknown>[] = [];
const mockFlushMarkdown = jest.fn(async () => '');
jest.mock('@/markdown-editor', () => {
  const ReactMock = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  const { useBottomChromeInset: readBottomInset, useRegisteredBottomChromeInset: readRegisteredInset } =
    jest.requireActual('@/layout');
  const { MarkdownFormattingBar } = jest.requireActual('@/markdown-editor/MarkdownFormattingBar');
  const { INITIAL_MARKDOWN_FORMAT_STATE } = jest.requireActual('@/markdown-editor/types');
  return {
    createMobileMarkdownEditorHost: (options: Record<string, unknown>) => {
      mockHostOptions.push(options);
      return {};
    },
    // The User's synced Notes attachment settings.
    useNotesAttachmentPreferences: () => ({
      attachmentSyntax: 'markdown',
      attachmentDestination: { location: 'same_folder' },
    }),
    MarkdownEditorSheet: ReactMock.forwardRef((props: Record<string, unknown>, ref: unknown) => {
      const bottomInset = readBottomInset();
      const registeredInset = readRegisteredInset();
      mockEditorBottomChromeInsets.push(bottomInset);
      mockEditorRegisteredInsets.push(registeredInset);
      ReactMock.useImperativeHandle(ref, () => ({ flushMarkdown: mockFlushMarkdown, setMode: jest.fn() }));
      mockEditorProps.push(props);
      const applyBottomSafeArea = !bottomInset.consumesBottomSafeArea && bottomInset.height === 0;
      return (
        <View testID="mock-md-editor">
          <MarkdownFormattingBar
            surface={(props.surface as 'drive' | 'note') ?? 'drive'}
            formatState={INITIAL_MARKDOWN_FORMAT_STATE}
            onCommand={jest.fn()}
            onDismissKeyboard={jest.fn()}
            openedOffset={bottomInset.height}
            applyBottomSafeArea={applyBottomSafeArea}
            testID="mock-md-formatting-bar"
          />
        </View>
      );
    }),
  };
});

const NOW = '2026-12-01T10:00:00Z';
const SAFE_AREA = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 20, right: 0, bottom: 20, left: 0 } };

function metadataFor(item: DriveItem, extra: Record<string, unknown>) {
  return {
    item_id: item.id,
    path: item.path,
    name: item.name,
    size_bytes: item.size_bytes,
    modified_at: NOW,
    etag: `"etag-${item.id}"`,
    media_type: 'application/octet-stream',
    category: 'binary',
    handler: 'fallback',
    truncated: false,
    ...extra,
  };
}

interface ApiRoute {
  (method: string, path: string, init: { headers: Headers; body: string | null }): Response | undefined;
}

function createApi(route: ApiRoute) {
  const calls: { method: string; path: string; headers: Headers; body: string | null }[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const body = request.method === 'GET' ? null : await request.text();
    calls.push({ method: request.method, path: url.pathname, headers: request.headers, body });
    const res = route(request.method, url.pathname, { headers: request.headers, body });
    return res ?? new Response(JSON.stringify({ title: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  };
  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fetchImpl,
    auth: { mode: 'bearer', getAccessToken: async () => 'token-123' },
  });
  return { apiClient, calls };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

interface RenderOptions {
  readonly item: DriveItem;
  readonly siblings?: readonly DriveItem[];
  readonly route?: ApiRoute;
  readonly env?: ReturnType<typeof createFakeEnv>;
  readonly isOffline?: boolean;
  readonly isAvailableOffline?: boolean;
  readonly embedded?: boolean;
  readonly itemActions?: DrivePreviewItemActions;
  readonly mobileRuntime?: MobileRuntimeContextValue;
}

const queryClients: QueryClient[] = [];

/** The preview's Modal finished sliding in (the test renderer never fires `onShow` itself). */
async function finishPresenting(testID: string) {
  await fireEvent(screen.getByTestId(`${testID}-modal`), 'show');
}

async function renderPreview({
  item,
  siblings = [item],
  route = () => undefined,
  env = createFakeEnv(),
  isOffline = false,
  isAvailableOffline = false,
  embedded = false,
  itemActions,
  mobileRuntime,
}: RenderOptions) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  queryClients.push(queryClient);
  const api = createApi(route);
  const onClose = jest.fn();
  const onNavigate = jest.fn();
  const onOpenDetails = jest.fn();
  const hostElement = (
    <DrivePreviewEnvProvider value={env.env}>
      <DrivePreviewHost
        request={{ item, siblings }}
        apiClient={api.apiClient}
        isOffline={isOffline}
        isAvailableOffline={isAvailableOffline}
        embedded={embedded}
        itemActions={itemActions}
        onClose={onClose}
        onNavigate={onNavigate}
        onOpenDetails={onOpenDetails}
      />
    </DrivePreviewEnvProvider>
  );
  const utils = await render(
    <SafeAreaProvider initialMetrics={SAFE_AREA}>
      <ThemeProvider initialMode="light">
        <QueryClientProvider client={queryClient}>
          {mobileRuntime ? (
            <MobileRuntimeProvider value={mobileRuntime}>{hostElement}</MobileRuntimeProvider>
          ) : (
            hostElement
          )}
        </QueryClientProvider>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
  return { queryClient, api, env, onClose, onNavigate, onOpenDetails, rerender: utils.rerender, unmount: utils.unmount };
}

describe('Drive native previews', () => {
  const originalOS = Platform.OS;

  beforeEach(() => {
    jest.clearAllMocks();
    mockEditorProps.length = 0;
    mockEditorBottomChromeInsets.length = 0;
    mockEditorRegisteredInsets.length = 0;
    mockFile.canPreview.mockResolvedValue(true);
    resetDrivePreviewRenderers();
  });

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
    // Stop polling and pending queries so nothing outlives its test.
    for (const client of queryClients.splice(0)) client.clear();
  });

  it('pages across the folder’s images, upgrading a pending display preview on preview.ready', async () => {
    const a = driveFile('itm_a', 'Beach.jpg');
    const b = driveFile('itm_b', 'Hike.png');
    const notes = driveFile('itm_n', 'notes.txt');
    let previewReady = false;
    const fetchImpl = jest.fn(async (url: string) => {
      if (url.endsWith('/thumbnail')) return fakeResponse({ status: 200, body: new Uint8Array([1]) });
      if (url.endsWith('/preview')) {
        return previewReady
          ? fakeResponse({ status: 200, headers: { ETag: '"p"' }, body: new Uint8Array([2]) })
          : fakeResponse({ status: 202, headers: { 'Retry-After': '30' } });
      }
      return fakeResponse({ status: 404 });
    });
    const env = createFakeEnv({ fetchImpl });
    const { queryClient, onNavigate } = await renderPreview({
      item: a,
      siblings: [a, notes, b],
      env,
      route: (method, path) =>
        path === '/api/v1/drive/items/itm_a/metadata'
          ? json(metadataFor(a, { handler: 'image', category: 'image', display_preview_supported: true }))
          : undefined,
    });

    expect(await screen.findByText('1 of 2')).toBeTruthy();
    const image = await screen.findByTestId('drive-image-page-itm_a-image');
    expect(image.props.source.uri).toContain('drive_preview_thumbnail_itm_a');
    expect(screen.getByTestId('drive-image-page-itm_a-upgrading')).toBeTruthy();

    previewReady = true;
    await act(async () => {
      invalidateQueriesForOperationalEvent(queryClient, 'preview.ready', { item_id: 'itm_a', variant: 'thumb', display_preview: true });
    });
    await waitFor(() =>
      expect(screen.getByTestId('drive-image-page-itm_a-image').props.source.uri).toContain('drive_preview_preview_itm_a'),
    );
    expect(screen.queryByTestId('drive-image-page-itm_a-upgrading')).toBeNull();

    const width = Dimensions.get('window').width;
    await fireEvent(screen.getByTestId('drive-image-pager'), 'momentumScrollEnd', {
      nativeEvent: { contentOffset: { x: width, y: 0 } },
    });
    expect(onNavigate).toHaveBeenCalledWith(b);
  });

  it('shows an Available Offline photo with no network at all', async () => {
    const photo = driveFile('itm_a', 'Beach.jpg');
    const disk = new Map([['file:///durable/available-offline/Beach.jpg', new Uint8Array([1])]]);
    const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_a', 'Beach.jpg')] });
    const { api } = await renderPreview({ item: photo, env, isOffline: true });

    await waitFor(() =>
      expect(screen.getByTestId('drive-image-page-itm_a-image').props.source.uri).toBe('file:///durable/available-offline/Beach.jpg'),
    );
    expect(api.calls).toHaveLength(0);
    expect(env.downloadToCache).not.toHaveBeenCalled();
  });

  describe('ImagePagerPreview swipe-down-to-dismiss', () => {
    interface MockGesture {
      readonly config: Record<string, unknown>;
      readonly handlers: Partial<
        Record<'onBegin' | 'onStart' | 'onUpdate' | 'onEnd' | 'onFinalize', (...args: unknown[]) => void>
      >;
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

    async function fireDismissPan(steps: {
      readonly updates: readonly number[];
      readonly end: number;
      readonly velocityY?: number;
      readonly success?: boolean;
    }) {
      const pan = getMockGesture('drive-image-dismiss-pan');
      await act(async () => {
        pan.handlers.onBegin?.({ translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 });
        pan.handlers.onStart?.({ translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 });
        for (const dy of steps.updates) {
          pan.handlers.onUpdate?.({ translationX: 0, translationY: dy, velocityX: 0, velocityY: 0 });
        }
        const endEvent = {
          translationX: 0,
          translationY: steps.end,
          velocityX: 0,
          velocityY: steps.velocityY ?? 0,
        };
        pan.handlers.onEnd?.(endEvent, steps.success ?? true);
        pan.handlers.onFinalize?.(endEvent, steps.success ?? true);
      });
    }

    it('dismisses unzoomed images on downward drag or flick with critically damped velocity spring, and snaps back on short or reverse-flung drags', async () => {
      const photo = driveFile('itm_a', 'Beach.jpg');
      const disk = new Map([['file:///durable/available-offline/Beach.jpg', new Uint8Array([1])]]);
      const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_a', 'Beach.jpg')] });
      const { onClose } = await renderPreview({ item: photo, env, isOffline: true });

      await screen.findByTestId('drive-image-page-itm_a-image');

      const pan = getMockGesture('drive-image-dismiss-pan');
      const nativePager = getMockGesture('drive-image-pager-native');
      expect(pan.config.enabled).toBe(true);
      expect(pan.config.maxPointers).toBe(1);
      expect(pan.config.activeOffsetY).toBeGreaterThan(0);
      expect(pan.config.failOffsetX).toEqual([-16, 16]);
      expect(pan.config.simultaneousWith).toContain(nativePager);

      // Modal uses transparent backdrop layer so opacity fade reveals underlying Drive screen.
      const modal = screen.getByTestId('drive-image-preview-modal');
      expect(modal.props.transparent).toBe(true);
      expect(modal.props.presentationStyle).toBe('overFullScreen');
      expect(modal.props.statusBarTranslucent).toBeUndefined();
      expect(screen.getByTestId('drive-image-preview-backdrop')).toBeTruthy();

      const withSpringSpy = Reanimated.withSpring as jest.Mock;
      withSpringSpy.mockClear();

      // Short drag snaps back to 0 without dismissing.
      await fireDismissPan({ updates: [24, 48], end: 48, velocityY: 120 });
      expect(onClose).not.toHaveBeenCalled();
      expect(withSpringSpy).toHaveBeenCalledWith(
        0,
        expect.objectContaining({
          overshootClamping: true,
          velocity: 120,
          reduceMotion: Reanimated.ReduceMotion.System,
        }),
      );

      // Dragged past threshold then flung back upward snaps back without dismissing.
      withSpringSpy.mockClear();
      await fireDismissPan({ updates: [120, 220], end: 220, velocityY: -450 });
      expect(onClose).not.toHaveBeenCalled();
      expect(withSpringSpy).toHaveBeenCalledWith(
        0,
        expect.objectContaining({
          overshootClamping: true,
          reduceMotion: Reanimated.ReduceMotion.System,
        }),
      );

      // Downward drag past threshold dismisses with release velocity carried into close spring.
      withSpringSpy.mockClear();
      await fireDismissPan({ updates: [80, 220], end: 220, velocityY: 950 });
      expect(withSpringSpy).toHaveBeenCalledWith(
        expect.any(Number),
        expect.objectContaining({
          overshootClamping: true,
          velocity: 950,
          reduceMotion: Reanimated.ReduceMotion.System,
        }),
        expect.any(Function),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('disables swipe-down-to-dismiss while zoomed and re-enables once pinched or double-tapped back to scale 1', async () => {
      const photo = driveFile('itm_a', 'Beach.jpg');
      const disk = new Map([['file:///durable/available-offline/Beach.jpg', new Uint8Array([1])]]);
      const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_a', 'Beach.jpg')] });
      const { onClose } = await renderPreview({ item: photo, env, isOffline: true });

      await screen.findByTestId('drive-image-page-itm_a-image');

      // Double-tap zooms in to scale > 1 -> dismiss pan must disable and ignore downward drags.
      const doubleTap = getMockGesture('drive-image-page-itm_a-image-double-tap');
      await act(async () => {
        doubleTap.handlers.onEnd?.({});
      });

      await waitFor(() => expect(getMockGesture('drive-image-dismiss-pan').config.enabled).toBe(false));
      expect(getMockGesture('drive-image-page-itm_a-image-pan').config.enabled).toBe(true);

      // Even if a pan event fires while zoomed, UI-thread scale guard blocks dismissal.
      await fireDismissPan({ updates: [120, 260], end: 260, velocityY: 1100 });
      expect(onClose).not.toHaveBeenCalled();

      // Pinch back to 1.0 -> returns to unzoomed and re-enables swipe-down-to-dismiss.
      const pinch = getMockGesture('drive-image-page-itm_a-image-pinch');
      await act(async () => {
        pinch.handlers.onStart?.({ scale: 1 });
        pinch.handlers.onUpdate?.({ scale: 0.4 });
        pinch.handlers.onEnd?.({ scale: 0.4 });
        pinch.handlers.onFinalize?.({ scale: 0.4 });
      });

      await waitFor(() => expect(getMockGesture('drive-image-dismiss-pan').config.enabled).toBe(true));

      // Fast downward flick now dismisses cleanly.
      await fireDismissPan({ updates: [28, 36], end: 36, velocityY: 1200 });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('ignores dismiss drag while an active pinch is in flight before React zoom state commits', async () => {
      const photo = driveFile('itm_a', 'Beach.jpg');
      const disk = new Map([['file:///durable/available-offline/Beach.jpg', new Uint8Array([1])]]);
      const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_a', 'Beach.jpg')] });
      const { onClose } = await renderPreview({ item: photo, env, isOffline: true });

      await screen.findByTestId('drive-image-page-itm_a-image');

      // Begin a pinch (scale > 1 on UI thread, before onEnd updates React `zoomed` state).
      const pinch = getMockGesture('drive-image-page-itm_a-image-pinch');
      await act(async () => {
        pinch.handlers.onStart?.({ scale: 1 });
        pinch.handlers.onUpdate?.({ scale: 1.8 });
      });

      await fireDismissPan({ updates: [150, 260], end: 260, velocityY: 1000 });
      expect(onClose).not.toHaveBeenCalled();
    });

    it('leaves backdrop opaque at rest and fades stage translateY/backdrop without interfering with embedded overlays', async () => {
      const photo = driveFile('itm_a', 'Beach.jpg');
      const disk = new Map([['file:///durable/available-offline/Beach.jpg', new Uint8Array([1])]]);
      const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_a', 'Beach.jpg')] });
      await renderPreview({ item: photo, env, isOffline: true, embedded: true });

      await screen.findByTestId('drive-image-page-itm_a-image');
      // Embedded previews defer dismissal to OverlayDetailHost.
      expect(getMockGesture('drive-image-dismiss-pan').config.enabled).toBe(false);
      expect(StyleSheet.flatten(screen.getByTestId('drive-image-preview').props.style).flex).toBe(1);
    });
  });

  it('opens PDFs in the in-app PdfRenderer view on Android, from the cache', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    const pdf = driveFile('itm_pdf', 'Lease.pdf');
    const env = createFakeEnv();
    await renderPreview({
      item: pdf,
      env,
      route: (_m, path) => (path.endsWith('/metadata') ? json(metadataFor(pdf, { handler: 'pdf', category: 'document' })) : undefined),
    });

    const viewer = await screen.findByTestId('drive-pdf-viewer');
    expect(viewer.props.uri).toBe('file:///cache/auto/drive-files/itm_pdf/Lease.pdf');
    expect(env.downloadToCache).toHaveBeenCalledWith(expect.objectContaining({ expectedContentEtag: '"etag-itm_pdf"' }));
    await act(async () => viewer.props.onLoad({ pageCount: 12 }));
    expect(screen.getByText('Page 1 of 12')).toBeTruthy();
    expect(mockFile.preview).not.toHaveBeenCalled();
  });

  it('opens PDFs in Quick Look on iOS', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const pdf = driveFile('itm_pdf', 'Lease.pdf');
    await renderPreview({
      item: pdf,
      route: (_m, path) => (path.endsWith('/metadata') ? json(metadataFor(pdf, { handler: 'pdf' })) : undefined),
    });

    // Quick Look waits for the preview to finish sliding in, or iOS drops it.
    await screen.findByTestId('drive-document-card');
    expect(mockFile.preview).not.toHaveBeenCalled();
    await finishPresenting('drive-document-preview');
    await waitFor(() => expect(mockFile.preview).toHaveBeenCalledTimes(1));
    expect(mockFile.preview).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///cache/auto/drive-files/itm_pdf/Lease.pdf' }),
      expect.objectContaining({ title: 'Lease.pdf', mimeType: 'application/pdf' }),
    );
    expect(await screen.findByTestId('drive-document-open')).toBeTruthy();
    expect(screen.queryByTestId('drive-pdf-viewer')).toBeNull();
  });

  it('asks the OS at runtime whether it can preview an Office file, and offers another app when it can’t', async () => {
    const deck = driveFile('itm_key', 'Roadmap.key');
    mockFile.canPreview.mockResolvedValue(false);
    await renderPreview({
      item: deck,
      route: (_m, path) =>
        path.endsWith('/metadata') ? json(metadataFor(deck, { handler: 'fallback', fallback_reason: 'office' })) : undefined,
    });
    await finishPresenting('drive-document-preview');

    expect(await screen.findByText('No preview for this file on this device')).toBeTruthy();
    expect(mockFile.canPreview).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///cache/auto/drive-files/itm_key/Roadmap.key' }),
      { mimeType: 'application/octet-stream' },
    );
    expect(mockFile.preview).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('drive-document-open-elsewhere'));
    await waitFor(() =>
      expect(mockSharing.shareAsync).toHaveBeenCalledWith('file:///cache/auto/drive-files/itm_key/Roadmap.key', {
        dialogTitle: 'Roadmap.key',
        mimeType: 'application/octet-stream',
      }),
    );
  });

  it('offers Open again when Quick Look fails to open a file it supports', async () => {
    const doc = driveFile('itm_doc', 'Report.docx');
    mockFile.preview.mockRejectedValueOnce(new Error('presentation failed'));
    await renderPreview({
      item: doc,
      route: (_m, path) => (path.endsWith('/metadata') ? json(metadataFor(doc, { handler: 'fallback' })) : undefined),
    });
    await finishPresenting('drive-document-preview');

    expect(await screen.findByText('Couldn’t open the preview')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-document-open'));
    await waitFor(() => expect(mockFile.preview).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Open again')).toBeTruthy();
  });

  it('says plainly when a file is not on this device and there is no connection', async () => {
    const doc = driveFile('itm_doc', 'Report.docx');
    await renderPreview({ item: doc, isOffline: true });
    expect(await screen.findByText('Not saved on this device')).toBeTruthy();
  });

  it('streams audio with a Bearer header and keeps it playing on the lock screen', async () => {
    const song = driveFile('itm_song', 'take-3.m4a');
    await renderPreview({
      item: song,
      route: (_m, path) =>
        path.endsWith('/metadata')
          ? json(metadataFor(song, { handler: 'audio', category: 'audio', audio: { title: 'Take 3', artist: 'Maya Lin' } }))
          : undefined,
    });

    expect(await screen.findByTestId('drive-audio-player')).toBeTruthy();
    expect(mockUseAudioPlayer).toHaveBeenCalledWith(
      {
        uri: 'https://outpost.example.test/api/v1/drive/items/itm_song/content',
        headers: expect.objectContaining({ Authorization: 'Bearer token-123' }),
      },
      expect.anything(),
    );
    await waitFor(() => expect(mockAudioPlayer.setActiveForLockScreen).toHaveBeenCalled());
    expect(mockSetAudioMode).toHaveBeenCalledWith(expect.objectContaining({ shouldPlayInBackground: true, playsInSilentMode: true }));
    expect(mockAudioPlayer.play).toHaveBeenCalled();
    await waitFor(() =>
      expect(mockAudioPlayer.updateLockScreenMetadata).toHaveBeenLastCalledWith({ title: 'Take 3', artist: 'Maya Lin' }),
    );
    expect(screen.getByTestId('drive-audio-elapsed')).toHaveTextContent('0:30');

    await fireEvent.press(screen.getByTestId('drive-audio-forward'));
    expect(mockAudioPlayer.seekTo).toHaveBeenCalledWith(45);
  });

  it('says when audio can’t play and lets the user try again', async () => {
    mockAudioStatus.mockReturnValue({ ...PLAYING, playing: false, error: 'The file could not be decoded' });
    const song = driveFile('itm_song', 'take-3.m4a');
    try {
      await renderPreview({ item: song });
      expect(await screen.findByText('Couldn’t play this file')).toBeTruthy();
      expect(screen.getByText('The file could not be decoded. Share it to another app to play it.')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drive-audio-retry'));
      expect(mockAudioPlayer.replace).toHaveBeenCalledWith(
        expect.objectContaining({ uri: 'https://outpost.example.test/api/v1/drive/items/itm_song/content' }),
      );
    } finally {
      mockAudioStatus.mockReturnValue(PLAYING);
    }
  });

  it('plays an Available Offline video from the device', async () => {
    const clip = driveFile('itm_clip', 'clip.mp4');
    const disk = new Map([['file:///durable/available-offline/clip.mp4', new Uint8Array([1])]]);
    const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_clip', 'clip.mp4')] });
    await renderPreview({ item: clip, env, isOffline: true });

    expect(await screen.findByTestId('drive-video-view')).toBeTruthy();
    expect(mockUseVideoPlayer).toHaveBeenCalledWith({ uri: 'file:///durable/available-offline/clip.mp4' }, expect.any(Function));
    expect(mockVideoPlayer.play).toHaveBeenCalled();
  });

  it('shows only the start of a long text file and says so', async () => {
    const log = driveFile('itm_log', 'server.log', { size_bytes: 5 * 1024 * 1024 });
    const fetchImpl = jest.fn(async () => fakeResponse({ status: 206, body: 'line one\nline two' }));
    const env = createFakeEnv({ fetchImpl });
    await renderPreview({
      item: log,
      env,
      route: (_m, path) =>
        path.endsWith('/metadata')
          ? json(metadataFor(log, { handler: 'text', category: 'text', truncated: true, max_preview_bytes: 17 }))
          : undefined,
    });

    expect(await screen.findByText('line two')).toBeTruthy();
    expect((fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1].headers.Range).toBe('bytes=0-16');
    expect(screen.getByTestId('drive-text-preview-notice')).toHaveTextContent(/Showing the first 17 bytes of 5 MB/u);
  });

  it('draws CSV as a table and shares the whole file from Share / Export', async () => {
    const csv = driveFile('itm_csv', 'people.csv');
    const fetchImpl = jest.fn(async () => fakeResponse({ status: 200, body: 'name,city\n"Lin, Maya",Oslo\n' }));
    const env = createFakeEnv({ fetchImpl });
    await renderPreview({
      item: csv,
      env,
      route: (_m, path) => (path.endsWith('/metadata') ? json(metadataFor(csv, { handler: 'table', delimiter: 'comma' })) : undefined),
    });

    expect(await screen.findByTestId('drive-table-row-1')).toBeTruthy();
    expect(screen.getByText('Lin, Maya')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-text-preview-share'));
    await waitFor(() =>
      expect(mockSharing.shareAsync).toHaveBeenCalledWith('file:///cache/auto/drive-files/itm_csv/people.csv', {
        dialogTitle: 'people.csv',
        mimeType: 'text/csv',
      }),
    );
  });

  describe('standalone .md files', () => {
    const md = driveFile('itm_md', 'Ideas.md', { path: 'Projects/Ideas.md' });
    const noteDoc = (content: string, etag: string) => ({
      id: 'itm_md',
      name: 'Ideas.md',
      title: 'Ideas',
      path: 'Projects/Ideas.md',
      size_bytes: content.length,
      modified_at: NOW,
      in_note_folder: false,
      parent_id: 'fld_projects',
      content,
      etag,
    });
    const saveResult = (etag: string) => ({
      id: 'itm_md',
      name: 'Ideas.md',
      title: 'Ideas',
      path: 'Projects/Ideas.md',
      size_bytes: 1,
      modified_at: NOW,
      in_note_folder: false,
      etag,
    });

    it('opens in the drive editor without Note wikilinks and saves with If-Match on close', async () => {
      const { api, onClose } = await renderPreview({
        item: md,
        route: (method, path) => {
          if (method === 'GET' && path === '/api/v1/notes/itm_md') return json(noteDoc('# Ideas', '"v1"'));
          if (method === 'PUT' && path === '/api/v1/notes/itm_md') return json(saveResult('"v2"'));
          return undefined;
        },
      });

      await screen.findByTestId('mock-md-editor');
      const props = mockEditorProps[mockEditorProps.length - 1]!;
      expect(props).toMatchObject({
        initialMarkdown: '# Ideas',
        surface: 'drive',
        supportsNoteWikilinks: false,
        readOnly: false,
        hostSlot: 'primary',
      });
      // Attachments follow the synced syntax and link relative to this file's folder, and
      // device uploads land next to the file.
      expect(props).toMatchObject({
        notePath: 'Projects/Ideas.md',
        attachmentSyntax: 'markdown',
        attachTarget: { parentId: 'fld_projects', noteFolderId: null },
        attachDestination: { location: 'same_folder' },
      });
      expect(mockHostOptions[mockHostOptions.length - 1]).toMatchObject({
        notePath: 'Projects/Ideas.md',
        attachmentSyntax: 'markdown',
      });

      mockFlushMarkdown.mockResolvedValueOnce('# Ideas\n- ship it');
      await fireEvent.press(screen.getByTestId('drive-md-preview-close'));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      const put = api.calls.find((call) => call.method === 'PUT');
      expect(put?.headers.get('If-Match')).toBe('"v1"');
      expect(JSON.parse(put!.body!)).toEqual({ content: '# Ideas\n- ship it' });
    });

    it('turns a 412 into a two-version compare and overwrites against the reviewed version', async () => {
      let gets = 0;
      let puts = 0;
      const { api, onClose } = await renderPreview({
        item: md,
        route: (method, path) => {
          if (method === 'GET' && path === '/api/v1/notes/itm_md') {
            gets += 1;
            return json(gets === 1 ? noteDoc('base', '"v1"') : noteDoc('theirs', '"v5"'));
          }
          if (method === 'PUT' && path === '/api/v1/notes/itm_md') {
            puts += 1;
            return puts === 1 ? json({ title: 'Precondition Failed', status: 412 }, 412) : json(saveResult('"v6"'));
          }
          return undefined;
        },
      });
      await screen.findByTestId('mock-md-editor');

      const props = mockEditorProps[mockEditorProps.length - 1]!;
      await act(async () => (props.onChangeMarkdown as (text: string) => void)('mine'));
      mockFlushMarkdown.mockResolvedValueOnce('mine');
      await fireEvent.press(screen.getByTestId('drive-md-preview-close'));

      expect(await screen.findByTestId('drive-md-conflict')).toBeTruthy();
      expect(screen.getByTestId('drive-md-conflict-versions')).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId('drive-md-conflict-remote')).toHaveTextContent(/theirs/u));
      expect(screen.getByTestId('drive-md-conflict-local')).toHaveTextContent(/mine/u);
      expect(screen.getByTestId('drive-md-conflict-copy-unsaved')).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByTestId('drive-md-conflict-overwrite'));
      await waitFor(() => expect(screen.queryByTestId('drive-md-conflict')).toBeNull());
      const lastPut = api.calls.filter((call) => call.method === 'PUT').pop();
      expect(lastPut?.headers.get('If-Match')).toBe('"v5"');
      expect(JSON.parse(lastPut!.body!)).toEqual({ content: 'mine' });
    });

    it('lets the user retry loading the latest version, or discard the draft, when the compare can’t load it', async () => {
      let gets = 0;
      const { api, onClose } = await renderPreview({
        item: md,
        route: (method, path) => {
          if (method === 'GET' && path === '/api/v1/notes/itm_md') {
            gets += 1;
            if (gets === 1) return json(noteDoc('base', '"v1"'));
            if (gets === 2) return json({ title: 'Unavailable', status: 503 }, 503);
            return json(noteDoc('theirs', '"v5"'));
          }
          if (method === 'PUT' && path === '/api/v1/notes/itm_md') {
            return json({ title: 'Precondition Failed', status: 412 }, 412);
          }
          return undefined;
        },
      });
      await screen.findByTestId('mock-md-editor');
      const props = mockEditorProps[mockEditorProps.length - 1]!;
      await act(async () => (props.onChangeMarkdown as (text: string) => void)('mine'));
      mockFlushMarkdown.mockResolvedValueOnce('mine');
      await fireEvent.press(screen.getByTestId('drive-md-preview-close'));

      // The latest version failed to load: no Reload / Overwrite against nothing.
      expect(await screen.findByTestId('drive-md-conflict-retry')).toBeTruthy();
      expect(screen.queryByTestId('drive-md-conflict-overwrite')).toBeNull();
      await fireEvent.press(screen.getByTestId('drive-md-conflict-retry'));
      await waitFor(() => expect(screen.getByTestId('drive-md-conflict-remote')).toHaveTextContent(/theirs/u));

      const putsBefore = api.calls.filter((call) => call.method === 'PUT').length;
      await fireEvent.press(screen.getByTestId('drive-md-conflict-discard'));
      expect(onClose).toHaveBeenCalledTimes(1);
      screen.unmount();
      expect(api.calls.filter((call) => call.method === 'PUT')).toHaveLength(putsBefore);
    });

    it('saves and closes before following an Item Link, so the target isn’t hidden under the preview', async () => {
      const { api, onClose } = await renderPreview({
        item: md,
        route: (method, path) => {
          if (method === 'GET' && path === '/api/v1/notes/itm_md') return json(noteDoc('base', '"v1"'));
          if (method === 'PUT' && path === '/api/v1/notes/itm_md') return json(saveResult('"v2"'));
          return undefined;
        },
      });
      await screen.findByTestId('mock-md-editor');
      const props = mockEditorProps[mockEditorProps.length - 1]!;
      await act(async () => (props.onChangeMarkdown as (text: string) => void)('see [[Plan]]'));
      mockFlushMarkdown.mockResolvedValueOnce('see [[Plan]]');

      await act(async () => (props.onOpenItemLink as (uri: string, label: string) => void)('outpost-item://task/tsk_1', 'Plan'));
      await waitFor(() => expect(mockOpenInAppLink).toHaveBeenCalledWith('outpost-item://task/tsk_1', { label: 'Plan' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      const put = api.calls.find((call) => call.method === 'PUT');
      expect(JSON.parse(put!.body!)).toEqual({ content: 'see [[Plan]]' });
      expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(mockOpenInAppLink.mock.invocationCallOrder[0]!);
    });

    it('opens read-only from the device when offline', async () => {
      const disk = new Map([['file:///durable/available-offline/Ideas.md', new TextEncoder().encode('# Offline copy')]]);
      const env = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_md', 'Ideas.md')] });
      const { api } = await renderPreview({ item: md, env, isOffline: true });

      await screen.findByTestId('mock-md-editor');
      expect(mockEditorProps[mockEditorProps.length - 1]).toMatchObject({ initialMarkdown: '# Offline copy', readOnly: true });
      expect(screen.getByText('Offline · read only')).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    async function createOfflinePreviewRuntime() {
      const durableStore = await openDurableDatabase({
        dbPath: ':memory:',
        driver: createNodeSqliteDriver(),
      });
      const driveStagingStore = createDurableDriveStagingStore({ durableStore });
      const registry = createPendingChangesRegistry();
      registerDriveReplayRules(registry, { durableStore, driveStagingStore });
      const queueEngine = createPendingChangesEngine({
        instanceUrl: 'https://outpost.example.test',
        durableStore,
        registry,
        authSession: {
          state: {
            status: 'signed_in',
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_1',
            protocolStatus: 'compatible',
            capabilities: [],
          },
          getAccessToken: async () => 'token-123',
          refreshSession: async () => ({ status: 'transient_error', error: new Error('offline') }),
          signOut: async () => undefined,
        },
        fetchImpl: jest.fn(async () => new Response(null, { status: 503 })) as unknown as typeof fetch,
      });
      const mobileRuntime = {
        storage: {
          durable: durableStore,
          layout: { pendingUploadsDir: '/tmp/pending-uploads' },
        },
        queueEngine,
        driveStagingStore,
      } as unknown as MobileRuntimeContextValue;
      return {
        durableStore,
        driveStagingStore,
        queueEngine,
        mobileRuntime,
        cleanup: async () => {
          await queueEngine.stop();
          await durableStore.close();
        },
      };
    }

    it('stays read-only offline when cached bytes have no matching ETag even if listing write_etag is present', async () => {
      const rt = await createOfflinePreviewRuntime();
      try {
        const disk = new Map([['file:///durable/available-offline/Ideas.md', new TextEncoder().encode('# Stale disk copy')]]);
        const noEtagEnv = createFakeEnv({
          disk,
          offlineFiles: [{ ...offlineFile('itm_md', 'Ideas.md'), contentEtag: null }],
        });
        const staleListingItem = driveFile('itm_md', 'Ideas.md', {
          path: 'Projects/Ideas.md',
          write_etag: '"newer-listing-etag"',
        });
        await renderPreview({
          item: staleListingItem,
          env: noEtagEnv,
          isOffline: true,
          mobileRuntime: rt.mobileRuntime,
        });
        await screen.findByTestId('mock-md-editor');
        expect(mockEditorProps[mockEditorProps.length - 1]).toMatchObject({
          initialMarkdown: '# Stale disk copy',
          readOnly: true,
        });
      } finally {
        await rt.cleanup();
      }
    });

    it('queues offline Markdown edits using the cached bytes ETag and shows the queued text on reopen', async () => {
      const rt = await createOfflinePreviewRuntime();
      try {
        const disk = new Map([['file:///durable/available-offline/Ideas.md', new TextEncoder().encode('# Stale disk copy')]]);
        const withEtagEnv = createFakeEnv({
          disk,
          offlineFiles: [{ ...offlineFile('itm_md', 'Ideas.md'), contentEtag: '"disk-v1"' }],
        });
        const itemWithNewerListing = driveFile('itm_md', 'Ideas.md', {
          path: 'Projects/Ideas.md',
          write_etag: '"newer-listing-etag"',
        });
        const firstRender = await renderPreview({
          item: itemWithNewerListing,
          env: withEtagEnv,
          isOffline: true,
          mobileRuntime: rt.mobileRuntime,
        });
        await screen.findByTestId('mock-md-editor');
        expect(mockEditorProps[mockEditorProps.length - 1]).toMatchObject({
          initialMarkdown: '# Stale disk copy',
          readOnly: false,
        });
        const editProps = mockEditorProps[mockEditorProps.length - 1]!;
        await act(async () => (editProps.onChangeMarkdown as (text: string) => void)('# Queued offline v2'));
        mockFlushMarkdown.mockResolvedValueOnce('# Queued offline v2');
        await fireEvent.press(screen.getByTestId('drive-md-preview-close'));
        await waitFor(async () => {
          const rows = await rt.durableStore.listPendingChangesForItem(driveItemQueueKey('itm_md'));
          expect(rows).toHaveLength(1);
          expect((rows[0]!.payload as DriveFileEditPayload).baseWriteEtag).toBe('"disk-v1"');
          expect((rows[0]!.payload as DriveFileEditPayload).inlineTextContent).toBe('# Queued offline v2');
        });
        await act(async () => {
          await firstRender.unmount();
        });

        await renderPreview({
          item: itemWithNewerListing,
          env: withEtagEnv,
          isOffline: true,
          mobileRuntime: rt.mobileRuntime,
        });
        await screen.findByTestId('mock-md-editor');
        expect(mockEditorProps[mockEditorProps.length - 1]).toMatchObject({
          initialMarkdown: '# Queued offline v2',
          readOnly: false,
        });
      } finally {
        await rt.cleanup();
      }
    });

    it('keeps the latest ETag across an online-to-offline transition mid-edit without rebuilding autosave', async () => {
      const rt = await createOfflinePreviewRuntime();
      try {
        const transitionItem = driveFile('itm_md_live', 'Live.md', { path: 'Projects/Live.md' });
        const transitionRender = await renderPreview({
          item: transitionItem,
          isOffline: false,
          mobileRuntime: rt.mobileRuntime,
          route: (method, path) => {
            if (method === 'GET' && path === '/api/v1/notes/itm_md_live') {
              return json({ ...noteDoc('# Online v1', '"v1"'), id: 'itm_md_live', name: 'Live.md' });
            }
            if (method === 'PUT' && path === '/api/v1/notes/itm_md_live') {
              return json({ ...saveResult('"v2"'), id: 'itm_md_live', name: 'Live.md' });
            }
            return undefined;
          },
        });
        await screen.findByTestId('mock-md-editor');
        const onlineProps = mockEditorProps[mockEditorProps.length - 1]!;
        await act(async () => (onlineProps.onChangeMarkdown as (text: string) => void)('# Online v2'));
        mockFlushMarkdown.mockResolvedValueOnce('# Online v2');
        await fireEvent.press(screen.getByTestId('drive-md-preview-close'));
        await waitFor(() =>
          expect(transitionRender.api.calls.filter((c) => c.method === 'PUT')).toHaveLength(1),
        );

        await act(async () => {
          await transitionRender.rerender(
            <SafeAreaProvider initialMetrics={SAFE_AREA}>
              <ThemeProvider initialMode="light">
                <QueryClientProvider client={transitionRender.queryClient}>
                  <MobileRuntimeProvider value={rt.mobileRuntime}>
                    <DrivePreviewEnvProvider value={transitionRender.env.env}>
                      <DrivePreviewHost
                        request={{ item: transitionItem, siblings: [transitionItem] }}
                        apiClient={transitionRender.api.apiClient}
                        isOffline
                        isAvailableOffline={false}
                        embedded={false}
                        onClose={transitionRender.onClose}
                        onNavigate={transitionRender.onNavigate}
                        onOpenDetails={transitionRender.onOpenDetails}
                      />
                    </DrivePreviewEnvProvider>
                  </MobileRuntimeProvider>
                </QueryClientProvider>
              </ThemeProvider>
            </SafeAreaProvider>,
          );
        });
        const offlineProps = mockEditorProps[mockEditorProps.length - 1]!;
        await act(async () => (offlineProps.onChangeMarkdown as (text: string) => void)('# Offline v3'));
        mockFlushMarkdown.mockResolvedValueOnce('# Offline v3');
        await fireEvent.press(screen.getByTestId('drive-md-preview-close'));
        await waitFor(async () => {
          const rows = await rt.durableStore.listPendingChangesForItem(driveItemQueueKey('itm_md_live'));
          expect(rows).toHaveLength(1);
          expect(rows[0]!.action).toBe(DRIVE_PENDING_ACTIONS.FILE_EDIT);
          expect((rows[0]!.payload as DriveFileEditPayload).baseWriteEtag).toBe('"v2"');
          expect((rows[0]!.payload as DriveFileEditPayload).inlineTextContent).toBe('# Offline v3');
        });
      } finally {
        await rt.cleanup();
      }
    });

    it('uses the dedicated overlay warm slot when embedded inside OverlayDetailHost', async () => {
      await renderPreview({
        item: md,
        embedded: true,
        route: (method, path) => {
          if (method === 'GET' && path === '/api/v1/notes/itm_md') return json(noteDoc('# Embedded', '"v1"'));
          return undefined;
        },
      });

      await screen.findByTestId('mock-md-editor');
      expect(mockEditorProps[mockEditorProps.length - 1]).toMatchObject({
        initialMarkdown: '# Embedded',
        hostSlot: 'overlay',
        framed: false,
      });
    });

    it('hands bottom safe area to the formatting bar with zero closed gap, suppresses underlying shell chrome, and avoids nesting a duplicate KeyboardProvider inside the Modal', async () => {
      const keyboardController = jest.requireMock('react-native-keyboard-controller') as {
        useKeyboardState: jest.Mock;
      };
      const prevKeyboardImpl = keyboardController.useKeyboardState.getMockImplementation();

      function ShellTabBarStub() {
        useRegisterBottomChromeInset('tab-bar', 84, { consumesBottomSafeArea: true });
        return null;
      }

      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
      queryClients.push(queryClient);
      const api = createApi((method, path) =>
        method === 'GET' && path === '/api/v1/notes/itm_md' ? json(noteDoc('# Standalone', '"v1"')) : undefined,
      );
      const env = createFakeEnv();

      try {
        // 1. Keyboard closed: formatting bar owns insets.bottom (20pt) internally so it sits flush with zero bottom gap.
        keyboardController.useKeyboardState.mockImplementation((selector?: (s: { isVisible: boolean; height: number }) => unknown) => {
          const state = { isVisible: false, height: 0 };
          return selector ? selector(state) : state;
        });

        const view = await render(
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <ThemeProvider initialMode="light">
              <BottomChromeInsetProvider height={84} consumesBottomSafeArea>
                <ShellTabBarStub />
                <QueryClientProvider client={queryClient}>
                  <DrivePreviewEnvProvider value={env.env}>
                    <DrivePreviewHost
                      request={{ item: md, siblings: [md] }}
                      apiClient={api.apiClient}
                      isOffline={false}
                      isAvailableOffline={false}
                      onClose={jest.fn()}
                      onNavigate={jest.fn()}
                      onOpenDetails={jest.fn()}
                    />
                  </DrivePreviewEnvProvider>
                </QueryClientProvider>
              </BottomChromeInsetProvider>
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        await screen.findByTestId('mock-md-editor');

        // Modal must NOT nest a second KeyboardProvider (root KeyboardProvider handles Modals via ModalAttachedWatcher on Android).
        const modal = screen.getByTestId('drive-md-preview-modal');
        const hasDescendantType = (node: unknown, targetType: string): boolean => {
          if (!node || typeof node !== 'object') return false;
          const el = node as { type?: unknown; children?: readonly unknown[] };
          if (el.type === targetType) return true;
          return (el.children ?? []).some((child) => hasDescendantType(child, targetType));
        };
        expect(hasDescendantType(modal, 'KeyboardProvider')).toBe(false);
        expect(modal.props.statusBarTranslucent).toBeUndefined();

        // PreviewFrame SafeAreaView omits the bottom edge so no blank gap renders below the formatting bar.
        const safeArea = screen.getByTestId('drive-md-preview');
        expect(safeArea.props.edges).toEqual({
          top: 'additive',
          left: 'additive',
          right: 'additive',
          bottom: 'off',
        });

        // BottomChromeInsetProvider resets to height=0, consumesBottomSafeArea=false, and isOverlayLayer suppresses the 84pt tab bar.
        expect(mockEditorBottomChromeInsets[mockEditorBottomChromeInsets.length - 1]).toEqual({
          height: 0,
          consumesBottomSafeArea: false,
        });
        expect(mockEditorRegisteredInsets[mockEditorRegisteredInsets.length - 1]?.totalHeight).toBe(0);

        const barClosedStyle = StyleSheet.flatten(screen.getByTestId('mock-md-formatting-bar').props.style);
        expect(barClosedStyle.paddingBottom).toBe(SAFE_AREA.insets.bottom);
        expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
          closed: 0,
          opened: 0,
        });

        // 2. Keyboard open: closed bottom padding collapses to 0 and KeyboardStickyView tracks flush above the keyboard.
        keyboardController.useKeyboardState.mockImplementation((selector?: (s: { isVisible: boolean; height: number }) => unknown) => {
          const state = { isVisible: true, height: 336 };
          return selector ? selector(state) : state;
        });

        await view.rerender(
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <ThemeProvider initialMode="light">
              <BottomChromeInsetProvider height={84} consumesBottomSafeArea>
                <ShellTabBarStub />
                <QueryClientProvider client={queryClient}>
                  <DrivePreviewEnvProvider value={env.env}>
                    <DrivePreviewHost
                      request={{ item: md, siblings: [md] }}
                      apiClient={api.apiClient}
                      isOffline={false}
                      isAvailableOffline={false}
                      onClose={jest.fn()}
                      onNavigate={jest.fn()}
                      onOpenDetails={jest.fn()}
                    />
                  </DrivePreviewEnvProvider>
                </QueryClientProvider>
              </BottomChromeInsetProvider>
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const barOpenStyle = StyleSheet.flatten(screen.getByTestId('mock-md-formatting-bar').props.style);
        expect(barOpenStyle.paddingBottom).toBe(0);
        expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
          closed: 0,
          opened: 0,
        });
      } finally {
        if (prevKeyboardImpl) {
          keyboardController.useKeyboardState.mockImplementation(prevKeyboardImpl);
        }
      }
    });

    it('preserves enclosing BottomChromeInsetProvider when .md preview is embedded inside OverlayDetailHost', async () => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
      queryClients.push(queryClient);
      const api = createApi((method, path) =>
        method === 'GET' && path === '/api/v1/notes/itm_md' ? json(noteDoc('# Embedded', '"v1"')) : undefined,
      );
      const env = createFakeEnv();

      await render(
        <SafeAreaProvider initialMetrics={SAFE_AREA}>
          <ThemeProvider initialMode="light">
            <BottomChromeInsetProvider height={20} consumesBottomSafeArea isOverlayLayer>
              <QueryClientProvider client={queryClient}>
                <DrivePreviewEnvProvider value={env.env}>
                  <DrivePreviewHost
                    request={{ item: md, siblings: [md] }}
                    apiClient={api.apiClient}
                    isOffline={false}
                    isAvailableOffline={false}
                    embedded
                    onClose={jest.fn()}
                    onNavigate={jest.fn()}
                    onOpenDetails={jest.fn()}
                  />
                </DrivePreviewEnvProvider>
              </QueryClientProvider>
            </BottomChromeInsetProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await screen.findByTestId('mock-md-editor');
      expect(screen.queryByTestId('drive-md-preview-modal')).toBeNull();
      expect(mockEditorBottomChromeInsets[mockEditorBottomChromeInsets.length - 1]).toEqual({
        height: 20,
        consumesBottomSafeArea: true,
      });
    });

    it('saves pending edits before Move to Trash and does not fire a stale PUT on unmount', async () => {
      const callOrder: string[] = [];
      const onTrash = jest.fn(async () => {
        callOrder.push('trash');
        screen.unmount();
        return true;
      });
      const { api } = await renderPreview({
        item: md,
        itemActions: { onTrash },
        route: (method, path) => {
          if (method === 'GET' && path === '/api/v1/notes/itm_md') return json(noteDoc('base', '"v1"'));
          if (method === 'PUT' && path === '/api/v1/notes/itm_md') {
            callOrder.push('put');
            return json(saveResult('"v2"'));
          }
          return undefined;
        },
      });

      await screen.findByTestId('mock-md-editor');
      const props = mockEditorProps[mockEditorProps.length - 1]!;
      await act(async () => (props.onChangeMarkdown as (text: string) => void)('latest unsaved edits'));
      mockFlushMarkdown.mockResolvedValueOnce('latest unsaved edits');

      await fireEvent.press(screen.getByTestId('drive-md-preview-more'));
      await fireEvent.press(await screen.findByTestId('drive-md-preview-more-sheet-action-trash'));

      await waitFor(() => expect(onTrash).toHaveBeenCalledTimes(1));
      expect(callOrder).toEqual(['put', 'trash']);
      const puts = api.calls.filter((call) => call.method === 'PUT');
      expect(puts).toHaveLength(1);
      expect(JSON.parse(puts[0]!.body!)).toEqual({ content: 'latest unsaved edits' });
    });
  });

  it('still lets a registered renderer take over a file type', async () => {
    registerDrivePreviewRenderer(({ request }) => (request.item.name.endsWith('.jpg') ? <Text>Custom viewer</Text> : null), {
      priority: 1,
    });
    await renderPreview({ item: driveFile('itm_a', 'Beach.jpg') });
    expect(screen.getByText('Custom viewer')).toBeTruthy();
    expect(screen.queryByTestId('drive-image-preview')).toBeNull();
  });

  it('offers Share file…, Share Link (when enabled), and a full ⋯ ActionSheet menu on PreviewFrame', async () => {
    const note = driveFile('itm_txt', 'Brief.txt', { starred: false });
    const fetchImpl = jest.fn(async () => fakeResponse({ status: 200, body: 'Hello Drive' }));
    const env = createFakeEnv({ fetchImpl });
    const itemActions: DrivePreviewItemActions = {
      onRename: jest.fn(),
      onMove: jest.fn(),
      onCopy: jest.fn(),
      onToggleStar: jest.fn(),
      onToggleAvailableOffline: jest.fn(),
      onShareLink: jest.fn(),
      onAddToTasks: jest.fn(),
      onTrash: jest.fn(),
      sharingAvailable: true,
    };

    await renderPreview({
      item: note,
      env,
      isAvailableOffline: false,
      itemActions,
      route: (method, path) =>
        path === '/api/v1/drive/items/itm_txt/metadata'
          ? json(metadataFor(note, { handler: 'text', category: 'text' }))
          : undefined,
    });

    // Toolbar exposes Share file…, Share Link, Details, and ⋯ More.
    expect(await screen.findByTestId('drive-text-preview-share')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-share-link')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-text-preview-share-link'));
    expect(itemActions.onShareLink).toHaveBeenCalledWith(note);

    // Open ⋯ ActionSheet and verify all Drive item actions are present.
    await fireEvent.press(screen.getByTestId('drive-text-preview-more'));
    expect(await screen.findByTestId('drive-text-preview-more-sheet')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-rename')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-move')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-copy')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-star')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-offline')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-share-file')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-share-link')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-add-to-tasks')).toBeTruthy();
    expect(screen.getByTestId('drive-text-preview-more-sheet-action-trash')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-text-preview-more-sheet-action-rename'));
    expect(itemActions.onRename).toHaveBeenCalledWith(note);

    await fireEvent.press(screen.getByTestId('drive-text-preview-more'));
    await fireEvent.press(await screen.findByTestId('drive-text-preview-more-sheet-action-trash'));
    expect(itemActions.onTrash).toHaveBeenCalledWith(note);
  });

  it('hides Share Link on PreviewFrame toolbar and ⋯ menu when sharingAvailable is false, and supports cancelling uncached Share file… downloads', async () => {
    const file = driveFile('itm_big', 'Archive.txt', { size_bytes: 50_000 });
    const fetchImpl = jest.fn(async () => fakeResponse({ status: 200, body: 'preview text' }));
    let aborted = false;
    const downloadToCache = jest.fn(
      (input: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => {
            aborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const env = createFakeEnv({ fetchImpl, downloadToCache });

    await renderPreview({
      item: file,
      env,
      itemActions: {
        onRename: jest.fn(),
        onShareLink: jest.fn(),
        sharingAvailable: false,
      },
      route: (method, path) =>
        path === '/api/v1/drive/items/itm_big/metadata'
          ? json(metadataFor(file, { handler: 'text', category: 'text' }))
          : undefined,
    });

    await screen.findByTestId('drive-text-preview-share');
    expect(screen.queryByTestId('drive-text-preview-share-link')).toBeNull();

    await fireEvent.press(screen.getByTestId('drive-text-preview-more'));
    expect(await screen.findByTestId('drive-text-preview-more-sheet')).toBeTruthy();
    expect(screen.queryByTestId('drive-text-preview-more-sheet-action-share-link')).toBeNull();

    await fireEvent.press(screen.getByTestId('drive-text-preview-more-sheet-action-share-file'));
    expect(await screen.findByTestId('drive-share-progress-sheet')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-share-progress-cancel'));
    await waitFor(() => expect(screen.queryByTestId('drive-share-progress-sheet')).toBeNull());
    expect(aborted).toBe(true);
    expect(mockSharing.shareAsync).not.toHaveBeenCalled();
  });
});
