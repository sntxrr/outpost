import React, { memo, useMemo, useState } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import {
  AuthorizedImage,
  resolveAuthorizedImageTarget,
  useAuthorizedImageEvictionEpoch,
  useOptionalCoreRuntime,
} from '@/core';
import { useTheme } from '@/theme';

export type PersonAvatarPhotoSource = 'contact' | 'bimi' | 'image';

export interface PersonAvatarSwatch {
  readonly bg: string;
  readonly fg: string;
}

export const AVATAR_SWATCHES_LIGHT: readonly PersonAvatarSwatch[] = [
  { bg: '#FDE8E8', fg: '#9B1C1C' },
  { bg: '#FEECDC', fg: '#9A3412' },
  { bg: '#FEF3C7', fg: '#92400E' },
  { bg: '#ECFCCB', fg: '#3F6212' },
  { bg: '#DCFCE7', fg: '#166534' },
  { bg: '#CCFBF1', fg: '#115E59' },
  { bg: '#E0F2FE', fg: '#075985' },
  { bg: '#DBEAFE', fg: '#1E40AF' },
  { bg: '#E0E7FF', fg: '#3730A3' },
  { bg: '#EDE9FE', fg: '#5B21B6' },
  { bg: '#FAE8FF', fg: '#86198F' },
  { bg: '#FCE7F3', fg: '#9D174D' },
] as const;

export const AVATAR_SWATCHES_DARK: readonly PersonAvatarSwatch[] = [
  { bg: '#451A1A', fg: '#FCA5A5' },
  { bg: '#431407', fg: '#FDBA74' },
  { bg: '#451A03', fg: '#FCD34D' },
  { bg: '#1A2E05', fg: '#BEF264' },
  { bg: '#052E16', fg: '#86EFAC' },
  { bg: '#042F2E', fg: '#5EEAD4' },
  { bg: '#082F49', fg: '#7DD3FC' },
  { bg: '#172554', fg: '#93C5FD' },
  { bg: '#1E1B4B', fg: '#A5B4FC' },
  { bg: '#2E1065', fg: '#C4B5FD' },
  { bg: '#4A044E', fg: '#F0ABFC' },
  { bg: '#500724', fg: '#F9A8D4' },
] as const;

export function personAvatarHue(seed: string): number {
  const key = seed.trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return (Math.abs(hash) % 12) * 30;
}

export function personAvatarSwatch(seed: string, isDark: boolean): PersonAvatarSwatch {
  const idx = Math.floor(personAvatarHue(seed || 'person') / 30) % 12;
  const palette = isDark ? AVATAR_SWATCHES_DARK : AVATAR_SWATCHES_LIGHT;
  return palette[idx] ?? palette[0]!;
}

export function personAvatarInitials(identity: {
  readonly name?: string | null;
  readonly email?: string | null;
}): string {
  const name = identity.name?.trim();
  if (name) {
    const cleaned = name.replace(/^[\s"'([{<]+|[\s"')\]}>]+$/g, '');
    const words = cleaned
      .split(/\s+/)
      .map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''))
      .filter((w) => w.length > 0);
    if (words.length >= 2) {
      return `${words[0]![0] ?? ''}${words[words.length - 1]![0] ?? ''}`.toUpperCase();
    }
    if (words.length === 1) {
      return (words[0]![0] ?? '?').toUpperCase();
    }
  }
  const email = identity.email?.trim();
  if (email) {
    const local = email.split('@')[0] ?? email;
    const parts = local.split(/[._+-]+/).filter((w) => w.length > 0);
    if (parts.length >= 2) {
      return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
    }
    const first = local.replace(/[^A-Za-z0-9]/g, '')[0];
    if (first) {
      return first.toUpperCase();
    }
  }
  return '?';
}

