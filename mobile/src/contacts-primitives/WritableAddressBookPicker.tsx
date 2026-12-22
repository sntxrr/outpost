import type { OutpostApiClient } from '@outpost/api-client';
import { Check, ChevronDown, CircleAlert, Plus } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { safeSwatchColor } from '../calendar-primitives/WritableCalendarPicker';
import {
  fetchAddressBooks,
  isSyncedAddressBook,
  type AddressBook,
} from '../screens/contacts/contacts-queries';
import { SwipeDismissSheet, SwipeDismissSheetFlatList } from '../surfaces/SwipeDismissSheet';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';

export interface WritableAddressBookCreateNewOption {
  /** Label shown for the create-new Address Book row (default `'Create new Address Book'`). */
  readonly label?: string;
  /** Optional subtitle below the create-new row. */
  readonly description?: string | null;
}

export interface WritableAddressBookPickerSheetProps {
  readonly visible: boolean;
  readonly books: readonly AddressBook[];
  /** Selected Address Book ID, or `null` / `''` when create-new is selected. */
  readonly selectedId?: string | null;
  /** Whether the optional create-new option is currently selected. */
  readonly createNewSelected?: boolean;
  /** Appends an explicit "Create new Address Book" row (used by `.vcf` Contacts import). */
  readonly createNewOption?: boolean | WritableAddressBookCreateNewOption;
  /** Show a `"Synced"` badge on synced writable Address Books (defaults to `true`). */
  readonly showSyncedBadge?: boolean;
  readonly title?: string;
  readonly onSelect: (book: AddressBook) => void;
  readonly onSelectCreateNew?: () => void;
  readonly onDismiss: () => void;
  readonly backdropAccessibilityLabel?: string;
  readonly testID?: string;
}

export interface WritableAddressBookPickerProps {
  /** Selected Address Book ID (controlled). Defaults to first writable Address Book. */
  readonly value?: string | null;
  /** Called when the user picks an Address Book or when the initial default resolves. */
  readonly onChange: (bookId: string, book: AddressBook) => void;
  /** Optional "Create new Address Book" row appended to the picker (used by `.vcf` import). */
  readonly createNewOption?: boolean | WritableAddressBookCreateNewOption;
  /** Whether the create-new destination is currently active. */
  readonly createNewSelected?: boolean;
  /** Called when the user selects the create-new Address Book option. */
  readonly onSelectCreateNew?: () => void;
  /**
   * Whether to notify `onChange` once when an initial default writable Address Book resolves
   * for an empty/invalid `value`. Defaults to `true` unless `createNewSelected` is active.
   */
  readonly autoSelectDefault?: boolean;
  /** Show a `"Synced"` badge next to synced writable Address Books. Defaults to `true`. */
  readonly showSyncedBadge?: boolean;
  /** Heading displayed inside the picker sheet. Defaults to `"Choose Address Book"`. */
  readonly sheetTitle?: string;
  /** Custom empty-state message when no writable Address Books exist. */
  readonly emptyMessage?: string;
  /** Optional API client used to query `GET /api/v1/address-books` when `books` is omitted. */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional preloaded Address Books list (skips fetching when provided). */
  readonly books?: readonly AddressBook[];
  /** Optional preferred default Address Book ID when `value` is omitted/invalid. */
  readonly defaultBookId?: string | null;
  /** Field label displayed above the trigger. Defaults to `"Address Book"`. */
  readonly label?: string | null;
  readonly disabled?: boolean;
  readonly testID?: string;
}

/** Filters Address Books to writable ones, preserving server display order. */
export function filterWritableAddressBooks(books: readonly AddressBook[]): AddressBook[] {
  return books.filter((book) => Boolean(book.writable));
}

function normalizeCreateNewOption(
  option: boolean | WritableAddressBookCreateNewOption | undefined,
): { readonly label: string; readonly description: string | null } | null {
  if (!option) {
    return null;
  }
  if (option === true) {
    return { label: 'Create new Address Book', description: null };
  }
  return {
    label: option.label?.trim() || 'Create new Address Book',
    description: option.description ?? null,
  };
}

