import * as Haptics from 'expo-haptics';
import {
  ChevronRight,
  HardDrive,
  Monitor,
  Moon,
  Palette,
  Shield,
  Sun,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import {
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceRow,
  SurfaceSection,
  TwoPaneLayout,
  WorkSurface,
} from '@/surfaces';
import { syntheticUser } from '@/synthetic';
import {
  MODE_PREFERENCE_OPTIONS,
  useTheme,
  type ModePreference,
} from '@/theme';

import { AppearancePreviewCard } from './AppearancePreviewCard';
import { PaletteSwatchGrid } from './PaletteSwatchGrid';
import { SurfaceStylePicker } from './SurfaceStylePicker';

type SettingsSectionId = 'appearance' | 'security' | 'storage';

const MODE_ICONS: Readonly<Record<ModePreference, LucideIcon>> = {
  light: Sun,
  dark: Moon,
  system: Monitor,
};

interface StageBSectionInfo {
  readonly id: 'security' | 'storage';
  readonly title: string;
  readonly subtitle: string;
  readonly detail: string;
  readonly icon: LucideIcon;
}

const STAGE_B_SECTIONS: readonly StageBSectionInfo[] = [
  {
    id: 'security',
    title: 'Security',
    subtitle: 'Signed-in devices & Mobile Pairing QR',
    detail:
      'Arrives in Wave 0 Stage B. Shows your active Instance sign-in, lets you review browsers and phones in Signed-in devices, and signs out with a clean local wipe.',
    icon: Shield,
  },
  {
    id: 'storage',
    title: 'Storage',
    subtitle: 'Local cache usage & clear cache',
    detail:
      'Arrives in Wave 0 Stage B. Reports how much space the rebuildable SQLite cache uses on this device and lets you clear it without signing out.',
    icon: HardDrive,
  },
] as const;

function getInitials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/);
  return parts
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');
}

/**
 * User Settings -> Appearance screen driving live Light/Dark/System mode,
 * all 14 Outpost palettes, and the three tablet Surface styles (with the
 * single-phone-look notice on phones).
 *
 * On wide tablets (`>= 800pt`), renders inside `TwoPaneLayout` with a Settings
 * navigation rail on the left and Appearance on the right so switching Surface
 * styles visibly transforms Settings itself in real time.
 */
