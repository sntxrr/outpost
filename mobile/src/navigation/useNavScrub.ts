import { useCallback, useEffect, useState, type ComponentRef } from 'react';
import {
  PanResponder,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type PanResponderGestureState,
  type PanResponderInstance,
  type View,
} from 'react-native';

import type { AppId, ShellRouteDefinition } from './apps';
import type { LongPressNavItem } from './NavLabelOverlay';

export type ScrubAppItem = ShellRouteDefinition<AppId>;
export type ScrubAxis = 'horizontal' | 'vertical';

export interface ScrubBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ResolveScrubTargetInput {
  readonly bounds: ScrubBounds;
  readonly pageX: number;
  readonly pageY: number;
  readonly axis: ScrubAxis;
  readonly itemCount: number;
  readonly cancelDistance?: number;
}

/**
 * Pure hit-test mapping a touch coordinate `(pageX, pageY)` against a bar's
 * window bounds to the hovered item index, or `null` if the finger dragged
 * past `cancelDistance` perpendicular to the bar (cancelling the scrub).
 */
export function resolveScrubTarget({
  bounds,
  pageX,
  pageY,
  axis,
  itemCount,
  cancelDistance = 72,
}: ResolveScrubTargetInput): number | null {
  if (itemCount <= 0 || bounds.width <= 0 || bounds.height <= 0) {
    return null;
  }

  if (axis === 'horizontal') {
    const crossOffset =
      pageY < bounds.y
        ? bounds.y - pageY
        : pageY > bounds.y + bounds.height
          ? pageY - (bounds.y + bounds.height)
          : 0;
    if (crossOffset > cancelDistance) {
      return null;
    }
    const along = Math.min(bounds.width - 0.001, Math.max(0, pageX - bounds.x));
    const idx = Math.floor((along / bounds.width) * itemCount);
    return Math.min(itemCount - 1, Math.max(0, idx));
  }

  const crossOffset =
    pageX < bounds.x
      ? bounds.x - pageX
      : pageX > bounds.x + bounds.width
        ? pageX - (bounds.x + bounds.width)
        : 0;
  if (crossOffset > cancelDistance) {
    return null;
  }
  const along = Math.min(bounds.height - 0.001, Math.max(0, pageY - bounds.y));
  const idx = Math.floor((along / bounds.height) * itemCount);
  return Math.min(itemCount - 1, Math.max(0, idx));
}

export interface UseNavScrubOptions {
  readonly apps: readonly ScrubAppItem[];
  readonly axis: ScrubAxis;
  /** Allow starting a scrub immediately by sliding along the bar axis without holding first. */
  readonly allowImmediateSlide?: boolean;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onScrubPreview: (
    item: LongPressNavItem | null,
    options?: { readonly scrubbing: boolean },
  ) => void;
}

export interface UseNavScrubResult {
  readonly setContainerNode: (node: ComponentRef<typeof View> | null) => void;
  readonly hoveredAppId: AppId | null;
  readonly panHandlers: PanResponderInstance['panHandlers'];
  readonly handleContainerLayout: (event: LayoutChangeEvent) => void;
  readonly handleItemPressIn: () => void;
  readonly handleItemLongPress: (app: ScrubAppItem) => void;
  readonly handleItemPressOut: () => void;
}

const SLIDE_ACTIVATION_PT = 10;
const CANCEL_DISTANCE_PT = 72;

class NavScrubController {
  containerNode: ComponentRef<typeof View> | null = null;
  bounds: ScrubBounds | null = null;
  scrubActive = false;
  panCaptured = false;
  hoveredAppId: AppId | null = null;
  options: UseNavScrubOptions;
  setHovered: (id: AppId | null) => void;
  readonly panResponder: PanResponderInstance;

