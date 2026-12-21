import { ImageOff, WifiOff } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  StyleSheet,
  useWindowDimensions,
  View,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import type { DrivePreviewRenderProps } from '../preview-host';
import type { DriveItem } from '../drive-logic';
import {
  describePreviewError,
  useDriveImage,
  useDrivePreviewMetadata,
  useDriveShare,
  useMetadataGate,
} from './preview-hooks';
import { useDrivePreviewEnv } from './preview-env';
import { imagePagerItems, pickImageVariant } from './preview-kind';
import { PreviewFrame, PreviewMessage } from './PreviewFrame';

export const MAX_IMAGE_ZOOM = 5;
export const DOUBLE_TAP_ZOOM = 2.5;

export function clampZoom(scale: number): number {
  'worklet';
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_IMAGE_ZOOM, Math.max(1, scale));
}

/** Keeps a zoomed image covering its page: no panning past its edges. */
export function clampPan(translate: number, scale: number, size: number): number {
  'worklet';
  const max = Math.max(0, (size * (scale - 1)) / 2);
  return Math.min(max, Math.max(-max, translate));
}

function write<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

interface ZoomableImageProps {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly onZoomChange: (zoomed: boolean) => void;
  readonly onSingleTap: () => void;
  readonly testID: string;
}

/** Pinch, pan and double-tap zoom over one image (all on the UI thread). */
function ZoomableImage({ uri, width, height, onZoomChange, onSingleTap, testID }: ZoomableImageProps) {
  const scale = useSharedValue(1);
  const startScale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const startTx = useSharedValue(0);
  const startTy = useSharedValue(0);
  const [zoomed, setZoomed] = useState(false);

  const reportZoom = useCallback(
    (next: boolean) => {
      setZoomed(next);
      onZoomChange(next);
    },
    [onZoomChange],
  );

  const gesture = useMemo(() => {
    const pinch = Gesture.Pinch()
      .withTestId(`${testID}-pinch`)
      .onStart(() => {
        'worklet';
        write(startScale, scale.value);
      })
      .onUpdate((event) => {
        'worklet';
        const next = clampZoom(startScale.value * event.scale);
        write(scale, next);
        write(tx, clampPan(tx.value, next, width));
        write(ty, clampPan(ty.value, next, height));
      })
      .onEnd(() => {
        'worklet';
        if (scale.value < 1.05) {
          write(scale, withTiming(1));
          write(tx, withTiming(0));
          write(ty, withTiming(0));
          scheduleOnRN(reportZoom, false);
        } else {
          scheduleOnRN(reportZoom, true);
        }
      });

    // Panning only while zoomed, so a plain swipe still pages between images.
    const pan = Gesture.Pan()
      .withTestId(`${testID}-pan`)
      .enabled(zoomed)
      .onStart(() => {
        'worklet';
        write(startTx, tx.value);
        write(startTy, ty.value);
      })
      .onUpdate((event) => {
        'worklet';
        write(tx, clampPan(startTx.value + event.translationX, scale.value, width));
        write(ty, clampPan(startTy.value + event.translationY, scale.value, height));
      });

    const doubleTap = Gesture.Tap()
      .withTestId(`${testID}-double-tap`)
      .numberOfTaps(2)
      .onEnd(() => {
        'worklet';
        const zoomIn = scale.value < 1.05;
        write(scale, withTiming(zoomIn ? DOUBLE_TAP_ZOOM : 1));
        write(tx, withTiming(0));
        write(ty, withTiming(0));
        scheduleOnRN(reportZoom, zoomIn);
      });

    const singleTap = Gesture.Tap()
      .withTestId(`${testID}-tap`)
      .numberOfTaps(1)
      .requireExternalGestureToFail(doubleTap)
      .onEnd(() => {
        'worklet';
        scheduleOnRN(onSingleTap);
      });

    return Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap));
  }, [height, onSingleTap, reportZoom, scale, startScale, startTx, startTy, testID, tx, ty, width, zoomed]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[{ width, height }, animatedStyle]}>
        <Image
          testID={testID}
          source={{ uri }}
          resizeMode="contain"
          style={styles.fill}
          accessibilityIgnoresInvertColors
        />
      </Animated.View>
    </GestureDetector>
  );
}

interface ImagePageProps {
  readonly item: DriveItem;
  readonly width: number;
  readonly height: number;
  readonly apiClient: DrivePreviewRenderProps['apiClient'];
  readonly isOffline: boolean;
  readonly onZoomChange: (zoomed: boolean) => void;
  readonly onSingleTap: () => void;
}

