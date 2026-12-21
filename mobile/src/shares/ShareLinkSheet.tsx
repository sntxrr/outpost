import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { Link2, Lock } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { CalendarDatePickerModal, CalendarTimePickerModal } from '@/calendar-primitives/DateTimePickerModal';
import { getDeviceTimeZone, instantToWallClock } from '@/calendar-primitives/timezone';
import { addCivilDays, formatWallDate, formatWallTime } from '@/calendar-primitives/wall-clock';
import { useOptionalCoreRuntime } from '@/core';
import { useMeCapabilitiesQuery } from '@/settings/me-capabilities';
import { ConfirmSheet } from '@/surfaces/ConfirmSheet';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces/SwipeDismissSheet';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  availableShareExpiryChoices,
  describeShareExpiry,
  generateSharePassword,
  resolveShareExpiry,
  shareExpiryChoiceLabel,
  validateSharePassword,
  type ShareCustomExpiry,
  type ShareExpiryChoice,
} from './share-expiry';
import {
  createShareLink,
  flattenShareLinkPages,
  revokeShareLink,
  shareLinkDisplayName,
  shareLinksQueryKeys,
  updateShareLink,
  useShareLinksQuery,
  type ShareLink,
  type UpdateShareLinkInput,
} from './share-links';

const ZERO_SAFE_AREA_INSETS = { top: 0, right: 0, bottom: 0, left: 0 } as const;

/** The Drive file or folder (a Note is a Drive file) being shared. */
export interface ShareLinkTarget {
  readonly id: string;
  readonly name: string;
  /** Items in Trash cannot be shared. */
  readonly inTrash?: boolean;
}

/** Device actions, injectable for tests. */
export interface ShareLinkSheetActions {
  readonly copyText: (text: string) => Promise<void>;
  readonly shareUrl: (url: string, title: string) => Promise<void>;
  /** Optional confirmation override for tests; defaults to in-sheet shared `ConfirmSheet`. */
  readonly confirm?: (options: {
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
  }) => Promise<boolean>;
}

export const defaultShareLinkSheetActions: ShareLinkSheetActions = {
  copyText: async (text) => {
    await Clipboard.setStringAsync(text);
  },
  shareUrl: async (url, title) => {
    // iOS shares a URL item; Android shares text.
    await Share.share(Platform.OS === 'ios' ? { url, title } : { message: url, title });
  },
};

/**
 * `true` when the Share Link entry should appear in a menu: the item is not in Trash
 * and the Admin has not turned Share Links off (`features.share_links`).
 */
export function useShareLinksAvailable(target: Pick<ShareLinkTarget, 'inTrash'> | null): boolean {
  const capabilities = useMeCapabilitiesQuery();
  return Boolean(target) && !target?.inTrash && capabilities.data?.features.share_links !== false;
}

export interface ShareLinkSheetProps {
  readonly visible: boolean;
  readonly onDismiss: () => void;
  readonly target: ShareLinkTarget | null;
  readonly apiClient?: OutpostApiClient | null;
  readonly actions?: ShareLinkSheetActions;
  readonly testID?: string;
}

type SheetView =
  | { readonly kind: 'list' }
  | { readonly kind: 'create' }
  | { readonly kind: 'edit'; readonly link: ShareLink }
  | { readonly kind: 'password'; readonly link: ShareLink }
  | { readonly kind: 'done'; readonly link: ShareLink; readonly password: string | null; readonly heading: string };

/**
 * Native Share Link create & manage sheet, shared by Drive and Notes.
 *
 * - Create: optional name, expiry within the Instance's `share_max_lifetime_hours`,
 *   and an optional password (typed or generated). A new password is shown once
 *   with Copy; "Copy link & share" copies the link and opens the OS share sheet.
 * - Manage each current link: Copy link, Share, Edit, Change/Add password, Remove
 *   password, Revoke.
 * - Mobile never reveals a saved password (ADR-0019): to hand it out again, set a new one.
 * - Hidden for items in Trash and when the Admin has turned Share Links off.
 */
