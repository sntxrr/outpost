import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  LayoutGrid,
  List,
} from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import {
  enqueueDriveFolderCreate,
  type PendingChangesEngine,
  type PendingChangesSnapshot,
} from '@/queue';
import type { CacheStore, DurableStore } from '@/storage';
import {
  ActionSheet,
  SwipeDismissSheet,
  SwipeDismissSheetFlatList,
  SwipeDismissSheetScrollView,
  type ActionSheetAction,
} from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import {
  DRIVE_SORT_LABELS,
  NEEDS_CONNECTION,
  validateDriveName,
  type DriveBreadcrumb,
  type DriveItem,
  type DriveLayout,
  type DriveOrder,
  type DriveSort,
} from './drive-logic';
import {
  getRememberedDriveFolder,
  loadRememberedDriveFolder,
  setRememberedDriveFolder,
} from './drive-picker-memory';
import {
  getPendingOfflineFolderChildren,
  listCachedDriveFolders,
  projectPendingDriveChanges,
} from './drive-offline';
import {
  createDriveFolder,
  driveErrorMessage,
  invalidateDriveQueries,
  useDriveFolderChildrenQuery,
} from './drive-queries';

// --- Action list sheet -------------------------------------------------------

export interface DriveSheetAction {
  readonly key: string;
  readonly label: string;
  readonly icon: (color: string) => React.ReactNode;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  /** Small line under the label, e.g. `"Needs connection"`. */
  readonly hint?: string | null;
  readonly destructive?: boolean;
}

export interface DriveActionSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly actions: readonly DriveSheetAction[];
  readonly onDismiss: () => void;
  readonly testID: string;
}

/** A swipe-down sheet of actions (item `⋯` menu, `+ New`), backed by shared `ActionSheet`. */
export function DriveActionSheet({ visible, title, subtitle, actions, onDismiss, testID }: DriveActionSheetProps) {
  const mapped: ActionSheetAction[] = actions.map((action) => ({
    id: action.key,
    label: action.label,
    detail: action.hint ?? null,
    renderIcon: ({ color }) => action.icon(color),
    onPress: action.onPress,
    disabled: action.disabled,
    destructive: action.destructive,
    tone: action.destructive ? 'danger' : 'default',
    dismissOnPress: false,
    testID: `${testID}-${action.key}`,
  }));
  return (
    <ActionSheet
      visible={visible}
      title={title}
      subtitle={subtitle ?? null}
      actions={mapped}
      onDismiss={onDismiss}
      tabletMaxWidth={400}
      testID={testID}
    />
  );
}

// --- Name prompt (Rename, New folder) ---------------------------------------

export interface DriveNameSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly confirmLabel: string;
  readonly initialName: string;
  /** Selects the name without its extension, like Finder and web Drive. */
  readonly selectBaseName?: boolean;
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly onSubmit: (name: string) => void;
  readonly onDismiss: () => void;
  readonly testID: string;
}

export function DriveNameSheet(props: DriveNameSheetProps) {
  return (
    <SwipeDismissSheet visible={props.visible} onDismiss={props.onDismiss} testID={props.testID} tabletMaxWidth={420}>
      {/* Remount per open so the field starts from the current name. */}
      {props.visible ? <DriveNameSheetBody {...props} /> : null}
    </SwipeDismissSheet>
  );
}

