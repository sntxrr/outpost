import type { OutpostApiClient } from '@outpost/api-client';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, StyleSheet, View } from 'react-native';

import {
  closeAllOverlayDetails,
  useShellSearchTrigger,
  type ShellSearchTriggerContext,
} from '@/navigation';
import type { CacheStore } from '@/storage';

import type { AddressBook, GroupSummary, MailAccountResource } from '../contacts';
import { subscribeUnifiedSearchRequests } from './search-bus';
import {
  resolveDefaultSearchScope,
  type UnifiedSearchScope,
} from './search-query';
import { UnifiedSearchScreen } from './UnifiedSearchScreen';

export interface UnifiedSearchHostProps {
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly accounts?: readonly MailAccountResource[];
  readonly addressBooks?: readonly AddressBook[];
  readonly groupsByBook?: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly timezone?: string;
  readonly debounceMs?: number;
}

interface SearchSessionState {
  readonly openId: number;
  readonly scope: UnifiedSearchScope;
  readonly query: string;
}

/**
 * Full-screen Unified Search overlay host wired into `AppShell` via `#1085`'s
 * `useShellSearchTrigger` (ShellHeader search icon + tablet `Cmd+K` / `Ctrl+K`).
 *
 * Returns `null` while closed (calling zero data hooks) so mounting it in
 * `TabsLayout` preserves `#1082`'s zero inactive-tab re-render guarantees.
 */
export function UnifiedSearchHost({
  apiClient,
  cacheStore,
  isOffline,
  accounts,
  addressBooks,
  groupsByBook,
  timezone,
  debounceMs,
}: UnifiedSearchHostProps = {}) {
  const [session, setSession] = useState<SearchSessionState | null>(null);
  const openCounterRef = useRef(0);
  const detailBackHandlerRef = useRef<(() => boolean) | null>(null);

  const openWith = useCallback((scope: UnifiedSearchScope, query = '') => {
    closeAllOverlayDetails();
    openCounterRef.current += 1;
    setSession({
      openId: openCounterRef.current,
      scope,
      query,
    });
  }, []);

  const handleClose = useCallback(() => {
    setSession(null);
  }, []);

  const handleShellTrigger = useCallback(
    (context: ShellSearchTriggerContext) => {
      openWith(resolveDefaultSearchScope(context.activeRoute), '');
    },
    [openWith],
  );

  useShellSearchTrigger(handleShellTrigger);

  useEffect(() => {
    return subscribeUnifiedSearchRequests((req) => {
      openWith(req.scope ?? 'all', req.query ?? '');
    });
  }, [openWith]);

  const isOpen = session !== null;
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (detailBackHandlerRef.current?.()) {
        return true;
      }
      setSession(null);
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [isOpen]);

  if (!session) {
    return null;
  }

  return (
    <View
      testID="unified-search-host"
      accessibilityViewIsModal
      style={styles.overlay}
    >
      <UnifiedSearchScreen
        key={session.openId}
        initialScope={session.scope}
        initialQuery={session.query}
        onClose={handleClose}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        accounts={accounts}
        addressBooks={addressBooks}
        groupsByBook={groupsByBook}
        timezone={timezone}
        debounceMs={debounceMs}
        detailOpenRef={detailBackHandlerRef}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 35,
  },
});
