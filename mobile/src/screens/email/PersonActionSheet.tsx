import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import * as Clipboard from 'expo-clipboard';
import { Copy, Crown, Mail, UserPlus, X } from 'lucide-react-native';
import React, { useCallback, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import { openComposer } from '@/navigation';
import {
  PersonAvatar,
  shadowTokenToStyle,
  type PersonAvatarPhotoSource,
} from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import type { MailAddress } from './mail-queries';

export interface PersonActionSheetProps {
  readonly visible: boolean;
  readonly person: MailAddress | null;
  readonly photoUrl?: string | null;
  readonly photoSource?: PersonAvatarPhotoSource;
  readonly instanceUrl?: string | null;
  readonly isVip: boolean;
  readonly vipId?: string | null;
  readonly isOffline?: boolean;
  readonly apiClient?: OutpostApiClient | null;
  readonly onClose: () => void;
  readonly onVipChanged?: () => void;
  readonly onContactAdded?: (email: string) => void;
  readonly onAddToContacts?: (person: MailAddress) => Promise<void> | void;
  readonly onToggleVip?: (person: MailAddress, nextVip: boolean) => Promise<void> | void;
  readonly onCopyAddress?: (email: string) => Promise<void> | void;
  readonly testID?: string;
}

function splitDisplayName(rawName: string | undefined, email: string): {
  firstName: string;
  lastName: string;
} {
  const trimmed = rawName?.trim() ?? '';
  if (!trimmed) {
    const local = email.split('@')[0]?.trim() || email;
    return { firstName: local, lastName: '' };
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) {
    return { firstName: parts[0]!, lastName: '' };
  }
  return {
    firstName: parts[0]!,
    lastName: parts.slice(1).join(' '),
  };
}

/**
 * Person action sheet opened when tapping any sender or recipient address in
 * the Email reader header or Message details panel:
 * - Email via #1085 composer bus
 * - Copy via `expo-clipboard`
 * - Add to Contacts (online-only into the first writable Address Book)
 * - Mark as VIP / Remove from VIP (`Mail VIP`, online-only)
 */
export function PersonActionSheet({
  visible,
  person,
  photoUrl,
  photoSource = 'contact',
  instanceUrl,
  isVip,
  vipId,
  isOffline = false,
  apiClient,
  onClose,
  onVipChanged,
  onContactAdded,
  onAddToContacts,
  onToggleVip,
  onCopyAddress,
  testID = 'person-action-sheet',
}: PersonActionSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const [busyAction, setBusyAction] = useState<'contact' | 'vip' | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    setFeedback(null);
    setBusyAction(null);
    onClose();
  }, [onClose]);

  const handleEmail = useCallback(() => {
    if (!person?.address) {
      return;
    }
    openComposer({
      mode: 'new',
      to: [{ email: person.address, ...(person.name ? { name: person.name } : {}) }],
      source: 'email',
    });
    handleClose();
  }, [handleClose, person]);

  const handleCopy = useCallback(async () => {
    if (!person?.address) {
      return;
    }
    try {
      if (onCopyAddress) {
        await onCopyAddress(person.address);
      } else {
        await Clipboard.setStringAsync(person.address);
      }
      setFeedback('Email address copied.');
    } catch {
      setFeedback('Could not copy email address.');
    }
  }, [onCopyAddress, person]);

  const handleAddToContacts = useCallback(async () => {
    if (!person?.address || isOffline || busyAction) {
      return;
    }
    setBusyAction('contact');
    setFeedback(null);
    try {
      if (onAddToContacts) {
        await onAddToContacts(person);
        setFeedback('Added to Contacts.');
        onContactAdded?.(person.address);
        return;
      }
      if (!apiClient) {
        setFeedback('Contacts service unavailable.');
        return;
      }
      const booksRes = await apiClient.GET('/api/v1/address-books');
      const books = booksRes.response.ok && booksRes.data?.items ? booksRes.data.items : [];
      const writable = books.find((b) => b.writable);
      if (!writable) {
        setFeedback('No writable Address Book available.');
        return;
      }
      const { firstName, lastName } = splitDisplayName(person.name, person.address);
      const createRes = await apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: writable.id },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          first_name: firstName,
          ...(lastName ? { last_name: lastName } : {}),
          details: [
            {
              kind: 'EMAIL',
              label: 'WORK',
              line: 0,
              value: person.address,
            },
          ],
        },
      });
      if (!createRes.response.ok) {
        setFeedback('Could not add to Contacts.');
        return;
      }
      setFeedback(`Added to ${writable.name || 'Contacts'}.`);
      onContactAdded?.(person.address);
    } catch {
      setFeedback('Could not add to Contacts.');
    } finally {
      setBusyAction(null);
    }
  }, [apiClient, busyAction, isOffline, onAddToContacts, onContactAdded, person]);

  const handleToggleVip = useCallback(async () => {
    if (!person?.address || isOffline || busyAction) {
      return;
    }
    setBusyAction('vip');
    setFeedback(null);
    const nextVip = !isVip;
    try {
      if (onToggleVip) {
        await onToggleVip(person, nextVip);
        setFeedback(nextVip ? 'Marked as Mail VIP.' : 'Removed from Mail VIP.');
        onVipChanged?.();
        return;
      }
      if (!apiClient) {
        setFeedback('VIP service unavailable.');
        return;
      }
      if (nextVip) {
        const res = await apiClient.POST('/api/v1/mail/vips', {
          body: { email_address: person.address.trim().toLowerCase() },
        });
        if (!res.response.ok) {
          setFeedback('Could not mark as Mail VIP.');
          return;
        }
        setFeedback('Marked as Mail VIP.');
        onVipChanged?.();
      } else {
        if (!vipId) {
          setFeedback('VIP entry not found.');
          return;
        }
        const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
          params: { path: { id: vipId } },
        });
        if (!res.response.ok) {
          setFeedback('Could not remove from Mail VIP.');
          return;
        }
        setFeedback('Removed from Mail VIP.');
        onVipChanged?.();
      }
    } catch {
      setFeedback('Could not update Mail VIP.');
    } finally {
      setBusyAction(null);
    }
  }, [apiClient, busyAction, isOffline, isVip, onToggleVip, onVipChanged, person, vipId]);

  if (!visible || !person) {
    return null;
  }

  const displayName = person.name?.trim() || person.address;
  const onlineActionsDisabled = isOffline || busyAction !== null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      <View testID={testID} style={styles.root}>
        <Pressable
          testID="person-sheet-backdrop"
          onPress={handleClose}
          accessibilityRole="button"
          accessibilityLabel="Close person sheet"
          style={[styles.backdrop, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.lg,
              padding: spacing.lg,
            },
            shadowTokenToStyle(shadows.shadowOverlay),
          ]}
        >
          <View style={styles.headerRow}>
            <PersonAvatar
              testID="person-sheet-avatar"
              imageTestID="person-sheet-avatar-image"
              initialsTestID="person-sheet-avatar-initials"
              name={person.name}
              email={person.address}
              photoUrl={photoUrl}
              photoSource={photoSource}
              instanceUrl={instanceUrl}
              size={40}
            />
            <View style={styles.identityCol}>
              <Text
                numberOfLines={1}
                style={[typography.bodyMedium, { color: colors.textPrimary }]}
              >
                {displayName}
              </Text>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textMuted }]}
              >
                {person.address}
              </Text>
            </View>
            <Pressable
              testID="person-sheet-close"
              onPress={handleClose}
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={({ pressed }) => [
                styles.closeButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <X size={18} color={colors.textMuted} strokeWidth={1.85} />
            </Pressable>
          </View>

          <View style={[styles.actionsList, { borderTopColor: colors.borderHairline }]}>
            <Pressable
              testID="person-sheet-email"
              onPress={handleEmail}
              accessibilityRole="button"
              accessibilityLabel={`Email ${person.address}`}
              style={({ pressed }) => [
                styles.actionRow,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Mail size={18} color={colors.accentText} strokeWidth={1.85} />
              <Text style={[typography.body, { color: colors.textPrimary }]}>Email</Text>
            </Pressable>

            <Pressable
              testID="person-sheet-copy"
              onPress={() => void handleCopy()}
              accessibilityRole="button"
              accessibilityLabel={`Copy ${person.address}`}
              style={({ pressed }) => [
                styles.actionRow,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Copy size={18} color={colors.textSecondary} strokeWidth={1.85} />
              <Text style={[typography.body, { color: colors.textPrimary }]}>Copy address</Text>
            </Pressable>

            <Pressable
              testID="person-sheet-add-contact"
              disabled={onlineActionsDisabled}
              onPress={() => void handleAddToContacts()}
              accessibilityRole="button"
              accessibilityState={{ disabled: onlineActionsDisabled }}
              accessibilityLabel="Add to Contacts"
              style={({ pressed }) => [
                styles.actionRow,
                { borderRadius: radii.sm, opacity: onlineActionsDisabled ? 0.45 : 1 },
                pressed && !onlineActionsDisabled && { backgroundColor: colors.bgHover },
              ]}
            >
              <UserPlus size={18} color={colors.textSecondary} strokeWidth={1.85} />
              <View style={styles.actionTextCol}>
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  Add to Contacts
                </Text>
                {isOffline ? (
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    Connect to add to Contacts
                  </Text>
                ) : null}
              </View>
            </Pressable>

            <Pressable
              testID="person-sheet-vip-toggle"
              disabled={onlineActionsDisabled}
              onPress={() => void handleToggleVip()}
              accessibilityRole="button"
              accessibilityState={{ disabled: onlineActionsDisabled }}
              accessibilityLabel={isVip ? 'Remove from VIP' : 'Mark as VIP'}
              style={({ pressed }) => [
                styles.actionRow,
                { borderRadius: radii.sm, opacity: onlineActionsDisabled ? 0.45 : 1 },
                pressed && !onlineActionsDisabled && { backgroundColor: colors.bgHover },
              ]}
            >
              <Crown
                size={18}
                color={isVip ? colors.statusWarn : colors.textSecondary}
                strokeWidth={1.85}
              />
              <View style={styles.actionTextCol}>
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  {isVip ? 'Remove from VIP' : 'Mark as VIP'}
                </Text>
                {isOffline ? (
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    Connect to update Mail VIP
                  </Text>
                ) : null}
              </View>
            </Pressable>
          </View>

          {feedback ? (
            <Text
              testID="person-sheet-feedback"
              style={[typography.caption, styles.feedback, { color: colors.textSecondary }]}
            >
              {feedback}
            </Text>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  sheet: {
    width: '100%',
    maxWidth: 380,
    borderWidth: 1,
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  identityCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionsList: {
    borderTopWidth: 1,
    paddingTop: 8,
    gap: 4,
  },
  actionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  actionTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  feedback: {
    paddingHorizontal: 10,
  },
});
