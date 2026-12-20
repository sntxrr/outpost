import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import * as WebBrowser from 'expo-web-browser';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  KeyRound,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';

import { MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth';
import {
  CapabilityGateNotice,
  useOptionalCoreRuntime,
  type AuthSessionProvider,
} from '@/core';
import {
  useMailPreferences,
  type MailDisplayPreferencesStore,
  type MailRowDensity,
} from '@/screens/email';
import {
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceRow,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  BUILT_IN_MAIL_VIEWS,
  buildWebMailSettingsUrl,
  DEFAULT_SYNCED_MAIL_PREFERENCES,
  fetchBuiltInMailViews,
  fetchMailAccounts,
  fetchMailSettingsPreferences,
  getMailSwipeActionLabel,
  MAIL_INLINE_IMAGE_SIZE_OPTIONS,
  MAIL_MARK_READ_DELAY_OPTIONS,
  MAIL_SWIPE_ACTION_OPTIONS,
  MAIL_UNDO_SEND_OPTIONS,
  patchMailPreferences,
  patchMailSwipePreferences,
  type BuiltInMailViewOption,
  type GeneralMailPreferencePatch,
  type MailAccountResource,
  type MailInlineImageSize,
  type MailMarkReadDelay,
  type MailSwipeAction,
  type MailSwipePreferencePatch,
  type MailUndoSendSeconds,
  type SyncedMailPreferences,
} from './mail-settings-service';

export interface MailSettingsScreenProps {
  readonly apiClient?: OutpostApiClient | null;
  readonly authSession?: AuthSessionProvider;
  readonly capabilities?: CapabilitySource;
  readonly localPreferencesStore?: MailDisplayPreferencesStore | null;
  readonly openWebBrowser?: (url: string) => Promise<void>;
}

const ROW_DENSITY_OPTIONS: readonly { readonly value: MailRowDensity; readonly label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'comfortable', label: 'Comfortable' },
] as const;

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

function accountStatusCopy(account: MailAccountResource): {
  readonly text: string;
  readonly tone: 'error' | 'muted';
} {
  if (account.state === 'reauthorization_required') {
    return { text: 'Sign-in required — reconnect on the web', tone: 'error' };
  }
  if (account.state === 'error') {
    return {
      text: account.last_error ? `Sync error: ${account.last_error}` : 'Sync error',
      tone: 'error',
    };
  }
  if (account.last_synced_at) {
    return { text: 'Synced', tone: 'muted' };
  }
  return { text: 'Not synced yet', tone: 'muted' };
}

function accountDisplayLabel(account: MailAccountResource): string {
  const name = account.name.trim();
  if (!name || name === account.email) {
    return account.email;
  }
  return `${name} (${account.email})`;
}

/**
 * User Settings -> Mail screen (#1090):
 * - Per-device local mobile display prefs (Row density + Show sender avatars),
 *   persisted per Instance & User without touching server `mail_density`.
 * - Connected Mail Accounts overview & synced startup inbox (`mail_startup_account_id`).
 * - Synced left/right swipe actions (`mail_swipe_left` / `mail_swipe_right`) via
 *   dedicated capability-gated `PATCH /api/v1/me/preferences` with `If-Match` / `412`
 *   conflict handling and `CapabilityGateNotice` fallback on older servers.
 * - Synced Reading & triage, Composing, and hidden built-in Mail Views preferences.
 * - Web handoff link to Instance web Settings for Mail Accounts & Mail Rules.
 */