  constructor(options: UseNavScrubOptions, setHovered: (id: AppId | null) => void) {
    this.options = options;
    this.setHovered = setHovered;
    this.panResponder = PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponderCapture: (_evt, gestureState) =>
        this.shouldCaptureMove(gestureState),
      onPanResponderGrant: (evt) => this.handlePanGrant(evt),
      onPanResponderMove: (evt) => this.handlePanMove(evt),
      onPanResponderRelease: () => this.finishScrub(true),
      onPanResponderTerminate: () => this.finishScrub(false),
      onPanResponderTerminationRequest: () => false,
    });
  }

  setOptions(options: UseNavScrubOptions): void {
    this.options = options;
  }

  setContainerNode(node: ComponentRef<typeof View> | null): void {
    this.containerNode = node;
  }

  refreshBounds(): void {
    this.containerNode?.measureInWindow?.((x: number, y: number, width: number, height: number) => {
      if (width > 0 && height > 0) {
        this.bounds = { x, y, width, height };
      }
    });
  }

  updateHover(app: ScrubAppItem | null, scrubbing: boolean): void {
    const nextId = app?.id ?? null;
    if (this.hoveredAppId !== nextId) {
      this.hoveredAppId = nextId;
      this.setHovered(nextId);
      this.options.onScrubPreview(
        app ? { label: app.label, icon: app.icon } : null,
        { scrubbing },
      );
    }
  }

  finishScrub(commit: boolean): void {
    const targetId = this.hoveredAppId;
    this.scrubActive = false;
    this.panCaptured = false;
    this.hoveredAppId = null;
    this.setHovered(null);
    this.options.onScrubPreview(null, { scrubbing: false });
    if (commit && targetId) {
      this.options.onSelectApp(targetId);
    }
  }

  updateHoverFromEvent(evt: GestureResponderEvent): void {
    if (!this.bounds) {
      return;
    }
    const { apps, axis } = this.options;
    const idx = resolveScrubTarget({
      bounds: this.bounds,
      pageX: evt.nativeEvent.pageX,
      pageY: evt.nativeEvent.pageY,
      axis,
      itemCount: apps.length,
      cancelDistance: CANCEL_DISTANCE_PT,
    });
    this.updateHover(idx === null ? null : (apps[idx] ?? null), true);
  }

  shouldCaptureMove(gestureState: PanResponderGestureState): boolean {
    if (this.scrubActive) {
      return true;
    }
    if (!this.options.allowImmediateSlide) {
      return false;
    }
    const absDx = Math.abs(gestureState.dx);
    const absDy = Math.abs(gestureState.dy);
    if (this.options.axis === 'horizontal') {
      return absDx >= SLIDE_ACTIVATION_PT && absDx > absDy;
    }
    return absDy >= SLIDE_ACTIVATION_PT && absDy > absDx;
  }

  handlePanGrant(evt: GestureResponderEvent): void {
    this.panCaptured = true;
    this.scrubActive = true;
    this.refreshBounds();
    this.updateHoverFromEvent(evt);
  }

  handlePanMove(evt: GestureResponderEvent): void {
    if (!this.scrubActive) {
      return;
    }
    this.updateHoverFromEvent(evt);
  }

  handleLongPress(app: ScrubAppItem): void {
    this.refreshBounds();
    this.scrubActive = true;
    this.hoveredAppId = app.id;
    this.setHovered(app.id);
    this.options.onScrubPreview({ label: app.label, icon: app.icon }, { scrubbing: true });
  }

  handlePressOut(): void {
    if (this.scrubActive && !this.panCaptured) {
      this.finishScrub(true);
    }
  }
}

/**
 * Scrub-to-switch navigation gesture shared across BottomTabBar, SidewaysIconStrip,
 * and NavigationRail:
 * - Quick tap: child Pressable handles `onPress` immediately.
 * - Press & hold (or slide along the bar): opens live preview HUD/tooltip; dragging
 *   across sibling icons updates the highlighted target and preview live; lifting
 *   the finger navigates directly to the hovered App. Dragging > 72pt perpendicular
 *   off the bar hides the preview and cancels on release.
 */
export function useNavScrub(options: UseNavScrubOptions): UseNavScrubResult {
  const [hoveredAppId, setHoveredAppId] = useState<AppId | null>(null);
  const [controller] = useState(() => new NavScrubController(options, setHoveredAppId));

  useEffect(() => {
    controller.setOptions(options);
  }, [controller, options]);

  const setContainerNode = useCallback(
    (node: ComponentRef<typeof View> | null) => {
      controller.setContainerNode(node);
    },
    [controller],
  );

  const handleContainerLayout = useCallback(
    (_event: LayoutChangeEvent) => {
      controller.refreshBounds();
    },
    [controller],
  );

  const handleItemPressIn = useCallback(() => {
    controller.refreshBounds();
  }, [controller]);

  const handleItemLongPress = useCallback(
    (app: ScrubAppItem) => {
      controller.handleLongPress(app);
    },
    [controller],
  );

  const handleItemPressOut = useCallback(() => {
    controller.handlePressOut();
  }, [controller]);

  return {
    setContainerNode,
    hoveredAppId,
    panHandlers: controller.panResponder.panHandlers,
    handleContainerLayout,
    handleItemPressIn,
    handleItemLongPress,
    handleItemPressOut,
  };
}