function DriveNameSheetBody({
  title,
  confirmLabel,
  initialName,
  selectBaseName = false,
  busy = false,
  errorMessage,
  onSubmit,
  testID,
}: DriveNameSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const [name, setName] = useState(initialName);
  const [touched, setTouched] = useState(false);
  const validation = validateDriveName(name);
  const dot = initialName.lastIndexOf('.');
  const selectionEnd = selectBaseName && dot > 0 ? dot : initialName.length;
  const submit = () => {
    setTouched(true);
    if (!validation && !busy) {
      onSubmit(name.trim());
    }
  };
  const shownError = errorMessage ?? (touched ? validation : null);
  return (
    <View style={{ padding: spacing.lg, gap: spacing.md }}>
      <Text style={[typography.heading, { color: colors.textPrimary }]}>{title}</Text>
      <TextInput
        testID={`${testID}-input`}
        value={name}
        onChangeText={(text) => {
          setName(text);
          setTouched(true);
        }}
        autoFocus
        selection={touched ? undefined : { start: 0, end: selectionEnd }}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="done"
        onSubmitEditing={submit}
        accessibilityLabel="Name"
        style={[
          typography.body,
          styles.input,
          {
            color: colors.textPrimary,
            borderColor: shownError ? colors.statusErr : colors.borderStrong,
            borderRadius: radii.sm,
            backgroundColor: colors.bgSubtle,
          },
        ]}
      />
      {shownError ? (
        <Text testID={`${testID}-error`} style={[typography.caption, { color: colors.statusErr }]}>
          {shownError}
        </Text>
      ) : null}
      <Pressable
        testID={`${testID}-submit`}
        onPress={submit}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={confirmLabel}
        style={({ pressed }) => [
          styles.primaryButton,
          { borderRadius: radii.sm, backgroundColor: pressed ? colors.accentHover : colors.accent, opacity: busy ? 0.6 : 1 },
        ]}
      >
        {busy ? <ActivityIndicator color={colors.accentFg} /> : null}
        <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>{confirmLabel}</Text>
      </Pressable>
    </View>
  );
}

// --- Phone path sheet -------------------------------------------------------

export interface DrivePathSheetProps {
  readonly visible: boolean;
  readonly breadcrumbs: readonly DriveBreadcrumb[];
  readonly onSelect: (folderId: string | null) => void;
  readonly onDismiss: () => void;
}