export function MailSettingsScreen({
  apiClient: explicitApiClient,
  authSession: explicitAuthSession,
  capabilities: explicitCapabilities,
  localPreferencesStore,
  openWebBrowser = defaultOpenWebBrowser,
}: MailSettingsScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const queryClient = useOptionalQueryClient();
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const authSession = explicitAuthSession ?? coreRuntime?.authSession;
  const sessionState = authSession?.state;

  const instanceUrl =
    sessionState?.status === 'signed_in' || sessionState?.status === 'app_too_old'
      ? sessionState.instanceUrl
      : null;

  const effectiveCapabilities: CapabilitySource =
    explicitCapabilities !== undefined
      ? explicitCapabilities
      : sessionState?.status === 'signed_in'
        ? sessionState.capabilities
        : undefined;

  const { rowDensity, showAvatars, setRowDensity, setShowAvatars } = useMailPreferences(
    localPreferencesStore !== undefined ? { store: localPreferencesStore } : undefined,
  );

  const [syncedPrefs, setSyncedPrefs] = useState<SyncedMailPreferences>(
    DEFAULT_SYNCED_MAIL_PREFERENCES,
  );
  const [accounts, setAccounts] = useState<readonly MailAccountResource[]>([]);
  const [builtInViews, setBuiltInViews] =
    useState<readonly BuiltInMailViewOption[]>(BUILT_IN_MAIL_VIEWS);
  const [loadedForClient, setLoadedForClient] = useState<OutpostApiClient | null>(null);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [expandedSwipePicker, setExpandedSwipePicker] = useState<'left' | 'right' | null>(null);

  const loadingSynced = Boolean(apiClient) && loadedForClient !== apiClient;

  const mountedRef = useRef(true);
  const etagRef = useRef<string | null>(null);
  const syncedPrefsRef = useRef<SyncedMailPreferences>(DEFAULT_SYNCED_MAIL_PREFERENCES);
  const confirmedPrefsRef = useRef<SyncedMailPreferences>(DEFAULT_SYNCED_MAIL_PREFERENCES);
  const mutationSeqRef = useRef(0);
  const mutationChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!apiClient) {
      return;
    }

    const controller = new AbortController();
    const startSeq = mutationSeqRef.current;

    void Promise.all([
      fetchMailSettingsPreferences(apiClient, {
        signal: controller.signal,
        queryClient: queryClient ?? undefined,
      }),
      fetchMailAccounts(apiClient, { signal: controller.signal }),
      fetchBuiltInMailViews(apiClient, { signal: controller.signal }),
    ]).then(([prefsRes, accountsRes, viewsRes]) => {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }

      if (prefsRes.status === 'ok' && mutationSeqRef.current === startSeq) {
        etagRef.current = prefsRes.etag;
        syncedPrefsRef.current = prefsRes.mail;
        confirmedPrefsRef.current = prefsRes.mail;
        setSyncedPrefs(prefsRes.mail);
      } else if (prefsRes.status === 'error') {
        setSyncNotice(prefsRes.message);
      }

      if (accountsRes.status === 'ok') {
        setAccounts(accountsRes.items);
        setAccountsError(null);
      } else {
        setAccountsError(accountsRes.message);
      }

      if (viewsRes.status === 'ok') {
        setBuiltInViews(viewsRes.items);
      }

      setLoadedForClient(apiClient);
    });

    return () => {
      controller.abort();
    };
  }, [apiClient, queryClient]);

  const enqueueGeneralPatch = useCallback(
    (
      optimisticUpdate: (prev: SyncedMailPreferences) => SyncedMailPreferences,
      buildPatch: (prev: SyncedMailPreferences) => GeneralMailPreferencePatch,
    ) => {
      if (!apiClient) {
        return;
      }
      const thisMutationSeq = ++mutationSeqRef.current;
      const previous = syncedPrefsRef.current;
      const nextOptimistic = optimisticUpdate(previous);
      const patch = buildPatch(previous);
      syncedPrefsRef.current = nextOptimistic;
      setSyncedPrefs(nextOptimistic);
      setSyncNotice(null);

      mutationChainRef.current = mutationChainRef.current.then(async () => {
        if (!mountedRef.current) {
          return;
        }
        const result = await patchMailPreferences(apiClient, {
          patch,
          ifMatch: etagRef.current,
          queryClient: queryClient ?? undefined,
        });
        if (!mountedRef.current) {
          return;
        }
        if (result.status === 'ok') {
          etagRef.current = result.etag;
          confirmedPrefsRef.current = result.mail;
          if (mutationSeqRef.current === thisMutationSeq) {
            syncedPrefsRef.current = result.mail;
            setSyncedPrefs(result.mail);
          } else {
            syncedPrefsRef.current = {
              ...syncedPrefsRef.current,
              etag: result.etag,
            };
          }
          setSyncNotice(null);
          return;
        }
        if (result.status === 'conflict') {
          etagRef.current = result.etag;
          if (result.latest) {
            syncedPrefsRef.current = result.latest;
            confirmedPrefsRef.current = result.latest;
            setSyncedPrefs(result.latest);
          }
          setSyncNotice(result.message);
          return;
        }
        if (mutationSeqRef.current === thisMutationSeq) {
          syncedPrefsRef.current = confirmedPrefsRef.current;
          setSyncedPrefs(confirmedPrefsRef.current);
        }
        setSyncNotice(result.message);
      });
    },
    [apiClient, queryClient],
  );

  const enqueueSwipePatch = useCallback(
    (patch: MailSwipePreferencePatch) => {
      if (!apiClient) {
        return;
      }
      const thisMutationSeq = ++mutationSeqRef.current;
      const previous = syncedPrefsRef.current;
      const nextOptimistic: SyncedMailPreferences = {
        ...previous,
        ...(patch.swipeLeft !== undefined ? { swipeLeft: patch.swipeLeft } : {}),
        ...(patch.swipeRight !== undefined ? { swipeRight: patch.swipeRight } : {}),
      };
      syncedPrefsRef.current = nextOptimistic;
      setSyncedPrefs(nextOptimistic);
      setSyncNotice(null);

      mutationChainRef.current = mutationChainRef.current.then(async () => {
        if (!mountedRef.current) {
          return;
        }
        const result = await patchMailSwipePreferences(apiClient, {
          patch,
          capabilities: effectiveCapabilities,
          ifMatch: etagRef.current,
          queryClient: queryClient ?? undefined,
        });
        if (!mountedRef.current) {
          return;
        }
        if (result.status === 'ok') {
          etagRef.current = result.etag;
          confirmedPrefsRef.current = result.mail;
          if (mutationSeqRef.current === thisMutationSeq) {
            syncedPrefsRef.current = result.mail;
            setSyncedPrefs(result.mail);
          } else {
            syncedPrefsRef.current = {
              ...syncedPrefsRef.current,
              etag: result.etag,
            };
          }
          setSyncNotice(null);
          return;
        }
        if (result.status === 'conflict') {
          etagRef.current = result.etag;
          if (result.latest) {
            syncedPrefsRef.current = result.latest;
            confirmedPrefsRef.current = result.latest;
            setSyncedPrefs(result.latest);
          }
          setSyncNotice(result.message);
          return;
        }
        if (mutationSeqRef.current === thisMutationSeq) {
          syncedPrefsRef.current = confirmedPrefsRef.current;
          setSyncedPrefs(confirmedPrefsRef.current);
        }
        setSyncNotice(result.message);
      });
    },
    [apiClient, effectiveCapabilities, queryClient],
  );

  const handleSelectDensity = useCallback(
    (nextDensity: MailRowDensity) => {
      void Haptics.selectionAsync().catch(() => undefined);
      setRowDensity(nextDensity);
    },
    [setRowDensity],
  );

  const handleToggleAvatars = useCallback(
    (nextShowAvatars: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      setShowAvatars(nextShowAvatars);
    },
    [setShowAvatars],
  );

  const handleSelectStartupAccount = useCallback(
    (accountId: string) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, startupAccountId: accountId }),
        () => ({ startupAccountId: accountId }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleSelectSwipeAction = useCallback(
    (side: 'left' | 'right', action: MailSwipeAction) => {
      void Haptics.selectionAsync().catch(() => undefined);
      setExpandedSwipePicker(null);
      enqueueSwipePatch(side === 'left' ? { swipeLeft: action } : { swipeRight: action });
    },
    [enqueueSwipePatch],
  );

  const handleToggleConversationGrouping = useCallback(
    (enabled: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, conversationGrouping: enabled }),
        () => ({ conversationGrouping: enabled }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleSelectMarkReadDelay = useCallback(
    (delay: MailMarkReadDelay) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, markReadDelay: delay }),
        () => ({ markReadDelay: delay }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleToggleFilingMarkRead = useCallback(
    (field: 'markReadOnArchive' | 'markReadOnTrash' | 'markReadOnMove', enabled: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, [field]: enabled }),
        () => ({ [field]: enabled }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleSelectUndoSend = useCallback(
    (seconds: MailUndoSendSeconds) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, undoSendSeconds: seconds }),
        () => ({ undoSendSeconds: seconds }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleSelectInlineImageSize = useCallback(
    (size: MailInlineImageSize) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, inlineImageSize: size }),
        () => ({ inlineImageSize: size }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleToggleSendChecks = useCallback(
    (enabled: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, sendChecksEnabled: enabled }),
        () => ({ sendChecksEnabled: enabled }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleToggleSuggestFollowUp = useCallback(
    (enabled: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => ({ ...prev, suggestFollowUp: enabled }),
        () => ({ suggestFollowUp: enabled }),
      );
    },
    [enqueueGeneralPatch],
  );

  const handleToggleBuiltInView = useCallback(
    (viewId: string, visible: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueueGeneralPatch(
        (prev) => {
          const nextHidden = visible
            ? prev.hiddenViews.filter((slug) => slug !== viewId)
            : prev.hiddenViews.includes(viewId)
              ? prev.hiddenViews
              : [...prev.hiddenViews, viewId];
          return { ...prev, hiddenViews: nextHidden };
        },
        (prev) => {
          const nextHidden = visible
            ? prev.hiddenViews.filter((slug) => slug !== viewId)
            : prev.hiddenViews.includes(viewId)
              ? prev.hiddenViews
              : [...prev.hiddenViews, viewId];
          return { hiddenViews: nextHidden };
        },
      );
    },
    [enqueueGeneralPatch],
  );

  const webMailUrl = buildWebMailSettingsUrl(instanceUrl);
  const handleOpenWebMailSettings = useCallback(async () => {
    if (!webMailUrl) {
      return;
    }
    setSyncNotice(null);
    try {
      await openWebBrowser(webMailUrl);
    } catch {
      setSyncNotice('Could not open the system browser.');
    }
  }, [openWebBrowser, webMailUrl]);

  const effectiveStartupAccountId = useMemo(() => {
    if (!syncedPrefs.startupAccountId) {
      return '';
    }
    return accounts.some((acct) => acct.id === syncedPrefs.startupAccountId)
      ? syncedPrefs.startupAccountId
      : '';
  }, [accounts, syncedPrefs.startupAccountId]);

  const hiddenViewSet = useMemo(
    () => new Set(syncedPrefs.hiddenViews),
    [syncedPrefs.hiddenViews],
  );

  const syncedDisabled = !apiClient || loadingSynced;
  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  return (
    <WorkSurface testID="mail-settings-screen">
      <ScrollView
        testID="mail-settings-scroll"
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        {syncNotice ? (
          <View
            testID="mail-settings-sync-notice"
            accessibilityRole="alert"
            style={[
              styles.noticeBanner,
              {
                paddingHorizontal: horizontalPadding,
                paddingVertical: spacing.sm,
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.statusWarn }]}>{syncNotice}</Text>
          </View>
        ) : null}

        {/* 1. Per-device local mobile display prefs (never synced to server mail_density) */}
        <SurfaceSection
          title="Display (this device)"
          description="Saved on this device only. Does not change your web desktop Email layout."
        >
          <View style={{ paddingHorizontal: horizontalPadding, marginBottom: spacing.sm }}>
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Row density
            </Text>
            <View
              testID="mail-settings-density-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Row density"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {ROW_DENSITY_OPTIONS.map((option) => {
                const selected = rowDensity === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`mail-settings-density-${option.value}`}
                    onPress={() => handleSelectDensity(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`${option.label} row density`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.bodyMedium,
                        { color: selected ? colors.textPrimary : colors.textSecondary },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <SurfaceRow
            testID="mail-settings-avatars-row"
            isLast
            onPress={() => handleToggleAvatars(!showAvatars)}
            accessibilityLabel="Show sender avatars"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Show sender avatars
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Show contact photos, verified logos, or initials beside senders.
                </Text>
              </View>
              <Switch
                testID="mail-settings-avatars-switch"
                value={showAvatars}
                onValueChange={handleToggleAvatars}
                accessibilityLabel="Show sender avatars"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>
        </SurfaceSection>

        {/* 2. Connected Mail Accounts & Startup inbox */}
        <SurfaceSection
          title="Accounts & startup inbox"
          description="Choose which inbox opens first and sets your default From account."
        >
          {accountsError ? (
            <SurfaceCard testID="mail-settings-accounts-error">
              <Text style={[typography.secondary, { color: colors.statusErr }]}>
                {accountsError}
              </Text>
            </SurfaceCard>
          ) : null}

          {accounts.length > 0 ? (
            <View style={{ marginBottom: spacing.sm }}>
              {accounts.map((account, idx) => {
                const status = accountStatusCopy(account);
                const isLast = idx === accounts.length - 1;
                return (
                  <SurfaceCard
                    key={account.id}
                    testID={`mail-settings-account-${account.id}`}
                    isLast={isLast}
                  >
                    <View style={styles.accountRow}>
                      <View
                        style={[
                          styles.accountDot,
                          { backgroundColor: account.color || colors.accent },
                        ]}
                      />
                      <View style={styles.copy}>
                        <Text
                          numberOfLines={1}
                          style={[typography.bodyMedium, { color: colors.textPrimary }]}
                        >
                          {account.name || account.email}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, { color: colors.textSecondary }]}
                        >
                          {account.email}
                        </Text>
                        <View style={styles.statusRow}>
                          {account.state === 'reauthorization_required' ? (
                            <KeyRound size={12} color={colors.statusErr} strokeWidth={2} />
                          ) : account.state === 'error' ? (
                            <AlertTriangle size={12} color={colors.statusErr} strokeWidth={2} />
                          ) : null}
                          <Text
                            numberOfLines={1}
                            style={[
                              typography.micro,
                              {
                                color:
                                  status.tone === 'error' ? colors.statusErr : colors.textMuted,
                              },
                            ]}
                          >
                            {status.text}
                          </Text>
                        </View>
                      </View>
                    </View>
                  </SurfaceCard>
                );
              })}
            </View>
          ) : null}

          <SurfaceRow
            testID="mail-settings-startup-account-all"
            selected={effectiveStartupAccountId === ''}
            disabled={syncedDisabled}
            isLast={accounts.length === 0}
            accessibilityRole="radio"
            accessibilityLabel="Startup inbox: All Inboxes"
            accessibilityState={{ selected: effectiveStartupAccountId === '' }}
            onPress={() => handleSelectStartupAccount('')}
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  All Inboxes
                </Text>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Open unified inbox on launch
                </Text>
              </View>
              {effectiveStartupAccountId === '' ? (
                <Check size={16} color={colors.accentText} strokeWidth={2.2} />
              ) : null}
            </View>
          </SurfaceRow>

          {accounts.map((account, idx) => {
            const selected = effectiveStartupAccountId === account.id;
            return (
              <SurfaceRow
                key={`startup-${account.id}`}
                testID={`mail-settings-startup-account-${account.id}`}
                selected={selected}
                disabled={syncedDisabled}
                isLast={idx === accounts.length - 1}
                accessibilityRole="radio"
                accessibilityLabel={`Startup inbox: ${accountDisplayLabel(account)}`}
                accessibilityState={{ selected }}
                onPress={() => handleSelectStartupAccount(account.id)}
              >
                <View style={styles.row}>
                  <View style={styles.accountOption}>
                    <View
                      style={[
                        styles.accountDotSmall,
                        { backgroundColor: account.color || colors.accent },
                      ]}
                    />
                    <Text
                      numberOfLines={1}
                      style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
                    >
                      {accountDisplayLabel(account)}
                    </Text>
                  </View>
                  {selected ? (
                    <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                  ) : null}
                </View>
              </SurfaceRow>
            );
          })}
        </SurfaceSection>

        {/* 3. Swipe actions (dedicated PATCH, capability-gated on mail_swipe_preferences) */}
        <SurfaceSection
          title="Swipe actions"
          description="Choose actions for full horizontal swipes on Email rows."
        >
          <CapabilityGateNotice
            capability={MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES}
            capabilities={effectiveCapabilities}
            featureLabel="Swipe actions"
            description="Left and right swipe actions use local defaults (Archive and Mark read / unread) on older servers."
            testID="mail-settings-swipe-capability-notice"
            style={{ marginHorizontal: horizontalPadding }}
          >
            <SurfaceRow
              testID="mail-settings-swipe-left-row"
              disabled={syncedDisabled}
              onPress={() =>
                setExpandedSwipePicker((prev) => (prev === 'left' ? null : 'left'))
              }
              accessibilityLabel={`Swipe left: ${getMailSwipeActionLabel(syncedPrefs.swipeLeft)}`}
            >
              <View style={styles.row}>
                <View style={styles.copy}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Swipe left
                  </Text>
                  <Text
                    testID="mail-settings-swipe-left-value"
                    style={[typography.secondary, { color: colors.accentText }]}
                  >
                    {getMailSwipeActionLabel(syncedPrefs.swipeLeft)}
                  </Text>
                </View>
                {expandedSwipePicker === 'left' ? (
                  <ChevronUp size={16} color={colors.textSecondary} strokeWidth={2} />
                ) : (
                  <ChevronDown size={16} color={colors.textSecondary} strokeWidth={2} />
                )}
              </View>
            </SurfaceRow>

            {expandedSwipePicker === 'left' ? (
              <View
                testID="mail-settings-swipe-left-options"
                accessibilityRole="radiogroup"
                accessibilityLabel="Swipe left action"
                style={[
                  styles.pickerGroup,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderBottomColor: colors.borderHairline,
                  },
                ]}
              >
                {MAIL_SWIPE_ACTION_OPTIONS.map((option) => {
                  const selected = syncedPrefs.swipeLeft === option.value;
                  return (
                    <Pressable
                      key={`left-${option.value}`}
                      testID={`mail-settings-swipe-left-option-${option.value}`}
                      disabled={syncedDisabled}
                      onPress={() => handleSelectSwipeAction('left', option.value)}
                      accessibilityRole="radio"
                      accessibilityLabel={`Swipe left: ${option.label}`}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.pickerOption,
                        {
                          paddingHorizontal: horizontalPadding,
                          backgroundColor: selected
                            ? colors.selectionBg
                            : pressed
                              ? colors.bgHover
                              : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          typography.body,
                          { color: selected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {option.label}
                      </Text>
                      {selected ? (
                        <Check size={15} color={colors.accentText} strokeWidth={2.2} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            <SurfaceRow
              testID="mail-settings-swipe-right-row"
              disabled={syncedDisabled}
              isLast={expandedSwipePicker !== 'right'}
              onPress={() =>
                setExpandedSwipePicker((prev) => (prev === 'right' ? null : 'right'))
              }
              accessibilityLabel={`Swipe right: ${getMailSwipeActionLabel(syncedPrefs.swipeRight)}`}
            >
              <View style={styles.row}>
                <View style={styles.copy}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Swipe right
                  </Text>
                  <Text
                    testID="mail-settings-swipe-right-value"
                    style={[typography.secondary, { color: colors.accentText }]}
                  >
                    {getMailSwipeActionLabel(syncedPrefs.swipeRight)}
                  </Text>
                </View>
                {expandedSwipePicker === 'right' ? (
                  <ChevronUp size={16} color={colors.textSecondary} strokeWidth={2} />
                ) : (
                  <ChevronDown size={16} color={colors.textSecondary} strokeWidth={2} />
                )}
              </View>
            </SurfaceRow>

            {expandedSwipePicker === 'right' ? (
              <View
                testID="mail-settings-swipe-right-options"
                accessibilityRole="radiogroup"
                accessibilityLabel="Swipe right action"
                style={[
                  styles.pickerGroup,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderBottomColor: colors.borderHairline,
                  },
                ]}
              >
                {MAIL_SWIPE_ACTION_OPTIONS.map((option) => {
                  const selected = syncedPrefs.swipeRight === option.value;
                  return (
                    <Pressable
                      key={`right-${option.value}`}
                      testID={`mail-settings-swipe-right-option-${option.value}`}
                      disabled={syncedDisabled}
                      onPress={() => handleSelectSwipeAction('right', option.value)}
                      accessibilityRole="radio"
                      accessibilityLabel={`Swipe right: ${option.label}`}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.pickerOption,
                        {
                          paddingHorizontal: horizontalPadding,
                          backgroundColor: selected
                            ? colors.selectionBg
                            : pressed
                              ? colors.bgHover
                              : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          typography.body,
                          { color: selected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {option.label}
                      </Text>
                      {selected ? (
                        <Check size={15} color={colors.accentText} strokeWidth={2.2} />
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </CapabilityGateNotice>
        </SurfaceSection>

        {/* 4. Reading & triage */}
        <SurfaceSection title="Reading & triage">
          <SurfaceRow
            testID="mail-settings-conversation-grouping-row"
            disabled={syncedDisabled}
            onPress={() => handleToggleConversationGrouping(!syncedPrefs.conversationGrouping)}
            accessibilityLabel="Group replies into conversations"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Conversation grouping
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Group replies together in your message list.
                </Text>
              </View>
              <Switch
                testID="mail-settings-conversation-grouping-switch"
                value={syncedPrefs.conversationGrouping}
                disabled={syncedDisabled}
                onValueChange={handleToggleConversationGrouping}
                accessibilityLabel="Group replies into conversations"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>

          <View
            style={{
              paddingHorizontal: horizontalPadding,
              paddingVertical: spacing.sm,
            }}
          >
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Mark as read when opened
            </Text>
            <View
              testID="mail-settings-mark-read-delay-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Mark as read delay"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {MAIL_MARK_READ_DELAY_OPTIONS.map((option) => {
                const selected = syncedPrefs.markReadDelay === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`mail-settings-mark-read-delay-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectMarkReadDelay(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Mark as read: ${option.label}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                        opacity: syncedDisabled ? 0.6 : 1,
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        {
                          color: selected ? colors.textPrimary : colors.textSecondary,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <SurfaceRow
            testID="mail-settings-mark-read-on-archive-row"
            disabled={syncedDisabled}
            onPress={() =>
              handleToggleFilingMarkRead('markReadOnArchive', !syncedPrefs.markReadOnArchive)
            }
            accessibilityLabel="Mark as read when archiving"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Mark read on Archive
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Mark unread messages as read when archiving.
                </Text>
              </View>
              <Switch
                testID="mail-settings-mark-read-on-archive-switch"
                value={syncedPrefs.markReadOnArchive}
                disabled={syncedDisabled}
                onValueChange={(next) => handleToggleFilingMarkRead('markReadOnArchive', next)}
                accessibilityLabel="Mark as read when archiving"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>

          <SurfaceRow
            testID="mail-settings-mark-read-on-trash-row"
            disabled={syncedDisabled}
            onPress={() =>
              handleToggleFilingMarkRead('markReadOnTrash', !syncedPrefs.markReadOnTrash)
            }
            accessibilityLabel="Mark as read when moving to Trash"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Mark read on Trash
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Mark unread messages as read when moving to Trash.
                </Text>
              </View>
              <Switch
                testID="mail-settings-mark-read-on-trash-switch"
                value={syncedPrefs.markReadOnTrash}
                disabled={syncedDisabled}
                onValueChange={(next) => handleToggleFilingMarkRead('markReadOnTrash', next)}
                accessibilityLabel="Mark as read when moving to Trash"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>

          <SurfaceRow
            testID="mail-settings-mark-read-on-move-row"
            disabled={syncedDisabled}
            isLast
            onPress={() =>
              handleToggleFilingMarkRead('markReadOnMove', !syncedPrefs.markReadOnMove)
            }
            accessibilityLabel="Mark as read when moving to a folder"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Mark read on Move
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Mark unread messages as read when moving to another folder.
                </Text>
              </View>
              <Switch
                testID="mail-settings-mark-read-on-move-switch"
                value={syncedPrefs.markReadOnMove}
                disabled={syncedDisabled}
                onValueChange={(next) => handleToggleFilingMarkRead('markReadOnMove', next)}
                accessibilityLabel="Mark as read when moving to a folder"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>
        </SurfaceSection>

        {/* 5. Composing */}
        <SurfaceSection title="Composing">
          <View
            style={{
              paddingHorizontal: horizontalPadding,
              paddingBottom: spacing.sm,
            }}
          >
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Undo Send delay
            </Text>
            <View
              testID="mail-settings-undo-send-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Undo Send delay"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {MAIL_UNDO_SEND_OPTIONS.map((option) => {
                const selected = syncedPrefs.undoSendSeconds === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`mail-settings-undo-send-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectUndoSend(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Undo Send: ${option.label}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                        opacity: syncedDisabled ? 0.6 : 1,
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        {
                          color: selected ? colors.textPrimary : colors.textSecondary,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {option.shortLabel ?? option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            style={{
              paddingHorizontal: horizontalPadding,
              paddingBottom: spacing.sm,
            }}
          >
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Default inline image size
            </Text>
            <View
              testID="mail-settings-inline-image-size-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Default inline image size"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {MAIL_INLINE_IMAGE_SIZE_OPTIONS.map((option) => {
                const selected = syncedPrefs.inlineImageSize === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`mail-settings-inline-image-size-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectInlineImageSize(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Inline image size: ${option.label}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                        opacity: syncedDisabled ? 0.6 : 1,
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        {
                          color: selected ? colors.textPrimary : colors.textSecondary,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <SurfaceRow
            testID="mail-settings-send-checks-row"
            disabled={syncedDisabled}
            onPress={() => handleToggleSendChecks(!syncedPrefs.sendChecksEnabled)}
            accessibilityLabel="Send checks"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Send checks
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Warn before sending on missing attachments, empty subjects, or mismatched dates.
                </Text>
              </View>
              <Switch
                testID="mail-settings-send-checks-switch"
                value={syncedPrefs.sendChecksEnabled}
                disabled={syncedDisabled}
                onValueChange={handleToggleSendChecks}
                accessibilityLabel="Send checks"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>

          <SurfaceRow
            testID="mail-settings-suggest-follow-up-row"
            disabled={syncedDisabled}
            isLast
            onPress={() => handleToggleSuggestFollowUp(!syncedPrefs.suggestFollowUp)}
            accessibilityLabel="Suggest follow-up reminders"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Suggest follow-up reminders
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Suggest a reminder when a draft mentions a deadline or asks for a reply.
                </Text>
              </View>
              <Switch
                testID="mail-settings-suggest-follow-up-switch"
                value={syncedPrefs.suggestFollowUp}
                disabled={syncedDisabled}
                onValueChange={handleToggleSuggestFollowUp}
                accessibilityLabel="Suggest follow-up reminders"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>
        </SurfaceSection>

        {/* 6. Built-in Mail Views visibility */}
        <SurfaceSection
          title="Built-in Mail Views"
          description="Show or hide built-in Mail Views in Email's drawer."
        >
          {builtInViews.map((view, idx) => {
            const visible = !hiddenViewSet.has(view.id);
            return (
              <SurfaceRow
                key={view.id}
                testID={`mail-settings-view-${view.id}-row`}
                disabled={syncedDisabled}
                isLast={idx === builtInViews.length - 1}
                onPress={() => handleToggleBuiltInView(view.id, !visible)}
                accessibilityLabel={`Show ${view.name} view`}
              >
                <View style={styles.row}>
                  <View style={styles.copy}>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {view.name}
                    </Text>
                    <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                      {view.description}
                    </Text>
                  </View>
                  <Switch
                    testID={`mail-settings-view-${view.id}-switch`}
                    value={visible}
                    disabled={syncedDisabled}
                    onValueChange={(nextVisible) => handleToggleBuiltInView(view.id, nextVisible)}
                    accessibilityLabel={`Show ${view.name} view`}
                    trackColor={{
                      false: colors.borderHairline,
                      true: colors.accent,
                    }}
                    thumbColor={colors.bgElevated}
                  />
                </View>
              </SurfaceRow>
            );
          })}
        </SurfaceSection>

        {/* 7. Web handoff for Mail Accounts & Mail Rules */}
        <SurfaceSection
          title="Accounts & Mail Rules"
          description="Add or reconnect Mail Accounts, edit Signatures, and manage Mail Rules on the web."
          grouped
        >
          <SurfaceCard isLast>
            <Pressable
              testID="mail-settings-open-web"
              onPress={() => void handleOpenWebMailSettings()}
              disabled={!webMailUrl}
              accessibilityRole="button"
              accessibilityLabel="Manage Mail Accounts & Mail Rules on the web"
              style={({ pressed }) => [
                styles.webButton,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: webMailUrl ? 1 : 0.5,
                },
              ]}
            >
              <ExternalLink size={15} color={colors.accentText} strokeWidth={2} />
              <Text
                style={[
                  typography.bodyMedium,
                  styles.webButtonText,
                  { color: colors.accentText },
                ]}
              >
                Manage Mail Accounts &amp; Mail Rules on the web
              </Text>
            </Pressable>
          </SurfaceCard>
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  noticeBanner: {
    borderBottomWidth: 1,
    marginBottom: 8,
  },
  controlLabel: {
    fontWeight: '500',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  accountRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  accountDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginTop: 5,
    flexShrink: 0,
  },
  accountDotSmall: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  accountOption: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 2,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    gap: 3,
  },
  segmentedItem: {
    flex: 1,
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  pickerGroup: {
    borderBottomWidth: 1,
    paddingVertical: 4,
  },
  pickerOption: {
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  webButton: {
    minHeight: 44,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  webButtonText: {
    flexShrink: 1,
    textAlign: 'center',
  },
});
