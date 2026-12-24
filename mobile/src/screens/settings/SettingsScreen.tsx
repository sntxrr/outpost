import {
  Activity,
  Bell,
  CalendarDays,
  HardDrive,
  Mail,
  Palette,
  Shield,
  SquareCheckBig,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  getLastSelectedSettingsSection,
  setLastSelectedSettingsSection,
  subscribeSettingsSectionRequests,
  takePendingSettingsSectionRequest,
  UserAvatar,
} from '@/navigation';
import {
  DevSyncDiagnosticsScreen,
  isDevDiagnosticsEnabled,
} from '@/screens/dev-diagnostics';
import {
  HairlineDivider,
  SurfaceCard,
  SurfaceRow,
  SurfaceSection,
  TwoPaneLayout,
  WorkSurface,
} from '@/surfaces';
import { syntheticUser } from '@/synthetic';
import { useTheme } from '@/theme';

import { AppearanceScreen } from './AppearanceScreen';
import { CalendarSettingsScreen } from './CalendarSettingsScreen';
import { MailSettingsScreen } from './MailSettingsScreen';
import { NotificationsSettingsScreen } from './NotificationsSettingsScreen';
import { SecurityScreen } from './SecurityScreen';
import { StorageScreen } from './StorageScreen';
import { TasksSettingsScreen } from './TasksSettingsScreen';

export type SettingsSectionId =
  | 'appearance'
  | 'notifications'
  | 'mail'
  | 'calendar'
  | 'tasks'
  | 'security'
  | 'storage'
  | 'dev-diagnostics';

interface SettingsNavItem {
  readonly id: SettingsSectionId;
  readonly label: string;
  readonly subtitle: string;
  readonly icon: LucideIcon;
}

export interface SettingsScreenProps {
  readonly initialSection?: SettingsSectionId;
  /** Optional override for tests (defaults to `isDevDiagnosticsEnabled()`). */
  readonly devDiagnosticsEnabled?: boolean;
}

/**
 * Unified User Settings host (#1047, #1090, #1109, #1167):
 * - Appearance (Light/Dark/System + 14 palettes synced with `If-Match`, no mobile Surface picker)
 * - Notifications (diagnostic status checklist, badge style, 4 category switches, per-device toggle, unified devices)
 * - Mail (local display prefs, connected accounts, synced swipe actions & triage, web handoff)
 * - Calendar (time zone, week start, time/date format, default calendar, Birthdays & Tasks calendar, web handoff)
 * - Tasks (auto-archive delay & default timed/date reminders)
 * - Security (sign-in status, unified `/api/v1/me/devices` list, remote & local Sign out, web Step-up handoff)
 * - Storage (live rebuildable cache size + Clear cache without signing out)
 * - Dev Diagnostics (visible ONLY when `isDevDiagnosticsEnabled()` is true)
 */