function ImagePage({ item, width, height, apiClient, isOffline, onZoomChange, onSingleTap }: ImagePageProps) {
  const env = useDrivePreviewEnv();
  const gate = useMetadataGate(env, apiClient, item, isOffline);
  const variant = pickImageVariant(gate.metadata.data);
  // The thumbnail shows at once while the full image loads (or while `202` is pending).
  const thumb = useDriveImage(env, item, { variant: 'thumbnail', etag: null, isOffline, enabled: true });
  const full = useDriveImage(env, item, { variant, etag: gate.etag, isOffline, enabled: gate.ready });

  const fullUri = full.data?.status === 'ready' ? full.data.uri : null;
  const thumbUri = thumb.data?.status === 'ready' ? thumb.data.uri : null;
  const uri = fullUri ?? thumbUri;
  const stillLoading = !fullUri && (full.isLoading || full.data?.status === 'pending' || !gate.ready);
  const testID = `drive-image-page-${item.id}`;

  let body: React.ReactNode;
  if (uri) {
    body = (
      <ZoomableImage
        uri={uri}
        width={width}
        height={height}
        onZoomChange={onZoomChange}
        onSingleTap={onSingleTap}
        testID={`${testID}-image`}
      />
    );
  } else if (stillLoading) {
    body = <ActivityIndicator testID={`${testID}-loading`} color="#ffffff" />;
  } else if (full.data?.status === 'unavailable') {
    body = (
      <PreviewMessage
        tone="media"
        icon={<WifiOff size={40} color="#ffffff" strokeWidth={1.4} />}
        title="Not saved on this device"
        detail="Connect to the internet, or mark it Available Offline, to see this photo."
        testID={`${testID}-offline`}
      />
    );
  } else {
    body = (
      <PreviewMessage
        tone="media"
        icon={<ImageOff size={40} color="#ffffff" strokeWidth={1.4} />}
        title="Couldn’t show this image"
        detail={full.error ? describePreviewError(full.error) : 'Try again in a moment, or share it to another app.'}
        testID={`${testID}-error`}
      />
    );
  }

  return (
    <View testID={testID} style={[styles.page, { width, height }]}>
      {body}
      {uri && stillLoading ? (
        <ActivityIndicator testID={`${testID}-upgrading`} color="#ffffff" style={styles.cornerSpinner} />
      ) : null}
    </View>
  );
}

/**
 * Full-screen image pager: swipe between the images in the folder, pinch or double-tap
 * to zoom, tap to hide the toolbar.
 */
export function ImagePagerPreview({
  request,
  apiClient,
  isOffline,
  isAvailableOffline,
  itemActions,
  onClose,
  onOpenDetails,
  onNavigate,
  embedded = false,
}: DrivePreviewRenderProps) {
  const env = useDrivePreviewEnv();
  const { width, height: windowHeight } = useWindowDimensions();
  const [bodyHeight, setBodyHeight] = useState(windowHeight);
  const [zoomed, setZoomed] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const items = useMemo(() => imagePagerItems(request.item, request.siblings), [request.item, request.siblings]);
  const index = Math.max(0, items.findIndex((entry) => entry.id === request.item.id));
  const listRef = useRef<FlatList<DriveItem>>(null);
  const current = useDrivePreviewMetadata(apiClient, request.item, isOffline);
  const share = useDriveShare(env, request.item, { etag: current.data?.etag ?? null, isOffline });

  // Keep the list on the open item when it changes from outside (Details, rotation).
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: index * width, animated: false });
  }, [index, width]);

  const onMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width));
      const target = items[Math.min(items.length - 1, Math.max(0, next))];
      if (target && target.id !== request.item.id) {
        setZoomed(false);
        onNavigate(target);
      }
    },
    [items, onNavigate, request.item.id, width],
  );

  const toggleChrome = useCallback(() => setChromeHidden((hidden) => !hidden), []);

  const renderItem = useCallback(
    ({ item, index: at }: ListRenderItemInfo<DriveItem>) =>
      Math.abs(at - index) <= 1 ? (
        <ImagePage
          item={item}
          width={width}
          height={bodyHeight}
          apiClient={apiClient}
          isOffline={isOffline}
          onZoomChange={setZoomed}
          onSingleTap={toggleChrome}
        />
      ) : (
        <View style={{ width, height: bodyHeight }} />
      ),
    [apiClient, bodyHeight, index, isOffline, toggleChrome, width],
  );

  return (
    <PreviewFrame
      item={request.item}
      tone="media"
      subtitle={items.length > 1 ? `${index + 1} of ${items.length}` : null}
      onClose={onClose}
      onOpenDetails={onOpenDetails}
      onShare={share.share}
      shareBusy={share.busy}
      shareProgress={share.progressState}
      onCancelShare={share.cancel}
      isOffline={isOffline}
      isAvailableOffline={isAvailableOffline}
      itemActions={itemActions}
      notice={share.notice}
      chromeHidden={chromeHidden}
      overlayChrome
      embedded={embedded}
      testID="drive-image-preview"
    >
      <View style={styles.fill} onLayout={(event) => setBodyHeight(event.nativeEvent.layout.height)}>
        <FlatList
          removeClippedSubviews={false}
          ref={listRef}
          testID="drive-image-pager"
          data={items}
          keyExtractor={(entry) => entry.id}
          renderItem={renderItem}
          extraData={index}
          horizontal
          pagingEnabled
          scrollEnabled={!zoomed && items.length > 1}
          showsHorizontalScrollIndicator={false}
          initialScrollIndex={index}
          getItemLayout={(_, at) => ({ length: width, offset: width * at, index: at })}
          initialNumToRender={1}
          windowSize={3}
          onMomentumScrollEnd={onMomentumScrollEnd}
        />
      </View>
    </PreviewFrame>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  page: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  cornerSpinner: {
    position: 'absolute',
    right: 16,
    bottom: 16,
  },
});
