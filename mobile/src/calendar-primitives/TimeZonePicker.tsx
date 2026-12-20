import { Check, ChevronDown, Globe, Search, X } from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import {
  buildTimeZonePickerSections,
  getDeviceTimeZone,
  getTimeZoneOption,
  listIanaTimeZones,
  normalizeTimeZone,
  searchTimeZones,
} from './timezone';
import type { TimeZoneOption } from './types';

export interface TimeZonePickerProps {
  /** Selected IANA timezone (defaults to device timezone when omitted or invalid). */
  readonly value?: string | null;
  /** Called with the canonical IANA timezone ID when the user picks a zone. */
  readonly onChange: (zone: string) => void;
  /** Optional device timezone override (defaults to `getDeviceTimeZone()`). */
  readonly deviceTimezone?: string;
  /** Optional precomputed IANA timezone list. */
  readonly zones?: readonly string[];
  /** Field label displayed above the trigger. Defaults to `"Time zone"`. */
  readonly label?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
}

type PickerRow =
  | { readonly kind: 'header'; readonly key: string; readonly title: string; readonly sectionId: string }
  | { readonly kind: 'option'; readonly key: string; readonly option: TimeZoneOption };

/**
 * Searchable native IANA timezone picker with device timezone default, common
 * zones, and virtualized full IANA list.
 */
