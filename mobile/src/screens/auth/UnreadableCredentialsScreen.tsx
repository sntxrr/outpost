import { KeyRound } from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { UNREADABLE_CREDENTIALS_MESSAGE } from '@/auth';
import { OutpostMark } from '@/navigation';
import { HairlineDivider } from '@/surfaces';
import { useTheme } from '@/theme';

export interface UnreadableCredentialsScreenProps {
  readonly message?: string;
  readonly onSignInAgain: () => void;
}

/**
 * Clean Flat Architectural recovery screen shown when stored credentials in the
 * iOS Keychain or Android Keystore cannot be read or decrypted (ADR-0035).
 */
export function UnreadableCredentialsScreen({
  message = UNREADABLE_CREDENTIALS_MESSAGE,
  onSignInAgain,
}: UnreadableCredentialsScreenProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  return (
    <ScrollView
      testID="auth-unreadable-credentials-screen"
      style={[styles.screen, { backgroundColor: colors.bgCanvas }]}
      contentContainerStyle={{
        paddingTop: insets.top + spacing.xxl,
        paddingBottom: insets.bottom + spacing.xxxl,
      }}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.column}>
        <View style={[styles.headerBlock, { paddingHorizontal: spacing.lg, gap: spacing.md }]}>
          <View style={styles.brandRow}>
            <OutpostMark size={26} />
            <KeyRound size={20} color={colors.statusWarn} strokeWidth={1.85} />
          </View>
          <Text style={[typography.display, { color: colors.textPrimary }]}>
            Please sign in again
          </Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{message}</Text>
        </View>

        <HairlineDivider style={{ marginVertical: spacing.lg }} />

        <View style={[styles.actions, { paddingHorizontal: spacing.lg }]}>
          <Pressable
            testID="auth-sign-in-again-button"
            onPress={onSignInAgain}
            accessibilityRole="button"
            accessibilityLabel="Sign in again"
            style={({ pressed }) => [
              styles.primaryButton,
              {
                backgroundColor: pressed ? colors.accentHover : colors.accent,
              },
            ]}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
              Sign in again
            </Text>
          </Pressable>
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  column: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
  },
  headerBlock: {
    width: '100%',
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  actions: {
    width: '100%',
  },
  primaryButton: {
    minHeight: 46,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
});
