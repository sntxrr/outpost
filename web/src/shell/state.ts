import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { SearchPillar } from './search-entries';

interface ShellState {
  sidebarOpen: boolean;
  /**
   * Whether the non-modal contextual `?` shortcut card is open. Pillar
   * shortcuts remain live while the card is visible.
   */
  shortcutCardOpen: boolean;
  /**
   * Monotonic counter incremented whenever a keyboard shortcut (Cmd/Ctrl+K or
   * `/`) asks the persistent Workspace Header search combobox to focus & open.
   */
  searchFocusRequest: number;
  /**
   * Optional Pillar scope requested by `focusHeaderSearch` (null = unscoped
   * Cmd/Ctrl+K; a SearchPillar pre-scopes the bar for `/`).
   */
  searchRequestedScope: SearchPillar | null;
  /**
   * Whether the latest `focusHeaderSearch` request wants the dropdown opened
   * (true for Cmd/Ctrl+K and `/`; false when returning focus from results).
   */
  searchFocusOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  setShortcutCardOpen: (open: boolean) => void;
  toggleShortcutCard: () => void;
  focusHeaderSearch: (scope?: SearchPillar | null, options?: { open?: boolean }) => void;
}

export const useShellState = create<ShellState>()(persist(
  (set) => ({
    sidebarOpen: true,
    shortcutCardOpen: false,
    searchFocusRequest: 0,
    searchRequestedScope: null,
    searchFocusOpen: true,
    setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
    setShortcutCardOpen: (shortcutCardOpen) => set({ shortcutCardOpen }),
    toggleShortcutCard: () => set((state) => ({ shortcutCardOpen: !state.shortcutCardOpen })),
    focusHeaderSearch: (scope = null, options) => set((state) => ({
      searchFocusRequest: state.searchFocusRequest + 1,
      searchRequestedScope: scope,
      searchFocusOpen: options?.open ?? true,
      shortcutCardOpen: false,
    })),
  }),
  {
    name: 'outpost.shell',
    storage: createJSONStorage(() => localStorage),
    partialize: ({ sidebarOpen }) => ({ sidebarOpen }),
    merge: (persisted, current) => {
      if (!persisted || typeof persisted !== 'object') return current;
      const { sidebarOpen } = persisted as Partial<Pick<ShellState, 'sidebarOpen'>>;
      return typeof sidebarOpen === 'boolean' ? { ...current, sidebarOpen } : current;
    },
  },
));
