import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Check, Minus, Plus, RotateCcw, X } from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Circle, Defs, Mask, Rect } from 'react-native-svg';
import { scheduleOnRN } from 'react-native-worklets';

import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  CONTACT_PHOTO_MAX_SCALE,
  CONTACT_PHOTO_MIN_SCALE,
  clampCropScale,
  clampCropTranslation,
  computeBaseCoverSize,
  computeDoubleTapCropTransform,
  computeInteractivePhotoCropRect,
  computePinchCropTransform,
  normalizePositivePhotoDimension,
  type CropTransformState,
} from './contact-photo-crop-math';

export interface PickedContactPhotoAsset {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

export interface CroppedContactPhoto {
  readonly dataUri: string;
  readonly width: number;
  readonly height: number;
}

export interface PhotoManipulatorLike {
  readonly manipulate: (uri: string) => {
    readonly crop: (rect: {
      originX: number;
      originY: number;
      width: number;
      height: number;
    }) => {
      readonly resize: (size: { width?: number; height?: number }) => {
        readonly renderAsync: () => Promise<{
          readonly saveAsync: (options?: {
            format?: SaveFormat;
            compress?: number;
            base64?: boolean;
          }) => Promise<{
            readonly uri: string;
            readonly width: number;
            readonly height: number;
            readonly base64?: string;
          }>;
        }>;
      };
    };
  };
}

const CROP_SPRING_CONFIG = {
  damping: 22,
  stiffness: 260,
  mass: 0.9,
} as const;

function writeSharedValue<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

/**
 * Exports the exact user-chosen square crop rectangle (`<= 512×512` JPEG,
 * never upscaling) via `expo-image-manipulator`.
 */
export async function exportInteractiveContactPhotoCrop(
  asset: PickedContactPhotoAsset,
  transform: CropTransformState,
  viewportSize: number,
  manipulator: PhotoManipulatorLike = ImageManipulator,
): Promise<CroppedContactPhoto> {
  const safeImageWidth = normalizePositivePhotoDimension(asset.width);
  const safeImageHeight = normalizePositivePhotoDimension(asset.height);
  const plan = computeInteractivePhotoCropRect({
    imageWidth: safeImageWidth,
    imageHeight: safeImageHeight,
    viewportSize,
    scale: transform.scale,
    translateX: transform.translateX,
    translateY: transform.translateY,
  });

  const rendered = await manipulator
    .manipulate(asset.uri)
    .crop({
      originX: plan.originX,
      originY: plan.originY,
      width: plan.width,
      height: plan.height,
    })
    .resize({ width: plan.targetSize, height: plan.targetSize })
    .renderAsync();

  const saved = await rendered.saveAsync({
    format: SaveFormat.JPEG,
    compress: 0.85,
    base64: true,
  });

  if (!saved.base64) {
    throw new Error('Could not encode cropped contact photo.');
  }

  return {
    dataUri: `data:image/jpeg;base64,${saved.base64}`,
    width: saved.width,
    height: saved.height,
  };
}

export interface ContactPhotoCropModalProps {
  readonly visible: boolean;
  readonly asset: PickedContactPhotoAsset | null;
  readonly manipulator?: PhotoManipulatorLike;
  readonly onCancel: () => void;
  readonly onConfirm: (cropped: CroppedContactPhoto) => void;
}

function ContactPhotoCropContent({
  asset,
  manipulator,
  onCancel,
  onConfirm,
}: {
  readonly asset: PickedContactPhotoAsset;
  readonly manipulator: PhotoManipulatorLike;
  readonly onCancel: () => void;
  readonly onConfirm: (cropped: CroppedContactPhoto) => void;
}) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const viewportSize = useMemo(
    () => Math.max(220, Math.min(Math.floor(layout.windowWidth - 48), 320)),
    [layout.windowWidth],
  );

  const imageWidth = normalizePositivePhotoDimension(asset.width);
  const imageHeight = normalizePositivePhotoDimension(asset.height);

  const baseSize = useMemo(
    () => computeBaseCoverSize(imageWidth, imageHeight, viewportSize),
    [imageHeight, imageWidth, viewportSize],
  );

  // `targetScale` tracks the logical zoom target (unaffected by in-flight spring frames),
  // while `prevPinchScale`, `prevPanX`, `prevPanY` track incremental deltas so simultaneous
  // pinch + pan and 2->1 finger lifts never jump or double-count translation.
  const scale = useSharedValue(CONTACT_PHOTO_MIN_SCALE);
  const targetScale = useSharedValue(CONTACT_PHOTO_MIN_SCALE);
  const prevPinchScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const prevPanX = useSharedValue(0);
  const prevPanY = useSharedValue(0);

