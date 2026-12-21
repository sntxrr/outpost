import React, {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';

export interface BottomChromeInset {
  /**
   * Distance (in pt/dp) between the bottom of this container and the bottom of
   * the window (e.g. `BottomTabBar` + minimized composer bar + tablet Work
   * Surface outer margin, or a parent `SafeAreaView`'s bottom padding). Used by
   * `<KeyboardStickyView>` toolbars so they sit flush on top of the software
   * keyboard instead of floating above it.
   */
  readonly height: number;
  /**
   * True when an ancestor container already consumes the bottom safe area
   * (`insets.bottom`), so bottom-pinned toolbars should not add `insets.bottom`
   * a second time when the keyboard is closed.
   */
  readonly consumesBottomSafeArea: boolean;
}

export interface BottomChromeInsetStore {
  readonly getHeight: () => number | null;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Semantic slot for a docked bottom-chrome bar registered with the enclosing
 * `BottomChromeInsetProvider`. Multiple registrations in the same slot take
 * their `Math.max`; distinct slots stack vertically.
 */
export type BottomChromeInsetSlot =
  | 'tab-bar'
  | 'minimize-bar'
  | 'bulk-action-bar'
  | (string & {});

export interface RegisterBottomChromeInsetOptions {
  /**
   * True when the registered chrome bar already includes `insets.bottom` in its
   * reported height (for example `BottomTabBar` on an upright phone), so root
   * overlays like `ToastHost` do not add `insets.bottom` a second time.
   */
  readonly consumesBottomSafeArea?: boolean;
}

export interface RegisteredBottomChromeInset {
  readonly totalHeight: number;
  readonly tabBarHeight: number;
  readonly minimizeBarHeight: number;
  readonly bulkActionBarHeight: number;
  readonly otherHeight: number;
  readonly consumesBottomSafeArea: boolean;
}

const ROOT_LAYER_ID = 'root';

interface RegisteredChromeEntry {
  readonly layerId: string;
  readonly slot: BottomChromeInsetSlot;
  readonly height: number;
  readonly consumesBottomSafeArea: boolean;
}

interface BottomChromeRegistry {
  set(id: string, entry: RegisteredChromeEntry | null): void;
  pushOverlayLayer(layerId: string): void;
  popOverlayLayer(layerId: string): void;
  getSnapshot(): RegisteredBottomChromeInset;
  subscribe(listener: () => void): () => void;
}

const EMPTY_REGISTERED_INSET: RegisteredBottomChromeInset = {
  totalHeight: 0,
  tabBarHeight: 0,
  minimizeBarHeight: 0,
  bulkActionBarHeight: 0,
  otherHeight: 0,
  consumesBottomSafeArea: false,
};

function normalizePositiveHeight(height: number | null | undefined): number {
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) {
    return 0;
  }
  return height;
}

function snapshotsEqual(
  a: RegisteredBottomChromeInset,
  b: RegisteredBottomChromeInset,
): boolean {
  return (
    a.totalHeight === b.totalHeight &&
    a.tabBarHeight === b.tabBarHeight &&
    a.minimizeBarHeight === b.minimizeBarHeight &&
    a.bulkActionBarHeight === b.bulkActionBarHeight &&
    a.otherHeight === b.otherHeight &&
    a.consumesBottomSafeArea === b.consumesBottomSafeArea
  );
}

function computeRegisteredSnapshot(
  entries: ReadonlyMap<string, RegisteredChromeEntry>,
  activeLayerId: string,
): RegisteredBottomChromeInset {
  if (entries.size === 0) {
    return EMPTY_REGISTERED_INSET;
  }

  const maxBySlot = new Map<string, number>();
  let consumesBottomSafeArea = false;

  for (const entry of entries.values()) {
    if (entry.layerId !== activeLayerId || entry.height <= 0) {
      continue;
    }
    const prev = maxBySlot.get(entry.slot) ?? 0;
    if (entry.height > prev) {
      maxBySlot.set(entry.slot, entry.height);
    }
    if (entry.consumesBottomSafeArea) {
      consumesBottomSafeArea = true;
    }
  }

  let tabBarHeight = 0;
  let minimizeBarHeight = 0;
  let bulkActionBarHeight = 0;
  let otherHeight = 0;

  for (const [slot, height] of maxBySlot) {
    if (slot === 'tab-bar') {
      tabBarHeight = height;
    } else if (slot === 'minimize-bar') {
      minimizeBarHeight = height;
    } else if (slot === 'bulk-action-bar') {
      bulkActionBarHeight = height;
    } else {
      otherHeight += height;
    }
  }

  const totalHeight = tabBarHeight + minimizeBarHeight + bulkActionBarHeight + otherHeight;
  if (totalHeight === 0 && !consumesBottomSafeArea) {
    return EMPTY_REGISTERED_INSET;
  }

  return {
    totalHeight,
    tabBarHeight,
    minimizeBarHeight,
    bulkActionBarHeight,
    otherHeight,
    consumesBottomSafeArea,
  };
}

function createBottomChromeRegistry(): BottomChromeRegistry {
  const entries = new Map<string, RegisteredChromeEntry>();
  const overlayLayerStack: string[] = [];
  const listeners = new Set<() => void>();
  let snapshot: RegisteredBottomChromeInset = EMPTY_REGISTERED_INSET;

  function activeLayerId(): string {
    return overlayLayerStack.length > 0
      ? overlayLayerStack[overlayLayerStack.length - 1]!
      : ROOT_LAYER_ID;
  }

  function recomputeAndNotify(): void {
    const next = computeRegisteredSnapshot(entries, activeLayerId());
    if (snapshotsEqual(snapshot, next)) {
      return;
    }
    snapshot = next;
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener();
      }
    }
  }

  return {
    set(id, entry) {
      if (entry === null || entry.height <= 0) {
        if (!entries.has(id)) {
          return;
        }
        entries.delete(id);
      } else {
        const prev = entries.get(id);
        if (
          prev &&
          prev.layerId === entry.layerId &&
          prev.slot === entry.slot &&
          prev.height === entry.height &&
          prev.consumesBottomSafeArea === entry.consumesBottomSafeArea
        ) {
          return;
        }
        entries.set(id, entry);
      }
      recomputeAndNotify();
    },
    pushOverlayLayer(layerId) {
      if (!overlayLayerStack.includes(layerId)) {
        overlayLayerStack.push(layerId);
        recomputeAndNotify();
      }
    },
    popOverlayLayer(layerId) {
      const idx = overlayLayerStack.lastIndexOf(layerId);
      if (idx !== -1) {
        overlayLayerStack.splice(idx, 1);
        recomputeAndNotify();
      }
    },
    getSnapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

interface BottomChromeInsetContextValue {
  readonly baseHeight: number;
  readonly addedOffset: number;
  readonly consumesBottomSafeArea: boolean;
  readonly measuredHeightStore?: BottomChromeInsetStore;
  readonly extraHeightStore?: BottomChromeInsetStore;
}

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = () => null;
const EMPTY_REGISTERED_SNAPSHOT = () => EMPTY_REGISTERED_INSET;

const DEFAULT_CONTEXT: BottomChromeInsetContextValue = {
  baseHeight: 0,
  addedOffset: 0,
  consumesBottomSafeArea: false,
};

const BottomChromeInsetContext = createContext<BottomChromeInsetContextValue>(DEFAULT_CONTEXT);
const BottomChromeRegistryContext = createContext<BottomChromeRegistry | null>(null);
const BottomChromeLayerContext = createContext<string>(ROOT_LAYER_ID);

interface BottomChromeRegistrySyncProps {
  readonly registry: BottomChromeRegistry;
  readonly layerId: string;
  readonly baseHeight: number;
  readonly consumesBottomSafeArea: boolean;
  readonly measuredHeightStore?: BottomChromeInsetStore;
  readonly extraHeightStore?: BottomChromeInsetStore;
  readonly registerSlot?: BottomChromeInsetSlot;
}

/**
 * Mirrors a nested shell `BottomChromeInsetProvider`'s live store measurements up
 * into the root registry without triggering intermediate shell or tab re-renders.
 */
function BottomChromeRegistrySync({
  registry,
  layerId,
  baseHeight,
  consumesBottomSafeArea,
  measuredHeightStore,
  extraHeightStore,
  registerSlot,
}: BottomChromeRegistrySyncProps) {
  const primaryId = useId();
  const extraId = useId();

  useEffect(() => {
    const sync = () => {
      const measured = measuredHeightStore?.getHeight() ?? null;
      const primary = normalizePositiveHeight(measured !== null ? measured : baseHeight);
      const extra = normalizePositiveHeight(extraHeightStore?.getHeight() ?? 0);

      if (registerSlot) {
        const combined = primary + extra;
        registry.set(
          primaryId,
          combined > 0
            ? { layerId, slot: registerSlot, height: combined, consumesBottomSafeArea }
            : null,
        );
        registry.set(extraId, null);
        return;
      }

      registry.set(
        primaryId,
        primary > 0
          ? { layerId, slot: 'tab-bar', height: primary, consumesBottomSafeArea }
          : null,
      );
      registry.set(
        extraId,
        extra > 0
          ? { layerId, slot: 'minimize-bar', height: extra, consumesBottomSafeArea: false }
          : null,
      );
    };

    sync();
    const unsubMeasured = measuredHeightStore?.subscribe(sync);
    const unsubExtra = extraHeightStore?.subscribe(sync);

    return () => {
      unsubMeasured?.();
      unsubExtra?.();
      registry.set(primaryId, null);
      registry.set(extraId, null);
    };
  }, [
    registry,
    layerId,
    primaryId,
    extraId,
    baseHeight,
    consumesBottomSafeArea,
    measuredHeightStore,
    extraHeightStore,
    registerSlot,
  ]);

  return null;
}

export interface BottomChromeInsetProviderProps {
  readonly height?: number;
  readonly consumesBottomSafeArea?: boolean;
  /**
   * Optional store reporting the exact measured height of the primary bottom
   * chrome (for example `BottomTabBar`). When it returns a non-null number,
   * that measured value overrides `height` without re-rendering intermediate
   * shell or tab trees.
   */
  readonly measuredHeightStore?: BottomChromeInsetStore;
  /**
   * Optional store reporting dynamic extra bottom chrome stacked below the
   * container (for example a minimized Mail composer bar). Added on top of the
   * base or measured height.
   */
  readonly extraHeightStore?: BottomChromeInsetStore;
  /**
   * Optional explicit slot name under which this provider mirrors its height
   * into the enclosing root registry (used by `ToastHost` to clear bottom chrome
   * rendered inside descendants).
   */
  readonly registerSlot?: BottomChromeInsetSlot;
  /**
   * Set `true` for a full-screen overlay covering the shell's bottom chrome
   * (e.g. phone `OverlayDetailHost`). While mounted, registered chrome bars from
   * underlying layers (like the covered `BottomTabBar`) are suppressed so bars
   * inside the overlay measure directly from the window bottom.
   */
  readonly isOverlayLayer?: boolean;
  readonly children: React.ReactNode;
}

/**
 * Publishes how far above the window bottom a screen's content sits, and
 * whether an ancestor has already consumed the bottom safe area.
 *
 * The outermost `BottomChromeInsetProvider` (mounted in `RootProviders`) also
 * creates a per-tree bottom-chrome registry so descendants (`BottomTabBar`,
 * `BulkActionBar`, and shell `BottomChromeInsetProvider`s) can publish their
 * active heights up to root-mounted overlays like `ToastHost`.
 */
export function BottomChromeInsetProvider({
  height = 0,
  consumesBottomSafeArea = false,
  measuredHeightStore,
  extraHeightStore,
  registerSlot,
  isOverlayLayer = false,
  children,
}: BottomChromeInsetProviderProps) {
  const parentRegistry = useContext(BottomChromeRegistryContext);
  const parentLayerId = useContext(BottomChromeLayerContext);
  const overlayLayerId = useId();
  const [ownedRegistry] = useState<BottomChromeRegistry | null>(() =>
    parentRegistry === null ? createBottomChromeRegistry() : null,
  );
  const activeRegistry = parentRegistry ?? ownedRegistry!;
  const effectiveLayerId = isOverlayLayer ? overlayLayerId : parentLayerId;

  useLayoutEffect(() => {
    if (!isOverlayLayer) {
      return;
    }
    activeRegistry.pushOverlayLayer(overlayLayerId);
    return () => {
      activeRegistry.popOverlayLayer(overlayLayerId);
    };
  }, [activeRegistry, isOverlayLayer, overlayLayerId]);

  const value = useMemo<BottomChromeInsetContextValue>(
    () => ({
      baseHeight: height,
      addedOffset: 0,
      consumesBottomSafeArea,
      measuredHeightStore,
      extraHeightStore,
    }),
    [height, consumesBottomSafeArea, measuredHeightStore, extraHeightStore],
  );

  const shouldMirrorToParent =
    parentRegistry !== null &&
    (registerSlot !== undefined ||
      measuredHeightStore !== undefined ||
      extraHeightStore !== undefined);

  const innerContent = (
    <BottomChromeInsetContext.Provider value={value}>
      {shouldMirrorToParent ? (
        <BottomChromeRegistrySync
          registry={parentRegistry}
          layerId={effectiveLayerId}
          baseHeight={height}
          consumesBottomSafeArea={consumesBottomSafeArea}
          measuredHeightStore={measuredHeightStore}
          extraHeightStore={extraHeightStore}
          registerSlot={registerSlot}
        />
      ) : null}
      {children}
    </BottomChromeInsetContext.Provider>
  );

  const layeredContent = isOverlayLayer ? (
    <BottomChromeLayerContext.Provider value={overlayLayerId}>
      {innerContent}
    </BottomChromeLayerContext.Provider>
  ) : (
    innerContent
  );

  if (parentRegistry === null) {
    return (
      <BottomChromeRegistryContext.Provider value={activeRegistry}>
        {layeredContent}
      </BottomChromeRegistryContext.Provider>
    );
  }

  return layeredContent;
}

export interface BottomChromeInsetOffsetProps {
  /**
   * Additional vertical distance (in pt/dp) between this wrapper's bottom edge
   * and its parent's bottom edge (for example a tablet `WorkSurface` outer
   * margin). Adds cleanly on top of any enclosing `BottomChromeInsetProvider`
   * without replacing its dynamic stores.
   */
  readonly amount: number;
  readonly children: React.ReactNode;
}

export function BottomChromeInsetOffset({
  amount,
  children,
}: BottomChromeInsetOffsetProps) {
  const parent = useContext(BottomChromeInsetContext);
  const normalized = amount > 0 ? amount : 0;

  const value = useMemo<BottomChromeInsetContextValue>(
    () =>
      normalized === 0
        ? parent
        : {
            ...parent,
            addedOffset: parent.addedOffset + normalized,
          },
    [parent, normalized],
  );

  if (normalized === 0) {
    return <>{children}</>;
  }

  return (
    <BottomChromeInsetContext.Provider value={value}>
      {children}
    </BottomChromeInsetContext.Provider>
  );
}

/**
 * Reads the distance from the current container's bottom edge to the window
 * bottom, plus whether an ancestor already consumes `insets.bottom`.
 */
export function useBottomChromeInset(): BottomChromeInset {
  const ctx = useContext(BottomChromeInsetContext);

  const measuredHeight = useSyncExternalStore(
    ctx.measuredHeightStore ? ctx.measuredHeightStore.subscribe : NOOP_SUBSCRIBE,
    ctx.measuredHeightStore ? ctx.measuredHeightStore.getHeight : NULL_SNAPSHOT,
    ctx.measuredHeightStore ? ctx.measuredHeightStore.getHeight : NULL_SNAPSHOT,
  );

  const extraHeight = useSyncExternalStore(
    ctx.extraHeightStore ? ctx.extraHeightStore.subscribe : NOOP_SUBSCRIBE,
    ctx.extraHeightStore ? ctx.extraHeightStore.getHeight : NULL_SNAPSHOT,
    ctx.extraHeightStore ? ctx.extraHeightStore.getHeight : NULL_SNAPSHOT,
  );

  const primary = measuredHeight !== null ? measuredHeight : ctx.baseHeight;
  const extra = extraHeight !== null ? extraHeight : 0;

  return {
    height: Math.max(0, primary + extra + ctx.addedOffset),
    consumesBottomSafeArea: ctx.consumesBottomSafeArea,
  };
}

/**
 * Registers an active docked bottom-chrome element (such as `BottomTabBar` or
 * `BulkActionBar`) with the enclosing `BottomChromeInsetProvider` registry so
 * root overlays (`ToastHost`) clear it automatically without re-rendering
 * intermediate screens. Automatically unregisters on unmount or when `height <= 0`.
 *
 * Shared contract for `BulkActionBar` (#1199): call
 * `useRegisterBottomChromeInset('bulk-action-bar', measuredHeight)` while visible.
 */
export function useRegisterBottomChromeInset(
  slot: BottomChromeInsetSlot,
  height: number | null | undefined,
  options?: RegisterBottomChromeInsetOptions,
): void {
  const registry = useContext(BottomChromeRegistryContext);
  const layerId = useContext(BottomChromeLayerContext);
  const registrationId = useId();
  const normalizedHeight = normalizePositiveHeight(height);
  const consumesBottomSafeArea = options?.consumesBottomSafeArea === true;

  useLayoutEffect(() => {
    if (!registry) {
      return;
    }
    registry.set(
      registrationId,
      normalizedHeight > 0
        ? { layerId, slot, height: normalizedHeight, consumesBottomSafeArea }
        : null,
    );
    return () => {
      registry.set(registrationId, null);
    };
  }, [registry, layerId, registrationId, slot, normalizedHeight, consumesBottomSafeArea]);
}

/**
 * Subscribes to active bottom-chrome heights registered by descendants within
 * the enclosing `BottomChromeInsetProvider` (scoped to the topmost active layer).
 */
export function useRegisteredBottomChromeInset(): RegisteredBottomChromeInset {
  const registry = useContext(BottomChromeRegistryContext);

  return useSyncExternalStore(
    registry ? registry.subscribe : NOOP_SUBSCRIBE,
    registry ? registry.getSnapshot : EMPTY_REGISTERED_SNAPSHOT,
    registry ? registry.getSnapshot : EMPTY_REGISTERED_SNAPSHOT,
  );
}

export interface BottomChromeClearanceInput {
  readonly ancestorInset: BottomChromeInset;
  readonly registeredInset: RegisteredBottomChromeInset;
  readonly safeAreaBottom: number;
  readonly gap?: number;
}

/**
 * Resolves the exact bottom clearance (in pt/dp) for a bottom-anchored overlay
 * (`ToastHost`), combining ancestor `BottomChromeInsetProvider` heights and
 * descendant registered bars (`BottomTabBar`, `MinimizeBar`, `BulkActionBar`)
 * without double-counting either shell chrome or `insets.bottom`.
 */
export function resolveBottomChromeClearance({
  ancestorInset,
  registeredInset,
  safeAreaBottom,
  gap = 12,
}: BottomChromeClearanceInput): number {
  const baseChrome = Math.max(
    normalizePositiveHeight(ancestorInset.height),
    registeredInset.tabBarHeight + registeredInset.minimizeBarHeight,
  );
  const stackedChrome =
    baseChrome + registeredInset.bulkActionBarHeight + registeredInset.otherHeight;
  const consumesSafeArea =
    ancestorInset.consumesBottomSafeArea || registeredInset.consumesBottomSafeArea;
  const effectiveSafeArea = consumesSafeArea ? 0 : normalizePositiveHeight(safeAreaBottom);
  return stackedChrome + effectiveSafeArea + normalizePositiveHeight(gap);
}
