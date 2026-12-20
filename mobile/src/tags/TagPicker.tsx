import type { OutpostApiClient } from '@outpost/api-client';
import { normalizeTag } from '@outpost/tasks-quick-add';
import { QueryClientContext } from '@tanstack/react-query';
import {
  Check,
  CircleAlert,
  Hash,
  Plus,
  Search,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ViewStyle,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import {
  useSafeAreaInsets,
  type EdgeInsets,
} from 'react-native-safe-area-context';

import { useOptionalCoreRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS, shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
  type PaletteColors,
  type PaletteShadows,
  type SurfaceStyle,
} from '@/theme';

import {
  buildTagPickerOptions,
  cleanTagSearchPrefix,
  DEFAULT_SHARED_TAGS_LIMIT,
  fetchSharedTags,
  normalizeTagList,
  useSharedTagsQuery,
  type SharedTag,
  type TagPickerOption,
} from './tags-queries';

const POPOVER_DEFAULT_WIDTH = 340;
const POPOVER_MAX_HEIGHT = 420;
const POPOVER_VIEWPORT_MARGIN = 12;
const POPOVER_ANCHOR_GAP = 6;
const POPOVER_MIN_PREFERRED_HEIGHT = 240;

const INVALID_TAG_MESSAGE = 'Use letters, numbers, -, _, or / for nested tags.';

export interface TagPickerAnchorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TagPickerPopoverPosition {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly placement: 'below' | 'above' | 'centered';
}

/**
 * Pure tablet popover geometry helper: places the popover anchored below (or
 * flipped above when near the bottom edge) the trigger rect, clamped strictly
 * inside the safe viewport bounds.
 */
export function computePopoverPosition(
  anchorRect: TagPickerAnchorRect | null | undefined,
  viewport: { readonly width: number; readonly height: number },
  insets: Pick<EdgeInsets, 'top' | 'right' | 'bottom' | 'left'>,
  preferredWidth = POPOVER_DEFAULT_WIDTH,
  preferredMaxHeight = POPOVER_MAX_HEIGHT,
  keyboardHeight = 0,
): TagPickerPopoverPosition {
  const minLeft = insets.left + POPOVER_VIEWPORT_MARGIN;
  const maxRight = viewport.width - insets.right - POPOVER_VIEWPORT_MARGIN;
  const availableWidth = Math.max(220, maxRight - minLeft);
  const width = Math.min(preferredWidth, availableWidth);

  const effectiveBottomInset = Math.max(insets.bottom, Math.max(0, keyboardHeight));
  const minTop = insets.top + POPOVER_VIEWPORT_MARGIN;
  const maxBottom = Math.max(
    minTop + 160,
    viewport.height - effectiveBottomInset - POPOVER_VIEWPORT_MARGIN,
  );
  const availableHeight = Math.max(160, maxBottom - minTop);

  if (!anchorRect) {
    const maxHeight = Math.min(preferredMaxHeight, availableHeight);
    const left = Math.max(minLeft, Math.round((viewport.width - width) / 2));
    const top = Math.max(
      minTop,
      Math.min(
        maxBottom - maxHeight,
        Math.round(minTop + Math.max(0, (availableHeight - maxHeight) * 0.25)),
      ),
    );
    return { top, left, width, maxHeight, placement: 'centered' };
  }

  const rawLeft = anchorRect.x;
  const left = Math.max(minLeft, Math.min(maxRight - width, Math.round(rawLeft)));

  const belowTop = anchorRect.y + anchorRect.height + POPOVER_ANCHOR_GAP;
  const spaceBelow = maxBottom - belowTop;
  const spaceAbove = anchorRect.y - POPOVER_ANCHOR_GAP - minTop;

  if (
    spaceBelow >= Math.min(POPOVER_MIN_PREFERRED_HEIGHT, preferredMaxHeight) ||
    spaceBelow >= spaceAbove
  ) {
    const clampedTop = Math.max(minTop, Math.min(maxBottom - 160, Math.round(belowTop)));
    const maxHeight = Math.max(160, Math.min(preferredMaxHeight, maxBottom - clampedTop));
    return { top: clampedTop, left, width, maxHeight, placement: 'below' };
  }

  const maxHeight = Math.max(160, Math.min(preferredMaxHeight, spaceAbove));
  const top = Math.max(
    minTop,
    Math.round(anchorRect.y - POPOVER_ANCHOR_GAP - maxHeight),
  );
  return { top, left, width, maxHeight, placement: 'above' };
}

export interface TagPickerProps {
  /** Controls visibility of the picker modal (bottom sheet on phones, popover on tablets). */
  readonly visible: boolean;
  /** Currently selected tags on the target item(s). */
  readonly selectedTags: readonly string[];
  /** Called with the updated canonical tag list whenever a tag is toggled or created. */
  readonly onChange: (nextTags: string[]) => void;
  /** Called when the picker closes (backdrop tap, close button, or Android back). */
  readonly onClose: () => void;
  /** Optional single-tag toggle callback fired alongside `onChange`. */
  readonly onToggleTag?: (tag: string, nextSelected: boolean) => void;
  /** Optional explicit API client (defaults to `useOptionalCoreRuntime()?.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional preloaded/static suggestions (skips `GET /api/v1/tags` when provided). */
  readonly suggestions?: readonly SharedTag[];
  /** Optional anchor rect in window coordinates for tablet popover positioning. */
  readonly anchorRect?: TagPickerAnchorRect | null;
  /** Header title. Defaults to `"Tags"`. */
  readonly title?: string;
  /** Search input placeholder. Defaults to `"Search or create #tag…"`. */
  readonly searchPlaceholder?: string;
  /** When true, skips network queries and displays a calm offline hint. */
  readonly isOffline?: boolean;
  /** Max suggestions requested from `GET /api/v1/tags` (1–8, defaults to 8). */
  readonly limit?: number;
  /** Optional cap on total selected tags (e.g., 50). */
  readonly maxTags?: number;
  readonly testID?: string;
}

interface TagSuggestionsState {
  readonly items: readonly SharedTag[];
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly onRetry: () => void;
}

function resolveTabletPopoverSurfaceStyle(
  surface: SurfaceStyle,
  colors: PaletteColors,
  shadows: PaletteShadows,
  radii: { readonly none: number; readonly sheet: number; readonly lg: number },
): ViewStyle {
  if (surface === 'inset') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      backgroundColor: colors.bgSubtle,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.borderHairline,
    };
  }
  if (surface === 'hybrid') {
    return {
      ...shadowTokenToStyle(shadows.shadowOverlay),
      backgroundColor: colors.bgCanvas,
      borderRadius: radii.sheet,
      borderWidth: 1,
      borderColor: colors.borderHairline,
    };
  }
  return {
    backgroundColor: colors.bgCanvas,
    borderRadius: radii.none,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  };
}