  const [transform, setTransform] = useState<CropTransformState>({
    scale: CONTACT_PHOTO_MIN_SCALE,
    translateX: 0,
    translateY: 0,
  });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const syncTransformToJs = useCallback(
    (nextScale: number, nextX: number, nextY: number) => {
      setTransform({
        scale: nextScale,
        translateX: nextX,
        translateY: nextY,
      });
    },
    [],
  );

  const applyDiscreteTransform = useCallback(
    (nextScale: number, nextX: number, nextY: number) => {
      const clampedScale = clampCropScale(nextScale);
      const clampedPan = clampCropTranslation({
        translateX: nextX,
        translateY: nextY,
        scale: clampedScale,
        imageWidth,
        imageHeight,
        viewportSize,
      });
      writeSharedValue(scale, withSpring(clampedScale, CROP_SPRING_CONFIG));
      writeSharedValue(targetScale, clampedScale);
      writeSharedValue(translateX, withSpring(clampedPan.translateX, CROP_SPRING_CONFIG));
      writeSharedValue(translateY, withSpring(clampedPan.translateY, CROP_SPRING_CONFIG));
      syncTransformToJs(clampedScale, clampedPan.translateX, clampedPan.translateY);
    },
    [
      imageHeight,
      imageWidth,
      scale,
      syncTransformToJs,
      targetScale,
      translateX,
      translateY,
      viewportSize,
    ],
  );

  const composedGesture = useMemo(() => {
    const pinchGesture = Gesture.Pinch()
      .withTestId('contact-photo-crop-pinch')
      .onStart(() => {
        'worklet';
        writeSharedValue(prevPinchScale, 1);
      })
      .onUpdate((event) => {
        'worklet';
        const stepFactor =
          prevPinchScale.value > 0 && Number.isFinite(event.scale) && event.scale > 0
            ? event.scale / prevPinchScale.value
            : 1;
        if (Number.isFinite(event.scale) && event.scale > 0) {
          writeSharedValue(prevPinchScale, event.scale);
        }
        const next = computePinchCropTransform({
          startScale: targetScale.value,
          startTranslateX: translateX.value,
          startTranslateY: translateY.value,
          gestureScale: stepFactor,
          focalX: event.focalX,
          focalY: event.focalY,
          imageWidth,
          imageHeight,
          viewportSize,
        });
        writeSharedValue(scale, next.scale);
        writeSharedValue(targetScale, next.scale);
        writeSharedValue(translateX, next.translateX);
        writeSharedValue(translateY, next.translateY);
      })
      .onEnd(() => {
        'worklet';
        writeSharedValue(prevPinchScale, 1);
        const finalScale = clampCropScale(targetScale.value);
        const clamped = clampCropTranslation({
          translateX: translateX.value,
          translateY: translateY.value,
          scale: finalScale,
          imageWidth,
          imageHeight,
          viewportSize,
        });
        writeSharedValue(scale, withSpring(finalScale, CROP_SPRING_CONFIG));
        writeSharedValue(targetScale, finalScale);
        writeSharedValue(translateX, withSpring(clamped.translateX, CROP_SPRING_CONFIG));
        writeSharedValue(translateY, withSpring(clamped.translateY, CROP_SPRING_CONFIG));
        scheduleOnRN(syncTransformToJs, finalScale, clamped.translateX, clamped.translateY);
      })
      .onFinalize(() => {
        'worklet';
        writeSharedValue(prevPinchScale, 1);
      });

    const panGesture = Gesture.Pan()
      .withTestId('contact-photo-crop-pan')
      .minPointers(1)
      .maxPointers(2)
      .onStart(() => {
        'worklet';
        writeSharedValue(prevPanX, 0);
        writeSharedValue(prevPanY, 0);
      })
      .onUpdate((event) => {
        'worklet';
        const dx = event.translationX - prevPanX.value;
        const dy = event.translationY - prevPanY.value;
        writeSharedValue(prevPanX, event.translationX);
        writeSharedValue(prevPanY, event.translationY);
        const clamped = clampCropTranslation({
          translateX: translateX.value + dx,
          translateY: translateY.value + dy,
          scale: targetScale.value,
          imageWidth,
          imageHeight,
          viewportSize,
        });
        writeSharedValue(translateX, clamped.translateX);
        writeSharedValue(translateY, clamped.translateY);
      })
      .onEnd(() => {
        'worklet';
        writeSharedValue(prevPanX, 0);
        writeSharedValue(prevPanY, 0);
        const clamped = clampCropTranslation({
          translateX: translateX.value,
          translateY: translateY.value,
          scale: targetScale.value,
          imageWidth,
          imageHeight,
          viewportSize,
        });
        writeSharedValue(translateX, withSpring(clamped.translateX, CROP_SPRING_CONFIG));
        writeSharedValue(translateY, withSpring(clamped.translateY, CROP_SPRING_CONFIG));
        scheduleOnRN(syncTransformToJs, targetScale.value, clamped.translateX, clamped.translateY);
      })
      .onFinalize(() => {
        'worklet';
        writeSharedValue(prevPanX, 0);
        writeSharedValue(prevPanY, 0);
      });

    const doubleTapGesture = Gesture.Tap()
      .numberOfTaps(2)
      .withTestId('contact-photo-crop-double-tap')
      .onEnd((event, success) => {
        'worklet';
        if (!success) {
          return;
        }
        const next = computeDoubleTapCropTransform({
          currentScale: targetScale.value,
          tapX: event.x,
          tapY: event.y,
          imageWidth,
          imageHeight,
          viewportSize,
        });
        writeSharedValue(scale, withSpring(next.scale, CROP_SPRING_CONFIG));
        writeSharedValue(targetScale, next.scale);
        writeSharedValue(translateX, withSpring(next.translateX, CROP_SPRING_CONFIG));
        writeSharedValue(translateY, withSpring(next.translateY, CROP_SPRING_CONFIG));
        scheduleOnRN(syncTransformToJs, next.scale, next.translateX, next.translateY);
      });

    return Gesture.Simultaneous(pinchGesture, panGesture, doubleTapGesture);
  }, [
    imageHeight,
    imageWidth,
    prevPanX,
    prevPanY,
    prevPinchScale,
    scale,
    syncTransformToJs,
    targetScale,
    translateX,
    translateY,
    viewportSize,
  ]);

