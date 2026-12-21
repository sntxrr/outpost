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
  ReduceMotion,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import type { DrivePreviewRenderProps } from '../preview-host';
import type { DriveItem } from '../drive-logic';
import {
  IMAGE_DISMISS_ACTIVE_OFFSET_Y,
  IMAGE_DISMISS_CLOSE_SPRING_CONFIG,
  IMAGE_DISMISS_FAIL_OFFSET_X,
  IMAGE_DISMISS_SETTLE_SPRING_CONFIG,
  clampImageDismissSettleVelocity,
  computeImageDismissBackdropOpacity,
  computeImageDismissChromeOpacity,
  computeImageDismissCloseVelocity,
  computeImageDismissOffscreenY,
  computeImageDismissTranslateY,
  shouldDismissImageDrag,
} from './image-pager-dismiss-math';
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
  readonly zoomScaleSV: SharedValue<number>;
  readonly isPinchingSV: SharedValue<boolean>;
  readonly onZoomChange: (zoomed: boolean) => void;
  readonly onSingleTap: () => void;
  readonly testID: string;
}

/** Pinch, pan and double-tap zoom over one image (all on the UI thread). */
function ZoomableImage({
  uri,
  width,
  height,
  zoomScaleSV,
  isPinchingSV,
  onZoomChange,
  onSingleTap,
  testID,
}: ZoomableImageProps) {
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
        write(isPinchingSV, true);
        write(startScale, scale.value);
      })
      .onUpdate((event) => {
        'worklet';
        const next = clampZoom(startScale.value * event.scale);
        write(scale, next);
        write(zoomScaleSV, next);
        write(tx, clampPan(tx.value, next, width));
        write(ty, clampPan(ty.value, next, height));
      })
      .onEnd(() => {
        'worklet';
        if (scale.value < 1.05) {
          write(scale, withTiming(1));
          write(zoomScaleSV, 1);
          write(tx, withTiming(0));
          write(ty, withTiming(0));
          scheduleOnRN(reportZoom, false);
        } else {
          write(zoomScaleSV, scale.value);
          scheduleOnRN(reportZoom, true);
        }
      })
      .onFinalize(() => {
        'worklet';
        write(isPinchingSV, false);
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
        const nextScale = zoomIn ? DOUBLE_TAP_ZOOM : 1;
        write(scale, withTiming(nextScale));
        write(zoomScaleSV, nextScale);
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
  }, [
    height,
    isPinchingSV,
    onSingleTap,
    reportZoom,
    scale,
    startScale,
    startTx,
    startTy,
    testID,
    tx,
    ty,
    width,
    zoomScaleSV,
    zoomed,
  ]);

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
  readonly zoomScaleSV: SharedValue<number>;
  readonly isPinchingSV: SharedValue<boolean>;
  readonly onZoomChange: (zoomed: boolean) => void;
  readonly onSingleTap: () => void;
}

