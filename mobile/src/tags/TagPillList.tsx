import { normalizeTag } from '@outpost/tasks-quick-add';
import { X } from 'lucide-react-native';
import React, { useCallback, useMemo } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { openUnifiedSearch } from '@/screens/search';
import { useTheme, type PaletteColors, type SurfaceStyle } from '@/theme';

export interface TagPillListProps {
  /** Raw or normalized tag names (with or without leading `#`). */
  readonly tags?: readonly string[] | null;
  /** Maximum visible pills before collapsing remaining tags into a `+N` badge. */
  readonly maxVisible?: number;
  /**
   * Optional custom press handler. When omitted, tapping any pill routes to
   * `Unified Search` scoped to `All` for `#<tag>` via `openUnifiedSearch`.
   */
  readonly onTagPress?: (tag: string) => void;
  /** Optional remove handler; when provided, renders a remove (`×`) button inside each pill. */
  readonly onRemoveTag?: (tag: string) => void;
  /** Whether tapping a pill triggers search / `onTagPress`. Defaults to `true`. */
  readonly interactive?: boolean;
  /** Visual size variant. Defaults to `'compact'`. */
  readonly size?: 'compact' | 'regular';
  /** Accessible label for the tag list container. Defaults to `'Tags'`. */
  readonly accessibilityLabel?: string;
  /** Optional container style override. */
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
  readonly pillTestIDPrefix?: string;
}

interface PillSurfaceTokens {
  readonly borderRadius: number;
  readonly backgroundColor: string;
  readonly borderColor: string;
  readonly textColor: string;
}

function resolvePillSurfaceTokens(
  isPhone: boolean,
  surface: SurfaceStyle,
  colors: PaletteColors,
  radii: { readonly xs: number; readonly sm: number; readonly pill: number },
): PillSurfaceTokens {
  if (isPhone) {
    return {
      borderRadius: radii.pill,
      backgroundColor: colors.badgeBg,
      borderColor: colors.borderHairline,
      textColor: colors.badgeText,
    };
  }
  if (surface === 'inset') {
    return {
      borderRadius: radii.pill,
      backgroundColor: colors.bgElevated,
      borderColor: colors.borderHairline,
      textColor: colors.textSecondary,
    };
  }
  if (surface === 'hybrid') {
    return {
      borderRadius: radii.sm,
      backgroundColor: colors.badgeBg,
      borderColor: colors.borderHairline,
      textColor: colors.badgeText,
    };
  }
  return {
    borderRadius: radii.xs,
    backgroundColor: colors.bgSubtle,
    borderColor: colors.borderStrong,
    textColor: colors.textSecondary,
  };
}

/**
 * Renders `#tag` pills and routes any pill tap to `Unified Search` scoped to
 * `All` for `#<tag>` via `openUnifiedSearch({ scope: 'all', query: '#<tag>' })`.
 */
