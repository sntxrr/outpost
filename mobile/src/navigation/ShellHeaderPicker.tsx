import * as Haptics from 'expo-haptics';
import { Check, ChevronDown, ChevronUp } from 'lucide-react-native';
import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '../layout';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';

export interface ShellHeaderPickerOption<T extends string = string> {
  readonly id: T;
  readonly label: string;
  readonly count?: number;
  readonly testID?: string;
  readonly countTestID?: string;
}

export interface ShellHeaderPickerProps<T extends string = string> {
  readonly testID: string;
  readonly menuTitle?: string;
  readonly accessibilityPrefix: string;
  readonly selectedId: T;
  readonly options: readonly ShellHeaderPickerOption<T>[];
  readonly onSelect: (id: T) => void;
  readonly showTriggerCount?: boolean;
  readonly triggerCountTestID?: string;
}

/**
 * Interactive title picker rendered inside ShellHeader's title slot (e.g. Email
 * `Inbox 9 ▾` or Tasks `All Tasks 14 ▾`). Opens a crisp Flat Architectural dropdown
 * menu positioned cleanly below the header and clear of rail/strip chrome.
 */
export function ShellHeaderPicker<T extends string = string>({
  testID,
  menuTitle,
  accessibilityPrefix,
  selectedId,
  options,
  onSelect,
  showTriggerCount = false,
  triggerCountTestID,
}: ShellHeaderPickerProps<T>) {
  const [open, setOpen] = useState(false);
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, surfaceMetrics, typography } = theme;

  const selectedOption =
    options.find((opt) => opt.id === selectedId) ?? options[0];

  const isCompactHeader = layout.isPhone || layout.isCompactLandscape;
  const headerHeight = isCompactHeader
    ? chromeMetrics.compactHeaderHeight
    : chromeMetrics.headerHeight;

  const leftChromeWidth =
    layout.navigationMode === 'rail'
      ? chromeMetrics.navigationRailWidth + insets.left
      : layout.navigationMode === 'sideways-strip'
        ? chromeMetrics.sidewaysStripWidth + insets.left
        : insets.left;

  const menuTop = insets.top + headerHeight + 4;
  const menuLeft = leftChromeWidth + surfaceMetrics.contentPaddingHorizontal;
  const maxMenuHeight = Math.max(160, layout.windowHeight - menuTop - Math.max(insets.bottom, 16));
  const menuWidth = Math.min(280, Math.max(210, layout.windowWidth - menuLeft - 16));

  const ChevronIcon = open ? ChevronUp : ChevronDown;
  const activeCount = selectedOption?.count;
  const accessibilityLabel =
    selectedOption !== undefined
      ? activeCount !== undefined
        ? `${accessibilityPrefix}: ${selectedOption.label}, ${activeCount}`
        : `${accessibilityPrefix}: ${selectedOption.label}`
      : accessibilityPrefix;

  const handleSelectOption = (id: T) => {
    void Haptics.selectionAsync().catch(() => undefined);
    setOpen(false);
    onSelect(id);
  };

  return (
    <>
      <Pressable
        testID={testID}
        onPress={() => {
          void Haptics.selectionAsync().catch(() => undefined);
          setOpen((prev) => !prev);
        }}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ expanded: open }}
        style={({ pressed }) => [
          styles.trigger,
          {
            borderRadius: radii.xs,
            backgroundColor: open || pressed ? colors.bgHover : 'transparent',
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[
            layout.isCompactLandscape ? typography.heading : typography.title,
            styles.triggerLabel,
            { color: colors.textPrimary },
          ]}
        >
          {selectedOption?.label ?? ''}
        </Text>
        {showTriggerCount && activeCount !== undefined ? (
          <Text
            testID={triggerCountTestID}
            style={[
              typography.monoSmall,
              styles.tabular,
              { color: colors.textMuted },
            ]}
          >
            {activeCount}
          </Text>
        ) : null}
        <ChevronIcon
          size={16}
          color={colors.textSecondary}
          strokeWidth={2}
        />
      </Pressable>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <View style={styles.modalRoot}>
          <Pressable
            testID={`${testID}-backdrop`}
            accessibilityRole="button"
            accessibilityLabel={`Close ${accessibilityPrefix.toLowerCase()} menu`}
            onPress={() => setOpen(false)}
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: colors.overlayScrim },
            ]}
          />

          <View
            testID={`${testID}-menu`}
            accessibilityRole="menu"
            style={[
              styles.menu,
              {
                top: menuTop,
                left: menuLeft,
                width: menuWidth,
                maxHeight: maxMenuHeight,
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.sm,
              },
            ]}
          >
            {menuTitle ? (
              <View
                style={[
                  styles.menuHeader,
                  { borderBottomColor: colors.borderHairline },
                ]}
              >
                <Text
                  style={[
                    typography.micro,
                    styles.menuTitle,
                    { color: colors.textMuted },
                  ]}
                >
                  {menuTitle}
                </Text>
              </View>
            ) : null}

            <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
              {options.map((option, idx) => {
                const isSelected = option.id === selectedId;
                const isLast = idx === options.length - 1;
                return (
                  <Pressable
                    key={option.id}
                    testID={option.testID ?? `${testID}-option-${option.id}`}
                    onPress={() => handleSelectOption(option.id)}
                    accessibilityRole="menuitem"
                    accessibilityLabel={
                      option.count !== undefined
                        ? `${option.label}, ${option.count}`
                        : option.label
                    }
                    accessibilityState={{ selected: isSelected }}
                    style={({ pressed }) => [
                      styles.optionRow,
                      !isLast && {
                        borderBottomWidth: chromeMetrics.hairlineWidth,
                        borderBottomColor: colors.borderHairline,
                      },
                      {
                        backgroundColor: isSelected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        isSelected ? typography.bodySemibold : typography.bodyMedium,
                        styles.optionLabel,
                        {
                          color: isSelected
                            ? colors.accentText
                            : colors.textPrimary,
                        },
                      ]}
                    >
                      {option.label}
                    </Text>

                    <View style={styles.optionMeta}>
                      {option.count !== undefined ? (
                        <Text
                          testID={option.countTestID}
                          style={[
                            typography.monoSmall,
                            styles.tabular,
                            {
                              color: isSelected
                                ? colors.accentText
                                : colors.textMuted,
                            },
                          ]}
                        >
                          {option.count}
                        </Text>
                      ) : null}
                      {isSelected ? (
                        <Check
                          size={15}
                          color={colors.accentText}
                          strokeWidth={2.2}
                        />
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  trigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    minWidth: designChromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 6,
    marginLeft: -6,
    flexShrink: 1,
  },
  triggerLabel: {
    flexShrink: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  modalRoot: {
    flex: 1,
  },
  menu: {
    position: 'absolute',
    borderWidth: 1,
    overflow: 'hidden',
  },
  menuHeader: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  menuTitle: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  optionLabel: {
    flex: 1,
    minWidth: 0,
  },
  optionMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
});