export interface PersonAvatarProps {
  /** Display name (e.g. "Maya Lin"). */
  readonly name?: string | null;
  /** Email address or fallback identity string (drives initials & deterministic color). */
  readonly email?: string | null;
  /** Optional explicit initials override (e.g. from Contact directory helpers). */
  readonly initials?: string | null;
  /** Optional deterministic color seed override (defaults to `email || name || 'person'`). */
  readonly colorSeed?: string | null;
  /** Optional Contact photo or verified BIMI logo URI rendered via `AuthorizedImage`. */
  readonly photoUrl?: string | null;
  /** Distinguishes Contact photos from verified BIMI brand logos for framing and accessibility. */
  readonly photoSource?: PersonAvatarPhotoSource;
  /** Circular diameter in points (default `36`). */
  readonly size?: number;
  /** Optional explicit Instance URL forwarded to `AuthorizedImage`. */
  readonly instanceUrl?: string | null;
  /** Optional explicit Bearer token getter forwarded to `AuthorizedImage`. */
  readonly getAccessToken?: () => Promise<string | null>;
  /** Optional explicit fetch implementation forwarded to `AuthorizedImage`. */
  readonly fetchImpl?: typeof fetch;
  /** Optional explicit accessibility label for the rendered photo or logo. */
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly imageTestID?: string;
  readonly initialsTestID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Shared circular avatar primitive for Mail, Contacts, Unified Search, Calendar
 * attendees, and Tasks `Waiting On @Contact`:
 * - Renders Contact photos and verified BIMI SVGs via `AuthorizedImage`
 * - Falls back cleanly to deterministic theme-aware colored initials while
 *   loading, when absent, or on network/decode error.
 */
export const PersonAvatar = memo(function PersonAvatar({
  name,
  email,
  initials: explicitInitials,
  colorSeed,
  photoUrl,
  photoSource = 'contact',
  size = 36,
  instanceUrl,
  getAccessToken,
  fetchImpl,
  accessibilityLabel,
  testID,
  imageTestID,
  initialsTestID,
  style,
}: PersonAvatarProps) {
  const { theme, colorScheme } = useTheme();
  const { colors } = theme;
  const isDark = colorScheme === 'dark';
  const coreRuntime = useOptionalCoreRuntime();

  const [failedKey, setFailedKey] = useState<string | null>(null);

  const resolvedInitials =
    explicitInitials?.trim() || personAvatarInitials({ name, email });
  const seed = colorSeed?.trim() || email?.trim() || name?.trim() || 'person';
  const swatch = personAvatarSwatch(seed, isDark);

  const authState = coreRuntime?.authSession.state;
  const effectiveInstanceUrl =
    instanceUrl !== undefined
      ? instanceUrl
      : authState?.status === 'signed_in' || authState?.status === 'app_too_old'
        ? authState.instanceUrl
        : null;

  const trimmedPhotoUrl = photoUrl?.trim() || null;
  const evictionEpoch = useAuthorizedImageEvictionEpoch(trimmedPhotoUrl, effectiveInstanceUrl);
  const resolvedTarget = useMemo(
    () => resolveAuthorizedImageTarget(trimmedPhotoUrl, effectiveInstanceUrl),
    [effectiveInstanceUrl, trimmedPhotoUrl],
  );
  const currentAttemptKey = resolvedTarget
    ? `${resolvedTarget.url}#${evictionEpoch}`
    : null;

  const shouldAttemptImage = Boolean(currentAttemptKey && failedKey !== currentAttemptKey);
  const labelSubject = name?.trim() || email?.trim() || 'person';
  const imageA11yLabel =
    accessibilityLabel ??
    (photoSource === 'bimi'
      ? `Verified BIMI logo for ${labelSubject}`
      : `Contact photo for ${labelSubject}`);

  const fontSize = Math.max(10, Math.round(size * 0.36));
  const radius = size / 2;

  const fallbackNode = (
    <View style={[styles.fallbackFill, { backgroundColor: swatch.bg }]}>
      <Text
        testID={initialsTestID}
        numberOfLines={1}
        style={[
          styles.initialsText,
          {
            color: swatch.fg,
            fontSize,
            lineHeight: Math.round(fontSize * 1.15),
          },
        ]}
      >
        {resolvedInitials}
      </Text>
    </View>
  );

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          width: size,
          height: size,
          borderRadius: radius,
          borderColor: colors.borderHairline,
          backgroundColor: shouldAttemptImage
            ? photoSource === 'bimi'
              ? '#FFFFFF'
              : colors.bgSubtle
            : swatch.bg,
        },
        style,
      ]}
    >
      {shouldAttemptImage && trimmedPhotoUrl ? (
        <AuthorizedImage
          testID={imageTestID}
          uri={trimmedPhotoUrl}
          instanceUrl={instanceUrl}
          getAccessToken={getAccessToken}
          fetchImpl={fetchImpl}
          accessibilityLabel={imageA11yLabel}
          style={[
            styles.image,
            {
              width: size,
              height: size,
              borderRadius: radius,
            },
          ]}
          onError={() => setFailedKey(currentAttemptKey)}
          fallback={fallbackNode}
        />
      ) : (
        fallbackNode
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    flexShrink: 0,
  },
  image: {
    width: '100%',
    height: '100%',
  },
  fallbackFill: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  initialsText: {
    fontWeight: '600',
    letterSpacing: 0.2,
    textAlign: 'center',
  },
});
