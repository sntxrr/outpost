import React, {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';

import type { ShellRouteId } from './apps';

export interface ShellHeaderSlotConfig {
  /** Custom title or interactive picker replacing the static route title text. */
  readonly title?: React.ReactNode;
  /** Optional screen-owned right-side controls rendered alongside Workbench and Settings. */
  readonly rightActions?: React.ReactNode;
  /**
   * Suppresses ShellHeader's bottom hairline divider when an attached filter/folder
   * strip sits directly below ShellHeader as one unified chrome band.
   */
  readonly hasAttachedStrip?: boolean;
}

interface RegisteredSlotEntry {
  readonly ownerId: string;
  readonly config: ShellHeaderSlotConfig;
}

type SlotsByRoute = Partial<Record<ShellRouteId, RegisteredSlotEntry>>;

interface ShellHeaderSlotSetterValue {
  readonly setSlot: (
    route: ShellRouteId,
    ownerId: string,
    config: ShellHeaderSlotConfig | null,
  ) => void;
  readonly clearSlot: (route: ShellRouteId, ownerId: string) => void;
}

const ShellHeaderSlotSetterContext =
  createContext<ShellHeaderSlotSetterValue | null>(null);
const ShellHeaderSlotStateContext = createContext<SlotsByRoute>({});

export interface ShellHeaderSlotProviderProps {
  readonly children: React.ReactNode;
}

/**
 * Holds per-route ShellHeader slot registrations in two separated contexts:
 * screens subscribe only to the stable setter context (preventing render loops),
 * while ShellHeader reads the active route's slot entry.
 */
export function ShellHeaderSlotProvider({
  children,
}: ShellHeaderSlotProviderProps) {
  const [slotsByRoute, setSlotsByRoute] = useState<SlotsByRoute>({});

  const setSlot = useCallback(
    (
      route: ShellRouteId,
      ownerId: string,
      config: ShellHeaderSlotConfig | null,
    ) => {
      setSlotsByRoute((prev) => {
        const current = prev[route];
        if (!config) {
          if (!current || current.ownerId !== ownerId) {
            return prev;
          }
          const next = { ...prev };
          delete next[route];
          return next;
        }
        if (current && current.ownerId === ownerId && current.config === config) {
          return prev;
        }
        return {
          ...prev,
          [route]: { ownerId, config },
        };
      });
    },
    [],
  );

  const clearSlot = useCallback((route: ShellRouteId, ownerId: string) => {
    setSlotsByRoute((prev) => {
      const current = prev[route];
      if (!current || current.ownerId !== ownerId) {
        return prev;
      }
      const next = { ...prev };
      delete next[route];
      return next;
    });
  }, []);

  const setterValue = useMemo<ShellHeaderSlotSetterValue>(
    () => ({ setSlot, clearSlot }),
    [setSlot, clearSlot],
  );

  return (
    <ShellHeaderSlotSetterContext.Provider value={setterValue}>
      <ShellHeaderSlotStateContext.Provider value={slotsByRoute}>
        {children}
      </ShellHeaderSlotStateContext.Provider>
    </ShellHeaderSlotSetterContext.Provider>
  );
}

/**
 * Reads the registered header slot for the currently active shell route.
 */
export function useActiveShellHeaderSlot(
  activeRoute: ShellRouteId,
): ShellHeaderSlotConfig | null {
  const slotsByRoute = useContext(ShellHeaderSlotStateContext);
  return slotsByRoute[activeRoute]?.config ?? null;
}

/**
 * Registers screen-owned header controls for `route` inside the enclosing AppShell.
 * Returns `true` when mounted inside an AppShell header-slot host, or `false` when
 * rendered standalone (e.g. isolated unit tests).
 */
export function useShellHeaderSlot(
  route: ShellRouteId,
  config: ShellHeaderSlotConfig | null,
): boolean {
  const setter = useContext(ShellHeaderSlotSetterContext);
  const ownerId = useId();

  useLayoutEffect(() => {
    if (!setter) {
      return;
    }
    setter.setSlot(route, ownerId, config);
  }, [setter, route, ownerId, config]);

  useLayoutEffect(() => {
    if (!setter) {
      return;
    }
    return () => {
      setter.clearSlot(route, ownerId);
    };
  }, [setter, route, ownerId]);

  return setter !== null;
}
