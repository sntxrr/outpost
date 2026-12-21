import React, { createContext, useContext, useMemo, useSyncExternalStore } from 'react';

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

interface BottomChromeInsetContextValue {
  readonly baseHeight: number;
  readonly addedOffset: number;
  readonly consumesBottomSafeArea: boolean;
  readonly measuredHeightStore?: BottomChromeInsetStore;
  readonly extraHeightStore?: BottomChromeInsetStore;
}

const NOOP_SUBSCRIBE = () => () => {};
const NULL_SNAPSHOT = () => null;

const DEFAULT_CONTEXT: BottomChromeInsetContextValue = {
  baseHeight: 0,
  addedOffset: 0,
  consumesBottomSafeArea: false,
};

const BottomChromeInsetContext = createContext<BottomChromeInsetContextValue>(DEFAULT_CONTEXT);

export interface BottomChromeInsetProviderProps {
  readonly height: number;
  readonly consumesBottomSafeArea: boolean;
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
  readonly children: React.ReactNode;
}

/**
 * Publishes how far above the window bottom a screen's content sits, and
 * whether an ancestor has already consumed the bottom safe area.
 */
export function BottomChromeInsetProvider({
  height,
  consumesBottomSafeArea,
  measuredHeightStore,
  extraHeightStore,
  children,
}: BottomChromeInsetProviderProps) {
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

  return (
    <BottomChromeInsetContext.Provider value={value}>
      {children}
    </BottomChromeInsetContext.Provider>
  );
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
