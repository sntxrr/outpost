import { Search } from 'lucide-react-native';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  SingleLineSearchInput,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
} from '@/surfaces';
import { useTheme } from '@/theme';

export interface MarkdownSearchItem {
  readonly key: string;
  readonly title: string;
  readonly subtitle?: string;
}

export interface MarkdownSearchSection<T extends MarkdownSearchItem = MarkdownSearchItem> {
  readonly key: string;
  readonly title: string;
  readonly items: readonly T[];
}

/** Pause after the last keystroke before searching the server. */
export const MARKDOWN_SEARCH_DEBOUNCE_MS = 180;

export interface MarkdownSearchSheetProps<T extends MarkdownSearchItem> {
  readonly visible: boolean;
  readonly title: string;
  readonly placeholder: string;
  readonly initialQuery?: string;
  /** Shown before anything is typed. */
  readonly emptyHint: string;
  readonly search: (query: string, signal: AbortSignal) => Promise<readonly MarkdownSearchSection<T>[]>;
  readonly onSelect: (item: T, section: MarkdownSearchSection<T>) => void;
  readonly onDismiss: () => void;
  readonly testID: string;
}

/**
 * Native search sheet used by the Markdown editor for `@` Item Links and
 * Drive images. Results come from the same host services as inline
 * autocomplete, so both always agree.
 */
export function MarkdownSearchSheet<T extends MarkdownSearchItem>(props: MarkdownSearchSheetProps<T>) {
  const { visible, title, onDismiss, testID } = props;
  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      backdropAccessibilityLabel={`Close ${title}`}
      testID={testID}
    >
      {/* Remounted on every open so the query starts from `initialQuery`. */}
      {visible ? <MarkdownSearchBody<T> key={props.initialQuery ?? ''} {...props} /> : null}
    </SwipeDismissSheet>
  );
}

interface SearchResultState<T extends MarkdownSearchItem> {
  readonly query: string;
  readonly sections: readonly MarkdownSearchSection<T>[];
  readonly failed: boolean;
}

function MarkdownSearchBody<T extends MarkdownSearchItem>({
  title,
  placeholder,
  initialQuery = '',
  emptyHint,
  search,
  onSelect,
  testID,
}: MarkdownSearchSheetProps<T>) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const [query, setQuery] = useState(initialQuery);
  const [result, setResult] = useState<SearchResultState<T> | null>(null);
  const trimmed = query.trim();

  useEffect(() => {
    if (!trimmed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      search(trimmed, controller.signal)
        .then((next) => {
          if (controller.signal.aborted) return;
          setResult({ query: trimmed, sections: next.filter((section) => section.items.length > 0), failed: false });
        })
        .catch(() => {
          if (!controller.signal.aborted) setResult({ query: trimmed, sections: [], failed: true });
        });
    }, MARKDOWN_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, trimmed]);

  const current = trimmed && result?.query === trimmed ? result : null;
  const loading = Boolean(trimmed) && current === null;
  const sections = current?.sections ?? [];
  let status: string | null = null;
  if (!trimmed) status = emptyHint;
  else if (current?.failed) status = "Search didn't work. Check your connection and try again.";
  else if (current && sections.length === 0) status = `No matches for “${trimmed}”`;

  return (
    <>
      <View style={[styles.header, { borderBottomColor: colors.borderHairline, padding: spacing.md }]}>
        <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>{title}</Text>
      </View>
      <View
        style={[
          styles.searchBox,
          {
            backgroundColor: colors.bgSubtle,
            borderColor: colors.borderHairline,
            borderRadius: radii.sm,
            marginHorizontal: spacing.md,
            marginTop: spacing.sm,
          },
        ]}
      >
        <Search size={15} color={colors.textMuted} strokeWidth={2} />
        <SingleLineSearchInput
          testID={`${testID}-input`}
          value={query}
          onChangeText={setQuery}
          placeholder={placeholder}
          placeholderTextColor={colors.textMuted}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
        />
        {loading ? <ActivityIndicator size="small" color={colors.accent} /> : null}
      </View>
      <SwipeDismissSheetScrollView
        style={styles.results}
        contentContainerStyle={{ paddingVertical: spacing.sm }}
        keyboardShouldPersistTaps="handled"
      >
        {status ? (
          <Text
            testID={`${testID}-status`}
            style={[typography.caption, { color: colors.textSecondary, padding: spacing.md }]}
          >
            {status}
          </Text>
        ) : null}
        {sections.map((section) => (
          <View key={section.key}>
            <Text
              style={[
                typography.caption,
                styles.sectionTitle,
                { color: colors.textMuted, paddingHorizontal: spacing.md },
              ]}
            >
              {section.title}
            </Text>
            {section.items.map((item) => (
              <Pressable
                key={item.key}
                testID={`${testID}-item-${item.key}`}
                onPress={() => onSelect(item, section)}
                accessibilityRole="button"
                accessibilityLabel={item.subtitle ? `${item.title}, ${item.subtitle}` : item.title}
                style={({ pressed }) => [
                  styles.row,
                  { paddingHorizontal: spacing.md, backgroundColor: pressed ? colors.bgHover : 'transparent' },
                ]}
              >
                <Text numberOfLines={1} style={[typography.body, { color: colors.textPrimary }]}>
                  {item.title}
                </Text>
                {item.subtitle ? (
                  <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
                    {item.subtitle}
                  </Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ))}
      </SwipeDismissSheetScrollView>
    </>
  );
}

export interface MarkdownActionSheetAction {
  readonly id: string;
  readonly label: string;
}

export interface MarkdownActionSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly actions: readonly MarkdownActionSheetAction[];
  readonly onSelect: (id: string) => void;
  readonly onDismiss: () => void;
  readonly testID: string;
}

/** Short list of actions (Item Link long-press menu, attach options). */
export function MarkdownActionSheet({
  visible,
  title,
  subtitle,
  actions,
  onSelect,
  onDismiss,
  testID,
}: MarkdownActionSheetProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  return (
    <SwipeDismissSheet visible={visible} onDismiss={onDismiss} backdropAccessibilityLabel={`Close ${title}`} testID={testID}>
      <View style={[styles.header, { borderBottomColor: colors.borderHairline, padding: spacing.md }]}>
        <Text numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      <View style={{ paddingVertical: spacing.xs }}>
        {actions.map((action) => (
          <Pressable
            key={action.id}
            testID={`${testID}-${action.id}`}
            onPress={() => onSelect(action.id)}
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.row,
              { paddingHorizontal: spacing.md, backgroundColor: pressed ? colors.bgHover : 'transparent' },
            ]}
          >
            <Text style={[typography.body, { color: colors.textPrimary }]}>{action.label}</Text>
          </Pressable>
        ))}
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: 44,
  },
  searchInput: {
    flex: 1,
  },
  results: {
    maxHeight: 420,
  },
  sectionTitle: {
    paddingTop: 10,
    paddingBottom: 4,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  row: {
    minHeight: 48,
    justifyContent: 'center',
    paddingVertical: 8,
    gap: 2,
  },
});