  const animatedImageStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  const handleConfirm = useCallback(async () => {
    if (exporting) {
      return;
    }
    setExporting(true);
    setExportError(null);
    try {
      const cropped = await exportInteractiveContactPhotoCrop(
        asset,
        transform,
        viewportSize,
        manipulator,
      );
      onConfirm(cropped);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Could not crop photo.');
    } finally {
      setExporting(false);
    }
  }, [asset, exporting, manipulator, onConfirm, transform, viewportSize]);

  const circleRadius = viewportSize / 2 - 2;
  const halfViewport = viewportSize / 2;

  return (
    <GestureHandlerRootView
      testID="contact-photo-crop-modal"
      style={[
        styles.root,
        {
          backgroundColor: '#0B0D10',
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
    >
      {/* Top bar */}
      <View style={[styles.header, { paddingHorizontal: spacing.md }]}>
        <Pressable
          testID="contact-photo-crop-cancel"
          disabled={exporting}
          onPress={onCancel}
          accessibilityRole="button"
          accessibilityLabel="Cancel crop"
          style={styles.headerBtn}
        >
          <X size={18} color="#F3F4F6" strokeWidth={2} />
          <Text style={[typography.body, { color: '#F3F4F6' }]}>Cancel</Text>
        </Pressable>

        <Text style={[typography.heading, { color: '#F9FAFB' }]}>Move and scale</Text>

        <Pressable
          testID="contact-photo-crop-confirm"
          disabled={exporting}
          onPress={() => void handleConfirm()}
          accessibilityRole="button"
          accessibilityLabel="Use photo"
          accessibilityState={{ disabled: exporting }}
          style={[
            styles.confirmBtn,
            {
              borderRadius: radii.sm,
              backgroundColor: colors.accent,
              opacity: exporting ? 0.6 : 1,
            },
          ]}
        >
          {exporting ? (
            <ActivityIndicator size="small" color={colors.accentFg} />
          ) : (
            <>
              <Check size={15} color={colors.accentFg} strokeWidth={2.2} />
              <Text
                style={[
                  typography.caption,
                  { color: colors.accentFg, fontWeight: '600' },
                ]}
              >
                Use photo
              </Text>
            </>
          )}
        </Pressable>
      </View>

      {/* Interactive pinch/pan/double-tap square crop viewport + circular guide */}
      <View style={styles.stage}>
        <GestureDetector gesture={composedGesture}>
          <View
            testID="contact-photo-crop-viewport"
            style={[
              styles.viewport,
              {
                width: viewportSize,
                height: viewportSize,
              },
            ]}
          >
            <Animated.Image
              testID="contact-photo-crop-image"
              source={{ uri: asset.uri }}
              resizeMode="cover"
              style={[
                {
                  width: baseSize.width,
                  height: baseSize.height,
                },
                animatedImageStyle,
              ]}
            />

            {/* Circular avatar framing guide overlay */}
            <View
              pointerEvents="none"
              testID="contact-photo-crop-circle-guide"
              style={StyleSheet.absoluteFill}
            >
              <Svg width={viewportSize} height={viewportSize}>
                <Defs>
                  <Mask id="contactPhotoCropCircleMask">
                    <Rect width={viewportSize} height={viewportSize} fill="#FFFFFF" />
                    <Circle cx={halfViewport} cy={halfViewport} r={circleRadius} fill="#000000" />
                  </Mask>
                </Defs>
                <Rect
                  width={viewportSize}
                  height={viewportSize}
                  fill="rgba(0, 0, 0, 0.56)"
                  mask="url(#contactPhotoCropCircleMask)"
                />
                <Circle
                  cx={halfViewport}
                  cy={halfViewport}
                  r={circleRadius}
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.9)"
                  strokeWidth={1.5}
                />
              </Svg>
            </View>

            {/* 1px hairline border rendered as an overlay so inner crop viewport stays exact */}
            <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.viewportBorder]} />
          </View>
        </GestureDetector>

        <Text style={[typography.caption, styles.helperCopy, { color: '#D1D5DB' }]}>
          Pinch to zoom, drag to position, or double-tap to zoom in.
        </Text>

        {/* Accessible zoom / reset controls */}
        <View style={styles.controlsRow}>
          <Pressable
            testID="contact-photo-crop-zoom-out"
            disabled={exporting || transform.scale <= CONTACT_PHOTO_MIN_SCALE + 0.01}
            onPress={() =>
              applyDiscreteTransform(
                transform.scale - 0.5,
                transform.translateX,
                transform.translateY,
              )
            }
            accessibilityRole="button"
            accessibilityLabel="Zoom out"
            style={[
              styles.controlBtn,
              {
                borderRadius: radii.pill,
                opacity:
                  exporting || transform.scale <= CONTACT_PHOTO_MIN_SCALE + 0.01 ? 0.4 : 1,
              },
            ]}
          >
            <Minus size={15} color="#F9FAFB" strokeWidth={2.1} />
          </Pressable>

          <Pressable
            testID="contact-photo-crop-reset"
            disabled={exporting}
            onPress={() => applyDiscreteTransform(CONTACT_PHOTO_MIN_SCALE, 0, 0)}
            accessibilityRole="button"
            accessibilityLabel="Reset zoom and position"
            style={[styles.resetBtn, { borderRadius: radii.pill }]}
          >
            <RotateCcw size={13} color="#F9FAFB" strokeWidth={2} />
            <Text style={[typography.caption, { color: '#F9FAFB', fontWeight: '600' }]}>
              {`${transform.scale.toFixed(1)}×`}
            </Text>
          </Pressable>

          <Pressable
            testID="contact-photo-crop-zoom-in"
            disabled={exporting || transform.scale >= CONTACT_PHOTO_MAX_SCALE - 0.01}
            onPress={() =>
              applyDiscreteTransform(
                transform.scale + 0.5,
                transform.translateX,
                transform.translateY,
              )
            }
            accessibilityRole="button"
            accessibilityLabel="Zoom in"
            style={[
              styles.controlBtn,
              {
                borderRadius: radii.pill,
                opacity:
                  exporting || transform.scale >= CONTACT_PHOTO_MAX_SCALE - 0.01 ? 0.4 : 1,
              },
            ]}
          >
            <Plus size={15} color="#F9FAFB" strokeWidth={2.1} />
          </Pressable>
        </View>

        {exportError ? (
          <Text
            testID="contact-photo-crop-error"
            style={[typography.caption, { color: colors.statusErr, textAlign: 'center' }]}
          >
            {exportError}
          </Text>
        ) : null}
      </View>
    </GestureHandlerRootView>
  );
}