export function SettingsScreen({
  initialSection,
  devDiagnosticsEnabled,
}: SettingsScreenProps = {}) {
  const layout = useResponsiveLayout();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const showDevDiagnostics = devDiagnosticsEnabled ?? isDevDiagnosticsEnabled();

  const sections = useMemo<readonly SettingsNavItem[]>(() => {
    const base: SettingsNavItem[] = [
      {
        id: 'appearance',
        label: 'Appearance',
        subtitle: 'Mode and 14 palettes',
        icon: Palette,
      },
      {
        id: 'notifications',
        label: 'Notifications',
        subtitle: 'Alerts, badges & devices',
        icon: Bell,
      },
      {
        id: 'mail',
        label: 'Mail',
        subtitle: 'Accounts, swipes, display & triage',
        icon: Mail,
      },
      {
        id: 'calendar',
        label: 'Calendar',
        subtitle: 'Time zone, formats & calendars',
        icon: CalendarDays,
      },
      {
        id: 'tasks',
        label: 'Tasks',
        subtitle: 'Auto-archive & default reminders',
        icon: SquareCheckBig,
      },
      {
        id: 'security',
        label: 'Security',
        subtitle: 'Signed-in devices & sign out',
        icon: Shield,
      },
      {
        id: 'storage',
        label: 'Storage',
        subtitle: 'Cache usage & clear cache',
        icon: HardDrive,
      },
    ];
    if (showDevDiagnostics) {
      base.push({
        id: 'dev-diagnostics',
        label: 'Dev Diagnostics',
        subtitle: 'Sync cursor & Pending Changes',
        icon: Activity,
      });
    }
    return base;
  }, [showDevDiagnostics]);

  const [selectedSection, setSelectedSection] = useState<SettingsSectionId>(() => {
    const pending = takePendingSettingsSectionRequest();
    if (pending) {
      setLastSelectedSettingsSection(pending);
      return pending;
    }
    if (initialSection !== undefined) {
      return initialSection;
    }
    return getLastSelectedSettingsSection() ?? 'appearance';
  });

  const handleSelectSection = useCallback((section: SettingsSectionId) => {
    setLastSelectedSettingsSection(section);
    setSelectedSection(section);
  }, []);

  useEffect(() => {
    return subscribeSettingsSectionRequests((nextSection) => {
      setLastSelectedSettingsSection(nextSection);
      setSelectedSection(nextSection);
    });
  }, []);

  const activeSection: SettingsSectionId =
    selectedSection === 'dev-diagnostics' && !showDevDiagnostics
      ? 'appearance'
      : selectedSection;

  const authState = coreRuntime?.authSession.state;
  const userProfile = mobileRuntime?.userProfile;
  const isLiveSignedIn =
    Boolean(mobileRuntime) ||
    authState?.status === 'signed_in' ||
    authState?.status === 'app_too_old';
  const displayName =
    userProfile?.displayName || (isLiveSignedIn ? 'Signed in' : syntheticUser.display_name);
  const email = userProfile?.email ?? (isLiveSignedIn ? '' : syntheticUser.email);
  const isAdmin =
    userProfile?.isAdmin ??
    (authState?.status === 'signed_in'
      ? Boolean(authState.isAdmin)
      : isLiveSignedIn
        ? false
        : syntheticUser.is_admin);
  const instanceLabel =
    authState?.status === 'signed_in' || authState?.status === 'app_too_old'
      ? authState.instanceUrl
      : isLiveSignedIn
        ? 'Not connected'
        : `${syntheticUser.instance_label} · Offline preview`;

  const profileHeader = (
    <View testID="settings-profile-header" style={styles.profileHeaderWrap}>
      <SurfaceCard style={{ backgroundColor: colors.bgSidebar }}>
        <View style={[styles.profileRow, { gap: spacing.md }]}>
          <UserAvatar
            displayName={displayName}
            photoEtag={userProfile?.photoEtag}
            size={44}
          />

          <View style={styles.profileCopy}>
            <View style={styles.profileNameRow}>
              <Text
                numberOfLines={1}
                style={[typography.heading, { color: colors.textPrimary }]}
              >
                {displayName}
              </Text>
              {isAdmin ? (
                <View
                  style={[
                    styles.roleBadge,
                    {
                      borderRadius: radii.xs,
                      backgroundColor: colors.badgeBg,
                    },
                  ]}
                >
                  <Text style={[typography.micro, { color: colors.badgeText }]}>Admin</Text>
                </View>
              ) : null}
            </View>
            {email ? (
              <Text
                numberOfLines={1}
                style={[typography.secondary, { color: colors.textSecondary }]}
              >
                {email}
              </Text>
            ) : null}
            <Text
              numberOfLines={1}
              style={[typography.monoSmall, { color: colors.textMuted }]}
            >
              {instanceLabel}
            </Text>
          </View>
        </View>
      </SurfaceCard>
    </View>
  );

  const renderActiveDetail = () => {
    switch (activeSection) {
      case 'notifications':
        return <NotificationsSettingsScreen />;
      case 'mail':
        return <MailSettingsScreen />;
      case 'calendar':
        return <CalendarSettingsScreen />;
      case 'tasks':
        return <TasksSettingsScreen />;
      case 'security':
        return <SecurityScreen />;
      case 'storage':
        return <StorageScreen />;
      case 'dev-diagnostics':
        return (
          <DevSyncDiagnosticsScreen
            enabled={showDevDiagnostics}
            syncEngine={mobileRuntime?.syncEngine ?? undefined}
            queueEngine={mobileRuntime?.queueEngine ?? undefined}
            queueRegistry={mobileRuntime?.queueRegistry ?? undefined}
            startupStorageError={mobileRuntime?.startupStorageError ?? null}
            startupStorageErrors={mobileRuntime?.startupStorageErrors}
            retryingStartupStorage={mobileRuntime?.retryingStartupStorage}
            onRetryStartupStorage={mobileRuntime?.retryStartupStorage}
          />
        );
      case 'appearance':
      default:
        return <AppearanceScreen />;
    }
  };

  if (layout.paneCount === 2) {
    const listPane = (
      <ScrollView
        testID="settings-nav-list"
        contentContainerStyle={{ paddingBottom: spacing.sm }}
        showsVerticalScrollIndicator={false}
      >
        {profileHeader}
        <SurfaceSection title="Settings">
          {sections.map((section, idx) => {
            const Icon = section.icon;
            const selected = activeSection === section.id;
            return (
              <SurfaceRow
                key={section.id}
                testID={`settings-nav-${section.id}`}
                selected={selected}
                isLast={idx === sections.length - 1}
                onPress={() => handleSelectSection(section.id)}
                accessibilityLabel={section.label}
              >
                <View style={styles.navRow}>
                  <Icon
                    size={17}
                    color={selected ? colors.accentText : colors.textSecondary}
                    strokeWidth={1.85}
                  />
                  <View style={styles.navCopy}>
                    <Text
                      style={[
                        typography.bodyMedium,
                        { color: selected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {section.label}
                    </Text>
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

    return (
      <TwoPaneLayout
        testID="settings-screen"
        listPane={listPane}
        detailPane={renderActiveDetail()}
        hasSelection
        listPaneWidth={300}
      />
    );
  }

  return (
    <WorkSurface testID="settings-screen">
      <View style={styles.singlePaneRoot}>
        <ScrollView
          testID="settings-nav-strip"
          accessibilityRole="tablist"
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.tabStrip, { backgroundColor: colors.bgCanvas }]}
          contentContainerStyle={[styles.tabStripContent, { paddingHorizontal: spacing.md }]}
        >
          {sections.map((section) => {
            const Icon = section.icon;
            const selected = activeSection === section.id;
            return (
              <Pressable
                key={section.id}
                testID={`settings-nav-${section.id}`}
                onPress={() => handleSelectSection(section.id)}
                accessibilityRole="tab"
                accessibilityLabel={section.label}
                accessibilityState={{ selected }}
                style={({ pressed }) => [
                  styles.tabButton,
                  {
                    borderBottomWidth: 2,
                    borderBottomColor: selected ? colors.accent : 'transparent',
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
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
                    typography.secondary,
                    {
                      color: selected ? colors.accentText : colors.textSecondary,
                      fontWeight: selected ? '600' : '500',
                    },
                  ]}
                >
                  {section.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
        <HairlineDivider />
        <View style={styles.singlePaneBody}>{renderActiveDetail()}</View>
      </View>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  profileHeaderWrap: {
    marginTop: 0,
  },
  profileRow: {
    flexDirection: 'row',
    alignItems: 'center',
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
  singlePaneRoot: {
    flex: 1,
  },
  tabStrip: {
    flexGrow: 0,
    flexShrink: 0,
  },
  tabStripContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  tabButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 42,
    paddingHorizontal: 10,
  },
  singlePaneBody: {
    flex: 1,
    minHeight: 0,
  },
});