/** Phone: tapping the folder name shows the whole path; tap any level to jump there. */
export function DrivePathSheet({ visible, breadcrumbs, onSelect, onDismiss }: DrivePathSheetProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const levels: { id: string | null; name: string }[] = [
    { id: null, name: 'All files' },
    ...breadcrumbs.map((crumb) => ({ id: crumb.id, name: crumb.name })),
  ];
  return (
    <SwipeDismissSheet visible={visible} onDismiss={onDismiss} testID="drive-path-sheet" tabletMaxWidth={420}>
      <SwipeDismissSheetScrollView contentContainerStyle={{ paddingBottom: spacing.md }}>
        <View style={[styles.sheetHeader, { paddingHorizontal: spacing.lg }]}>
          <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>Path</Text>
        </View>
        {levels.map((level, index) => {
          const current = index === levels.length - 1;
          const Icon = index === 0 ? HardDrive : current ? FolderOpen : Folder;
          return (
            <Pressable
              key={level.id ?? 'root'}
              testID={`drive-path-sheet-${level.id ?? 'root'}`}
              onPress={() => onSelect(level.id)}
              accessibilityRole="button"
              accessibilityLabel={level.name}
              accessibilityState={{ selected: current }}
              style={({ pressed }) => [
                styles.actionRow,
                { paddingLeft: spacing.lg + index * 14, paddingRight: spacing.lg },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Icon size={17} color={current ? colors.accentText : colors.textSecondary} />
              <Text
                numberOfLines={1}
                style={[current ? typography.bodySemibold : typography.body, styles.flex, { color: current ? colors.accentText : colors.textPrimary }]}
              >
                {level.name}
              </Text>
            </Pressable>
          );
        })}
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

// --- Folder ⋯ menu (sort, layout, hidden files) -----------------------------

export interface DriveFolderMenuSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly layout: DriveLayout;
  /** Whether the layout choice is saved for this folder (folders and All files only). */
  readonly layoutSavesPerFolder: boolean;
  readonly showHidden: boolean;
  readonly canToggleHidden: boolean;
  readonly onSelectSort: (sort: DriveSort) => void;
  readonly onSelectOrder: (order: DriveOrder) => void;
  readonly onSelectLayout: (layout: DriveLayout) => void;
  readonly onToggleHidden: (next: boolean) => void;
  readonly onDismiss: () => void;
}

export function DriveFolderMenuSheet({
  visible,
  title,
  sort,
  order,
  layout,
  layoutSavesPerFolder,
  showHidden,
  canToggleHidden,
  onSelectSort,
  onSelectOrder,
  onSelectLayout,
  onToggleHidden,
  onDismiss,
}: DriveFolderMenuSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const sorts = Object.keys(DRIVE_SORT_LABELS) as DriveSort[];
  const segment = (selected: boolean) => [
    styles.segment,
    {
      borderRadius: radii.sm,
      borderColor: selected ? colors.selectionBorder : colors.borderHairline,
      backgroundColor: selected ? colors.selectionBg : 'transparent',
    },
  ];
  return (
    <SwipeDismissSheet visible={visible} onDismiss={onDismiss} testID="drive-folder-menu" tabletMaxWidth={400}>
      <SwipeDismissSheetScrollView contentContainerStyle={{ padding: spacing.lg, gap: spacing.md }}>
        <Text numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          {title}
        </Text>

        <Text style={[typography.micro, styles.heading, { color: colors.textMuted }]}>Sort by</Text>
        <View>
          {sorts.map((value) => {
            const selected = value === sort;
            return (
              <Pressable
                key={value}
                testID={`drive-folder-menu-sort-${value}`}
                onPress={() => onSelectSort(value)}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                accessibilityLabel={`Sort by ${DRIVE_SORT_LABELS[value]}`}
                style={({ pressed }) => [styles.menuRow, pressed && { backgroundColor: colors.bgHover }]}
              >
                <Text style={[typography.body, styles.flex, { color: colors.textPrimary }]}>{DRIVE_SORT_LABELS[value]}</Text>
                {selected ? <Check size={16} color={colors.accentText} strokeWidth={2.4} /> : null}
              </Pressable>
            );
          })}
        </View>
        <View style={styles.segmentRow}>
          {(['asc', 'desc'] as const).map((value) => (
            <Pressable
              key={value}
              testID={`drive-folder-menu-order-${value}`}
              onPress={() => onSelectOrder(value)}
              accessibilityRole="radio"
              accessibilityState={{ selected: order === value }}
              accessibilityLabel={value === 'asc' ? 'Ascending' : 'Descending'}
              style={segment(order === value)}
            >
              {value === 'asc' ? (
                <ArrowUp size={15} color={colors.textSecondary} />
              ) : (
                <ArrowDown size={15} color={colors.textSecondary} />
              )}
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                {value === 'asc' ? 'Ascending' : 'Descending'}
              </Text>
            </Pressable>
          ))}
        </View>

        <Text style={[typography.micro, styles.heading, { color: colors.textMuted }]}>View</Text>
        <View style={styles.segmentRow}>
          {(['list', 'grid'] as const).map((value) => (
            <Pressable
              key={value}
              testID={`drive-folder-menu-layout-${value}`}
              onPress={() => onSelectLayout(value)}
              accessibilityRole="radio"
              accessibilityState={{ selected: layout === value }}
              accessibilityLabel={value === 'list' ? 'List' : 'Grid'}
              style={segment(layout === value)}
            >
              {value === 'list' ? (
                <List size={15} color={colors.textSecondary} />
              ) : (
                <LayoutGrid size={15} color={colors.textSecondary} />
              )}
              <Text style={[typography.caption, { color: colors.textPrimary }]}>{value === 'list' ? 'List' : 'Grid'}</Text>
            </Pressable>
          ))}
        </View>
        {layoutSavesPerFolder ? (
          <Text style={[typography.caption, { color: colors.textMuted }]}>Remembered for this folder on all your devices.</Text>
        ) : null}

        {canToggleHidden ? (
          <View style={styles.menuRow}>
            <Text style={[typography.body, styles.flex, { color: colors.textPrimary }]}>Show hidden files</Text>
            <Switch
              testID="drive-folder-menu-hidden"
              value={showHidden}
              onValueChange={onToggleHidden}
              accessibilityLabel="Show hidden files"
            />
          </View>
        ) : null}
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

// --- Folder picker (Move, Copy) ---------------------------------------------

export interface DriveFolderPickerSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly confirmLabel: string;
  readonly apiClient: OutpostApiClient | null;
  readonly showHidden?: boolean;
  /** Folder to start in (`null` = All files). When omitted and `rememberLastDestination` is true, restores the last chosen folder on this device. */
  readonly initialFolderId?: string | null;
  /** Remember the last confirmed destination folder per device (`cache.db` + memory). */
  readonly rememberLastDestination?: boolean;
  /** Optional scope key for remembered destinations (e.g. `'mail-save-to-drive'`). Implies `rememberLastDestination`. */
  readonly memoryKey?: string;
  /** Optional `cache.db` override for persisted last-folder memory (defaults to `MobileRuntime.storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional `PendingChangesEngine` for offline folder creation & pending folder browsing. */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional `DurableStore` for offline folder creation inside the picker. */
  readonly durableStore?: DurableStore | null;
  /** Optional explicit offline state override (defaults to `CoreRuntime.reachability`). */
  readonly isOffline?: boolean;
  /** Items being moved: they can't be picked as their own destination. */
  readonly excludeIds?: readonly string[];
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly onConfirm: (folderId: string | null) => void;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * Browse folders and pick a destination. Exported for Drive Move/Copy, Mail Save to
 * Drive, and upload flows, with optional per-device last-destination memory.
 */
export function DriveFolderPickerSheet(props: DriveFolderPickerSheetProps) {
  return (
    <SwipeDismissSheet
      visible={props.visible}
      onDismiss={props.onDismiss}
      testID={props.testID ?? 'drive-folder-picker'}
      detents={['max']}
      tabletMaxWidth={480}
    >
      {props.visible ? <DriveFolderPickerBody {...props} /> : null}
    </SwipeDismissSheet>
  );
}

function DriveFolderPickerBody({
  title,
  confirmLabel,
  apiClient,
  showHidden = false,
  initialFolderId,
  rememberLastDestination = false,
  memoryKey,
  cacheStore: cacheStoreProp,
  queueEngine: queueEngineProp,
  durableStore: durableStoreProp,
  isOffline: isOfflineProp,
  excludeIds = [],
  busy = false,
  errorMessage,
  onConfirm,
  testID = 'drive-folder-picker',
}: DriveFolderPickerSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const cacheStore = cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const queueEngine = queueEngineProp !== undefined ? queueEngineProp : (mobileRuntime?.queueEngine ?? null);
  const durableStore = durableStoreProp !== undefined ? durableStoreProp : (mobileRuntime?.storage?.durable ?? null);
  const isOffline =
    isOfflineProp !== undefined ? isOfflineProp : coreRuntime?.reachability.status === 'offline';
  const canCreateFolderOffline = queueEngine !== null && durableStore !== null;
  const canCreateFolder = (!isOffline && apiClient !== null) || canCreateFolderOffline;
  const shouldRemember = rememberLastDestination || Boolean(memoryKey);
  const resolvedMemoryKey = memoryKey ?? 'default';

  const queueSnapshot = useSyncExternalStore(
    (listener) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    (): PendingChangesSnapshot | null => (queueEngine ? queueEngine.getSnapshot() : null),
    (): PendingChangesSnapshot | null => (queueEngine ? queueEngine.getSnapshot() : null),
  );

  const mountedRef = useRef(true);
  const userNavigatedRef = useRef(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderTouched, setNewFolderTouched] = useState(false);
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [trail, setTrail] = useState<readonly { id: string; name: string }[]>(() => {
    if (initialFolderId !== undefined) {
      return initialFolderId ? [{ id: initialFolderId, name: 'Current folder' }] : [];
    }
    if (shouldRemember) {
      const remembered = getRememberedDriveFolder(resolvedMemoryKey);
      if (remembered) {
        return remembered.trail;
      }
    }
    return [];
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!shouldRemember || initialFolderId !== undefined) {
      return;
    }
    let cancelled = false;
    void loadRememberedDriveFolder(cacheStore, resolvedMemoryKey).then((remembered) => {
      if (!cancelled && !userNavigatedRef.current && remembered) {
        setTrail(remembered.trail);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cacheStore, initialFolderId, resolvedMemoryKey, shouldRemember]);

  const current = trail.at(-1) ?? null;
  const children = useDriveFolderChildrenQuery({
    apiClient,
    parentId: current?.id ?? null,
    showHidden,
    cacheStore,
    isOffline,
    enabled: !isOffline,
  });
  const [cachedOfflineFolders, setCachedOfflineFolders] = useState<readonly DriveItem[]>([]);
  useEffect(() => {
    if (!isOffline) {
      return;
    }
    let cancelled = false;
    void listCachedDriveFolders(cacheStore, current?.id ?? null, showHidden).then((loaded) => {
      if (!cancelled) {
        setCachedOfflineFolders(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cacheStore, current?.id, isOffline, showHidden]);

  const folders = useMemo(() => {
    const excluded = new Set(excludeIds);
    const base = isOffline ? cachedOfflineFolders : (children.data ?? []);
    const projected = queueSnapshot
      ? projectPendingDriveChanges(
          base,
          { kind: 'folder', folderId: current?.id ?? null },
          queueSnapshot.items,
        ).filter((item) => item.kind === 'folder')
      : base;
    const pending = queueSnapshot
      ? getPendingOfflineFolderChildren(current?.id ?? null, queueSnapshot.items)
      : [];
    const seen = new Set<string>();
    const merged: DriveItem[] = [];
    for (const folder of [...projected, ...pending]) {
      if (excluded.has(folder.id) || seen.has(folder.id)) {
        continue;
      }
      seen.add(folder.id);
      merged.push(folder);
    }
    return merged;
  }, [cachedOfflineFolders, children.data, current?.id, excludeIds, isOffline, queueSnapshot]);

  const closeNewFolderForm = () => {
    setNewFolderOpen(false);
    setNewFolderName('');
    setNewFolderTouched(false);
    setNewFolderError(null);
  };

  const newFolderValidation = validateDriveName(newFolderName);
  const shownNewFolderError = newFolderError ?? (newFolderTouched ? newFolderValidation : null);

  const handleCreateFolder = async () => {
    setNewFolderTouched(true);
    if (newFolderValidation || creatingFolder) {
      return;
    }
    if (isOffline || !apiClient) {
      if (!queueEngine || !durableStore) {
        setNewFolderError(`${NEEDS_CONNECTION}. Try again when you’re back online.`);
        return;
      }
      setCreatingFolder(true);
      setNewFolderError(null);
      try {
        const created = await enqueueDriveFolderCreate(
          queueEngine,
          durableStore,
          {
            name: newFolderName.trim(),
            parentId: current?.id ?? null,
          },
          mobileRuntime?.driveStagingStore ?? undefined,
        );
        if (!mountedRef.current) {
          return;
        }
        userNavigatedRef.current = true;
        setTrail((prev) => [...prev, { id: created.localFolderId, name: newFolderName.trim() }]);
        closeNewFolderForm();
      } catch (error) {
        if (!mountedRef.current) {
          return;
        }
        setNewFolderError(driveErrorMessage(error, 'Could not queue the folder.'));
      } finally {
        if (mountedRef.current) {
          setCreatingFolder(false);
        }
      }
      return;
    }
    setCreatingFolder(true);
    setNewFolderError(null);
    try {
      const created = await createDriveFolder(apiClient, newFolderName.trim(), current?.id ?? null);
      void invalidateDriveQueries(queryClient);
      if (!mountedRef.current) {
        return;
      }
      userNavigatedRef.current = true;
      setTrail((prev) => [...prev, { id: created.id, name: created.name }]);
      closeNewFolderForm();
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setNewFolderError(driveErrorMessage(error, 'Could not create the folder.'));
    } finally {
      if (mountedRef.current) {
        setCreatingFolder(false);
      }
    }
  };

  const handleConfirm = () => {
    const folderId = current?.id ?? null;
    if (shouldRemember) {
      void setRememberedDriveFolder(cacheStore, resolvedMemoryKey, {
        folderId,
        trail,
      });
    }
    const authState = coreRuntime?.authSession.state;
    const publisher = mobileRuntime?.driveFolderSnapshotPublisher;
    const userId =
      mobileRuntime?.storage?.layout.scope.userId ??
      (authState?.status === 'signed_in' ? authState.userId : null);
    if (publisher && authState?.status === 'signed_in' && userId) {
      void publisher
        .recordLastUsedFolderId({ instanceUrl: authState.instanceUrl, userId }, folderId)
        .catch(() => undefined);
    }
    onConfirm(folderId);
  };

  const newFolderDisabled = !canCreateFolder || busy || creatingFolder;

  return (
    <View style={styles.pickerRoot}>
      <View style={[styles.pickerHeader, { paddingHorizontal: spacing.md, borderBottomColor: colors.borderHairline }]}>
        {current ? (
          <Pressable
            testID={`${testID}-up`}
            disabled={creatingFolder}
            onPress={() => {
              if (creatingFolder) return;
              userNavigatedRef.current = true;
              closeNewFolderForm();
              setTrail((prev) => prev.slice(0, -1));
            }}
            accessibilityRole="button"
            accessibilityLabel="Up one folder"
            accessibilityState={{ disabled: creatingFolder }}
            style={({ pressed }) => [
              styles.iconButton,
              { borderRadius: radii.sm, opacity: creatingFolder ? 0.45 : 1 },
              pressed && !creatingFolder && { backgroundColor: colors.bgHover },
            ]}
          >
            <ChevronLeft size={20} color={colors.accentText} />
          </Pressable>
        ) : null}
        <View style={styles.flex}>
          <Text style={[typography.caption, { color: colors.textMuted }]}>{title}</Text>
          <Text testID={`${testID}-current`} numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
            {current?.name ?? 'All files'}
          </Text>
        </View>
        <Pressable
          testID={`${testID}-new-folder-button`}
          disabled={newFolderDisabled}
          onPress={() => {
            if (newFolderOpen) {
              closeNewFolderForm();
            } else {
              setNewFolderName('');
              setNewFolderTouched(false);
              setNewFolderError(null);
              setNewFolderOpen(true);
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={newFolderDisabled && !canCreateFolder ? `New folder (${NEEDS_CONNECTION})` : 'New folder'}
          accessibilityState={{ disabled: newFolderDisabled, expanded: newFolderOpen }}
          style={({ pressed }) => [
            styles.newFolderTrigger,
            {
              borderRadius: radii.sm,
              borderColor: newFolderOpen ? colors.selectionBorder : colors.borderHairline,
              backgroundColor: newFolderOpen
                ? colors.selectionBg
                : pressed && !newFolderDisabled
                  ? colors.bgHover
                  : 'transparent',
              opacity: newFolderDisabled ? 0.45 : 1,
            },
          ]}
        >
          <FolderPlus size={16} color={newFolderDisabled ? colors.textMuted : colors.accentText} />
          <Text style={[typography.caption, { color: newFolderDisabled ? colors.textMuted : colors.accentText, fontWeight: '600' }]}>
            New folder
          </Text>
        </Pressable>
      </View>

      {newFolderOpen ? (
        <View
          testID={`${testID}-new-folder-form`}
          style={[
            styles.newFolderForm,
            {
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
              borderBottomColor: colors.borderHairline,
              backgroundColor: colors.bgSubtle,
              gap: spacing.xs,
            },
          ]}
        >
          <TextInput
            testID={`${testID}-new-folder-input`}
            value={newFolderName}
            onChangeText={(text) => {
              setNewFolderName(text);
              setNewFolderTouched(true);
              setNewFolderError(null);
            }}
            placeholder="Folder name"
            placeholderTextColor={colors.textMuted}
            autoFocus
            editable={!creatingFolder}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={() => void handleCreateFolder()}
            accessibilityLabel="New folder name"
            style={[
              typography.body,
              styles.input,
              {
                color: colors.textPrimary,
                borderColor: shownNewFolderError ? colors.statusErr : colors.borderStrong,
                borderRadius: radii.sm,
                backgroundColor: colors.bgCanvas,
              },
            ]}
          />
          {shownNewFolderError ? (
            <Text
              testID={`${testID}-new-folder-error`}
              accessibilityRole="alert"
              style={[typography.caption, { color: colors.statusErr }]}
            >
              {shownNewFolderError}
            </Text>
          ) : null}
          <View style={styles.newFolderActions}>
            <Pressable
              testID={`${testID}-new-folder-cancel`}
              disabled={creatingFolder}
              onPress={closeNewFolderForm}
              accessibilityRole="button"
              accessibilityLabel="Cancel new folder"
              style={({ pressed }) => [
                styles.inlineSecondaryButton,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed && !creatingFolder ? colors.bgHover : colors.bgCanvas,
                  opacity: creatingFolder ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>Cancel</Text>
            </Pressable>
            <Pressable
              testID={`${testID}-new-folder-submit`}
              disabled={creatingFolder}
              onPress={() => void handleCreateFolder()}
              accessibilityRole="button"
              accessibilityLabel="Create folder"
              accessibilityState={{ disabled: creatingFolder, busy: creatingFolder }}
              style={({ pressed }) => [
                styles.inlinePrimaryButton,
                {
                  borderRadius: radii.sm,
                  backgroundColor: pressed ? colors.accentHover : colors.accent,
                  opacity: creatingFolder ? 0.6 : 1,
                },
              ]}
            >
              {creatingFolder ? <ActivityIndicator size="small" color={colors.accentFg} /> : null}
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>Create</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <SwipeDismissSheetFlatList<DriveItem>
        data={folders}
        keyExtractor={(folder) => folder.id}
        removeClippedSubviews={false}
        style={styles.flex}
        ListEmptyComponent={
          children.isLoading ? (
            <ActivityIndicator style={{ margin: spacing.lg }} color={colors.textMuted} />
          ) : (
            <Text style={[typography.caption, { color: colors.textMuted, padding: spacing.lg }]}>
              {children.isError ? 'Could not load folders.' : 'No folders here.'}
            </Text>
          )
        }
        renderItem={({ item: folder }) => (
          <Pressable
            testID={`${testID}-folder-${folder.id}`}
            disabled={creatingFolder}
            onPress={() => {
              if (creatingFolder) return;
              userNavigatedRef.current = true;
              closeNewFolderForm();
              setTrail((prev) => [...prev, { id: folder.id, name: folder.name }]);
            }}
            accessibilityRole="button"
            accessibilityLabel={`Open ${folder.name}`}
            accessibilityState={{ disabled: creatingFolder }}
            style={({ pressed }) => [
              styles.actionRow,
              { paddingHorizontal: spacing.lg, opacity: creatingFolder ? 0.5 : 1 },
              pressed && !creatingFolder && { backgroundColor: colors.bgHover },
            ]}
          >
            <Folder size={18} color={colors.accentText} />
            <Text numberOfLines={1} style={[typography.body, styles.flex, { color: colors.textPrimary }]}>
              {folder.name}
            </Text>
            <ChevronRight size={16} color={colors.textMuted} />
          </Pressable>
        )}
      />
      <View style={{ padding: spacing.md, gap: spacing.sm, borderTopWidth: 1, borderTopColor: colors.borderHairline }}>
        {errorMessage ? (
          <Text testID={`${testID}-error`} style={[typography.caption, { color: colors.statusErr }]}>
            {errorMessage}
          </Text>
        ) : null}
        <Pressable
          testID={`${testID}-confirm`}
          onPress={handleConfirm}
          disabled={busy || creatingFolder}
          accessibilityRole="button"
          accessibilityLabel={`${confirmLabel} to ${current?.name ?? 'All files'}`}
          style={({ pressed }) => [
            styles.primaryButton,
            { borderRadius: radii.sm, backgroundColor: pressed ? colors.accentHover : colors.accent, opacity: busy || creatingFolder ? 0.6 : 1 },
          ]}
        >
          {busy ? <ActivityIndicator color={colors.accentFg} /> : null}
          <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>{`${confirmLabel} here`}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
  },
  sheetHeader: {
    paddingVertical: 10,
    gap: 2,
  },
  actionRow: {
    minHeight: chromeMetrics.touchTargetMin + 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 8,
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    paddingHorizontal: 12,
  },
  primaryButton: {
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
  },
  heading: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  menuRow: {
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  segmentRow: {
    flexDirection: 'row',
    gap: 8,
  },
  segment: {
    flex: 1,
    minHeight: 38,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  pickerRoot: {
    flex: 1,
    minHeight: 360,
  },
  pickerHeader: {
    minHeight: 56,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  newFolderTrigger: {
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  newFolderForm: {
    borderBottomWidth: 1,
  },
  newFolderActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
  },
  inlineSecondaryButton: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlinePrimaryButton: {
    minHeight: 36,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
});
