import React, { useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';

import { useOptionalMobileRuntime } from '../core';
import { useTheme } from '../theme';

export interface UserAvatarProps {
  readonly displayName: string;
  readonly photoEtag?: string | null;
  readonly photoDataUri?: string | null;
  readonly size?: number;
  readonly active?: boolean;
  readonly testID?: string;
}

export function getUserInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return 'U';
  }
  return parts
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
}

/**
 * Circular User profile avatar rendering the locally cached profile photo
 * (`outpost-user-photo.json` inside Outpost's backup-excluded & wiped app-private
 * directory, refreshed from `/api/v1/me/photo?v=<etag>` by `RootProviders` with
 * `cache: 'no-store'`) and falling back cleanly to crisp initials without relying
 * on OS image caches outside terminal wipe scope.
 */
export function UserAvatar({
  displayName,
  photoDataUri: explicitPhotoDataUri,
  size = 30,
  active = false,
  testID,
}: UserAvatarProps) {
  const mobileRuntime = useOptionalMobileRuntime();
  const { theme } = useTheme();
  const { colors, typography } = theme;

  const cachedPhotoDataUri =
    explicitPhotoDataUri !== undefined
      ? explicitPhotoDataUri
      : (mobileRuntime?.userProfile?.photoDataUri ?? null);

  const [failedPhotoUri, setFailedPhotoUri] = useState<string | null>(null);
  const resolvedUri =
    cachedPhotoDataUri && failedPhotoUri !== cachedPhotoDataUri ? cachedPhotoDataUri : null;

  const fontSize = Math.max(11, Math.round(size * 0.4));

  return (
    <View
      testID={testID}
      style={[
        styles.ringWrap,
        {
          width: size + (active ? 4 : 0),
          height: size + (active ? 4 : 0),
          borderRadius: (size + (active ? 4 : 0)) / 2,
          borderWidth: active ? 2 : 0,
          borderColor: active ? colors.accent : 'transparent',
          padding: active ? 1 : 0,
        },
      ]}
    >
      <View
        style={[
          styles.circle,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: colors.accentSoft,
            borderColor: active ? 'transparent' : colors.selectionBorder,
            borderWidth: resolvedUri ? 0 : 1,
          },
        ]}
      >
        {resolvedUri ? (
          <Image
            testID={testID ? `${testID}-image` : undefined}
            source={{ uri: resolvedUri }}
            style={{ width: size, height: size, borderRadius: size / 2 }}
            resizeMode="cover"
            onError={() => setFailedPhotoUri(resolvedUri)}
            accessibilityIgnoresInvertColors
          />
        ) : (
          <Text
            style={[
              typography.caption,
              {
                fontSize,
                lineHeight: fontSize + 2,
                fontWeight: '600',
                color: colors.accentText,
              },
            ]}
          >
            {getUserInitials(displayName)}
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  ringWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  circle: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
});