export function AppearanceScreen() {
  const layout = useResponsiveLayout();
  const { theme, mode, colorScheme, setMode } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const [activeSection, setActiveSection] =
    useState<SettingsSectionId>('appearance');
  const [expandedStageBId, setExpandedStageBId] = useState<
    'security' | 'storage' | null
  >(null);

  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  const handleSelectMode = (nextMode: ModePreference) => {
    void Haptics.selectionAsync().catch(() => undefined);
    setMode(nextMode);
  };

  const profileHeader = (
    <View testID="settings-profile-header" style={styles.profileHeaderWrap}>
      <SurfaceCard isLast>
        <View style={[styles.profileRow, { gap: spacing.md }]}>
          <View
            style={[
              styles.avatar,
              {
                borderRadius: radii.pill,
                backgroundColor: colors.accentSoft,
                borderColor: colors.selectionBorder,
              },
            ]}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentText }]}>
              {getInitials(syntheticUser.display_name)}
            </Text>
          </View>

          <View style={styles.profileCopy}>
            <View style={styles.profileNameRow}>
              <Text
                numberOfLines={1}
                style={[typography.heading, { color: colors.textPrimary }]}
              >
                {syntheticUser.display_name}
              </Text>
              {syntheticUser.is_admin ? (
                <View
                  style={[
                    styles.roleBadge,
                    {
                      borderRadius: radii.xs,
                      backgroundColor: colors.badgeBg,
                    },
                  ]}
                >
                  <Text style={[typography.micro, { color: colors.badgeText }]}>
                    Admin
                  </Text>
                </View>
              ) : null}
            </View>
            <Text
              numberOfLines={1}
              style={[typography.secondary, { color: colors.textSecondary }]}
            >
              {syntheticUser.email}
            </Text>
            <Text
              numberOfLines={1}
              style={[typography.monoSmall, { color: colors.textMuted }]}
            >
              {`${syntheticUser.instance_label} · Synthetic prototype`}
            </Text>
          </View>
        </View>
      </SurfaceCard>
    </View>
  );

  const appearanceContent = (
    <ScrollView
      testID="appearance-scroll"
      contentContainerStyle={{
        paddingTop: surfaceMetrics.itemUsesCard ? spacing.md : spacing.sm,
        paddingBottom: spacing.xxxl,
      }}
      showsVerticalScrollIndicator={false}
    >
      {layout.paneCount === 1 ? profileHeader : null}

      <SurfaceSection
        title="Color mode"
        description={
          mode === 'system'
            ? `Following device setting — currently ${colorScheme === 'dark' ? 'Dark' : 'Light'}.`
            : `Always using ${mode === 'dark' ? 'Dark' : 'Light'} mode.`
        }
      >
        <View style={{ paddingHorizontal: horizontalPadding }}>
          <View
            testID="appearance-mode-control"
            accessibilityRole="radiogroup"
            accessibilityLabel="Color mode"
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
            {MODE_PREFERENCE_OPTIONS.map((option) => {
              const selected = mode === option.id;
              const Icon = MODE_ICONS[option.id];
              return (
                <Pressable
                  key={option.id}
                  testID={`appearance-mode-${option.id}`}
                  onPress={() => handleSelectMode(option.id)}
                  accessibilityRole="radio"
                  accessibilityLabel={`${option.label} mode`}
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
                  <Icon
                    size={15}
                    color={selected ? colors.accentText : colors.textSecondary}
                    strokeWidth={selected ? 2.1 : 1.75}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      typography.bodyMedium,
                      {
                        color: selected
                          ? colors.textPrimary
                          : colors.textSecondary,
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
      </SurfaceSection>

      <SurfaceSection
        title="Palette (14)"
        description="Matches web palettes in real time across Light and Dark modes."
      >
        <PaletteSwatchGrid />
      </SurfaceSection>

      <SurfaceSection
        title="Tablet Surface style"
        description="Controls how work surfaces, list rows, and split panes sit on tablets."
      >
        <SurfaceStylePicker />
      </SurfaceSection>

      <SurfaceSection title="Live preview">
        <AppearancePreviewCard />
      </SurfaceSection>

      {layout.paneCount === 1 ? (
        <SurfaceSection
          title="Coming in Wave 0 Stage B"
          description="Preview placeholders for upcoming signed-in device controls."
          grouped
        >
          {STAGE_B_SECTIONS.map((section, idx) => {
            const Icon = section.icon;
            const expanded = expandedStageBId === section.id;
            return (
              <SurfaceRow
                key={section.id}
                testID={`settings-stage-b-${section.id}`}
                isLast={idx === STAGE_B_SECTIONS.length - 1}
                accessibilityLabel={`${section.title}, Wave 0 Stage B preview`}
                accessibilityState={{ expanded }}
                onPress={() =>
                  setExpandedStageBId((prev) =>
                    prev === section.id ? null : section.id,
                  )
                }
              >
                <View style={styles.stageBRow}>
                  <View
                    style={[
                      styles.stageBIconWrap,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: colors.bgSubtle,
                      },
                    ]}
                  >
                    <Icon
                      size={17}
                      color={colors.textSecondary}
                      strokeWidth={1.85}
                    />
                  </View>
                  <View style={styles.stageBCopy}>
                    <View style={styles.stageBTitleLine}>
                      <Text
                        style={[
                          typography.bodyMedium,
                          { color: colors.textPrimary },
                        ]}
                      >
                        {section.title}
                      </Text>
                      <View
                        style={[
                          styles.stageBBadge,
                          {
                            borderRadius: radii.xs,
                            backgroundColor: colors.bgSubtle,
                            borderColor: colors.borderHairline,
                          },
                        ]}
                      >
                        <Text
                          style={[typography.micro, { color: colors.textMuted }]}
                        >
                          Stage B
                        </Text>
                      </View>
                    </View>
                    <Text
                      style={[
                        typography.secondary,
                        { color: colors.textSecondary },
                      ]}
                    >
                      {section.subtitle}
                    </Text>
                    {expanded ? (
                      <Text
                        testID={`settings-stage-b-detail-${section.id}`}
                        style={[
                          typography.secondary,
                          styles.stageBDetail,
                          { color: colors.textMuted },
                        ]}
                      >
                        {section.detail}
                      </Text>
                    ) : null}
                  </View>
                  <ChevronRight
                    size={16}
                    color={colors.textMuted}
                    strokeWidth={1.8}
                  />
                </View>
              </SurfaceRow>
            );
          })}
        </SurfaceSection>
      ) : null}
    </ScrollView>
  );

  if (layout.paneCount === 2) {
    const activeStageB = STAGE_B_SECTIONS.find((s) => s.id === activeSection);
    const listPane = (
      <ScrollView
        contentContainerStyle={{
          paddingVertical: surfaceMetrics.itemUsesCard ? spacing.md : spacing.sm,
          gap: spacing.sm,
        }}
        showsVerticalScrollIndicator={false}
      >
        {profileHeader}

        <SurfaceSection title="Settings">
          <SurfaceRow
            testID="settings-nav-appearance"
            selected={activeSection === 'appearance'}
            onPress={() => setActiveSection('appearance')}
            accessibilityLabel="Appearance"
          >
            <View style={styles.navRow}>
              <Palette
                size={17}
                color={
                  activeSection === 'appearance'
                    ? colors.accentText
                    : colors.textSecondary
                }
                strokeWidth={1.9}
              />
              <View style={styles.navCopy}>
                <Text
                  style={[
                    typography.bodyMedium,
                    {
                      color:
                        activeSection === 'appearance'
                          ? colors.accentText
                          : colors.textPrimary,
                    },
                  ]}
                >
                  Appearance
                </Text>
                <Text
                  style={[typography.micro, { color: colors.textSecondary }]}
                >
                  Mode, 14 palettes, Surface style
                </Text>
              </View>
            </View>
          </SurfaceRow>

          {STAGE_B_SECTIONS.map((section, idx) => {
            const Icon = section.icon;
            const selected = activeSection === section.id;
            return (
              <SurfaceRow
                key={section.id}
                testID={`settings-stage-b-${section.id}`}
                selected={selected}
                isLast={idx === STAGE_B_SECTIONS.length - 1}
                onPress={() => setActiveSection(section.id)}
                accessibilityLabel={`${section.title}, Wave 0 Stage B`}
              >
                <View style={styles.navRow}>
                  <Icon
                    size={17}
                    color={selected ? colors.accentText : colors.textSecondary}
                    strokeWidth={1.85}
                  />
                  <View style={styles.navCopy}>
                    <View style={styles.stageBTitleLine}>
                      <Text
                        style={[
                          typography.bodyMedium,
                          {
                            color: selected
                              ? colors.accentText
                              : colors.textPrimary,
                          },
                        ]}
                      >
                        {section.title}
                      </Text>
                      <View
                        style={[
                          styles.stageBBadge,
                          {
                            borderRadius: radii.xs,
                            backgroundColor: colors.bgSubtle,
                            borderColor: colors.borderHairline,
                          },
                        ]}
                      >
                        <Text
                          style={[typography.micro, { color: colors.textMuted }]}
                        >
                          Stage B
                        </Text>
                      </View>
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[typography.micro, { color: colors.textSecondary }]}
                    >
                      {section.subtitle}
                    </Text>
                  </View>
                </View>
              </SurfaceRow>
            );
          })}
        </SurfaceSection>
      </ScrollView>
    );

    const detailPane =
      activeSection === 'appearance' || !activeStageB ? (
        appearanceContent
      ) : (
        <ScrollView
          contentContainerStyle={{
            padding: surfaceMetrics.contentPaddingHorizontal,
            gap: spacing.md,
          }}
        >
          <SurfaceSection
            title={`${activeStageB.title} · Wave 0 Stage B`}
            description="Synthetic prototype placeholder"
          >
            <SurfaceCard isLast>
              <View style={{ gap: spacing.sm }}>
                <Text style={[typography.title, { color: colors.textPrimary }]}>
                  {activeStageB.title}
                </Text>
                <Text
                  style={[typography.body, { color: colors.textSecondary }]}
                >
                  {activeStageB.detail}
                </Text>
              </View>
            </SurfaceCard>
          </SurfaceSection>
        </ScrollView>
      );

    return (
      <TwoPaneLayout
        testID="settings-screen"
        listPane={listPane}
        detailPane={detailPane}
        hasSelection
        listPaneWidth={300}
      />
    );
  }

  return <WorkSurface testID="settings-screen">{appearanceContent}</WorkSurface>;
}

const styles = StyleSheet.create({
  profileHeaderWrap: {
    marginTop: 4,
  },
  profileRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  avatar: {
    width: 44,
    height: 44,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  profileNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  roleBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    gap: 3,
  },
  segmentedItem: {
    flex: 1,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 8,
  },
  stageBRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  stageBIconWrap: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  stageBCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  stageBTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stageBBadge: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  stageBDetail: {
    marginTop: 6,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
});