export function TimeZonePicker({
  value,
  onChange,
  deviceTimezone,
  zones: providedZones,
  label = 'Time zone',
  disabled = false,
  testID = 'timezone-picker',
}: TimeZonePickerProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { colors, chromeMetrics, radii, typography } = theme;

  const [modalOpen, setModalOpen] = useState(false);
  const [query, setQuery] = useState('');

  const resolvedDeviceZone = useMemo(
    () => normalizeTimeZone(deviceTimezone, getDeviceTimeZone()),
    [deviceTimezone],
  );

  const selectedZone = useMemo(
    () => normalizeTimeZone(value, resolvedDeviceZone),
    [value, resolvedDeviceZone],
  );

  const selectedOption = useMemo(() => getTimeZoneOption(selectedZone), [selectedZone]);

  const allZones = useMemo(
    () => (providedZones ? [...providedZones] : listIanaTimeZones(resolvedDeviceZone, selectedZone)),
    [providedZones, resolvedDeviceZone, selectedZone],
  );

  const rows = useMemo<PickerRow[]>(() => {
    const trimmed = query.trim();
    if (trimmed) {
      return searchTimeZones(allZones, trimmed, 100).map((option) => ({
        kind: 'option' as const,
        key: `search:${option.zone}`,
        option,
      }));
    }

    const sections = buildTimeZonePickerSections(allZones, {
      deviceZone: resolvedDeviceZone,
      selectedZone,
    });

    const list: PickerRow[] = [
      {
        kind: 'header',
        key: 'header:device',
        title: 'Device time zone',
        sectionId: 'device',
      },
      {
        kind: 'option',
        key: `option:${sections.deviceOption.zone}`,
        option: sections.deviceOption,
      },
    ];

    const seen = new Set<string>([sections.deviceOption.zone]);

    if (sections.common.length > 0) {
      list.push({
        kind: 'header',
        key: 'header:common',
        title: 'Common time zones',
        sectionId: 'common',
      });
      for (const option of sections.common) {
        if (seen.has(option.zone)) continue;
        seen.add(option.zone);
        list.push({
          kind: 'option',
          key: `option:${option.zone}`,
          option,
        });
      }
    }

    const remaining = sections.all.filter((option) => !seen.has(option.zone));
    if (remaining.length > 0) {
      list.push({
        kind: 'header',
        key: 'header:all',
        title: 'All time zones',
        sectionId: 'all',
      });
      for (const option of remaining) {
        list.push({
          kind: 'option',
          key: `option:${option.zone}`,
          option,
        });
      }
    }

    return list;
  }, [allZones, query, resolvedDeviceZone, selectedZone]);

  const handleClose = useCallback(() => {
    setModalOpen(false);
    setQuery('');
  }, []);

  const handleSelect = useCallback(
    (zone: string) => {
      setModalOpen(false);
      setQuery('');
      onChange(zone);
    },
    [onChange],
  );

  const renderRow = useCallback(
    ({ item }: { item: PickerRow }) => {
      if (item.kind === 'header') {
        return (
          <View
            testID={`${testID}-section-${item.sectionId}`}
            style={[
              styles.sectionHeader,
              {
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
                borderBottomWidth: chromeMetrics.hairlineWidth,
              },
            ]}
          >
            <Text style={[typography.micro, styles.sectionTitle, { color: colors.textMuted }]}>
              {item.title}
            </Text>
          </View>
        );
      }

      const { option } = item;
      const isSelected = option.zone === selectedZone;
      return (
        <Pressable
          testID={`${testID}-option-${option.zone}`}
          accessibilityRole="radio"
          accessibilityLabel={`${option.label} (${option.zone})`}
          accessibilityState={{ selected: isSelected }}
          onPress={() => handleSelect(option.zone)}
          style={({ pressed }) => [
            styles.optionRow,
            {
              borderBottomWidth: chromeMetrics.hairlineWidth,
              borderBottomColor: colors.borderHairline,
              backgroundColor: isSelected
                ? colors.selectionBg
                : pressed
                  ? colors.bgHover
                  : 'transparent',
            },
          ]}
        >
          <View style={styles.optionTextWrap}>
            <Text
              numberOfLines={1}
              style={[
                isSelected ? typography.bodySemibold : typography.body,
                { color: isSelected ? colors.accentText : colors.textPrimary },
              ]}
            >
              {option.label}
            </Text>
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textMuted }]}
            >
              {option.zone}
            </Text>
          </View>
          {isSelected ? (
            <Check size={16} color={colors.accentText} strokeWidth={2.2} />
          ) : null}
        </Pressable>
      );
    },
    [testID, colors, chromeMetrics.hairlineWidth, typography, selectedZone, handleSelect],
  );

  return (
    <View testID={testID} style={styles.container}>
      {label ? (
        <Text style={[typography.caption, styles.fieldLabel, { color: colors.textSecondary }]}>
          {label}
        </Text>
      ) : null}

      <Pressable
        testID={`${testID}-trigger`}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${selectedOption.label} (${selectedOption.zone})`}
        accessibilityState={{ disabled, expanded: modalOpen }}
        onPress={() => setModalOpen(true)}
        style={({ pressed }) => [
          styles.trigger,
          {
            backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
            borderColor: colors.borderStrong,
            borderRadius: radii.sm,
            opacity: disabled ? 0.55 : 1,
          },
        ]}
      >
        <Globe size={16} color={colors.textSecondary} />
        <View style={styles.triggerTextWrap}>
          <Text
            numberOfLines={1}
            style={[typography.bodyMedium, { color: colors.textPrimary }]}
          >
            {selectedOption.label}
          </Text>
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
            {selectedOption.zone}
          </Text>
        </View>
        <ChevronDown size={16} color={colors.textSecondary} />
      </Pressable>

      <Modal
        visible={modalOpen}
        transparent
        animationType="fade"
        onRequestClose={handleClose}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            testID={`${testID}-backdrop`}
            accessibilityRole="button"
            accessibilityLabel="Close time zone picker"
            onPress={handleClose}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />

          <View
            testID={`${testID}-sheet`}
            style={[
              styles.sheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                paddingBottom: Math.max(insets.bottom, 12),
              },
            ]}
          >
            <View
              style={[
                styles.sheetHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                Choose time zone
              </Text>
              <Pressable
                testID={`${testID}-close`}
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={handleClose}
                style={styles.closeButton}
              >
                <X size={18} color={colors.textSecondary} />
              </Pressable>
            </View>

            <View
              style={[
                styles.searchRow,
                {
                  borderBottomColor: colors.borderHairline,
                  borderBottomWidth: chromeMetrics.hairlineWidth,
                },
              ]}
            >
              <View
                style={[
                  styles.searchBox,
                  {
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Search size={15} color={colors.textMuted} />
                <TextInput
                  testID={`${testID}-search`}
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search city or time zone"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel="Search time zones"
                  style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
                />
                {query.length > 0 ? (
                  <Pressable
                    testID={`${testID}-search-clear`}
                    accessibilityRole="button"
                    accessibilityLabel="Clear search"
                    onPress={() => setQuery('')}
                    style={styles.clearButton}
                  >
                    <X size={15} color={colors.textMuted} />
                  </Pressable>
                ) : null}
              </View>
            </View>

            {rows.length === 0 ? (
              <View testID={`${testID}-empty`} style={styles.emptyState}>
                <Text style={[typography.body, { color: colors.textMuted }]}>
                  No matching time zones.
                </Text>
              </View>
            ) : (
              <FlatList
                testID={`${testID}-list`}
                data={rows}
                keyExtractor={(row) => row.key}
                renderItem={renderRow}
                keyboardShouldPersistTaps="handled"
                initialNumToRender={20}
                maxToRenderPerBatch={20}
                windowSize={7}
                removeClippedSubviews={false}
              />
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 6,
  },
  fieldLabel: {
    marginBottom: 2,
  },
  trigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  triggerTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 32,
  },
  sheet: {
    borderWidth: 1,
    maxHeight: '85%',
    minHeight: 320,
    overflow: 'hidden',
  },
  sheetHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  searchRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  searchBox: {
    minHeight: 40,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 6,
  },
  clearButton: {
    padding: 4,
  },
  sectionHeader: {
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  sectionTitle: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  optionRow: {
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  optionTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  emptyState: {
    paddingVertical: 32,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
});
