import { createContext, useContext } from 'react';

/**
 * Reactive flag provided by `AppLockGate` indicating whether the opaque privacy
 * shield or biometric/passcode lock screen is actively covering the app.
 */
export const AppLockOverlayContext = createContext<boolean>(false);

/**
 * Returns `true` whenever `AppLockGate`'s privacy shield or lock screen is active.
 *
 * Used by:
 * - `SwipeDismissSheet` so native `<Modal>` windows hide immediately behind the
 *   privacy shield (avoiding modals rendering over the shield and iOS stacked-Modal
 *   crashes) and restore cleanly on unlock.
 * - `OsImportSheetHost` so cold-launch `.ics`/`.vcf` intake recovery and incoming
 *   import sheets wait until unlock before presenting.
 */
export function useAppLockOverlayActive(): boolean {
  return useContext(AppLockOverlayContext);
}