/**
 * Interactive UI-thread Contact photo cropper modal (#1111):
 * - Native `Gesture.Pinch` (1×–4×) + `Gesture.Pan` + `Gesture.Tap` (`numberOfTaps(2)`)
 *   running on Reanimated shared values with clamped cover-fit bounds.
 * - Circular avatar framing guide overlaid over the square crop viewport.
 * - Accessible zoom/reset controls alongside touch gestures.
 * - Exports the exact user-chosen square crop rect (`<= 512×512` JPEG).
 */
export function ContactPhotoCropModal({
  visible,
  asset,
  manipulator = ImageManipulator,
  onCancel,
  onConfirm,
}: ContactPhotoCropModalProps) {
  if (!visible || !asset) {
    return null;
  }

  return (
    <Modal
      visible={visible}
      transparent={false}
      animationType="slide"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onCancel}
    >
      <ContactPhotoCropContent
        key={`${asset.uri}:${asset.width}x${asset.height}`}
        asset={asset}
        manipulator={manipulator}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'space-between',
  },
  header: {
    height: 54,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255, 255, 255, 0.14)',
  },
  headerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
    minWidth: 68,
  },
  confirmBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 7,
    minHeight: 34,
  },
  stage: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    gap: 18,
  },
  viewport: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#111827',
  },
  viewportBorder: {
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
  },
  helperCopy: {
    textAlign: 'center',
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  controlBtn: {
    width: 36,
    height: 36,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.28)',
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  resetBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    height: 36,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.28)',
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
  },
});