interface TagPickerViewProps extends TagPickerProps {
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly suggestionsState: TagSuggestionsState;
}

function TagPickerView({
  visible,
  selectedTags,
  onChange,
  onClose,
  onToggleTag,
  anchorRect,
  title = 'Tags',
  searchPlaceholder = 'Search or create #tag…',
  isOffline = false,
  maxTags,
  testID = 'tag-picker',
  query,
  onQueryChange,
  suggestionsState,
}: TagPickerViewProps) {
  const { theme, surface } = useTheme();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { colors, chromeMetrics, radii, shadows, spacing, typography } = theme;
  const isPhone = layout.isPhone;
  const isTabletInsetCard = !isPhone && surface === 'inset';

  const [limitMessage, setLimitMessage] = useState<string | null>(null);
  const [submitInvalid, setSubmitInvalid] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, (event) => {
      const nextHeight = event?.endCoordinates?.height ?? 0;
      setKeyboardHeight(nextHeight > 0 ? nextHeight : 0);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardHeight(0);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const normalizedSelected = useMemo(
    () => normalizeTagList(selectedTags),
    [selectedTags],
  );
  const selectedSet = useMemo(
    () => new Set(normalizedSelected),
    [normalizedSelected],
  );

  const { options, normalizedQuery, invalidQuery } = useMemo(
    () =>
      buildTagPickerOptions({
        query,
        selectedTags: normalizedSelected,
        suggestions: suggestionsState.items,
      }),
    [normalizedSelected, query, suggestionsState.items],
  );

  const handleClose = useCallback(() => {
    setLimitMessage(null);
    setSubmitInvalid(false);
    onQueryChange('');
    onClose();
  }, [onClose, onQueryChange]);

  const applyToggle = useCallback(
    (rawTag: string, clearQueryOnAdd: boolean) => {
      const canonical = normalizeTag(rawTag);
      if (!canonical) {
        return;
      }
      if (selectedSet.has(canonical)) {
        setLimitMessage(null);
        const next = normalizedSelected.filter((t) => t !== canonical);
        onChange(next);
        onToggleTag?.(canonical, false);
        return;
      }
      if (maxTags !== undefined && normalizedSelected.length >= maxTags) {
        setLimitMessage(`Maximum ${maxTags} tags per item.`);
        return;
      }
      setLimitMessage(null);
      const next = [...normalizedSelected, canonical].sort();
      onChange(next);
      onToggleTag?.(canonical, true);
      if (clearQueryOnAdd) {
        onQueryChange('');
      }
    },
    [maxTags, normalizedSelected, onChange, onQueryChange, onToggleTag, selectedSet],
  );

  const handleSubmitEditing = useCallback(() => {
    if (!normalizedQuery) {
      if (cleanTagSearchPrefix(query).length > 0) {
        setSubmitInvalid(true);
      }
      return;
    }
    setSubmitInvalid(false);
    if (!selectedSet.has(normalizedQuery)) {
      applyToggle(normalizedQuery, true);
    } else {
      onQueryChange('');
    }
  }, [applyToggle, normalizedQuery, onQueryChange, query, selectedSet]);

  const popoverPosition = useMemo(
    () =>
      isPhone
        ? null
        : computePopoverPosition(
            anchorRect,
            { width: layout.windowWidth, height: layout.windowHeight },
            insets,
            POPOVER_DEFAULT_WIDTH,
            POPOVER_MAX_HEIGHT,
            keyboardHeight,
          ),
    [anchorRect, insets, isPhone, keyboardHeight, layout.windowHeight, layout.windowWidth],
  );

  const renderOption = useCallback(
    ({ item, index }: { readonly item: TagPickerOption; readonly index: number }) => {
      const isLast = index === options.length - 1;

      if (item.isCreate) {
        return (
          <Pressable
            testID={`${testID}-create-${item.tag}`}
            accessibilityRole="button"
            accessibilityLabel={`Create #${item.tag}`}
            onPress={() => applyToggle(item.tag, true)}
            style={({ pressed }) => [
              styles.optionRow,
              isTabletInsetCard
                ? {
                    marginHorizontal: spacing.sm,
                    marginBottom: isLast ? 0 : spacing.xs,
                    borderRadius: radii.sm,
                    borderWidth: 1,
                    borderColor: colors.selectionBorder,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    paddingHorizontal: spacing.md,
                  }
                : {
                    marginHorizontal: 0,
                    borderRadius: 0,
                    borderBottomWidth: isLast ? 0 : chromeMetrics.hairlineWidth,
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                    paddingHorizontal: isPhone ? spacing.md : spacing.lg,
                  },
            ]}
          >
            <Plus size={16} color={colors.accentText} strokeWidth={2.2} />
            <Text
              numberOfLines={1}
              style={[
                typography.bodySemibold,
                styles.optionLabel,
                { color: colors.accentText },
              ]}
            >
              {`Create #${item.tag}`}
            </Text>
          </Pressable>
        );
      }

      return (
        <Pressable
          testID={`${testID}-option-${item.tag}`}
          accessibilityRole="checkbox"
          accessibilityLabel={`#${item.tag}`}
          accessibilityState={{ checked: item.selected }}
          onPress={() => applyToggle(item.tag, false)}
          style={({ pressed }) => [
            styles.optionRow,
            isTabletInsetCard
              ? {
                  marginHorizontal: spacing.sm,
                  marginBottom: isLast ? 0 : spacing.xs,
                  borderRadius: radii.sm,
                  borderWidth: 1,
                  borderColor: item.selected ? colors.selectionBorder : colors.borderHairline,
                  backgroundColor: item.selected
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : colors.bgElevated,
                  paddingHorizontal: spacing.md,
                }
              : {
                  marginHorizontal: 0,
                  borderRadius: 0,
                  borderBottomWidth: isLast ? 0 : chromeMetrics.hairlineWidth,
                  borderBottomColor: colors.borderHairline,
                  backgroundColor: item.selected
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : colors.bgCanvas,
                  paddingHorizontal: isPhone ? spacing.md : spacing.lg,
                },
          ]}
        >
          <Hash
            size={15}
            color={item.selected ? colors.accentText : colors.textMuted}
            strokeWidth={2}
          />
          <Text
            numberOfLines={1}
            style={[
              item.selected ? typography.bodySemibold : typography.body,
              styles.optionLabel,
              { color: item.selected ? colors.accentText : colors.textPrimary },
            ]}
          >
            {item.tag}
          </Text>
          {item.count !== undefined ? (
            <Text
              testID={`${testID}-count-${item.tag}`}
              style={[
                typography.monoSmall,
                styles.countText,
                { color: item.selected ? colors.accentText : colors.textMuted },
              ]}
            >
              {item.count}
            </Text>
          ) : null}
          {item.selected ? (
            <View testID={`${testID}-check-${item.tag}`} style={styles.checkWrap}>
              <Check size={16} color={colors.accentText} strokeWidth={2.3} />
            </View>
          ) : null}
        </Pressable>
      );
    },
    [
      applyToggle,
      chromeMetrics.hairlineWidth,
      colors,
      isPhone,
      isTabletInsetCard,
      options.length,
      radii.sm,
      spacing.lg,
      spacing.md,
      spacing.sm,
      spacing.xs,
      testID,
      typography,
    ],
  );

  if (!visible) {
    return null;
  }

  const headerPaddingH = isPhone ? spacing.md : spacing.lg;

  const pickerBody = (
    <>
      {isPhone ? (
        <View style={styles.grabHandleRow}>
          <View
            testID={`${testID}-grab-handle`}
            style={[styles.grabHandle, { backgroundColor: colors.borderStrong }]}
          />
        </View>
      ) : null}

      <View
        style={[
          styles.header,
          {
            paddingHorizontal: headerPaddingH,
            borderBottomColor: colors.borderHairline,
            borderBottomWidth: chromeMetrics.hairlineWidth,
            backgroundColor: isTabletInsetCard ? colors.bgElevated : colors.bgCanvas,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[typography.heading, { color: colors.textPrimary }]}
        >
          {title}
        </Text>
        <Pressable
          testID={`${testID}-close`}
          accessibilityRole="button"
          accessibilityLabel="Close tag picker"
          onPress={handleClose}
          style={({ pressed }) => [
            styles.closeButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <X size={18} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>
      </View>

      <View
        style={[
          styles.searchContainer,
          {
            paddingHorizontal: headerPaddingH,
            borderBottomColor: colors.borderHairline,
            borderBottomWidth: chromeMetrics.hairlineWidth,
            backgroundColor: isTabletInsetCard ? colors.bgSubtle : colors.bgCanvas,
          },
        ]}
      >
        <View
          style={[
            styles.searchBox,
            {
              backgroundColor: isTabletInsetCard ? colors.bgElevated : colors.bgSubtle,
              borderColor: invalidQuery || submitInvalid ? colors.statusErr : colors.borderStrong,
              borderRadius: !isPhone && surface === 'flat' ? radii.none : radii.sm,
            },
          ]}
        >
          <Search size={15} color={colors.textMuted} strokeWidth={2} />
          <TextInput
            testID={`${testID}-search`}
            value={query}
            onChangeText={(text) => {
              setLimitMessage(null);
              setSubmitInvalid(false);
              onQueryChange(text);
            }}
            onSubmitEditing={handleSubmitEditing}
            placeholder={searchPlaceholder}
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            submitBehavior="submit"
            accessibilityLabel="Search or create tag"
            style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
          />
          {query.length > 0 ? (
            <Pressable
              testID={`${testID}-search-clear`}
              accessibilityRole="button"
              accessibilityLabel="Clear tag search"
              onPress={() => {
                setLimitMessage(null);
                setSubmitInvalid(false);
                onQueryChange('');
              }}
              style={styles.clearButton}
            >
              <X size={15} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>

        {invalidQuery || submitInvalid ? (
          <Text
            testID={`${testID}-invalid-hint`}
            accessibilityRole="alert"
            style={[typography.caption, styles.feedbackText, { color: colors.statusErr }]}
          >
            {INVALID_TAG_MESSAGE}
          </Text>
        ) : null}

        {limitMessage ? (
          <Text
            testID={`${testID}-limit-hint`}
            accessibilityRole="alert"
            style={[typography.caption, styles.feedbackText, { color: colors.statusWarn }]}
          >
            {limitMessage}
          </Text>
        ) : null}
      </View>

      {isOffline ? (
        <View
          testID={`${testID}-offline-note`}
          style={[
            styles.bannerRow,
            {
              paddingHorizontal: headerPaddingH,
              backgroundColor: colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
              borderBottomWidth: chromeMetrics.hairlineWidth,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textMuted} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.textMuted }]}>
            Offline — type to create a #tag
          </Text>
        </View>
      ) : null}

      {!isOffline && suggestionsState.isError ? (
        <View
          testID={`${testID}-error`}
          accessibilityRole="alert"
          style={[
            styles.bannerRow,
            {
              paddingHorizontal: headerPaddingH,
              backgroundColor: colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
              borderBottomWidth: chromeMetrics.hairlineWidth,
            },
          ]}
        >
          <CircleAlert size={14} color={colors.statusErr} strokeWidth={2} />
          <Text
            style={[typography.caption, styles.bannerText, { color: colors.textSecondary }]}
          >
            Could not load tag suggestions.
          </Text>
          <Pressable
            testID={`${testID}-retry`}
            accessibilityRole="button"
            accessibilityLabel="Retry loading tags"
            onPress={suggestionsState.onRetry}
            style={styles.retryButton}
          >
            <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              Try again
            </Text>
          </Pressable>
        </View>
      ) : null}

      {suggestionsState.isLoading && options.length === 0 ? (
        <View testID={`${testID}-loading`} style={styles.stateBox}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={[typography.body, { color: colors.textMuted }]}>
            Loading tags…
          </Text>
        </View>
      ) : options.length === 0 ? (
        <View testID={`${testID}-empty`} style={styles.stateBox}>
          <Text style={[typography.body, { color: colors.textMuted }]}>
            {cleanTagSearchPrefix(query).length > 0
              ? 'No matching tags.'
              : 'Type a tag name to create your first #tag.'}
          </Text>
        </View>
      ) : (
        <FlatList
          testID={`${testID}-list`}
          data={options}
          keyExtractor={(item) => item.key}
          renderItem={renderOption}
          keyboardShouldPersistTaps="handled"
          removeClippedSubviews={false}
          contentContainerStyle={
            isTabletInsetCard ? { paddingVertical: spacing.sm } : undefined
          }
          style={styles.list}
        />
      )}
    </>
  );

  if (isPhone) {
    const availablePhoneHeight = Math.max(
      200,
      layout.windowHeight - insets.top - keyboardHeight - spacing.lg,
    );
    const phoneMaxHeight = Math.min(
      availablePhoneHeight,
      Math.max(260, Math.round(layout.windowHeight * 0.78)),
    );
    return (
      <Modal
        visible={visible}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={handleClose}
      >
        <KeyboardAvoidingView
          testID={testID}
          accessibilityViewIsModal
          behavior="padding"
          style={styles.phoneBackdropWrap}
        >
          <Pressable
            testID={`${testID}-backdrop`}
            accessibilityRole="button"
            accessibilityLabel="Close tag picker"
            onPress={handleClose}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            testID={`${testID}-bottom-sheet`}
            style={[
              styles.phoneSheet,
              {
                backgroundColor: colors.bgCanvas,
                borderTopColor: colors.borderHairline,
                borderTopLeftRadius: radii.xl,
                borderTopRightRadius: radii.xl,
                borderBottomLeftRadius: 0,
                borderBottomRightRadius: 0,
                maxHeight: phoneMaxHeight,
                paddingLeft: insets.left,
                paddingRight: insets.right,
                paddingBottom: Math.max(insets.bottom, spacing.md),
              },
            ]}
          >
            {pickerBody}
          </View>
        </KeyboardAvoidingView>
      </Modal>
    );
  }

  const tabletSurfaceStyle = resolveTabletPopoverSurfaceStyle(
    surface,
    colors,
    shadows,
    radii,
  );
  const pos = popoverPosition!;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={handleClose}
    >
      <View
        testID={testID}
        accessibilityViewIsModal
        style={styles.tabletBackdropWrap}
      >
        <Pressable
          testID={`${testID}-backdrop`}
          accessibilityRole="button"
          accessibilityLabel="Close tag picker"
          onPress={handleClose}
          style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
        />
        <View
          testID={`${testID}-popover`}
          style={[
            styles.tabletPopover,
            tabletSurfaceStyle,
            {
              top: pos.top,
              left: pos.left,
              width: pos.width,
              maxHeight: pos.maxHeight,
            },
          ]}
        >
          {pickerBody}
        </View>
      </View>
    </Modal>
  );
}

function TagPickerWithQueryClient(props: TagPickerProps) {
  const [query, setQuery] = useState('');

  const useNetwork = !props.isOffline && props.suggestions === undefined;

  const queryResult = useSharedTagsQuery({
    apiClient: props.apiClient,
    prefix: query,
    limit: props.limit ?? DEFAULT_SHARED_TAGS_LIMIT,
    enabled: useNetwork,
  });

  const handleRetry = useCallback(() => {
    void queryResult.refetch();
  }, [queryResult]);

  const suggestionsState = useMemo<TagSuggestionsState>(
    () => ({
      items: props.suggestions ?? queryResult.data ?? [],
      isLoading: useNetwork && queryResult.isLoading,
      isError: useNetwork && queryResult.isError,
      onRetry: handleRetry,
    }),
    [
      handleRetry,
      props.suggestions,
      queryResult.data,
      queryResult.isError,
      queryResult.isLoading,
      useNetwork,
    ],
  );

  return (
    <TagPickerView
      {...props}
      query={query}
      onQueryChange={setQuery}
      suggestionsState={suggestionsState}
    />
  );
}

function TagPickerStandalone(props: TagPickerProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const resolvedApiClient =
    props.apiClient !== undefined ? props.apiClient : (coreRuntime?.apiClient ?? null);

  const [query, setQuery] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [fetchState, setFetchState] = useState<{
    readonly status: 'ready' | 'error';
    readonly items: readonly SharedTag[];
    readonly forKey: string;
  }>({ status: 'ready', items: [], forKey: '' });

  const normalizedPrefix = cleanTagSearchPrefix(query);
  const resolvedLimit = props.limit ?? DEFAULT_SHARED_TAGS_LIMIT;
  const requestKey = `${normalizedPrefix}|${resolvedLimit}|${reloadToken}`;

  const useNetwork =
    !props.isOffline &&
    props.suggestions === undefined &&
    resolvedApiClient !== null;

  useEffect(() => {
    if (!useNetwork || !resolvedApiClient) {
      return;
    }
    const controller = new AbortController();
    void fetchSharedTags(resolvedApiClient, {
      prefix: normalizedPrefix,
      limit: resolvedLimit,
      signal: controller.signal,
    })
      .then((items) => {
        if (!controller.signal.aborted) {
          setFetchState({ status: 'ready', items, forKey: requestKey });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFetchState({ status: 'error', items: [], forKey: requestKey });
        }
      });
    return () => {
      controller.abort();
    };
  }, [normalizedPrefix, requestKey, resolvedApiClient, resolvedLimit, useNetwork]);

  const handleRetry = useCallback(() => {
    setReloadToken((n) => n + 1);
  }, []);

  const isCurrentRequest = fetchState.forKey === requestKey;

  const suggestionsState = useMemo<TagSuggestionsState>(
    () => ({
      items: props.suggestions ?? (useNetwork ? fetchState.items : []),
      isLoading: useNetwork && !isCurrentRequest,
      isError: useNetwork && isCurrentRequest && fetchState.status === 'error',
      onRetry: handleRetry,
    }),
    [
      fetchState.items,
      fetchState.status,
      handleRetry,
      isCurrentRequest,
      props.suggestions,
      useNetwork,
    ],
  );

  return (
    <TagPickerView
      {...props}
      query={query}
      onQueryChange={setQuery}
      suggestionsState={suggestionsState}
    />
  );
}

/**
 * Shared mobile `#tag` picker:
 * - Bottom sheet on phones (`shortSide < 600pt`, including sideways phones) in the single Phone look
 * - Anchored popover on tablets honoring all 3 `Surface style`s (`inset`, `hybrid`, `flat`) in Light and Dark modes
 * - Backed by `GET /api/v1/tags`, live search, ticked selected tags, canonical normalization from
 *   `@outpost/tasks-quick-add`, and `"Create #x"` creation.
 */
export function TagPicker(props: TagPickerProps) {
  const queryClient = useContext(QueryClientContext);
  if (!props.visible) {
    return null;
  }
  if (queryClient) {
    return <TagPickerWithQueryClient {...props} />;
  }
  return <TagPickerStandalone {...props} />;
}

const styles = StyleSheet.create({
  phoneBackdropWrap: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  phoneSheet: {
    width: '100%',
    borderTopWidth: 1,
    overflow: 'hidden',
  },
  tabletBackdropWrap: {
    flex: 1,
  },
  tabletPopover: {
    position: 'absolute',
    overflow: 'hidden',
  },
  grabHandleRow: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  grabHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  header: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchContainer: {
    paddingVertical: 10,
    gap: 6,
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
    minWidth: 28,
    minHeight: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  feedbackText: {
    paddingHorizontal: 2,
  },
  bannerRow: {
    minHeight: 36,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  bannerText: {
    flex: 1,
  },
  retryButton: {
    minHeight: 32,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
  list: {
    flexGrow: 0,
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  optionLabel: {
    flex: 1,
    minWidth: 0,
  },
  countText: {
    fontVariant: ['tabular-nums'],
  },
  checkWrap: {
    width: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stateBox: {
    paddingVertical: 28,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
});