type AddressBookSheetRow =
  | {
      readonly kind: 'book';
      readonly key: string;
      readonly book: AddressBook;
    }
  | {
      readonly kind: 'create-new';
      readonly key: '__create_new__';
      readonly label: string;
      readonly description: string | null;
    };

/**
 * Shared swipe-dismissible writable Address Book picker sheet (zero raw `<Modal>`, ADR-0038).
 * Mirrors `WritableCalendarPickerSheet` on `SwipeDismissSheet` + `SwipeDismissSheetFlatList`.
 */
export function WritableAddressBookPickerSheet({
  visible,
  books,
  selectedId,
  createNewSelected = false,
  createNewOption,
  showSyncedBadge = true,
  title = 'Choose Address Book',
  onSelect,
  onSelectCreateNew,
  onDismiss,
  backdropAccessibilityLabel = 'Close Address Book picker',
  testID = 'writable-address-book-picker',
}: WritableAddressBookPickerSheetProps) {
  const { theme } = useTheme();
  const { colors, chromeMetrics, typography } = theme;

  const eligible = useMemo(() => filterWritableAddressBooks(books), [books]);
  const resolvedCreateNew = useMemo(
    () => normalizeCreateNewOption(createNewOption),
    [createNewOption],
  );

  const rows = useMemo<readonly AddressBookSheetRow[]>(() => {
    const bookRows: AddressBookSheetRow[] = eligible.map((book) => ({
      kind: 'book',
      key: book.id,
      book,
    }));
    if (!resolvedCreateNew) {
      return bookRows;
    }
    return [
      ...bookRows,
      {
        kind: 'create-new',
        key: '__create_new__',
        label: resolvedCreateNew.label,
        description: resolvedCreateNew.description,
      },
    ];
  }, [eligible, resolvedCreateNew]);

  const matchedBook = useMemo(
    () =>
      !createNewSelected && selectedId
        ? eligible.find((book) => book.id === selectedId) ?? null
        : null,
    [createNewSelected, eligible, selectedId],
  );

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      maxHeightRatio={0.7}
      backdropAccessibilityLabel={backdropAccessibilityLabel}
      testID={`${testID}-modal`}
      sheetTestID={`${testID}-sheet`}
    >
      <View
        style={[
          styles.sheetHeader,
          { borderBottomColor: colors.borderHairline },
        ]}
      >
        <Text
          accessibilityRole="header"
          style={[typography.heading, { color: colors.textPrimary }]}
        >
          {title}
        </Text>
      </View>

      <SwipeDismissSheetFlatList
        data={rows}
        keyExtractor={(item) => item.key}
        bounces={false}
        removeClippedSubviews={false}
        style={styles.list}
        renderItem={({ item, index }) => {
          const isLast = index === rows.length - 1;

          if (item.kind === 'create-new') {
            const isSelected = Boolean(createNewSelected);
            return (
              <Pressable
                testID={`${testID}-option-create-new`}
                accessibilityRole="radio"
                accessibilityLabel={item.label}
                accessibilityState={{ selected: isSelected }}
                onPress={() => {
                  onSelectCreateNew?.();
                  onDismiss();
                }}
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
                <Plus
                  size={15}
                  color={isSelected ? colors.accentText : colors.textSecondary}
                  strokeWidth={2}
                />
                <View style={styles.optionTextColumn}>
                  <Text
                    numberOfLines={1}
                    style={[
                      isSelected ? typography.bodySemibold : typography.body,
                      { color: isSelected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {item.label}
                  </Text>
                  {item.description ? (
                    <Text
                      numberOfLines={2}
                      style={[typography.caption, { color: colors.textMuted }]}
                    >
                      {item.description}
                    </Text>
                  ) : null}
                </View>
                {isSelected ? (
                  <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                ) : null}
              </Pressable>
            );
          }

          const book = item.book;
          const isSelected = book.id === matchedBook?.id;
          return (
            <Pressable
              testID={`${testID}-option-${book.id}`}
              accessibilityRole="radio"
              accessibilityLabel={book.name}
              accessibilityState={{ selected: isSelected }}
              onPress={() => {
                onSelect(book);
                onDismiss();
              }}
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
              <View
                testID={`${testID}-option-swatch-${book.id}`}
                style={[
                  styles.swatch,
                  { backgroundColor: safeSwatchColor(book.color) },
                ]}
              />
              <Text
                numberOfLines={1}
                style={[
                  isSelected ? typography.bodySemibold : typography.body,
                  styles.optionLabel,
                  { color: isSelected ? colors.accentText : colors.textPrimary },
                ]}
              >
                {book.name}
              </Text>
              {showSyncedBadge && isSyncedAddressBook(book) ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  Synced
                </Text>
              ) : null}
              {isSelected ? (
                <Check size={16} color={colors.accentText} strokeWidth={2.2} />
              ) : null}
            </Pressable>
          );
        }}
      />
    </SwipeDismissSheet>
  );
}

/**
 * Unified native writable Address Book picker shared across `ContactEditorSheet`
 * and `.vcf` Contacts import (`AsyncImportSheet`) per ADR-0038.
 */
export function WritableAddressBookPicker({
  value,
  onChange,
  createNewOption,
  createNewSelected = false,
  onSelectCreateNew,
  autoSelectDefault,
  showSyncedBadge = true,
  sheetTitle = 'Choose Address Book',
  emptyMessage = 'No writable Address Book is available.',
  apiClient,
  books: providedBooks,
  defaultBookId,
  label = 'Address Book',
  disabled = false,
  testID = 'writable-address-book-picker',
}: WritableAddressBookPickerProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;

  const resolvedCreateNewOption = useMemo(
    () => normalizeCreateNewOption(createNewOption),
    [createNewOption],
  );
  const resolvedAutoSelectDefault = autoSelectDefault ?? !createNewSelected;

  const [fetchState, setFetchState] = useState<{
    readonly status: 'loading' | 'ready' | 'error';
    readonly items: AddressBook[];
    readonly forToken: number;
  }>({
    status: 'loading',
    items: [],
    forToken: 0,
  });
  const [reloadToken, setReloadToken] = useState(0);
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(value ?? null);
  const [modalOpen, setModalOpen] = useState(false);

  const onChangeRef = useRef(onChange);
  const lastNotifiedDefaultRef = useRef<string | null>(null);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    if (providedBooks || !apiClient) {
      return;
    }
    let cancelled = false;
    const token = reloadToken;
    void fetchAddressBooks(apiClient)
      .then((items) => {
        if (!cancelled) {
          setFetchState({ status: 'ready', items, forToken: token });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetchState({ status: 'error', items: [], forToken: token });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, providedBooks, reloadToken]);

  const loadState: 'loading' | 'ready' | 'error' =
    providedBooks || !apiClient
      ? 'ready'
      : fetchState.forToken === reloadToken
        ? fetchState.status
        : 'loading';

  const rawBooks = providedBooks ?? fetchState.items;
  const eligibleBooks = useMemo(() => filterWritableAddressBooks(rawBooks), [rawBooks]);

  const activeSelectedId = value !== undefined ? value : internalSelectedId;

  const effectiveSelectedId = useMemo(() => {
    if (createNewSelected) {
      return null;
    }
    const candidates = [activeSelectedId, defaultBookId];
    for (const candidate of candidates) {
      if (candidate && eligibleBooks.some((book) => book.id === candidate)) {
        return candidate;
      }
    }
    return eligibleBooks[0]?.id ?? null;
  }, [createNewSelected, activeSelectedId, defaultBookId, eligibleBooks]);

  const selectedBook = useMemo(
    () => eligibleBooks.find((book) => book.id === effectiveSelectedId) ?? null,
    [eligibleBooks, effectiveSelectedId],
  );

  useEffect(() => {
    if (
      !resolvedAutoSelectDefault ||
      createNewSelected ||
      loadState !== 'ready' ||
      !selectedBook
    ) {
      return;
    }
    const currentValueValid = Boolean(
      value && eligibleBooks.some((book) => book.id === value),
    );
    if (!currentValueValid && lastNotifiedDefaultRef.current !== selectedBook.id) {
      lastNotifiedDefaultRef.current = selectedBook.id;
      onChangeRef.current(selectedBook.id, selectedBook);
    }
  }, [
    resolvedAutoSelectDefault,
    createNewSelected,
    loadState,
    selectedBook,
    value,
    eligibleBooks,
  ]);

  const handleSelect = useCallback(
    (book: AddressBook) => {
      setInternalSelectedId(book.id);
      lastNotifiedDefaultRef.current = book.id;
      onChange(book.id, book);
    },
    [onChange],
  );

  const handleSelectCreateNew = useCallback(() => {
    setInternalSelectedId('');
    onSelectCreateNew?.();
  }, [onSelectCreateNew]);

  const handleRetry = useCallback(() => {
    setReloadToken((n) => n + 1);
  }, []);

  const triggerText = createNewSelected && resolvedCreateNewOption
    ? resolvedCreateNewOption.label
    : selectedBook
      ? selectedBook.name
      : resolvedCreateNewOption
        ? resolvedCreateNewOption.label
        : 'Select Address Book';

  return (
    <View testID={testID} style={styles.container}>
      {label ? (
        <Text style={[typography.caption, styles.fieldLabel, { color: colors.textSecondary }]}>
          {label}
        </Text>
      ) : null}

      {loadState === 'loading' ? (
        <View
          testID={`${testID}-loading`}
          style={[
            styles.statusRow,
            {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
            },
          ]}
        >
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={[typography.body, { color: colors.textMuted }]}>
            Loading Address Books…
          </Text>
        </View>
      ) : loadState === 'error' ? (
        <View
          testID={`${testID}-error`}
          accessibilityRole="alert"
          style={[
            styles.statusRow,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.statusErr,
              borderRadius: radii.sm,
            },
          ]}
        >
          <CircleAlert size={16} color={colors.statusErr} />
          <Text style={[typography.body, styles.statusText, { color: colors.textPrimary }]}>
            Could not load Address Books.
          </Text>
          <Pressable
            testID={`${testID}-retry`}
            accessibilityRole="button"
            accessibilityLabel="Retry loading Address Books"
            onPress={handleRetry}
            style={styles.retryButton}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentText }]}>
              Try again
            </Text>
          </Pressable>
        </View>
      ) : eligibleBooks.length === 0 && !resolvedCreateNewOption ? (
        <View
          testID={`${testID}-empty`}
          accessibilityRole="alert"
          style={[
            styles.statusRow,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <CircleAlert size={16} color={colors.textMuted} />
          <Text style={[typography.body, styles.statusText, { color: colors.textSecondary }]}>
            {emptyMessage}
          </Text>
        </View>
      ) : (
        <Pressable
          testID={`${testID}-trigger`}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={label ? `${label}: ${triggerText}` : triggerText}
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
          <View style={styles.triggerLeft}>
            {selectedBook ? (
              <View
                testID={`${testID}-swatch`}
                style={[
                  styles.swatch,
                  { backgroundColor: safeSwatchColor(selectedBook.color) },
                ]}
              />
            ) : createNewSelected && resolvedCreateNewOption ? (
              <Plus size={14} color={colors.accentText} strokeWidth={2} />
            ) : null}
            <Text
              numberOfLines={1}
              style={[typography.bodyMedium, styles.triggerText, { color: colors.textPrimary }]}
            >
              {triggerText}
            </Text>
            {showSyncedBadge && selectedBook && isSyncedAddressBook(selectedBook) ? (
              <Text style={[typography.micro, { color: colors.textMuted }]}>Synced</Text>
            ) : null}
          </View>
          <ChevronDown size={16} color={colors.textSecondary} />
        </Pressable>
      )}

      <WritableAddressBookPickerSheet
        visible={modalOpen}
        books={rawBooks}
        selectedId={selectedBook?.id ?? null}
        createNewSelected={createNewSelected}
        createNewOption={createNewOption}
        showSyncedBadge={showSyncedBadge}
        title={sheetTitle}
        onSelect={handleSelect}
        onSelectCreateNew={handleSelectCreateNew}
        onDismiss={() => setModalOpen(false)}
        testID={testID}
      />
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
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  triggerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  triggerText: {
    flex: 1,
    minWidth: 0,
  },
  swatch: {
    width: 12,
    height: 12,
    borderRadius: 6,
    flexShrink: 0,
  },
  statusRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusText: {
    flex: 1,
  },
  retryButton: {
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  sheetHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  list: {
    flexGrow: 0,
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  optionTextColumn: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  optionLabel: {
    flex: 1,
    minWidth: 0,
  },
});