export function ShareLinkSheet({
  visible,
  onDismiss,
  target,
  apiClient: apiClientProp,
  actions = defaultShareLinkSheetActions,
  testID = 'share-link-sheet',
}: ShareLinkSheetProps) {
  const runtime = useOptionalCoreRuntime();
  const apiClient = apiClientProp !== undefined ? apiClientProp : (runtime?.apiClient ?? null);
  const capabilities = useMeCapabilitiesQuery({ apiClient });
  const sharingOff = capabilities.data?.features.share_links === false;
  const show = visible && target !== null && !target.inTrash && !sharingOff;

  if (!show || !target) {
    return null;
  }
  return (
    <ShareLinkSheetBody
      key={target.id}
      target={target}
      onDismiss={onDismiss}
      apiClient={apiClient}
      actions={actions}
      maxHours={capabilities.data?.limits.share_max_lifetime_hours ?? 0}
      testID={testID}
    />
  );
}

function ShareLinkSheetBody({
  target,
  onDismiss,
  apiClient,
  actions,
  maxHours,
  testID,
}: {
  readonly target: ShareLinkTarget;
  readonly onDismiss: () => void;
  readonly apiClient: OutpostApiClient | null;
  readonly actions: ShareLinkSheetActions;
  readonly maxHours: number;
  readonly testID: string;
}) {
  const { theme, effectiveSurface, isPhone } = useTheme();
  const { colors, spacing, typography } = theme;
  const queryClient = useQueryClient();
  const linksQuery = useShareLinksQuery({ itemId: target.id, apiClient });
  const links = useMemo(() => flattenShareLinkPages(linksQuery.data), [linksQuery.data]);
  const [view, setView] = useState<SheetView>({ kind: 'list' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly resolve: (accepted: boolean) => void;
  } | null>(null);
  const pendingConfirmRef = useRef<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly resolve: (accepted: boolean) => void;
  } | null>(null);
  const horizontalPad = isPhone ? spacing.md : spacing.lg;

  useEffect(() => {
    pendingConfirmRef.current = pendingConfirm;
  }, [pendingConfirm]);

  useEffect(() => {
    return () => {
      pendingConfirmRef.current?.resolve(false);
      pendingConfirmRef.current = null;
    };
  }, []);

  const confirmAction = useCallback(
    (options: {
      readonly title: string;
      readonly message: string;
      readonly confirmLabel: string;
    }): Promise<boolean> => {
      if (actions.confirm) {
        return actions.confirm(options);
      }
      Keyboard.dismiss();
      return new Promise<boolean>((resolve) => {
        setPendingConfirm((prev) => {
          prev?.resolve(false);
          return { ...options, resolve };
        });
      });
    },
    [actions],
  );

  const settlePendingConfirm = useCallback((accepted: boolean) => {
    setPendingConfirm((current) => {
      current?.resolve(accepted);
      return null;
    });
  }, []);

  const handleSheetConfirmDismiss = useCallback(() => {
    if (pendingConfirm) {
      settlePendingConfirm(false);
      return false;
    }
    return true;
  }, [pendingConfirm, settlePendingConfirm]);

  /** Moves between views; a message from the last view never follows the User. */
  const goTo = useCallback((next: SheetView) => {
    setError(null);
    setNotice(null);
    setView(next);
  }, []);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: shareLinksQueryKeys.all }),
    [queryClient],
  );

  const run = useCallback(
    async (key: string, work: () => Promise<void>) => {
      if (busy) {
        return;
      }
      setBusy(key);
      setError(null);
      setNotice(null);
      try {
        await work();
      } catch (reason) {
        setError(reason instanceof Error && reason.message ? reason.message : 'Something went wrong. Try again.');
      } finally {
        setBusy(null);
      }
    },
    [busy],
  );

  const requireClient = useCallback((): OutpostApiClient => {
    if (!apiClient) {
      throw new Error('Share Links need a connection to your Outpost server.');
    }
    return apiClient;
  }, [apiClient]);

  const copyLink = (link: ShareLink) =>
    run(`copy:${link.id}`, async () => {
      if (!link.url) return;
      await actions.copyText(link.url);
      setNotice('Link copied.');
    });

  const shareLink = (link: ShareLink) =>
    run(`share:${link.id}`, async () => {
      if (!link.url) return;
      await actions.shareUrl(link.url, shareLinkDisplayName(link));
    });

  const removePassword = (link: ShareLink) =>
    run(`unlock:${link.id}`, async () => {
      const ok = await confirmAction({
        title: 'Remove password?',
        message: `Anyone with the link to “${shareLinkDisplayName(link)}” will be able to open it without a password.`,
        confirmLabel: 'Remove password',
      });
      if (!ok) return;
      await updateShareLink(requireClient(), link.id, { clear_password: true });
      await refresh();
      setNotice('Password removed.');
    });

  const revoke = (link: ShareLink) =>
    run(`revoke:${link.id}`, async () => {
      const ok = await confirmAction({
        title: 'Revoke Share Link?',
        message: `“${shareLinkDisplayName(link)}” stops working right away for everyone who has it. This can’t be undone.`,
        confirmLabel: 'Revoke',
      });
      if (!ok) return;
      await revokeShareLink(requireClient(), link.id);
      await refresh();
      setNotice(`Revoked “${shareLinkDisplayName(link)}”.`);
    });

  const buttonRadius = effectiveSurface === 'flat' ? theme.radii.none : theme.radii.sm;

  const renderButton = (options: {
    readonly id: string;
    readonly label: string;
    readonly onPress: () => void;
    readonly tone?: 'primary' | 'secondary' | 'danger';
    readonly disabled?: boolean;
    readonly accessibilityLabel?: string;
  }) => {
    const tone = options.tone ?? 'secondary';
    const disabled = options.disabled || busy !== null;
    return (
      <Pressable
        key={options.id}
        testID={`${testID}-${options.id}`}
        accessibilityRole="button"
        accessibilityLabel={options.accessibilityLabel ?? options.label}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={options.onPress}
        style={({ pressed }) => [
          styles.button,
          {
            borderRadius: buttonRadius,
            opacity: disabled ? 0.55 : 1,
            backgroundColor:
              tone === 'primary'
                ? pressed
                  ? colors.accentHover
                  : colors.accent
                : pressed
                  ? colors.bgHover
                  : colors.bgSubtle,
            borderColor: tone === 'primary' ? colors.accent : colors.borderHairline,
          },
        ]}
      >
        <Text
          style={[
            typography.caption,
            styles.buttonText,
            {
              color:
                tone === 'primary' ? colors.accentFg : tone === 'danger' ? colors.statusErr : colors.textPrimary,
            },
          ]}
        >
          {options.label}
        </Text>
      </Pressable>
    );
  };

  const header = (title: string, subtitle: string) => (
    <View style={[styles.header, { paddingHorizontal: horizontalPad, borderBottomColor: colors.borderHairline }]}>
      <Text accessibilityRole="header" style={[typography.heading, { color: colors.textPrimary }]}>
        {title}
      </Text>
      <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
        {subtitle}
      </Text>
    </View>
  );

  const banners = (
    <>
      {error ? (
        <Text testID={`${testID}-error`} accessibilityRole="alert" style={[typography.caption, { color: colors.statusErr }]}>
          {error}
        </Text>
      ) : null}
      {notice ? (
        <Text testID={`${testID}-notice`} accessibilityLiveRegion="polite" style={[typography.caption, { color: colors.textSecondary }]}>
          {notice}
        </Text>
      ) : null}
    </>
  );

  let body: React.ReactNode;
  if (view.kind === 'list') {
    body = (
      <>
        {header('Share Links', target.name)}
        <SwipeDismissSheetScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: horizontalPad, paddingVertical: spacing.md, gap: spacing.md }}
        >
          {banners}
          {linksQuery.isPending ? (
            <View testID={`${testID}-loading`} style={styles.centered}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : linksQuery.isError && links.length === 0 ? (
            <View style={styles.stack}>
              <Text style={[typography.body, { color: colors.textSecondary }]}>
                Couldn’t load Share Links. Check your connection and try again.
              </Text>
              {renderButton({ id: 'retry', label: 'Try again', onPress: () => void linksQuery.refetch() })}
            </View>
          ) : links.length === 0 ? (
            <Text testID={`${testID}-empty`} style={[typography.body, { color: colors.textSecondary }]}>
              No Share Links yet. Anyone with a link can view this item without signing in.
            </Text>
          ) : (
            links.map((link) => (
              <View
                key={link.id}
                testID={`${testID}-row-${link.id}`}
                style={[styles.row, { borderBottomColor: colors.borderHairline, gap: spacing.sm }]}
              >
                <View style={styles.rowTitle}>
                  {link.password_protected ? (
                    <Lock size={14} color={colors.textSecondary} />
                  ) : (
                    <Link2 size={14} color={colors.textSecondary} />
                  )}
                  <Text numberOfLines={1} style={[typography.bodyMedium, styles.flex, { color: colors.textPrimary }]}>
                    {shareLinkDisplayName(link)}
                  </Text>
                </View>
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {describeShareExpiry(link)}
                  {link.password_protected ? ' · Password protected' : ''}
                </Text>
                <View style={[styles.actions, { gap: spacing.xs }]}>
                  {link.can_copy && link.url
                    ? renderButton({ id: `copy-${link.id}`, label: 'Copy link', onPress: () => void copyLink(link) })
                    : null}
                  {link.can_copy && link.url
                    ? renderButton({ id: `share-${link.id}`, label: 'Share', onPress: () => void shareLink(link) })
                    : null}
                  {renderButton({ id: `edit-${link.id}`, label: 'Edit', onPress: () => goTo({ kind: 'edit', link }) })}
                  {renderButton({
                    id: `password-${link.id}`,
                    label: link.password_protected ? 'Change password' : 'Add password',
                    onPress: () => goTo({ kind: 'password', link }),
                  })}
                  {link.password_protected
                    ? renderButton({
                        id: `remove-password-${link.id}`,
                        label: 'Remove password',
                        onPress: () => void removePassword(link),
                      })
                    : null}
                  {renderButton({
                    id: `revoke-${link.id}`,
                    label: 'Revoke',
                    tone: 'danger',
                    onPress: () => void revoke(link),
                  })}
                </View>
              </View>
            ))
          )}
          {linksQuery.hasNextPage
            ? renderButton({
                id: 'load-more',
                label: linksQuery.isFetchingNextPage ? 'Loading…' : 'Load more',
                disabled: linksQuery.isFetchingNextPage,
                onPress: () => void linksQuery.fetchNextPage(),
              })
            : null}
          {renderButton({
            id: 'new',
            label: links.length > 0 ? 'New Share Link' : 'Create Share Link',
            tone: 'primary',
            onPress: () => {
              goTo({ kind: 'create' });
            },
          })}
        </SwipeDismissSheetScrollView>
      </>
    );
  } else if (view.kind === 'create' || view.kind === 'edit') {
    const editing = view.kind === 'edit' ? view.link : null;
    body = (
      <>
        {header(editing ? 'Edit Share Link' : 'New Share Link', target.name)}
        <ShareLinkForm
          key={editing?.id ?? 'create'}
          testID={testID}
          editing={editing}
          maxHours={maxHours}
          busy={busy !== null}
          banners={banners}
          horizontalPad={horizontalPad}
          renderButton={renderButton}
          onCancel={() => {
            goTo({ kind: 'list' });
          }}
          onError={setError}
          onSubmit={(values) =>
            run('save', async () => {
              const client = requireClient();
              if (editing) {
                const body: UpdateShareLinkInput = { label: values.label };
                if (values.expiry.kind === 'clear') body.clear_expiration = true;
                if (values.expiry.kind === 'set') body.expires_at = values.expiry.at;
                await updateShareLink(client, editing.id, body);
                await refresh();
                goTo({ kind: 'list' });
                setNotice('Share Link updated.');
                return;
              }
              const created = await createShareLink(client, {
                item_id: target.id,
                ...(values.label ? { label: values.label } : {}),
                ...(values.expiry.kind === 'set' ? { expires_at: values.expiry.at } : {}),
                ...(values.password ? { password: values.password } : {}),
              });
              await refresh();
              goTo({ kind: 'done', link: created, password: values.password, heading: 'Link ready' });
            })
          }
        />
      </>
    );
  } else if (view.kind === 'password') {
    body = (
      <>
        {header(view.link.password_protected ? 'Change password' : 'Add password', shareLinkDisplayName(view.link))}
        <PasswordForm
          testID={testID}
          busy={busy !== null}
          banners={banners}
          horizontalPad={horizontalPad}
          renderButton={renderButton}
          onCancel={() => {
            goTo({ kind: 'list' });
          }}
          onError={setError}
          onSubmit={(password) =>
            run('save-password', async () => {
              const updated = await updateShareLink(requireClient(), view.link.id, { password });
              await refresh();
              goTo({ kind: 'done', link: updated, password, heading: 'Password saved' });
            })
          }
        />
      </>
    );
  } else {
    const { link, password, heading } = view;
    body = (
      <>
        {header(heading, shareLinkDisplayName(link))}
        <SwipeDismissSheetScrollView
          contentContainerStyle={{ paddingHorizontal: horizontalPad, paddingVertical: spacing.md, gap: spacing.md }}
        >
          {banners}
          {link.url ? (
            <Text testID={`${testID}-url`} selectable style={[typography.body, { color: colors.textPrimary }]}>
              {link.url}
            </Text>
          ) : null}
          {password ? (
            <View
              testID={`${testID}-password-once`}
              style={[
                styles.passwordBox,
                { borderColor: colors.borderHairline, backgroundColor: colors.bgSubtle, borderRadius: buttonRadius },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Password — shown only now. Copy it before you close this.
              </Text>
              <Text testID={`${testID}-password-value`} selectable style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {password}
              </Text>
              {renderButton({
                id: 'copy-password',
                label: 'Copy password',
                onPress: () =>
                  void run('copy-password', async () => {
                    await actions.copyText(password);
                    setNotice('Password copied.');
                  }),
              })}
            </View>
          ) : null}
          {link.url
            ? renderButton({
                id: 'copy-and-share',
                label: 'Copy link & share',
                tone: 'primary',
                onPress: () =>
                  void run('copy-and-share', async () => {
                    await actions.copyText(link.url!);
                    await actions.shareUrl(link.url!, shareLinkDisplayName(link));
                  }),
              })
            : null}
          {renderButton({ id: 'done', label: 'Done', onPress: () => goTo({ kind: 'list' }) })}
        </SwipeDismissSheetScrollView>
      </>
    );
  }

  return (
    <SwipeDismissSheet
      visible
      onDismiss={onDismiss}
      confirmDismiss={handleSheetConfirmDismiss}
      swipeEnabled={pendingConfirm === null}
      dismissOnBackdropPress={pendingConfirm === null}
      detents={[480, 'max']}
      maxHeightRatio={0.88}
      tabletMaxWidth={560}
      backdropAccessibilityLabel="Close Share Links"
      testID={testID}
    >
      {body}
      <SafeAreaInsetsContext.Provider value={ZERO_SAFE_AREA_INSETS}>
        <ConfirmSheet
          visible={pendingConfirm !== null}
          title={pendingConfirm?.title ?? ''}
          message={pendingConfirm?.message ?? null}
          confirmLabel={pendingConfirm?.confirmLabel ?? 'Confirm'}
          cancelLabel="Cancel"
          tone="danger"
          useModal={false}
          onConfirm={() => settlePendingConfirm(true)}
          onCancel={() => settlePendingConfirm(false)}
          onDismiss={() => settlePendingConfirm(false)}
          testID={`${testID}-confirm`}
        />
      </SafeAreaInsetsContext.Provider>
    </SwipeDismissSheet>
  );
}

type RenderButton = (options: {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly tone?: 'primary' | 'secondary' | 'danger';
  readonly disabled?: boolean;
}) => React.ReactNode;

interface ShareLinkFormValues {
  readonly label: string;
  readonly expiry: { readonly kind: 'keep' } | { readonly kind: 'clear' } | { readonly kind: 'set'; readonly at: string };
  readonly password: string | null;
}

function tomorrowCustomExpiry(): ShareCustomExpiry {
  const zone = getDeviceTimeZone();
  const today = instantToWallClock(Date.now(), zone).slice(0, 10);
  return { date: addCivilDays(today, 1), time: '09:00' };
}

function ShareLinkForm({
  testID,
  editing,
  maxHours,
  busy,
  banners,
  horizontalPad,
  renderButton,
  onCancel,
  onError,
  onSubmit,
}: {
  readonly testID: string;
  readonly editing: ShareLink | null;
  readonly maxHours: number;
  readonly busy: boolean;
  readonly banners: React.ReactNode;
  readonly horizontalPad: number;
  readonly renderButton: RenderButton;
  readonly onCancel: () => void;
  readonly onError: (message: string | null) => void;
  readonly onSubmit: (values: ShareLinkFormValues) => void;
}) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, spacing, typography, radii } = theme;
  // Square corners on tablet Flat Architectural, like the sheet's buttons.
  const controlRadius = effectiveSurface === 'flat' ? radii.none : radii.sm;
  const [label, setLabel] = useState(editing?.label ?? '');
  const choices = useMemo(() => availableShareExpiryChoices(maxHours), [maxHours]);
  const [choice, setChoice] = useState<ShareExpiryChoice | 'keep'>(editing ? 'keep' : 'longest');
  const [custom, setCustom] = useState<ShareCustomExpiry>(tomorrowCustomExpiry);
  const [picker, setPicker] = useState<'date' | 'time' | null>(null);
  const [usePassword, setUsePassword] = useState(false);
  const [password, setPassword] = useState('');

  const submit = () => {
    onError(null);
    let expiry: ShareLinkFormValues['expiry'] = { kind: 'keep' };
    if (choice !== 'keep') {
      const resolved = resolveShareExpiry(choice, { maxHours, custom });
      if (!resolved.ok) {
        onError(resolved.error);
        return;
      }
      expiry = resolved.expiresAt
        ? { kind: 'set', at: resolved.expiresAt }
        : editing
          ? { kind: 'clear' }
          : { kind: 'keep' };
    }
    let finalPassword: string | null = null;
    if (!editing && usePassword) {
      const problem = validateSharePassword(password);
      if (problem) {
        onError(problem);
        return;
      }
      finalPassword = password;
    }
    onSubmit({ label: label.trim(), expiry, password: finalPassword });
  };

  const chip = (value: ShareExpiryChoice | 'keep', text: string) => {
    const selected = choice === value;
    return (
      <Pressable
        key={value}
        testID={`${testID}-expiry-${value}`}
        accessibilityRole="radio"
        accessibilityState={{ selected }}
        accessibilityLabel={text}
        onPress={() => setChoice(value)}
        style={[
          styles.chip,
          {
            borderRadius: radii.pill,
            borderColor: selected ? colors.accent : colors.borderHairline,
            backgroundColor: selected ? colors.selectionBg : 'transparent',
          },
        ]}
      >
        <Text style={[typography.caption, { color: selected ? colors.accentText : colors.textPrimary }]}>{text}</Text>
      </Pressable>
    );
  };

  const inputStyle = [
    typography.body,
    styles.input,
    { color: colors.textPrimary, borderColor: colors.borderStrong, borderRadius: controlRadius, backgroundColor: colors.bgCanvas },
  ];

  return (
    <SwipeDismissSheetScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: horizontalPad, paddingVertical: spacing.md, gap: spacing.md }}
    >
      {banners}
      <View style={styles.stack}>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>Link name (optional)</Text>
        <TextInput
          testID={`${testID}-label`}
          value={label}
          onChangeText={setLabel}
          maxLength={128}
          placeholder="e.g. For the design review"
          placeholderTextColor={colors.textMuted}
          accessibilityLabel="Link name"
          style={inputStyle}
        />
      </View>

      <View style={styles.stack}>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>Expires</Text>
        {maxHours > 0 ? (
          <Text style={[typography.caption, { color: colors.textMuted }]}>
            {editing ? 'Saving keeps expiry within this server’s limit.' : 'This server limits how long links last.'}
          </Text>
        ) : null}
        <View accessibilityRole="radiogroup" style={[styles.actions, { gap: spacing.xs }]}>
          {editing ? chip('keep', `Keep (${describeShareExpiry(editing)})`) : null}
          {choices.map((value) => chip(value, shareExpiryChoiceLabel(value, maxHours)))}
        </View>
        {choice === 'custom' ? (
          <View style={[styles.actions, { gap: spacing.xs }]}>
            {renderButton({
              id: 'custom-date',
              label: formatWallDate(custom.date, undefined, 'medium') || 'Pick date',
              onPress: () => setPicker('date'),
            })}
            {renderButton({
              id: 'custom-time',
              label: formatWallTime(`${custom.date}T${custom.time}:00`) || 'Pick time',
              onPress: () => setPicker('time'),
            })}
          </View>
        ) : null}
      </View>

      {!editing ? (
        <View style={styles.stack}>
          <View style={styles.switchRow}>
            <Text style={[typography.body, styles.flex, { color: colors.textPrimary }]}>Require a password</Text>
            <Switch
              testID={`${testID}-password-toggle`}
              value={usePassword}
              onValueChange={setUsePassword}
              accessibilityLabel="Require a password"
            />
          </View>
          {usePassword ? (
            <View style={[styles.passwordRow, { gap: spacing.xs }]}>
              <TextInput
                testID={`${testID}-password`}
                value={password}
                onChangeText={setPassword}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="newPassword"
                placeholder="At least 8 characters"
                placeholderTextColor={colors.textMuted}
                accessibilityLabel="Share Link password"
                style={[inputStyle, styles.flex]}
              />
              {renderButton({ id: 'generate', label: 'Generate', onPress: () => setPassword(generateSharePassword()) })}
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={[styles.actions, { gap: spacing.xs }]}>
        {renderButton({ id: 'cancel', label: 'Cancel', onPress: onCancel })}
        {renderButton({
          id: 'submit',
          label: editing ? 'Save' : 'Create link',
          tone: 'primary',
          disabled: busy,
          onPress: submit,
        })}
      </View>

      <CalendarDatePickerModal
        visible={picker === 'date'}
        title="Expiration date"
        value={custom.date}
        onSelect={(date) => setCustom((prev) => ({ ...prev, date }))}
        onClose={() => setPicker(null)}
        testID={`${testID}-date-picker`}
      />
      <CalendarTimePickerModal
        visible={picker === 'time'}
        title="Expiration time"
        value={custom.time}
        onSelect={(time) => setCustom((prev) => ({ ...prev, time }))}
        onClose={() => setPicker(null)}
        testID={`${testID}-time-picker`}
      />
    </SwipeDismissSheetScrollView>
  );
}

function PasswordForm({
  testID,
  busy,
  banners,
  horizontalPad,
  renderButton,
  onCancel,
  onError,
  onSubmit,
}: {
  readonly testID: string;
  readonly busy: boolean;
  readonly banners: React.ReactNode;
  readonly horizontalPad: number;
  readonly renderButton: RenderButton;
  readonly onCancel: () => void;
  readonly onError: (message: string | null) => void;
  readonly onSubmit: (password: string) => void;
}) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, spacing, typography, radii } = theme;
  // Square corners on tablet Flat Architectural, like the sheet's buttons.
  const controlRadius = effectiveSurface === 'flat' ? radii.none : radii.sm;
  const [password, setPassword] = useState('');
  return (
    <SwipeDismissSheetScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: horizontalPad, paddingVertical: spacing.md, gap: spacing.md }}
    >
      {banners}
      <Text style={[typography.caption, { color: colors.textSecondary }]}>
        The new password replaces the old one. You’ll see it once, so copy it to share.
      </Text>
      <View style={[styles.passwordRow, { gap: spacing.xs }]}>
        <TextInput
          testID={`${testID}-new-password`}
          value={password}
          onChangeText={setPassword}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          textContentType="newPassword"
          placeholder="At least 8 characters"
          placeholderTextColor={colors.textMuted}
          accessibilityLabel="New Share Link password"
          style={[
            typography.body,
            styles.input,
            styles.flex,
            { color: colors.textPrimary, borderColor: colors.borderStrong, borderRadius: controlRadius, backgroundColor: colors.bgCanvas },
          ]}
        />
        {renderButton({ id: 'generate', label: 'Generate', onPress: () => setPassword(generateSharePassword()) })}
      </View>
      <View style={[styles.actions, { gap: spacing.xs }]}>
        {renderButton({ id: 'cancel', label: 'Cancel', onPress: onCancel })}
        {renderButton({
          id: 'submit-password',
          label: 'Save password',
          tone: 'primary',
          disabled: busy,
          onPress: () => {
            const problem = validateSharePassword(password);
            if (problem) {
              onError(problem);
              return;
            }
            onError(null);
            onSubmit(password);
          },
        })}
      </View>
    </SwipeDismissSheetScrollView>
  );
}

const styles = StyleSheet.create({
  header: {
    paddingTop: 4,
    paddingBottom: 12,
    gap: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  centered: {
    paddingVertical: 24,
    alignItems: 'center',
  },
  stack: {
    gap: 6,
  },
  row: {
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  button: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: {
    fontWeight: '600',
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  passwordBox: {
    padding: 12,
    gap: 8,
    borderWidth: 1,
  },
});