function ImagePage({
  item,
  width,
  height,
  apiClient,
  isOffline,
  zoomScaleSV,
  isPinchingSV,
  onZoomChange,
  onSingleTap,
}: ImagePageProps) {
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
        zoomScaleSV={zoomScaleSV}
        isPinchingSV={isPinchingSV}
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
  const [prevItemId, setPrevItemId] = useState(request.item.id);
  if (prevItemId !== request.item.id) {
    setPrevItemId(request.item.id);
    setZoomed(false);
  }
  const [chromeHidden, setChromeHidden] = useState(false);
  const [dismissCount, setDismissCount] = useState(0);
  const items = useMemo(() => imagePagerItems(request.item, request.siblings), [request.item, request.siblings]);
  const index = Math.max(0, items.findIndex((entry) => entry.id === request.item.id));
  const listRef = useRef<FlatList<DriveItem>>(null);
  const current = useDrivePreviewMetadata(apiClient, request.item, isOffline);
  const share = useDriveShare(env, request.item, { etag: current.data?.etag ?? null, isOffline });

  // UI-thread shared values for unzoomed vertical pan-down-to-dismiss.
  const zoomScaleSV = useSharedValue(1);
  const isPinchingSV = useSharedValue(false);
  const dismissTranslateY = useSharedValue(0);
  const viewportHeightSV = useSharedValue(Math.max(1, windowHeight));
  const isDraggingDismissSV = useSharedValue(false);
  const isDismissingSV = useSharedValue(false);
  const mountedSV = useSharedValue(true);

  useEffect(() => {
    write(mountedSV, true);
    return () => {
      write(mountedSV, false);
      cancelAnimation(dismissTranslateY);
    };
  }, [dismissTranslateY, mountedSV]);

  useEffect(() => {
    write(viewportHeightSV, Math.max(1, bodyHeight));
  }, [bodyHeight, viewportHeightSV]);

  // If the parent kept the viewer open after a dismiss completed, spring back to rest.
  useEffect(() => {
    if (dismissCount === 0) {
      return;
    }
    write(isDismissingSV, false);
    write(
      dismissTranslateY,
      withSpring(0, { ...IMAGE_DISMISS_SETTLE_SPRING_CONFIG, reduceMotion: ReduceMotion.System }),
    );
  }, [dismissCount, dismissTranslateY, isDismissingSV]);

  // Reset UI-thread zoom/pinch state whenever the active image changes (without clobbering
  // zoom on device rotation when `width` changes for the same image).
  useEffect(() => {
    write(zoomScaleSV, 1);
    write(isPinchingSV, false);
  }, [isPinchingSV, request.item.id, zoomScaleSV]);

  // Keep the list on the open item when it changes from outside (Details, rotation).
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: index * width, animated: false });
  }, [index, width]);

  const handleDismissFinished = useCallback(() => {
    if (!mountedSV.value) {
      return;
    }
    setDismissCount((n) => n + 1);
    onClose();
  }, [mountedSV, onClose]);

  const nativePagerGesture = useMemo(
    () => Gesture.Native().withTestId('drive-image-pager-native'),
    [],
  );

  const dismissPanGesture = useMemo(() => {
    const settleBack = (velocityY: number) => {
      'worklet';
      write(
        dismissTranslateY,
        withSpring(0, {
          ...IMAGE_DISMISS_SETTLE_SPRING_CONFIG,
          velocity: clampImageDismissSettleVelocity(velocityY),
          reduceMotion: ReduceMotion.System,
        }),
      );
    };

    return Gesture.Pan()
      .withTestId('drive-image-dismiss-pan')
      .enabled(!zoomed && !embedded)
      .maxPointers(1)
      .activeOffsetY(IMAGE_DISMISS_ACTIVE_OFFSET_Y)
      .failOffsetX([-IMAGE_DISMISS_FAIL_OFFSET_X, IMAGE_DISMISS_FAIL_OFFSET_X])
      .simultaneousWithExternalGesture(nativePagerGesture)
      .onStart(() => {
        'worklet';
        if (isDismissingSV.value || isPinchingSV.value || zoomScaleSV.value > 1.001) {
          return;
        }
        write(isDraggingDismissSV, true);
        cancelAnimation(dismissTranslateY);
      })
      .onUpdate((event) => {
        'worklet';
        if (!isDraggingDismissSV.value) {
          return;
        }
        if (isPinchingSV.value || zoomScaleSV.value > 1.001) {
          write(isDraggingDismissSV, false);
          settleBack(0);
          return;
        }
        write(dismissTranslateY, computeImageDismissTranslateY(event.translationY));
      })
      .onEnd((event, success) => {
        'worklet';
        if (!isDraggingDismissSV.value) {
          return;
        }
        write(isDraggingDismissSV, false);
        if (!success || isPinchingSV.value || zoomScaleSV.value > 1.001) {
          settleBack(event.velocityY);
          return;
        }
        const liveY = dismissTranslateY.value;
        if (
          shouldDismissImageDrag({
            translationY: liveY,
            velocityY: event.velocityY,
            viewportHeight: viewportHeightSV.value,
          })
        ) {
          write(isDismissingSV, true);
          const targetY = computeImageDismissOffscreenY(viewportHeightSV.value);
          const closeVelocity = computeImageDismissCloseVelocity(event.velocityY);
          write(
            dismissTranslateY,
            withSpring(
              targetY,
              {
                ...IMAGE_DISMISS_CLOSE_SPRING_CONFIG,
                velocity: closeVelocity,
                reduceMotion: ReduceMotion.System,
              },
              (finished) => {
                'worklet';
                if (finished) {
                  scheduleOnRN(handleDismissFinished);
                } else {
                  write(isDismissingSV, false);
                }
              },
            ),
          );
          return;
        }
        settleBack(event.velocityY);
      })
      .onFinalize(() => {
        'worklet';
        if (!isDraggingDismissSV.value) {
          return;
        }
        write(isDraggingDismissSV, false);
        settleBack(0);
      });
  }, [
    dismissTranslateY,
    embedded,
    handleDismissFinished,
    isDismissingSV,
    isDraggingDismissSV,
    isPinchingSV,
    nativePagerGesture,
    viewportHeightSV,
    zoomScaleSV,
    zoomed,
  ]);

  const stageAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: dismissTranslateY.value }],
  }));

  const backdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: computeImageDismissBackdropOpacity(dismissTranslateY.value, viewportHeightSV.value),
  }));

  const chromeAnimatedStyle = useAnimatedStyle(() => ({
    opacity: computeImageDismissChromeOpacity(dismissTranslateY.value),
  }));

  const onMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width));
      const target = items[Math.min(items.length - 1, Math.max(0, next))];
      if (target && target.id !== request.item.id) {
        write(zoomScaleSV, 1);
        write(isPinchingSV, false);
        setZoomed(false);
        onNavigate(target);
      }
    },
    [isPinchingSV, items, onNavigate, request.item.id, width, zoomScaleSV],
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
          zoomScaleSV={zoomScaleSV}
          isPinchingSV={isPinchingSV}
          onZoomChange={setZoomed}
          onSingleTap={toggleChrome}
        />
      ) : (
        <View style={{ width, height: bodyHeight }} />
      ),
    [apiClient, bodyHeight, index, isOffline, isPinchingSV, toggleChrome, width, zoomScaleSV],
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
      transparentBackdrop={!embedded}
      backdropAnimatedStyle={backdropAnimatedStyle}
      chromeAnimatedStyle={chromeAnimatedStyle}
      embedded={embedded}
      testID="drive-image-preview"
    >
      <GestureDetector gesture={dismissPanGesture}>
        <Animated.View
          testID="drive-image-stage"
          style={[styles.fill, stageAnimatedStyle]}
          onLayout={(event) => setBodyHeight(event.nativeEvent.layout.height)}
        >
          <GestureDetector gesture={nativePagerGesture}>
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
          </GestureDetector>
        </Animated.View>
      </GestureDetector>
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
