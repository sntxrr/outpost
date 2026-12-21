import { isAPIError, type OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import * as Sharing from 'expo-sharing';
import * as WebBrowser from 'expo-web-browser';
import {
  ArrowRightLeft,
  Check,
  Copy,
  Crown,
  FolderPlus,
  ListPlus,
  Lock,
  Mail,
  MessageSquare,
  Pencil,
  Phone,
  Plus,
  Share2,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import type { CapabilitySource } from '@/auth/capabilities';
import { useMapsHandoff, type MapsHandoffDeps } from '@/calendar-primitives/maps-handoff';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import {
  openComposer,
  openInAppLink,
  registerOverlayDetailRenderer,
  type OverlayDetailRenderProps,
  type OverlayTargetResolution,
} from '@/navigation';
import { AddToTasksSheet } from '@/screens/tasks/AddToTasksSheet';
import { LinkedTasksSection } from '@/screens/tasks/LinkedTasksSection';
import type { CacheStore } from '@/storage';
import {
  removeScopedCacheFile,
  writeScopedCacheFile,
} from '@/storage/scoped-cache-file';
import { PersonAvatar, SwipeDismissSheetScrollView } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  addContactMailVIP,
  buildPhoneSmsUrl,
  buildPhoneTelUrl,
  buildRecentMailSearchQuery,
  buildSafeWebUrl,
  contactsQueryKeys,
  copyOrMoveSingleContact,
  exportContactVCard,
  findContactMailVIP,
  formatAddressLines,
  formatContactDate,
  formatContactDisplayName,
  getContactInitials,
  getDetailFieldDisplayName,
  invalidateContactsQueries,
  isValidEmailAddress,
  removeContactMailVIP,
  updateContactGroupMembership,
  useAddressBooksQuery,
  useAllContactGroupsQuery,
  useContactDetailQuery,
  useContactMembershipsQuery,
  useMailAccountsQuery,
  useMailVIPsQuery,
  useRecentMailForContactQuery,
  type AddressBook,
  type ContactDetail,
  type ContactDetailField,
  type ContactSummary,
  type GroupSummary,
  type MailSearchHit,
  type MailVIPListResponse,
} from './contacts-queries';

const FIELD_ORDER: readonly ContactDetailField['kind'][] = ['EMAIL', 'TEL', 'ADR', 'URL'];

interface QuickActionChoice {
  readonly label: string;
  readonly value: string;
  readonly uri?: string;
}

interface QuickPickerState {
  readonly kind: 'call' | 'sms' | 'email';
  readonly title: string;
  readonly choices: readonly QuickActionChoice[];
}

export interface ContactDetailPaneProps {
  readonly contactId: string;
  /** Optional summary used for immediate display and offline fallback. */
  readonly summary?: ContactSummary;
  readonly book?: AddressBook;
  readonly books: readonly AddressBook[];
  readonly groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  /** Explicit offline override (defaults to `CoreRuntime.reachability.status === 'offline'`). */
  readonly isOffline?: boolean;
  /** True when rendered for a trashed contact (hides Mail VIP). */
  readonly trashed?: boolean;
  readonly busy?: boolean;
  readonly onEdit?: (detail: ContactDetail, etag: string) => void;
  readonly onDelete?: (
    detail: ContactDetail,
    etag: string,
    book: AddressBook | undefined,
  ) => void;
  readonly onCopyToBook?: (
    detail: ContactDetail,
    etag: string,
    destinationBookId: string,
  ) => void | Promise<void>;
  readonly onMoveToBook?: (
    detail: ContactDetail,
    etag: string,
    destinationBookId: string,
  ) => void | Promise<void>;
  readonly onShowAllInMail?: (searchQuery: string) => void;
  readonly onOpenMailMessage?: (hit: MailSearchHit) => void;
  /** Injectable URL opener for `tel:` and `sms:` links. */
  readonly openUrl?: (url: string) => Promise<void>;
  /** Injectable Maps handoff for Address taps (defaults to the system Maps apps). */
  readonly mapsHandoffDeps?: MapsHandoffDeps;
  /** Optional server capabilities override (defaults to the signed-in session's). */
  readonly capabilities?: CapabilitySource;
  /** Injectable browser opener for website / social profile links. */
  readonly openWebBrowser?: (url: string) => Promise<void>;
  /** Injectable clipboard writer (defaults to `expo-clipboard`). */
  readonly copyToClipboard?: (text: string) => Promise<void>;
  /** Injectable `.vcf` exporter (defaults to server export + `expo-sharing`). */
  readonly exportVCard?: (contactId: string, displayName: string) => Promise<void>;
  /** Set when rendered inside `#1085` `OverlayDetailHost`. */
  readonly overlayMode?: boolean;
  readonly onOverlayStatusChange?: (resolution: OverlayTargetResolution) => void;
}

async function defaultOpenUrl(url: string): Promise<void> {
  await Linking.openURL(url);
}

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

async function defaultCopyToClipboard(text: string): Promise<void> {
  await Clipboard.setStringAsync(text);
}

function sanitizeVCardFilename(displayName: string, contactId: string): string {
  const slug = displayName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${slug || contactId}.vcf`;
}

function formatShortMailDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 10);
  }
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

function synthesizeDetailFromSummary(summary: ContactSummary): ContactDetail {
  const details: ContactDetailField[] = [];
  let line = 1;
  if (summary.email?.trim()) {
    details.push({ kind: 'EMAIL', line: line++, label: '', value: summary.email.trim() });
  }
  if (summary.phone?.trim()) {
    details.push({ kind: 'TEL', line: line++, label: '', value: summary.phone.trim() });
  }
  return {
    id: summary.id,
    address_book_id: summary.address_book_id,
    display_name: summary.display_name,
    first_name: summary.first_name ?? '',
    last_name: summary.last_name ?? '',
    organization: summary.organization ?? '',
    email: summary.email,
    phone: summary.phone,
    etag: summary.etag,
    has_photo: Boolean(summary.photo_url),
    photo_url: summary.photo_url,
    details,
  };
}

function buildChoiceLabel(detail: ContactDetailField, value: string): string {
  return detail.label?.trim() ? `${value} · ${detail.label.trim()}` : value;
}

/**
 * Outpost Mobile Wave 1 Contact detail card (#1095):
 * - Works in phone drill-in, tablet right pane, and `#1085` `OverlayDetailHost`
 * - 3-button native quick-action bar (Call, Message/SMS, Email + multi-value picker;
 *   no Add to Tasks in Wave 1)
 * - Subtle `Mail VIP` Crown toggle when ≥1 Mail Account is connected (hidden in Trash,
 *   active on read-only/synced books)
 * - Tap-to-act + Copy (`expo-clipboard`) on every field
 * - Group membership chips (`+` / `×` when writable) + read-only `"Imported categories"`
 * - Recent Mail (top 5 + `"Show all in Mail"`)
 * - Linked Tasks rendered via `LinkedTasksSection` (routing through `OverlayDetailHost`)
 * - Read-only Address Book lock/banner hiding Edit/Delete/Move/Group-edit while
 *   keeping Copy to writable book, Export `.vcf`, Call/SMS/Email, and `Mail VIP` active
 */
export function ContactDetailPane({
  contactId,
  summary,
  book: bookProp,
  books,
  groupsByBook,
  apiClient,
  cacheStore,
  isOffline: isOfflineProp,
  trashed = false,
  busy = false,
  onEdit,
  onDelete,
  onCopyToBook,
  onMoveToBook,
  onShowAllInMail,
  onOpenMailMessage,
  openUrl = defaultOpenUrl,
  mapsHandoffDeps,
  capabilities,
  openWebBrowser = defaultOpenWebBrowser,
  copyToClipboard = defaultCopyToClipboard,
  exportVCard,
  overlayMode = false,
  onOverlayStatusChange,
}: ContactDetailPaneProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const automaticCacheDir = mobileRuntime?.storage?.layout.automaticCacheDir;
  const automaticFileCache = mobileRuntime?.automaticFileCache;
  const queryClient = useQueryClient();
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  // Address → Maps is an optional external call: it follows the User's synced
  // `external_lookups_enabled` and the Admin ceiling, like Calendar locations and web.
  const {
    enabled: mapsEnabled,
    openLocation: openAddressInMaps,
    chooserElement: mapsChooser,
  } = useMapsHandoff(mapsHandoffDeps, {
    apiClient,
    capabilities,
  });

  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';

  const [quickPicker, setQuickPicker] = useState<QuickPickerState | null>(null);
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const [transferMode, setTransferMode] = useState<'copy' | 'move' | null>(null);
  const [copiedLineKey, setCopiedLineKey] = useState<string | null>(null);
  const [vipBusy, setVipBusy] = useState(false);
  const [groupBusy, setGroupBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [addToTasksOpen, setAddToTasksOpen] = useState(false);

  const detailQuery = useContactDetailQuery(apiClient, contactId, cacheStore, !isOffline);

  const resolvedDetail = useMemo<ContactDetail | null>(() => {
    if (detailQuery.data?.card) {
      return detailQuery.data.card;
    }
    if (summary) {
      return synthesizeDetailFromSummary(summary);
    }
    return null;
  }, [detailQuery.data?.card, summary]);

  const resolvedEtag = detailQuery.data?.etag || resolvedDetail?.etag || summary?.etag || '';

  const resolvedBook = useMemo<AddressBook | undefined>(() => {
    if (bookProp) {
      return bookProp;
    }
    const bookId = resolvedDetail?.address_book_id ?? summary?.address_book_id;
    return bookId ? books.find((b) => b.id === bookId) : undefined;
  }, [bookProp, books, resolvedDetail?.address_book_id, summary?.address_book_id]);

  // Report overlay resolution status when mounted in #1085 OverlayDetailHost.
  useEffect(() => {
    if (!overlayMode || !onOverlayStatusChange) {
      return;
    }
    if (isOffline && !resolvedDetail) {
      onOverlayStatusChange({ status: 'offline' });
      return;
    }
    if (detailQuery.isError && !resolvedDetail) {
      if (isAPIError(detailQuery.error) && detailQuery.error.status === 404) {
        onOverlayStatusChange({ status: 'deleted' });
      }
    }
  }, [
    detailQuery.error,
    detailQuery.isError,
    isOffline,
    onOverlayStatusChange,
    overlayMode,
    resolvedDetail,
  ]);

  const membershipsQuery = useContactMembershipsQuery(apiClient, contactId, !isOffline);
  const mailAccountsQuery = useMailAccountsQuery(apiClient, !trashed && !isOffline);
  const hasMailAccount = !trashed && (mailAccountsQuery.data?.length ?? 0) > 0;
  // Fetch Mail VIPs in parallel with Mail accounts so the VIP toggle does not wait
  // on a serial two-hop waterfall (`showMailVip` still gates on `hasMailAccount`).
  const mailVipsQuery = useMailVIPsQuery(apiClient, !trashed && !isOffline);

  const rawDetails = useMemo(
    () => resolvedDetail?.details ?? [],
    [resolvedDetail?.details],
  );

  const displayName = resolvedDetail
    ? formatContactDisplayName(resolvedDetail, 'first')
    : 'Contact';

  const fallbackEmail = resolvedDetail?.email;
  const fallbackPhone = resolvedDetail?.phone;

  const emailChoices = useMemo<QuickActionChoice[]>(() => {
    const out: QuickActionChoice[] = [];
    for (const detail of rawDetails) {
      if (detail.kind !== 'EMAIL') {
        continue;
      }
      const trimmed = detail.value.trim();
      if (!isValidEmailAddress(trimmed)) {
        continue;
      }
      out.push({
        label: buildChoiceLabel(detail, trimmed),
        value: trimmed,
      });
    }
    if (out.length === 0 && fallbackEmail && isValidEmailAddress(fallbackEmail)) {
      const trimmed = fallbackEmail.trim();
      out.push({ label: trimmed, value: trimmed });
    }
    return out;
  }, [fallbackEmail, rawDetails]);

  const phoneChoices = useMemo<QuickActionChoice[]>(() => {
    const out: QuickActionChoice[] = [];
    for (const detail of rawDetails) {
      if (detail.kind !== 'TEL') {
        continue;
      }
      const telUri = buildPhoneTelUrl(detail.value);
      if (!telUri) {
        continue;
      }
      const display = detail.value.replace(/^tel:/i, '').trim();
      out.push({
        label: buildChoiceLabel(detail, display),
        value: display,
        uri: telUri,
      });
    }
    if (out.length === 0 && fallbackPhone) {
      const telUri = buildPhoneTelUrl(fallbackPhone);
      if (telUri) {
        const display = fallbackPhone.replace(/^tel:/i, '').trim();
        out.push({ label: display, value: display, uri: telUri });
      }
    }
    return out;
  }, [fallbackPhone, rawDetails]);

  const recentMailPlan = useMemo(
    () => buildRecentMailSearchQuery(emailChoices.map((c) => c.value)),
    [emailChoices],
  );

  const recentMailQuery = useRecentMailForContactQuery(
    apiClient,
    recentMailPlan.cardQuery,
    hasMailAccount && !isOffline && recentMailPlan.addresses.length > 0,
  );

  const sortedFields = useMemo(() => {
    return rawDetails
      .filter((d) => d.kind !== 'NOTE')
      .map((detail, index) => ({
        detail,
        index,
        rank: FIELD_ORDER.indexOf(detail.kind),
      }))
      .sort(
        (a, b) =>
          (a.rank < 0 ? FIELD_ORDER.length : a.rank) -
            (b.rank < 0 ? FIELD_ORDER.length : b.rank) || a.index - b.index,
      )
      .map((entry) => entry.detail);
  }, [rawDetails]);

  const noteFields = useMemo(
    () => rawDetails.filter((d) => d.kind === 'NOTE' && d.value.trim().length > 0),
    [rawDetails],
  );

  const isWritableBook = resolvedBook ? resolvedBook.writable : true;
  const isReadOnlyBook = Boolean(resolvedBook && !resolvedBook.writable);
  const writableDestinations = useMemo(
    () =>
      books.filter(
        (b) => b.writable && b.id !== (resolvedDetail?.address_book_id ?? resolvedBook?.id),
      ),
    [books, resolvedBook?.id, resolvedDetail?.address_book_id],
  );
  const allWritableBooks = useMemo(() => books.filter((b) => b.writable), [books]);

  const activeVip = useMemo(
    () => findContactMailVIP(mailVipsQuery.data?.items, contactId),
    [contactId, mailVipsQuery.data?.items],
  );
  const showMailVip = hasMailAccount && !trashed && mailVipsQuery.data !== undefined;

  const assignedGroups = useMemo(
    () => membershipsQuery.data?.items ?? [],
    [membershipsQuery.data?.items],
  );
  const importedCategories = useMemo(
    () => (membershipsQuery.data?.inline_categories ?? []).filter((c) => c.trim().length > 0),
    [membershipsQuery.data?.inline_categories],
  );
  const availableGroupsToAdd = useMemo(() => {
    const bookId = resolvedDetail?.address_book_id ?? resolvedBook?.id;
    if (!bookId) {
      return [];
    }
    const allInBook = groupsByBook[bookId] ?? [];
    const assignedIds = new Set(assignedGroups.map((g) => g.id));
    return allInBook.filter((g) => !assignedIds.has(g.id));
  }, [assignedGroups, groupsByBook, resolvedBook?.id, resolvedDetail?.address_book_id]);

  const handleOpenEmail = useCallback(
    (address: string) => {
      openComposer({
        mode: 'new',
        to: [{ email: address, name: displayName }],
        source: 'contacts',
      });
    },
    [displayName],
  );

  const handleOpenTel = useCallback(
    (rawPhone: string) => {
      const uri = buildPhoneTelUrl(rawPhone);
      if (uri) {
        void openUrl(uri).catch(() => undefined);
      }
    },
    [openUrl],
  );

  const handleOpenSms = useCallback(
    (rawPhone: string) => {
      const uri = buildPhoneSmsUrl(rawPhone);
      if (uri) {
        void openUrl(uri).catch(() => undefined);
      }
    },
    [openUrl],
  );

  const handleQuickCall = useCallback(() => {
    if (phoneChoices.length === 0) {
      return;
    }
    if (phoneChoices.length === 1) {
      handleOpenTel(phoneChoices[0]!.value);
      return;
    }
    setQuickPicker({ kind: 'call', title: 'Call number', choices: phoneChoices });
  }, [handleOpenTel, phoneChoices]);

  const handleQuickSms = useCallback(() => {
    if (phoneChoices.length === 0) {
      return;
    }
    if (phoneChoices.length === 1) {
      handleOpenSms(phoneChoices[0]!.value);
      return;
    }
    setQuickPicker({ kind: 'sms', title: 'Message number', choices: phoneChoices });
  }, [handleOpenSms, phoneChoices]);

  const handleQuickEmail = useCallback(() => {
    if (emailChoices.length === 0) {
      return;
    }
    if (emailChoices.length === 1) {
      handleOpenEmail(emailChoices[0]!.value);
      return;
    }
    setQuickPicker({ kind: 'email', title: 'Email address', choices: emailChoices });
  }, [emailChoices, handleOpenEmail]);

  const handlePickQuickChoice = useCallback(
    (choice: QuickActionChoice) => {
      const kind = quickPicker?.kind;
      setQuickPicker(null);
      if (kind === 'call') {
        handleOpenTel(choice.value);
      } else if (kind === 'sms') {
        handleOpenSms(choice.value);
      } else if (kind === 'email') {
        handleOpenEmail(choice.value);
      }
    },
    [handleOpenEmail, handleOpenSms, handleOpenTel, quickPicker?.kind],
  );

  const handleCopyField = useCallback(
    async (lineKey: string, text: string) => {
      try {
        await copyToClipboard(text);
        setCopiedLineKey(lineKey);
      } catch {
        setActionError('Could not copy to clipboard.');
      }
    },
    [copyToClipboard],
  );

  const handleToggleMailVip = useCallback(async () => {
    if (!apiClient || isOffline || vipBusy) {
      return;
    }
    setVipBusy(true);
    setActionError(null);
    try {
      if (activeVip) {
        await removeContactMailVIP(apiClient, activeVip.id);
        queryClient.setQueryData<MailVIPListResponse>(
          contactsQueryKeys.mailVips(),
          (prev) => {
            if (!prev) return prev;
            const items = prev.items.filter((v) => v.id !== activeVip.id);
            return { items, resolved_emails: items.flatMap((v) => v.emails) };
          },
        );
      } else {
        const created = await addContactMailVIP(apiClient, contactId);
        if (created) {
          queryClient.setQueryData<MailVIPListResponse>(
            contactsQueryKeys.mailVips(),
            (prev) => {
              if (!prev) return { items: [created], resolved_emails: created.emails };
              if (prev.items.some((v) => v.id === created.id)) return prev;
              const items = [created, ...prev.items];
              return { items, resolved_emails: items.flatMap((v) => v.emails) };
            },
          );
        }
      }
      await queryClient.invalidateQueries({ queryKey: contactsQueryKeys.mailVips() });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not update Mail VIP.');
    } finally {
      setVipBusy(false);
    }
  }, [activeVip, apiClient, contactId, isOffline, queryClient, vipBusy]);

  const handleAddGroup = useCallback(
    async (group: GroupSummary) => {
      if (!apiClient || isOffline || isReadOnlyBook || groupBusy) {
        return;
      }
      setGroupPickerOpen(false);
      setGroupBusy(true);
      setActionError(null);
      try {
        await updateContactGroupMembership(apiClient, group, 'add', contactId);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not add to group.');
      } finally {
        setGroupBusy(false);
      }
    },
    [apiClient, contactId, groupBusy, isOffline, isReadOnlyBook, queryClient],
  );

  const handleRemoveGroup = useCallback(
    async (group: GroupSummary) => {
      if (!apiClient || isOffline || isReadOnlyBook || groupBusy) {
        return;
      }
      setGroupBusy(true);
      setActionError(null);
      try {
        await updateContactGroupMembership(apiClient, group, 'remove', contactId);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not remove from group.');
      } finally {
        setGroupBusy(false);
      }
    },
    [apiClient, contactId, groupBusy, isOffline, isReadOnlyBook, queryClient],
  );

  const handleExportVCard = useCallback(async () => {
    if (exportBusy) {
      return;
    }
    setExportBusy(true);
    setActionError(null);
    let tempFilename: string | null = null;
    let tempFile: Awaited<ReturnType<typeof writeScopedCacheFile>>['file'] = null;
    try {
      if (exportVCard) {
        await exportVCard(contactId, displayName);
        return;
      }
      if (!apiClient || isOffline) {
        setActionError(OFFLINE_CONTACTS_EDIT_MESSAGE);
        return;
      }
      const vcardText = await exportContactVCard(apiClient, contactId);
      tempFilename = sanitizeVCardFilename(displayName, contactId);
      const written = await writeScopedCacheFile({
        automaticCache: automaticFileCache,
        automaticCacheDir,
        subDir: 'exports',
        filename: tempFilename,
        bytes: new TextEncoder().encode(vcardText),
        mimeType: 'text/vcard',
      });
      tempFile = written.file;
      const available = await Sharing.isAvailableAsync();
      if (available) {
        await Sharing.shareAsync(written.uri, {
          mimeType: 'text/vcard',
          UTI: 'public.vcard',
          dialogTitle: `Export ${displayName}`,
        });
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not export vCard.');
    } finally {
      if (tempFilename) {
        await removeScopedCacheFile({
          automaticCache: automaticFileCache,
          subDir: 'exports',
          filename: tempFilename,
          file: tempFile,
        }).catch(() => undefined);
      }
      setExportBusy(false);
    }
  }, [
    apiClient,
    automaticCacheDir,
    automaticFileCache,
    contactId,
    displayName,
    exportBusy,
    exportVCard,
    isOffline,
  ]);

  const handleTransferSelect = useCallback(
    async (destinationBookId: string) => {
      if (!resolvedDetail || !transferMode) {
        return;
      }
      const mode = transferMode;
      setTransferMode(null);
      if (mode === 'copy') {
        await onCopyToBook?.(resolvedDetail, resolvedEtag, destinationBookId);
      } else {
        await onMoveToBook?.(resolvedDetail, resolvedEtag, destinationBookId);
      }
    },
    [onCopyToBook, onMoveToBook, resolvedDetail, resolvedEtag, transferMode],
  );

  const handleOpenMailHit = useCallback(
    (hit: MailSearchHit) => {
      if (onOpenMailMessage) {
        onOpenMailMessage(hit);
        return;
      }
      openInAppLink(`/mail/messages/${encodeURIComponent(hit.id)}`, {
        label: hit.subject || '(No subject)',
      });
    },
    [onOpenMailMessage],
  );

  if (detailQuery.isLoading && !resolvedDetail) {
    return (
      <View testID="contact-detail-loading" style={[styles.centeredState, { padding: spacing.xl }]}>
        <ActivityIndicator color={colors.accent} />
        <Text style={[typography.secondary, { color: colors.textMuted }]}>Loading contact…</Text>
      </View>
    );
  }

  if (!resolvedDetail) {
    return (
      <View testID="contact-detail-missing" style={[styles.centeredState, { padding: spacing.xl }]}>
        <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
          Contact unavailable
        </Text>
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          {isOffline ? OFFLINE_CONTACTS_EDIT_MESSAGE : 'This contact could not be loaded.'}
        </Text>
      </View>
    );
  }

  const subtitleParts: string[] = [];
  const titleDetail = rawDetails.find((d) => d.kind === 'TITLE' && d.value.trim());
  if (titleDetail?.value.trim()) {
    subtitleParts.push(titleDetail.value.trim());
  }
  if (resolvedDetail.organization && resolvedDetail.organization !== displayName) {
    subtitleParts.push(resolvedDetail.organization);
  }
  if (resolvedDetail.department) {
    subtitleParts.push(resolvedDetail.department);
  }
  const subtitle = subtitleParts.join(' · ');

  const isCardSurface = surfaceMetrics.itemUsesCard;
  const sectionContainerStyle = isCardSurface
    ? {
        backgroundColor: colors.bgElevated,
        borderColor: colors.borderHairline,
        borderWidth: 1,
        borderRadius: radii.md,
        padding: spacing.md,
      }
    : {
        borderTopColor: colors.borderHairline,
        borderTopWidth: StyleSheet.hairlineWidth,
        paddingVertical: spacing.md,
      };

  const transferChoices =
    transferMode === 'copy'
      ? isReadOnlyBook
        ? allWritableBooks
        : writableDestinations
      : writableDestinations;

  const recentHits = recentMailQuery.data ?? [];

  return (
    <View testID="contact-detail-pane" style={[styles.root, { backgroundColor: colors.bgCanvas }]}>
      <SwipeDismissSheetScrollView
        gestureTestID="contact-detail-scroll-native"
        contentContainerStyle={[
          styles.scrollContent,
          { padding: spacing.lg, gap: spacing.md },
        ]}
      >
        {/* Read-only Address Book lock banner */}
        {isReadOnlyBook && resolvedBook ? (
          <View
            testID="contact-readonly-banner"
            style={[
              styles.banner,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            <Lock size={14} color={colors.textSecondary} strokeWidth={1.9} />
            <Text style={[typography.caption, styles.bannerText, { color: colors.textSecondary }]}>
              {`${resolvedBook.name} is read-only. You can still call, message, email, export .vcf, toggle Mail VIP, or copy to a writable Address Book.`}
            </Text>
          </View>
        ) : null}

        {/* Offline state banner for online-only Contacts mutations */}
        {isOffline ? (
          <View
            testID="contact-offline-banner"
            style={[
              styles.banner,
              {
                backgroundColor: colors.waitingSurface,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            <WifiOff size={14} color={colors.statusWarn} strokeWidth={1.9} />
            <Text style={[typography.caption, styles.bannerText, { color: colors.textPrimary }]}>
              {OFFLINE_CONTACTS_EDIT_MESSAGE}
            </Text>
          </View>
        ) : null}

        {actionError ? (
          <View
            testID="contact-detail-error"
            style={[
              styles.banner,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.statusErr,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
              {actionError}
            </Text>
          </View>
        ) : null}

        {/* Header: Avatar/initials + name/title/company + Address Book badge */}
        <View style={styles.headerRow}>
          <PersonAvatar
            testID="contact-detail-avatar"
            imageTestID="contact-detail-photo"
            name={displayName}
            email={
              rawDetails.find((d) => d.kind === 'EMAIL' && d.value.trim())?.value ??
              undefined
            }
            initials={getContactInitials(resolvedDetail)}
            colorSeed={resolvedDetail.id || displayName}
            photoUrl={resolvedDetail.photo_url}
            size={60}
          />

          <View style={styles.headerTitleCol}>
            <Text
              testID="contact-detail-name"
              style={[typography.title, { color: colors.textPrimary }]}
            >
              {displayName}
            </Text>
            {subtitle ? (
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {subtitle}
              </Text>
            ) : null}
            {resolvedBook ? (
              <View style={styles.bookBadgeRow}>
                <View style={[styles.bookDot, { backgroundColor: resolvedBook.color }]} />
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {resolvedBook.name}
                </Text>
                {isReadOnlyBook ? (
                  <Lock size={11} color={colors.textMuted} strokeWidth={1.9} />
                ) : null}
              </View>
            ) : null}
          </View>
        </View>

        {/* Wave 2 4-button native quick-action bar: Call, Message/SMS, Email, Add to Tasks */}
        <View testID="contact-quick-actions" style={styles.quickActionRow}>
          <Pressable
            testID="contact-quick-call"
            disabled={phoneChoices.length === 0}
            onPress={handleQuickCall}
            accessibilityRole="button"
            accessibilityLabel="Call"
            accessibilityState={{ disabled: phoneChoices.length === 0 }}
            style={({ pressed }) => [
              styles.quickButton,
              {
                borderRadius: radii.md,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: phoneChoices.length === 0 ? 0.45 : 1,
              },
            ]}
          >
            <Phone size={17} color={colors.accentText} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
              Call
            </Text>
          </Pressable>

          <Pressable
            testID="contact-quick-sms"
            disabled={phoneChoices.length === 0}
            onPress={handleQuickSms}
            accessibilityRole="button"
            accessibilityLabel="Message"
            accessibilityState={{ disabled: phoneChoices.length === 0 }}
            style={({ pressed }) => [
              styles.quickButton,
              {
                borderRadius: radii.md,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: phoneChoices.length === 0 ? 0.45 : 1,
              },
            ]}
          >
            <MessageSquare size={17} color={colors.accentText} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
              Message
            </Text>
          </Pressable>

          <Pressable
            testID="contact-quick-email"
            disabled={emailChoices.length === 0}
            onPress={handleQuickEmail}
            accessibilityRole="button"
            accessibilityLabel="Email"
            accessibilityState={{ disabled: emailChoices.length === 0 }}
            style={({ pressed }) => [
              styles.quickButton,
              {
                borderRadius: radii.md,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: emailChoices.length === 0 ? 0.45 : 1,
              },
            ]}
          >
            <Mail size={17} color={colors.accentText} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
              Email
            </Text>
          </Pressable>

          {!trashed ? (
            <Pressable
              testID="contact-quick-add-to-tasks"
              onPress={() => setAddToTasksOpen(true)}
              accessibilityRole="button"
              accessibilityLabel="Add to Tasks"
              style={({ pressed }) => [
                styles.quickButton,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <ListPlus size={17} color={colors.accentText} strokeWidth={1.9} />
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}
              >
                Add to Tasks
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Secondary actions row: Mail VIP (Crown), Edit, Copy to writable book, Move, Export .vcf, Delete */}
        <View style={styles.secondaryActionsRow}>
          {showMailVip ? (
            <Pressable
              testID="contact-mail-vip-toggle"
              disabled={isOffline || vipBusy || busy}
              onPress={() => void handleToggleMailVip()}
              accessibilityRole="button"
              accessibilityLabel={activeVip ? 'Remove from Mail VIP' : 'Mark as Mail VIP'}
              accessibilityState={{
                selected: Boolean(activeVip),
                disabled: isOffline || vipBusy || busy,
              }}
              style={({ pressed }) => [
                styles.actionPill,
                {
                  borderRadius: radii.pill,
                  borderColor: activeVip ? colors.selectionBorder : colors.borderHairline,
                  backgroundColor: activeVip
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : colors.bgSubtle,
                  opacity: isOffline || vipBusy ? 0.5 : 1,
                },
              ]}
            >
              <Crown
                size={14}
                color={activeVip ? colors.accentText : colors.textSecondary}
                strokeWidth={1.9}
              />
              <Text
                style={[
                  typography.caption,
                  { color: activeVip ? colors.accentText : colors.textPrimary, fontWeight: '600' },
                ]}
              >
                Mail VIP
              </Text>
            </Pressable>
          ) : null}

          {isWritableBook && !overlayMode && onEdit ? (
            <Pressable
              testID="contact-action-edit"
              disabled={isOffline || busy}
              onPress={() => onEdit(resolvedDetail, resolvedEtag)}
              accessibilityRole="button"
              accessibilityLabel="Edit contact"
              accessibilityState={{ disabled: isOffline || busy }}
              style={({ pressed }) => [
                styles.actionPill,
                {
                  borderRadius: radii.pill,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: isOffline || busy ? 0.45 : 1,
                },
              ]}
            >
              <Pencil size={13} color={colors.textPrimary} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textPrimary }]}>Edit</Text>
            </Pressable>
          ) : null}

          {onCopyToBook &&
          (isReadOnlyBook ? allWritableBooks.length > 0 : writableDestinations.length > 0) ? (
            <Pressable
              testID="contact-action-copy"
              disabled={isOffline || busy}
              onPress={() => setTransferMode('copy')}
              accessibilityRole="button"
              accessibilityLabel="Copy to writable Address Book"
              accessibilityState={{ disabled: isOffline || busy }}
              style={({ pressed }) => [
                styles.actionPill,
                {
                  borderRadius: radii.pill,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: isOffline || busy ? 0.45 : 1,
                },
              ]}
            >
              <FolderPlus size={13} color={colors.textPrimary} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textPrimary }]}>Copy to book</Text>
            </Pressable>
          ) : null}

          {isWritableBook && writableDestinations.length > 0 && !overlayMode && onMoveToBook ? (
            <Pressable
              testID="contact-action-move"
              disabled={isOffline || busy}
              onPress={() => setTransferMode('move')}
              accessibilityRole="button"
              accessibilityLabel="Move to Address Book"
              accessibilityState={{ disabled: isOffline || busy }}
              style={({ pressed }) => [
                styles.actionPill,
                {
                  borderRadius: radii.pill,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: isOffline || busy ? 0.45 : 1,
                },
              ]}
            >
              <ArrowRightLeft size={13} color={colors.textPrimary} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.textPrimary }]}>Move</Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="contact-action-export-vcf"
            disabled={exportBusy || (isOffline && !exportVCard)}
            onPress={() => void handleExportVCard()}
            accessibilityRole="button"
            accessibilityLabel="Export vCard"
            accessibilityState={{ disabled: exportBusy || (isOffline && !exportVCard) }}
            style={({ pressed }) => [
              styles.actionPill,
              {
                borderRadius: radii.pill,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                opacity: exportBusy || (isOffline && !exportVCard) ? 0.45 : 1,
              },
            ]}
          >
            <Share2 size={13} color={colors.textPrimary} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary }]}>Export .vcf</Text>
          </Pressable>

          {isWritableBook && !overlayMode && onDelete ? (
            <Pressable
              testID="contact-action-delete"
              disabled={isOffline || busy}
              onPress={() => onDelete(resolvedDetail, resolvedEtag, resolvedBook)}
              accessibilityRole="button"
              accessibilityLabel="Delete contact"
              accessibilityState={{ disabled: isOffline || busy }}
              style={({ pressed }) => [
                styles.actionPill,
                {
                  borderRadius: radii.pill,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: isOffline || busy ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>Delete</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Inline multi-value quick picker sheet */}
        {quickPicker ? (
          <View
            testID="contact-quick-picker"
            style={[
              styles.inlineSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                padding: spacing.md,
                gap: spacing.xs,
              },
            ]}
          >
            <View style={styles.inlineSheetHeader}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {quickPicker.title}
              </Text>
              <Pressable
                testID="contact-quick-picker-close"
                onPress={() => setQuickPicker(null)}
                accessibilityRole="button"
                accessibilityLabel="Close picker"
              >
                <X size={16} color={colors.textMuted} />
              </Pressable>
            </View>
            {quickPicker.choices.map((choice, idx) => (
              <Pressable
                key={`${choice.value}-${idx}`}
                testID={`contact-quick-picker-choice-${idx}`}
                onPress={() => handlePickQuickChoice(choice)}
                accessibilityRole="button"
                accessibilityLabel={choice.label}
                style={({ pressed }) => [
                  styles.pickerOption,
                  {
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  },
                ]}
              >
                <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                  {choice.label}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Inline Copy / Move destination Address Book picker */}
        {transferMode ? (
          <View
            testID="contact-book-transfer-picker"
            style={[
              styles.inlineSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                padding: spacing.md,
                gap: spacing.xs,
              },
            ]}
          >
            <View style={styles.inlineSheetHeader}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {transferMode === 'copy'
                  ? 'Copy to writable Address Book'
                  : 'Move to Address Book'}
              </Text>
              <Pressable
                testID="contact-book-transfer-close"
                onPress={() => setTransferMode(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
              >
                <X size={16} color={colors.textMuted} />
              </Pressable>
            </View>
            {transferChoices.map((dest) => (
              <Pressable
                key={dest.id}
                testID={`contact-book-transfer-option-${dest.id}`}
                onPress={() => void handleTransferSelect(dest.id)}
                accessibilityRole="button"
                accessibilityLabel={dest.name}
                style={({ pressed }) => [
                  styles.pickerOption,
                  {
                    borderRadius: radii.sm,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  },
                ]}
              >
                <View style={[styles.bookDot, { backgroundColor: dest.color }]} />
                <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                  {dest.name}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Contact Groups chips (+ / x when writable) & Read-only "Imported categories" */}
        {assignedGroups.length > 0 || (isWritableBook && availableGroupsToAdd.length > 0) || importedCategories.length > 0 ? (
          <View testID="contact-groups-section" style={[sectionContainerStyle, { gap: spacing.sm }]}>
            {assignedGroups.length > 0 || (isWritableBook && availableGroupsToAdd.length > 0) ? (
              <View style={{ gap: spacing.xs }}>
                <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                  Groups
                </Text>
                <View style={styles.chipWrap}>
                  {assignedGroups.map((group) => (
                    <View
                      key={group.id}
                      testID={`contact-group-chip-${group.id}`}
                      style={[
                        styles.groupChip,
                        {
                          backgroundColor: colors.bgSubtle,
                          borderColor: colors.borderHairline,
                          borderRadius: radii.pill,
                        },
                      ]}
                    >
                      <Text style={[typography.caption, { color: colors.textPrimary }]}>
                        {group.name}
                      </Text>
                      {isWritableBook ? (
                        <Pressable
                          testID={`contact-group-remove-${group.id}`}
                          disabled={isOffline || groupBusy}
                          onPress={() => void handleRemoveGroup(group)}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove from ${group.name}`}
                          accessibilityState={{ disabled: isOffline || groupBusy }}
                          style={styles.chipRemoveBtn}
                        >
                          <X size={12} color={colors.textMuted} strokeWidth={2} />
                        </Pressable>
                      ) : null}
                    </View>
                  ))}

                  {isWritableBook && availableGroupsToAdd.length > 0 ? (
                    <Pressable
                      testID="contact-group-add-button"
                      disabled={isOffline || groupBusy}
                      onPress={() => setGroupPickerOpen((open) => !open)}
                      accessibilityRole="button"
                      accessibilityLabel="Add to group"
                      accessibilityState={{ disabled: isOffline || groupBusy }}
                      style={({ pressed }) => [
                        styles.groupChip,
                        {
                          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                          borderColor: colors.borderHairline,
                          borderRadius: radii.pill,
                          opacity: isOffline || groupBusy ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Plus size={12} color={colors.accentText} strokeWidth={2.2} />
                      <Text style={[typography.caption, { color: colors.accentText }]}>
                        Add group
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {groupPickerOpen && isWritableBook ? (
                  <View
                    testID="contact-group-picker"
                    style={[
                      styles.inlineSheet,
                      {
                        backgroundColor: colors.bgElevated,
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                        padding: spacing.sm,
                        gap: 4,
                      },
                    ]}
                  >
                    {availableGroupsToAdd.map((grp) => (
                      <Pressable
                        key={grp.id}
                        testID={`contact-group-picker-${grp.id}`}
                        onPress={() => void handleAddGroup(grp)}
                        accessibilityRole="button"
                        accessibilityLabel={`Add to ${grp.name}`}
                        style={({ pressed }) => [
                          styles.pickerOption,
                          {
                            borderRadius: radii.xs,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                          },
                        ]}
                      >
                        <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                          {grp.name}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}

            {importedCategories.length > 0 ? (
              <View testID="contact-imported-categories" style={{ gap: spacing.xs }}>
                <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                  Imported categories
                </Text>
                <View style={styles.chipWrap}>
                  {importedCategories.map((cat) => (
                    <View
                      key={cat}
                      style={[
                        styles.groupChip,
                        {
                          backgroundColor: colors.bgSubtle,
                          borderColor: colors.borderHairline,
                          borderRadius: radii.pill,
                        },
                      ]}
                    >
                      <Text style={[typography.caption, { color: colors.textSecondary }]}>
                        {cat}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Contact detail fields: tap-to-act + Copy on every field */}
        {sortedFields.length > 0 ? (
          <View testID="contact-fields-section" style={[sectionContainerStyle, { gap: spacing.sm }]}>
            {sortedFields.map((detail) => {
              const fieldTitle = getDetailFieldDisplayName(detail);
              const labelSuffix = detail.label?.trim() ? ` · ${detail.label.trim()}` : '';
              const lineKey = String(detail.line);

              let displayValue = detail.value;
              let copyText = detail.value;
              let onAct: (() => void) | undefined;

              if (detail.kind === 'ADR' || detail.address) {
                displayValue = formatAddressLines(detail.address) || detail.value;
                copyText = displayValue;
                const addressText = displayValue;
                if (mapsEnabled && addressText.trim()) {
                  onAct = () => {
                    void openAddressInMaps(addressText).catch(() => undefined);
                  };
                }
              } else if (detail.kind === 'EMAIL') {
                const trimmed = detail.value.trim();
                copyText = trimmed;
                if (isValidEmailAddress(trimmed)) {
                  onAct = () => handleOpenEmail(trimmed);
                }
              } else if (detail.kind === 'TEL') {
                displayValue = detail.value.replace(/^tel:/i, '').trim();
                copyText = displayValue;
                const telUrl = buildPhoneTelUrl(detail.value);
                if (telUrl) {
                  onAct = () => {
                    void openUrl(telUrl).catch(() => undefined);
                  };
                }
              } else if (detail.kind === 'URL' || detail.kind === 'X-SOCIALPROFILE') {
                const webUrl = buildSafeWebUrl(detail.value);
                if (webUrl) {
                  onAct = () => {
                    void openWebBrowser(webUrl).catch(() => undefined);
                  };
                }
              } else if (detail.kind === 'BDAY' || detail.kind === 'ANNIVERSARY') {
                displayValue = formatContactDate(detail.value);
              }

              const isCopied = copiedLineKey === lineKey;

              return (
                <View
                  key={`${detail.kind}-${detail.line}`}
                  testID={`contact-field-${detail.line}`}
                  style={[
                    styles.fieldRow,
                    { borderBottomColor: colors.borderHairline },
                  ]}
                >
                  <View style={styles.fieldMain}>
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      {`${fieldTitle}${labelSuffix}`}
                    </Text>
                    {onAct ? (
                      <Pressable
                        testID={`contact-field-act-${detail.line}`}
                        onPress={onAct}
                        accessibilityRole="link"
                        accessibilityLabel={`${fieldTitle}: ${displayValue}`}
                      >
                        <Text style={[typography.body, { color: colors.accentText }]}>
                          {displayValue}
                        </Text>
                      </Pressable>
                    ) : (
                      <Text style={[typography.body, { color: colors.textPrimary }]}>
                        {displayValue}
                      </Text>
                    )}
                  </View>

                  <Pressable
                    testID={`contact-field-copy-${detail.line}`}
                    onPress={() => void handleCopyField(lineKey, copyText)}
                    accessibilityRole="button"
                    accessibilityLabel={`Copy ${fieldTitle}`}
                    style={({ pressed }) => [
                      styles.copyBtn,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                      },
                    ]}
                  >
                    {isCopied ? (
                      <Check size={15} color={colors.accentText} strokeWidth={2} />
                    ) : (
                      <Copy size={15} color={colors.textMuted} strokeWidth={1.85} />
                    )}
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Notes section with Copy button on every note */}
        {noteFields.length > 0 ? (
          <View testID="contact-notes-section" style={[sectionContainerStyle, { gap: spacing.xs }]}>
            <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
              Notes
            </Text>
            {noteFields.map((note) => {
              const lineKey = String(note.line);
              const isCopied = copiedLineKey === lineKey;
              return (
                <View key={note.line} style={styles.fieldRow}>
                  <Text style={[typography.body, styles.fieldMain, { color: colors.textPrimary }]}>
                    {note.value}
                  </Text>
                  <Pressable
                    testID={`contact-field-copy-${note.line}`}
                    onPress={() => void handleCopyField(lineKey, note.value)}
                    accessibilityRole="button"
                    accessibilityLabel="Copy note"
                    style={({ pressed }) => [
                      styles.copyBtn,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                      },
                    ]}
                  >
                    {isCopied ? (
                      <Check size={15} color={colors.accentText} strokeWidth={2} />
                    ) : (
                      <Copy size={15} color={colors.textMuted} strokeWidth={1.85} />
                    )}
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Recent Mail (top 5 + "Show all in Mail") */}
        {hasMailAccount && recentMailPlan.addresses.length > 0 ? (
          <View testID="contact-recent-mail" style={[sectionContainerStyle, { gap: spacing.sm }]}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                Recent Mail
              </Text>
              <Pressable
                testID="contact-recent-mail-show-all"
                onPress={() => onShowAllInMail?.(recentMailPlan.fullQuery)}
                accessibilityRole="button"
                accessibilityLabel="Show all in Mail"
              >
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Show all in Mail
                </Text>
              </Pressable>
            </View>

            {recentMailQuery.isLoading && recentHits.length === 0 ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Looking for mail…
              </Text>
            ) : recentHits.length === 0 ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                {`No recent mail with ${displayName}.`}
              </Text>
            ) : (
              <View style={{ gap: spacing.xs }}>
                {recentHits.map((hit) => (
                  <Pressable
                    key={hit.id}
                    testID={`contact-recent-mail-row-${hit.id}`}
                    onPress={() => handleOpenMailHit(hit)}
                    accessibilityRole="button"
                    accessibilityLabel={hit.subject || '(No subject)'}
                    style={({ pressed }) => [
                      styles.recentMailRow,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[typography.secondary, { color: colors.textPrimary, fontWeight: '500' }]}
                    >
                      {hit.subject || '(No subject)'}
                    </Text>
                    <View style={styles.recentMailMeta}>
                      <Text
                        numberOfLines={1}
                        style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}
                      >
                        {hit.from?.name || hit.from?.address || ''}
                      </Text>
                      <Text style={[typography.caption, { color: colors.textMuted }]}>
                        {formatShortMailDate(hit.sort_at)}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        ) : null}

        {/* Wave 2 interactive Linked Tasks & Waiting On Tasks (#1126) */}
        {!trashed ? (
          <LinkedTasksSection
            testID="contact-linked-tasks"
            kind="contact"
            targetId={contactId}
            contactName={displayName}
            apiClient={apiClient}
            cacheStore={cacheStore}
            isOffline={isOffline}
          />
        ) : null}
      </SwipeDismissSheetScrollView>

      {!trashed ? (
        <AddToTasksSheet
          visible={addToTasksOpen}
          target={{ kind: 'contact', id: contactId, title: displayName }}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          onClose={() => setAddToTasksOpen(false)}
        />
      ) : null}

      {mapsChooser}
    </View>
  );
}

// ---------------------------------------------------------------------------
// #1085 OverlayDetailHost registration for in-app `/contacts/:id` links
// ---------------------------------------------------------------------------

interface OverlayContactRendererConfig {
  readonly getApiClient?: () => OutpostApiClient | null;
  readonly getCacheStore?: () => CacheStore | null;
  readonly onShowAllInMail?: (query: string) => void;
}

function ContactOverlayView({
  props,
  config,
}: {
  readonly props: OverlayDetailRenderProps;
  readonly config?: OverlayContactRendererConfig;
}) {
  const queryClient = useQueryClient();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const apiClient = config?.getApiClient ? config.getApiClient() : (coreRuntime?.apiClient ?? null);
  const cacheStore = config?.getCacheStore
    ? config.getCacheStore()
    : (mobileRuntime?.storage?.cache ?? null);
  const isOffline = coreRuntime?.reachability.status === 'offline';

  const booksQuery = useAddressBooksQuery(apiClient);
  const books = booksQuery.data ?? [];
  const groupsQuery = useAllContactGroupsQuery(apiClient, books);
  const groupsByBook = groupsQuery.data ?? {};

  const handleCopyToBook = useCallback(
    async (detail: ContactDetail, etag: string, destinationBookId: string) => {
      if (!apiClient || isOffline) {
        return;
      }
      await copyOrMoveSingleContact(
        apiClient,
        'copy',
        detail.address_book_id,
        { id: detail.id, etag },
        destinationBookId,
      );
      await invalidateContactsQueries(queryClient);
    },
    [apiClient, isOffline, queryClient],
  );

  return (
    <ContactDetailPane
      contactId={props.target.id}
      books={books}
      groupsByBook={groupsByBook}
      apiClient={apiClient}
      cacheStore={cacheStore}
      isOffline={isOffline}
      overlayMode
      onCopyToBook={handleCopyToBook}
      onOverlayStatusChange={props.onUpdateStatus}
      onShowAllInMail={config?.onShowAllInMail}
      onOpenMailMessage={(hit) => {
        props.onOpenNestedLink(`/mail/messages/${encodeURIComponent(hit.id)}`, {
          label: hit.subject || '(No subject)',
        });
      }}
    />
  );
}

/**
 * Registers `ContactDetailPane` as the `#1085` `OverlayDetailHost` renderer
 * for `'contact'` targets (`/contacts/:id`, `outpost-item://contact/:id`).
 */
export function registerContactsOverlayRenderer(
  config?: OverlayContactRendererConfig,
): () => void {
  return registerOverlayDetailRenderer('contact', (props) => (
    <ContactOverlayView props={props} config={config} />
  ));
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  centeredState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  scrollContent: {
    paddingBottom: 32,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
  },
  bannerText: {
    flex: 1,
    minWidth: 0,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  bookBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  bookDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  quickActionRow: {
    flexDirection: 'row',
    gap: 8,
  },
  quickButton: {
    flex: 1,
    minHeight: 54,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 8,
  },
  secondaryActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  actionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 32,
  },
  inlineSheet: {
    borderWidth: 1,
  },
  inlineSheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  pickerOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  groupChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipRemoveBtn: {
    padding: 2,
  },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
  },
  fieldMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  copyBtn: {
    minWidth: 34,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  recentMailRow: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 3,
  },
  recentMailMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
});
