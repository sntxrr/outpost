import React from 'react';
import { ScrollView, StyleSheet, Switch, Text, View } from 'react-native';

import { useMailPreferences } from '@/screens/email';
import { SurfaceRow, SurfaceSection, WorkSurface } from '@/surfaces';
import { useTheme } from '@/theme';

export function MailSettingsScreen() {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const { showAvatars, setShowAvatars } = useMailPreferences();

  return (
    <WorkSurface testID="mail-settings-screen">
      <ScrollView
        contentContainerStyle={{ paddingBottom: spacing.xl }}
        showsVerticalScrollIndicator={false}
      >
        <SurfaceSection title="Message List">
          <SurfaceRow
            testID="mail-settings-avatars-row"
            isLast
            onPress={() => setShowAvatars(!showAvatars)}
            accessibilityLabel="Show sender avatars"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Show sender avatars
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Display initials tiles beside senders in the Email list.
                </Text>
              </View>
              <Switch
                testID="mail-settings-avatars-switch"
                value={showAvatars}
                onValueChange={setShowAvatars}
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
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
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
});