export function TagPillList({
  tags,
  maxVisible,
  onTagPress,
  onRemoveTag,
  interactive = true,
  size = 'compact',
  accessibilityLabel = 'Tags',
  style,
  testID = 'tag-pill-list',
  pillTestIDPrefix,
}: TagPillListProps) {
  const { theme, surface, isPhone } = useTheme();
  const { colors, radii, typography } = theme;

  const uniqueTags = useMemo(() => {
    if (!tags || tags.length === 0) {
      return [];
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of tags) {
      const normalized = normalizeTag(raw);
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      out.push(normalized);
    }
    return out;
  }, [tags]);

  const handlePillPress = useCallback(
    (tag: string, event?: GestureResponderEvent) => {
      event?.stopPropagation?.();
      if (onTagPress) {
        onTagPress(tag);
        return;
      }
      openUnifiedSearch({ scope: 'all', query: `#${tag}` });
    },
    [onTagPress],
  );

  const handleRemovePress = useCallback(
    (tag: string, event?: GestureResponderEvent) => {
      event?.stopPropagation?.();
      onRemoveTag?.(tag);
    },
    [onRemoveTag],
  );

  if (uniqueTags.length === 0) {
    return null;
  }

  const limit =
    maxVisible === undefined ? uniqueTags.length : Math.max(0, Math.floor(maxVisible));
  const visible = uniqueTags.slice(0, limit);
  const hidden = uniqueTags.slice(limit);

  const pillTokens = resolvePillSurfaceTokens(isPhone, surface, colors, radii);
  const prefix = pillTestIDPrefix ?? `${testID}-pill-`;
  const isRegular = size === 'regular';
  const labelStyle = isRegular ? typography.caption : typography.micro;

  return (
    <View
      testID={testID}
      accessible={false}
      accessibilityLabel={accessibilityLabel}
      style={[styles.container, style]}
    >
      {visible.map((tag) => {
        const pillTestID = `${prefix}${tag}`;
        const pillFrameStyle: ViewStyle = {
          borderRadius: pillTokens.borderRadius,
          borderColor: pillTokens.borderColor,
          backgroundColor: pillTokens.backgroundColor,
        };

        if (!interactive && !onRemoveTag) {
          return (
            <View
              key={tag}
              testID={pillTestID}
              style={[
                styles.pill,
                isRegular ? styles.pillRegular : styles.pillCompact,
                pillFrameStyle,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[labelStyle, styles.pillLabel, { color: pillTokens.textColor }]}
              >
                {`#${tag}`}
              </Text>
            </View>
          );
        }

        return (
          <View
            key={tag}
            style={[
              styles.pillWrap,
              pillFrameStyle,
              isRegular ? styles.pillWrapRegular : styles.pillWrapCompact,
            ]}
          >
            {interactive ? (
              <Pressable
                testID={pillTestID}
                onPress={(event) => handlePillPress(tag, event)}
                hitSlop={4}
                accessibilityRole="button"
                accessibilityLabel={onTagPress ? `#${tag}` : `Search #${tag}`}
                style={({ pressed }) => [
                  styles.pillTrigger,
                  isRegular ? styles.pillTriggerRegular : styles.pillTriggerCompact,
                  {
                    borderRadius: pillTokens.borderRadius,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[labelStyle, styles.pillLabel, { color: pillTokens.textColor }]}
                >
                  {`#${tag}`}
                </Text>
              </Pressable>
            ) : (
              <View
                testID={pillTestID}
                style={[
                  styles.pillTrigger,
                  isRegular ? styles.pillTriggerRegular : styles.pillTriggerCompact,
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[labelStyle, styles.pillLabel, { color: pillTokens.textColor }]}
                >
                  {`#${tag}`}
                </Text>
              </View>
            )}

            {onRemoveTag ? (
              <Pressable
                testID={`${pillTestID}-remove`}
                onPress={(event) => handleRemovePress(tag, event)}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={`Remove #${tag}`}
                style={({ pressed }) => [
                  styles.removeButton,
                  {
                    borderRadius: pillTokens.borderRadius,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <X size={isRegular ? 12 : 10} color={colors.textMuted} strokeWidth={2.2} />
              </Pressable>
            ) : null}
          </View>
        );
      })}

      {hidden.length > 0 ? (
        <View
          testID={`${testID}-overflow`}
          accessible
          accessibilityLabel={`${hidden.length} more ${hidden.length === 1 ? 'tag' : 'tags'}: ${hidden.map((t) => `#${t}`).join(', ')}`}
          style={[
            styles.pill,
            isRegular ? styles.pillRegular : styles.pillCompact,
            {
              borderRadius: pillTokens.borderRadius,
              borderColor: pillTokens.borderColor,
              backgroundColor: colors.bgSubtle,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[labelStyle, styles.overflowLabel, { color: colors.textMuted }]}
          >
            {`+${hidden.length}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    borderWidth: 1,
    maxWidth: 168,
    flexDirection: 'row',
    alignItems: 'center',
  },
  pillCompact: {
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  pillRegular: {
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  pillWrap: {
    borderWidth: 1,
    maxWidth: 184,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
  },
  pillWrapCompact: {
    minHeight: 24,
  },
  pillWrapRegular: {
    minHeight: 30,
  },
  pillTrigger: {
    flexShrink: 1,
    justifyContent: 'center',
  },
  pillTriggerCompact: {
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  pillTriggerRegular: {
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  pillLabel: {
    flexShrink: 1,
  },
  removeButton: {
    paddingHorizontal: 5,
    paddingVertical: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  overflowLabel: {
    fontVariant: ['tabular-nums'],
  },
});
