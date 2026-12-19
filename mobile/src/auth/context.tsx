import React, { createContext, useContext } from 'react';

import type { OutpostAuthStore } from './store';

const AuthStoreContext = createContext<OutpostAuthStore | null>(null);

export interface AuthStoreProviderProps {
  readonly store: OutpostAuthStore;
  readonly children: React.ReactNode;
}

/**
 * Provides the concrete `OutpostAuthStore` to sign-in and account screens
 * (`#1047` mounts this inside `RootProviders` once auth/storage/wipe are wired).
 */
export function AuthStoreProvider({ store, children }: AuthStoreProviderProps) {
  return <AuthStoreContext.Provider value={store}>{children}</AuthStoreContext.Provider>;
}

export function useOptionalAuthStore(): OutpostAuthStore | undefined {
  return useContext(AuthStoreContext) ?? undefined;
}
