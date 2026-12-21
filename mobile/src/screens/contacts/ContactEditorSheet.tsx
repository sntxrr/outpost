import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';
import {
  AlertTriangle,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { useOptionalCoreRuntime } from '@/core';
import { evictAuthorizedImageCache } from '@/core/AuthorizedImage';
import { useResponsiveLayout } from '@/layout';
import type { CacheStore } from '@/storage';
import {
  PersonAvatar,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  confirmDiscardChanges,
  useSwipeDismissSheet,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  ContactPhotoCropModal,
  type CroppedContactPhoto,
  type PhotoManipulatorLike,
  type PickedContactPhotoAsset,
} from './ContactPhotoCropModal';
import { normalizePositivePhotoDimension } from './contact-photo-crop-math';

import {
  CONTACT_ADDRESS_FIELD_LABELS,
  CONTACT_LABEL_CHOICES,
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  PHOTOS_NOT_WRITABLE_NOTE,
  buildSurgicalContactEdit,
  computeSquarePhotoCrop,
  createContact,
  createContactDraftFields,
  editContact,
  fetchContactDetail,
  getContactInitials,
  getDetailFieldDisplayName,
  isPreconditionError,
  nextLabelForFieldKind,
  validateContactDraft,
  type AddressBook,
  type ContactAddress,
  type ContactDetail,
  type ContactDetailField,
  type ContactDraftRow,
  type ContactNameField,
} from './contacts-queries';

export type {
  CroppedContactPhoto,
  PhotoManipulatorLike,
  PickedContactPhotoAsset,
} from './ContactPhotoCropModal';

/**
 * Crops a picked photo to a centered square and clamps dimensions to `<= 512x512`
 * (never upscaling), returning a JPEG data URI ready for the Contact `photo` field.
 */
export async function cropContactPhotoToSquareDataUri(
  source: { readonly uri: string; readonly width: number; readonly height: number },
  manipulator: PhotoManipulatorLike = ImageManipulator,
): Promise<CroppedContactPhoto> {
  const plan = computeSquarePhotoCrop(source.width, source.height);
  const rendered = await manipulator
    .manipulate(source.uri)
    .crop({
      originX: plan.originX,
      originY: plan.originY,
      width: plan.width,
      height: plan.height,
    })
    .resize({ width: plan.targetSize, height: plan.targetSize })
    .renderAsync();

  const saved = await rendered.saveAsync({
    format: SaveFormat.JPEG,
    compress: 0.85,
    base64: true,
  });

  if (!saved.base64) {
    throw new Error('Could not encode cropped contact photo.');
  }
  return {
    dataUri: `data:image/jpeg;base64,${saved.base64}`,
    width: saved.width,
    height: saved.height,
  };
}

function resolveImageSizeFallback(
  uri: string,
): Promise<{ readonly width: number; readonly height: number }> {
  return new Promise((resolve) => {
    if (typeof Image.getSize !== 'function') {
      resolve({ width: 512, height: 512 });
      return;
    }
    Image.getSize(
      uri,
      (w, h) =>
        resolve({
          width: normalizePositivePhotoDimension(w),
          height: normalizePositivePhotoDimension(h),
        }),
      () => resolve({ width: 512, height: 512 }),
    );
  });
}

async function defaultPickPhotoAsset(): Promise<PickedContactPhotoAsset | null> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsEditing: false,
    quality: 1,
  });
  if (result.canceled || !result.assets?.[0]) {
    return null;
  }
  const asset = result.assets[0];
  const hasValidDimensions =
    typeof asset.width === 'number' &&
    asset.width > 0 &&
    typeof asset.height === 'number' &&
    asset.height > 0;
  if (hasValidDimensions) {
    return {
      uri: asset.uri,
      width: asset.width,
      height: asset.height,
    };
  }
  const measured = await resolveImageSizeFallback(asset.uri);
  return {
    uri: asset.uri,
    width: measured.width,
    height: measured.height,
  };
}

const PRIMARY_NAME_FIELDS: readonly (readonly [ContactNameField, string])[] = [
  ['first_name', 'First name'],
  ['last_name', 'Last name'],
  ['organization', 'Company'],
];

const MORE_NAME_FIELDS: readonly (readonly [ContactNameField, string])[] = [
  ['name_prefix', 'Name prefix'],
  ['middle_name', 'Middle name'],
  ['name_suffix', 'Name suffix'],
  ['department', 'Department'],
];

const COMMON_ADD_FIELDS: readonly {
  readonly id: string;
  readonly kind: ContactDetailField['kind'];
  readonly label: string;
}[] = [
  { id: 'EMAIL', kind: 'EMAIL', label: 'Add email' },
  { id: 'TEL', kind: 'TEL', label: 'Add phone' },
  { id: 'ADR', kind: 'ADR', label: 'Add address' },
  { id: 'URL', kind: 'URL', label: 'Add website' },
  { id: 'BDAY', kind: 'BDAY', label: 'Add birthday' },
  { id: 'NOTE', kind: 'NOTE', label: 'Add note' },
];

const MORE_ADD_FIELDS: readonly {
  readonly id: string;
  readonly kind: ContactDetailField['kind'];
  readonly otherDate?: boolean;
  readonly label: string;
}[] = [
  { id: 'NICKNAME', kind: 'NICKNAME', label: 'Nickname' },
  { id: 'TITLE', kind: 'TITLE', label: 'Job title' },
  { id: 'ANNIVERSARY', kind: 'ANNIVERSARY', label: 'Anniversary' },
  { id: 'X-ABDATE', kind: 'ANNIVERSARY', otherDate: true, label: 'Other important date' },
  { id: 'IMPP', kind: 'IMPP', label: 'Instant messaging' },
  { id: 'X-SOCIALPROFILE', kind: 'X-SOCIALPROFILE', label: 'Social profile' },
];

function supportsCustomLabel(row: ContactDraftRow): boolean {
  return (
    row.kind === 'EMAIL' ||
    row.kind === 'TEL' ||
    row.kind === 'ADR' ||
    row.kind === 'URL' ||
    row.kind === 'IMPP' ||
    row.kind === 'X-SOCIALPROFILE' ||
    (row.kind === 'ANNIVERSARY' && Boolean(row.other_date))
  );
}

const CREATE_EDITOR_DETENTS = [480, 'max'] as const;
const EDIT_EDITOR_DETENTS = ['max'] as const;

export interface ContactEditorSheetProps {
  /** Whether the sheet is visible (defaults to `true` for conditionally mounted callers). */
  readonly visible?: boolean;
  readonly mode: 'create' | 'edit';
  readonly contact?: ContactDetail;
  readonly etag?: string;
  readonly books: readonly AddressBook[];
  /** Default destination writable Address Book ID when `mode === 'create'`. */
  readonly defaultBookId?: string | null;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  /** Injectable photo picker returning raw asset metadata to open in `ContactPhotoCropModal`. */
  readonly pickPhotoAsset?: () => Promise<PickedContactPhotoAsset | null>;
  /** Injectable image manipulator forwarded to `ContactPhotoCropModal`. */
  readonly photoManipulator?: PhotoManipulatorLike;
  /** Legacy injectable pre-cropped photo picker seam (defaults to interactive `ContactPhotoCropModal`). */
  readonly pickAndCropPhoto?: () => Promise<CroppedContactPhoto | null>;
  readonly onSaved: (saved: ContactDetail, etag: string) => void;
  readonly onClose: () => void;
}

function ContactEditorCancelButton({
  disabled,
  onFallbackClose,
}: {
  readonly disabled: boolean;
  readonly onFallbackClose: () => void;
}) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const sheet = useSwipeDismissSheet();

  return (
    <Pressable
      testID="contact-editor-cancel"
      disabled={disabled}
      onPress={() => {
        if (sheet) {
          sheet.dismiss();
        } else {
          onFallbackClose();
        }
      }}
      accessibilityRole="button"
      accessibilityLabel="Cancel"
      accessibilityState={{ disabled }}
      style={[styles.headerBtn, { opacity: disabled ? 0.45 : 1 }]}
    >
      <X size={18} color={colors.textPrimary} strokeWidth={1.9} />
      <Text style={[typography.body, { color: colors.textPrimary }]}>Cancel</Text>
    </Pressable>
  );
}

/**
 * Online-only lossless surgical vCard Create / Edit sheet on `SwipeDismissSheet` (#1095, #1222):
 * - Create: multi-detent (`[480, 'max']`) Quick Create <-> Full vCard Editor + writable Address Book picker
 * - Edit: full-height (`['max']`) surgical `PATCH /api/v1/contacts/{id}` with `If-Match` + `428`/`412` recovery
 * - Keyboard avoidance, `SwipeDismissSheetScrollView` coordination, and `confirmDiscardChanges()` when dirty
 * - Inline square photo cropper (`<=512×512`) disabled with inline note when `photos_writable: false`
 * - Collapsible More name fields & More fields with custom `X-ABLABEL` labels
 * - Offline `"Connect to edit contacts"` guard
 */
export function ContactEditorSheet(props: ContactEditorSheetProps) {
  if (props.visible === false) {
    return null;
  }
  return <ContactEditorSheetHost {...props} />;
}

function ContactEditorSheetHost({
  mode,
  contact,
  etag: etagProp,
  books,
  defaultBookId,
  apiClient,
  cacheStore,
  isOffline: isOfflineProp,
  pickPhotoAsset = defaultPickPhotoAsset,
  photoManipulator,
  pickAndCropPhoto,
  onSaved,
  onClose,
}: ContactEditorSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const queryClient = useContext(QueryClientContext);
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const instanceUrl =
    coreRuntime?.authSession.state.status === 'signed_in'
      ? coreRuntime.authSession.state.instanceUrl
      : undefined;

  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';

  const writableBooks = useMemo(() => books.filter((b) => b.writable), [books]);

  const [baseline, setBaseline] = useState<ContactDetail | undefined>(
    mode === 'edit' ? contact : undefined,
  );
  const [ifMatch, setIfMatch] = useState<string>(etagProp ?? contact?.etag ?? '');

  const initialDraft = useMemo(() => createContactDraftFields(baseline), [baseline]);
  const nextKeyRef = useRef<number>(initialDraft.nextKey);
  const allocKey = () => nextKeyRef.current++;

  const [selectedBookId, setSelectedBookId] = useState<string>(() => {
    if (mode === 'edit' && contact) {
      return contact.address_book_id;
    }
    if (defaultBookId && writableBooks.some((b) => b.id === defaultBookId)) {
      return defaultBookId;
    }
    return writableBooks[0]?.id ?? '';
  });

  const [names, setNames] = useState<Record<ContactNameField, string>>(() => initialDraft.names);
  const [rows, setRows] = useState<ContactDraftRow[]>(() => [...initialDraft.rows]);
  const [photo, setPhoto] = useState<string | undefined>(() => initialDraft.photo);
  const [pendingCrop, setPendingCrop] = useState<CroppedContactPhoto | null>(null);
  const [cropAsset, setCropAsset] = useState<PickedContactPhotoAsset | null>(null);

  const [moreNamesOpen, setMoreNamesOpen] = useState<boolean>(() =>
    MORE_NAME_FIELDS.some(([key]) => Boolean(baseline?.[key]?.trim())),
  );
  const [moreFieldsOpen, setMoreFieldsOpen] = useState<boolean>(false);
  const [createDetentIndex, setCreateDetentIndex] = useState<number>(0);

  const [saving, setSaving] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictEtag, setConflictEtag] = useState<string | null>(null);
  const [hasConflict, setHasConflict] = useState(false);

  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  const targetBook = useMemo(
    () => books.find((b) => b.id === selectedBookId),
    [books, selectedBookId],
  );
  const photosWritable = targetBook ? targetBook.photos_writable : true;

  const liveRows = useMemo(() => rows.filter((r) => !r.removed), [rows]);
  const hasBirthday = useMemo(() => liveRows.some((r) => r.kind === 'BDAY'), [liveRows]);

  const currentPhotoUri = useMemo(() => {
    if (pendingCrop) {
      return pendingCrop.dataUri;
    }
    if (photo === '') {
      return null;
    }
    return photo ?? baseline?.photo_url ?? null;
  }, [baseline?.photo_url, pendingCrop, photo]);

  const hasPhoto = useMemo(() => {
    if (pendingCrop) return true;
    if (photo === '') return false;
    if (photo) return true;
    return Boolean(baseline?.has_photo || baseline?.photo_url);
  }, [baseline?.has_photo, baseline?.photo_url, pendingCrop, photo]);

  const handleNameChange = useCallback((field: ContactNameField, value: string) => {
    setValidationError(null);
    setSaveError(null);
    setNames((prev) => ({ ...prev, [field]: value }));
  }, []);

  const handleUpdateRow = useCallback((rowKey: number, patch: Partial<ContactDraftRow>) => {
    setValidationError(null);
    setSaveError(null);
    setRows((prev) => prev.map((r) => (r.key === rowKey ? { ...r, ...patch } : r)));
  }, []);

  const handleUpdateAddressField = useCallback(
    (rowKey: number, fieldKey: keyof ContactAddress, value: string) => {
      setValidationError(null);
      setSaveError(null);
      setRows((prev) =>
        prev.map((r) =>
          r.key === rowKey
            ? {
                ...r,
                address: {
                  ...(r.address ?? {}),
                  [fieldKey]: value,
                },
              }
            : r,
        ),
      );
    },
    [],
  );

  const handleRemoveRow = useCallback((rowKey: number) => {
    setValidationError(null);
    setSaveError(null);
    setRows((prev) =>
      prev.flatMap((r) => {
        if (r.key !== rowKey) {
          return [r];
        }
        return r.line >= 0 ? [{ ...r, removed: true }] : [];
      }),
    );
  }, []);

  const handleAddField = useCallback((kind: ContactDetailField['kind'], otherDate?: boolean) => {
    setValidationError(null);
    setSaveError(null);
    setRows((prev) => [
      ...prev,
      {
        key: allocKey(),
        kind,
        line: -1,
        label: otherDate ? '' : nextLabelForFieldKind(kind, prev),
        value: '',
        ...(kind === 'ADR' ? { address: {} } : {}),
        ...(otherDate ? { other_date: true } : {}),
        removed: false,
      },
    ]);
  }, []);

  const handlePickPhoto = useCallback(async () => {
    if (!photosWritable || isOffline || photoBusy) {
      return;
    }
    setPhotoBusy(true);
    setSaveError(null);
    try {
      if (pickAndCropPhoto) {
        const cropped = await pickAndCropPhoto();
        if (cropped) {
          setPendingCrop(cropped);
        }
        return;
      }
      const asset = await pickPhotoAsset();
      if (asset) {
        setCropAsset(asset);
      }
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not crop photo.');
    } finally {
      setPhotoBusy(false);
    }
  }, [isOffline, photoBusy, photosWritable, pickAndCropPhoto, pickPhotoAsset]);

  const handleConfirmInteractiveCrop = useCallback((cropped: CroppedContactPhoto) => {
    setCropAsset(null);
    setPendingCrop(null);
    setPhoto(cropped.dataUri);
  }, []);

  const handleConfirmPendingCrop = useCallback(() => {
    if (!pendingCrop) {
      return;
    }
    setPhoto(pendingCrop.dataUri);
    setPendingCrop(null);
  }, [pendingCrop]);

  const handleRemovePhoto = useCallback(() => {
    setCropAsset(null);
    setPendingCrop(null);
    setPhoto('');
  }, []);

  const invalidateContactPhotoCaches = useCallback(
    (saved: ContactDetail, previousPhotoUrl?: string | null) => {
      const urlsToEvict = new Set<string>([`/api/v1/contacts/${saved.id}/photo`]);
      if (saved.photo_url) {
        urlsToEvict.add(saved.photo_url);
      }
      if (previousPhotoUrl) {
        urlsToEvict.add(previousPhotoUrl);
      }
      for (const url of urlsToEvict) {
        evictAuthorizedImageCache(url, instanceUrl);
      }
      if (queryClient) {
        void queryClient.invalidateQueries({ queryKey: ['mail', 'sender-photos'] });
        void queryClient.invalidateQueries({ queryKey: ['unified-search', 'sender-photos'] });
        void queryClient.invalidateQueries({ queryKey: ['calendar', 'attendee-photos'] });
      }
    },
    [instanceUrl, queryClient],
  );

  const executeSave = useCallback(
    async (overrideIfMatch?: string) => {
      if (!apiClient || isOffline || saving) {
        return;
      }

      const effectivePhoto = photosWritable
        ? (pendingCrop ? pendingCrop.dataUri : photo)
        : undefined;
      const draftState = { names, rows, photo: effectivePhoto };
      const invalid = validateContactDraft(baseline, draftState);
      if (invalid) {
        setValidationError(invalid.message);
        return;
      }

      const payload = buildSurgicalContactEdit(baseline, draftState);
      if (mode === 'edit' && Object.keys(payload).length === 0) {
        onClose();
        return;
      }

      setSaving(true);
      setSaveError(null);
      setValidationError(null);

      try {
        if (mode === 'create') {
          if (!selectedBookId) {
            setSaveError('Choose a writable Address Book.');
            return;
          }
          const sig = JSON.stringify({ book: selectedBookId, payload });
          if (idempotencyRef.current?.signature !== sig) {
            idempotencyRef.current = { signature: sig, key: newIdempotencyKey() };
          }
          const result = await createContact(
            apiClient,
            selectedBookId,
            payload,
            idempotencyRef.current.key,
            cacheStore,
          );
          if (payload.photo !== undefined || result.card.photo_url) {
            invalidateContactPhotoCaches(result.card);
          }
          onSaved(result.card, result.etag);
          return;
        }

        if (!baseline) {
          setSaveError('Contact could not be edited.');
          return;
        }
        const previousPhotoUrl = baseline.photo_url;
        const activeIfMatch = overrideIfMatch ?? ifMatch;
        const result = await editContact(
          apiClient,
          baseline.id,
          activeIfMatch,
          payload,
          cacheStore,
        );
        if (payload.photo !== undefined || previousPhotoUrl || result.card.photo_url) {
          invalidateContactPhotoCaches(result.card, previousPhotoUrl);
        }
        setBaseline(result.card);
        setIfMatch(result.etag);
        setPhoto(undefined);
        setPendingCrop(null);
        setHasConflict(false);
        setConflictEtag(null);
        onSaved(result.card, result.etag);
      } catch (err) {
        if (mode === 'edit' && isPreconditionError(err)) {
          setHasConflict(true);
          setConflictEtag(err.problem?.current_etag ?? null);
          setSaveError(
            'This contact changed elsewhere. Reload the latest version or overwrite with your changes.',
          );
        } else {
          setSaveError(err instanceof Error ? err.message : 'Could not save contact.');
        }
      } finally {
        setSaving(false);
      }
    },
    [
      apiClient,
      baseline,
      cacheStore,
      ifMatch,
      invalidateContactPhotoCaches,
      isOffline,
      mode,
      names,
      onClose,
      onSaved,
      pendingCrop,
      photo,
      photosWritable,
      rows,
      saving,
      selectedBookId,
    ],
  );

  const handleReloadLatest = useCallback(async () => {
    if (!apiClient || !baseline || isOffline || saving) {
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const latest = await fetchContactDetail(apiClient, baseline.id, cacheStore);
      const refreshedDraft = createContactDraftFields(latest.card);
      nextKeyRef.current = refreshedDraft.nextKey;
      setBaseline(latest.card);
      setIfMatch(latest.etag);
      setNames(refreshedDraft.names);
      setRows([...refreshedDraft.rows]);
      setPhoto(undefined);
      setPendingCrop(null);
      setHasConflict(false);
      setConflictEtag(null);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not reload latest contact.');
    } finally {
      setSaving(false);
    }
  }, [apiClient, baseline, cacheStore, isOffline, saving]);

  const handleOverwriteConflict = useCallback(async () => {
    if (!apiClient || !baseline || isOffline || saving) {
      return;
    }
    let freshEtag = conflictEtag;
    if (!freshEtag) {
      try {
        const latest = await fetchContactDetail(apiClient, baseline.id, cacheStore);
        freshEtag = latest.etag;
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : 'Could not fetch latest ETag.');
        return;
      }
    }
    setIfMatch(freshEtag);
    await executeSave(freshEtag);
  }, [apiClient, baseline, cacheStore, conflictEtag, executeSave, isOffline, saving]);

  const effectivePhoto = photosWritable
    ? (pendingCrop ? pendingCrop.dataUri : photo)
    : undefined;
  const dirtyPayload = useMemo(
    () => buildSurgicalContactEdit(baseline, { names, rows, photo: effectivePhoto }),
    [baseline, effectivePhoto, names, rows],
  );
  const isDirty = Object.keys(dirtyPayload).length > 0 || pendingCrop !== null;

  const canSave = !isOffline && !saving && (mode === 'edit' || Boolean(selectedBookId));
  const titleText = mode === 'create' ? 'New contact' : 'Edit contact';
  const avatarInitials = getContactInitials({
    display_name: [names.first_name, names.last_name].filter(Boolean).join(' '),
    first_name: names.first_name,
    last_name: names.last_name,
    organization: names.organization,
  });

  const confirmDismiss = saving
    ? () => false
    : isDirty
      ? () => confirmDiscardChanges()
      : undefined;

  return (
    <SwipeDismissSheet
      visible
      detents={mode === 'create' ? CREATE_EDITOR_DETENTS : EDIT_EDITOR_DETENTS}
      detentIndex={mode === 'create' ? createDetentIndex : 0}
      onDetentIndexChange={mode === 'create' ? setCreateDetentIndex : undefined}
      confirmDismiss={confirmDismiss}
      swipeEnabled={!saving}
      dismissOnBackdropPress={!saving}
      avoidKeyboard
      maxHeightRatio={0.92}
      tabletMaxWidth={640}
      backdropAccessibilityLabel="Close editor"
      testID="contact-editor-sheet"
      sheetTestID={
        !layout.isPhone ? 'contact-editor-tablet-sheet' : 'contact-editor-sheet-surface'
      }
      sheetStyle={
        !layout.isPhone
          ? {
              backgroundColor: colors.bgCanvas,
              borderRadius: radii.none,
            }
          : undefined
      }
      onDismiss={onClose}
    >
      <View style={[styles.sheetInner, { backgroundColor: colors.bgCanvas }]}>
        {/* Sheet header */}
        <View
          style={[
            styles.header,
            {
              backgroundColor: colors.bgChrome,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <View style={styles.headerRow}>
            <ContactEditorCancelButton disabled={saving} onFallbackClose={onClose} />

            <Text style={[typography.heading, { color: colors.textPrimary }]}>{titleText}</Text>

            <Pressable
              testID="contact-editor-save"
              disabled={!canSave}
              onPress={() => void executeSave()}
              accessibilityRole="button"
              accessibilityLabel="Save contact"
              accessibilityState={{ disabled: !canSave }}
              style={({ pressed }) => [
                styles.saveBtn,
                {
                  borderRadius: radii.sm,
                  backgroundColor: canSave
                    ? pressed
                      ? colors.bgHover
                      : colors.accent
                    : colors.bgSubtle,
                  opacity: canSave ? 1 : 0.5,
                },
              ]}
            >
              {saving ? (
                <ActivityIndicator size="small" color={colors.accentFg} />
              ) : (
                <>
                  <Check
                    size={15}
                    color={canSave ? colors.accentFg : colors.textMuted}
                    strokeWidth={2.2}
                  />
                  <Text
                    style={[
                      typography.caption,
                      { color: canSave ? colors.accentFg : colors.textMuted, fontWeight: '600' },
                    ]}
                  >
                    Save
                  </Text>
                </>
              )}
            </Pressable>
          </View>
        </View>

        <SwipeDismissSheetScrollView
          gestureTestID="contact-editor-scroll-native"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.scrollBody, { padding: spacing.lg, gap: spacing.md }]}
        >
        {/* Offline guard */}
        {isOffline ? (
          <View
            testID="contact-editor-offline-banner"
            style={[
              styles.banner,
              {
                backgroundColor: colors.waitingSurface,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            <WifiOff size={15} color={colors.statusWarn} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
              {OFFLINE_CONTACTS_EDIT_MESSAGE}
            </Text>
          </View>
        ) : null}

        {/* 412 / 428 conflict recovery banner */}
        {hasConflict ? (
          <View
            testID="contact-editor-conflict-banner"
            style={[
              styles.conflictCard,
              {
                backgroundColor: colors.waitingSurface,
                borderColor: colors.statusWarn,
                borderRadius: radii.md,
                padding: spacing.md,
                gap: spacing.sm,
              },
            ]}
          >
            <View style={styles.conflictHeader}>
              <AlertTriangle size={16} color={colors.statusWarn} strokeWidth={2} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}>
                This contact changed elsewhere
              </Text>
            </View>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              Reload the latest version from the server, or overwrite with your edits.
            </Text>
            <View style={styles.conflictActions}>
              <Pressable
                testID="contact-editor-conflict-reload"
                disabled={saving || isOffline}
                onPress={() => void handleReloadLatest()}
                accessibilityRole="button"
                accessibilityLabel="Reload latest"
                style={[
                  styles.smallBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderStrong,
                    backgroundColor: colors.bgElevated,
                  },
                ]}
              >
                <RefreshCw size={13} color={colors.textPrimary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                  Reload latest
                </Text>
              </Pressable>
              <Pressable
                testID="contact-editor-conflict-overwrite"
                disabled={saving || isOffline}
                onPress={() => void handleOverwriteConflict()}
                accessibilityRole="button"
                accessibilityLabel="Overwrite with my changes"
                style={[
                  styles.smallBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.accent,
                    backgroundColor: colors.accent,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                  Overwrite with my changes
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {/* Validation or save error */}
        {validationError || (saveError && !hasConflict) ? (
          <View
            testID="contact-editor-error"
            style={[
              styles.banner,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.statusErr,
                borderRadius: radii.sm,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
              {validationError ?? saveError}
            </Text>
          </View>
        ) : null}

        {/* Writable Address Book picker on Create */}
        {mode === 'create' ? (
          <View testID="contact-editor-book-picker" style={{ gap: spacing.xs }}>
            <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
              Address Book
            </Text>
            <View style={styles.chipWrap}>
              {writableBooks.map((book) => {
                const selected = book.id === selectedBookId;
                return (
                  <Pressable
                    key={book.id}
                    testID={`contact-editor-book-${book.id}`}
                    onPress={() => {
                      setSelectedBookId(book.id);
                      if (!book.photos_writable) {
                        setPendingCrop(null);
                        setPhoto(undefined);
                      }
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={book.name}
                    accessibilityState={{ selected }}
                    style={[
                      styles.bookChip,
                      {
                        borderRadius: radii.pill,
                        borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                        backgroundColor: selected ? colors.selectionBg : colors.bgSubtle,
                      },
                    ]}
                  >
                    <View style={[styles.bookDot, { backgroundColor: book.color }]} />
                    <Text
                      style={[
                        typography.caption,
                        { color: selected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {book.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Photo section & inline square cropper (<=512x512) */}
        <View style={styles.photoRow}>
          <PersonAvatar
            testID="contact-editor-avatar"
            imageTestID="contact-editor-photo-preview"
            name={
              [names.first_name, names.last_name].filter(Boolean).join(' ') ||
              names.organization ||
              undefined
            }
            initials={avatarInitials}
            colorSeed={baseline?.id || avatarInitials}
            photoUrl={currentPhotoUri}
            size={64}
          />

          <View style={styles.photoControls}>
            {photosWritable ? (
              <>
                <View style={styles.chipWrap}>
                  <Pressable
                    testID="contact-editor-photo-pick"
                    disabled={isOffline || photoBusy}
                    onPress={() => void handlePickPhoto()}
                    accessibilityRole="button"
                    accessibilityLabel={hasPhoto ? 'Replace photo' : 'Add photo'}
                    accessibilityState={{ disabled: isOffline || photoBusy }}
                    style={[
                      styles.smallBtn,
                      {
                        borderRadius: radii.sm,
                        borderColor: colors.borderHairline,
                        backgroundColor: colors.bgSubtle,
                        opacity: isOffline || photoBusy ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Camera size={14} color={colors.textPrimary} strokeWidth={1.9} />
                    <Text style={[typography.caption, { color: colors.textPrimary }]}>
                      {hasPhoto ? 'Replace photo' : 'Add photo'}
                    </Text>
                  </Pressable>

                  {hasPhoto ? (
                    <Pressable
                      testID="contact-editor-photo-remove"
                      disabled={isOffline}
                      onPress={handleRemovePhoto}
                      accessibilityRole="button"
                      accessibilityLabel="Remove photo"
                      style={[
                        styles.smallBtn,
                        {
                          borderRadius: radii.sm,
                          borderColor: colors.borderHairline,
                          backgroundColor: colors.bgSubtle,
                        },
                      ]}
                    >
                      <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
                      <Text style={[typography.caption, { color: colors.statusErr }]}>
                        Remove
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {pendingCrop ? (
                  <View
                    testID="contact-editor-photo-cropper"
                    style={[
                      styles.cropConfirmBox,
                      {
                        backgroundColor: colors.bgElevated,
                        borderColor: colors.borderStrong,
                        borderRadius: radii.sm,
                        padding: spacing.sm,
                        gap: spacing.xs,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textSecondary }]}>
                      {`Square crop ready (${pendingCrop.width}×${pendingCrop.height} px)`}
                    </Text>
                    <View style={styles.conflictActions}>
                      <Pressable
                        testID="contact-editor-photo-confirm"
                        onPress={handleConfirmPendingCrop}
                        accessibilityRole="button"
                        accessibilityLabel="Use cropped photo"
                        style={[
                          styles.smallBtn,
                          {
                            borderRadius: radii.xs,
                            borderColor: colors.accent,
                            backgroundColor: colors.accent,
                          },
                        ]}
                      >
                        <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                          Use photo
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="contact-editor-photo-cancel"
                        onPress={() => setPendingCrop(null)}
                        accessibilityRole="button"
                        accessibilityLabel="Cancel crop"
                        style={[
                          styles.smallBtn,
                          {
                            borderRadius: radii.xs,
                            borderColor: colors.borderHairline,
                            backgroundColor: colors.bgSubtle,
                          },
                        ]}
                      >
                        <Text style={[typography.caption, { color: colors.textPrimary }]}>
                          Cancel
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}
              </>
            ) : (
              <View
                testID="contact-editor-photos-disabled-note"
                style={[
                  styles.inlineNote,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                    padding: spacing.sm,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  {PHOTOS_NOT_WRITABLE_NOTE}
                </Text>
              </View>
            )}
          </View>
        </View>

        {/* Primary names: First name, Last name, Company */}
        <View style={{ gap: spacing.sm }}>
          {PRIMARY_NAME_FIELDS.map(([field, label]) => (
            <View key={field} style={{ gap: 4 }}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>{label}</Text>
              <TextInput
                testID={`contact-editor-${field}`}
                value={names[field]}
                onChangeText={(text) => handleNameChange(field, text)}
                placeholder={label}
                placeholderTextColor={colors.textMuted}
                editable={!isOffline && !saving}
                style={[
                  styles.input,
                  typography.body,
                  {
                    color: colors.textPrimary,
                    backgroundColor: colors.bgElevated,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              />
            </View>
          ))}

          {/* Collapsible More name fields */}
          <Pressable
            testID="contact-editor-more-names-toggle"
            onPress={() =>
              setMoreNamesOpen((prev) => {
                const next = !prev;
                if (next && mode === 'create') {
                  setCreateDetentIndex(1);
                }
                return next;
              })
            }
            accessibilityRole="button"
            accessibilityLabel="More name fields"
            accessibilityState={{ expanded: moreNamesOpen }}
            style={styles.collapseHeader}
          >
            {moreNamesOpen ? (
              <ChevronDown size={15} color={colors.textSecondary} />
            ) : (
              <ChevronRight size={15} color={colors.textSecondary} />
            )}
            <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
              More name fields
            </Text>
          </Pressable>

          {moreNamesOpen ? (
            <View testID="contact-editor-more-names" style={{ gap: spacing.sm }}>
              {MORE_NAME_FIELDS.map(([field, label]) => (
                <View key={field} style={{ gap: 4 }}>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>{label}</Text>
                  <TextInput
                    testID={`contact-editor-${field}`}
                    value={names[field]}
                    onChangeText={(text) => handleNameChange(field, text)}
                    placeholder={label}
                    placeholderTextColor={colors.textMuted}
                    editable={!isOffline && !saving}
                    style={[
                      styles.input,
                      typography.body,
                      {
                        color: colors.textPrimary,
                        backgroundColor: colors.bgElevated,
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                      },
                    ]}
                  />
                </View>
              ))}
            </View>
          ) : null}
        </View>

        {/* Repeatable detail rows with custom X-ABLABEL support */}
        <View style={{ gap: spacing.sm }}>
          {liveRows.map((row) => {
            const fieldHeading = getDetailFieldDisplayName(row);
            const labelPresets = CONTACT_LABEL_CHOICES[row.kind] ?? [];
            const showLabelEditor = supportsCustomLabel(row);
            const isAddress = row.kind === 'ADR';
            const isNote = row.kind === 'NOTE';

            return (
              <View
                key={row.key}
                testID={`contact-editor-row-${row.key}`}
                style={[
                  styles.detailCard,
                  {
                    backgroundColor: colors.bgElevated,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.md,
                    padding: spacing.sm,
                    gap: spacing.xs,
                  },
                ]}
              >
                <View style={styles.detailCardHeader}>
                  <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                    {fieldHeading}
                  </Text>
                  <Pressable
                    testID={`contact-editor-row-remove-${row.key}`}
                    onPress={() => handleRemoveRow(row.key)}
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${fieldHeading}`}
                  >
                    <X size={15} color={colors.textMuted} />
                  </Pressable>
                </View>

                {showLabelEditor ? (
                  <View style={{ gap: 6 }}>
                    {labelPresets.length > 0 ? (
                      <View style={styles.chipWrap}>
                        {labelPresets.map((preset) => {
                          const selected =
                            row.label.trim().toLowerCase() === preset.toLowerCase();
                          return (
                            <Pressable
                              key={preset}
                              onPress={() => handleUpdateRow(row.key, { label: preset })}
                              style={[
                                styles.labelPresetChip,
                                {
                                  borderRadius: radii.pill,
                                  borderColor: selected
                                    ? colors.selectionBorder
                                    : colors.borderHairline,
                                  backgroundColor: selected ? colors.selectionBg : colors.bgSubtle,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  typography.caption,
                                  { color: selected ? colors.accentText : colors.textSecondary },
                                ]}
                              >
                                {preset}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}

                    <TextInput
                      testID={`contact-editor-row-label-${row.key}`}
                      value={row.label}
                      onChangeText={(text) => handleUpdateRow(row.key, { label: text })}
                      placeholder="Custom label (e.g. Work, Assistant)"
                      placeholderTextColor={colors.textMuted}
                      editable={!isOffline && !saving}
                      style={[
                        styles.input,
                        typography.caption,
                        {
                          color: colors.textPrimary,
                          backgroundColor: colors.bgCanvas,
                          borderColor: colors.borderHairline,
                          borderRadius: radii.xs,
                        },
                      ]}
                    />
                  </View>
                ) : null}

                {isAddress ? (
                  <View style={{ gap: 6 }}>
                    {CONTACT_ADDRESS_FIELD_LABELS.map(([addrKey, addrLabel]) => (
                      <TextInput
                        key={addrKey}
                        testID={`contact-editor-row-${row.key}-adr-${addrKey}`}
                        value={row.address?.[addrKey] ?? ''}
                        onChangeText={(text) =>
                          handleUpdateAddressField(row.key, addrKey, text)
                        }
                        placeholder={addrLabel}
                        placeholderTextColor={colors.textMuted}
                        editable={!isOffline && !saving}
                        style={[
                          styles.input,
                          typography.secondary,
                          {
                            color: colors.textPrimary,
                            backgroundColor: colors.bgCanvas,
                            borderColor: colors.borderHairline,
                            borderRadius: radii.xs,
                          },
                        ]}
                      />
                    ))}
                  </View>
                ) : (
                  <TextInput
                    testID={`contact-editor-row-value-${row.key}`}
                    value={row.value}
                    onChangeText={(text) => handleUpdateRow(row.key, { value: text })}
                    placeholder={
                      row.kind === 'BDAY' || row.kind === 'ANNIVERSARY'
                        ? 'YYYY-MM-DD'
                        : fieldHeading
                    }
                    placeholderTextColor={colors.textMuted}
                    multiline={isNote}
                    keyboardType={
                      row.kind === 'EMAIL'
                        ? 'email-address'
                        : row.kind === 'TEL'
                          ? 'phone-pad'
                          : row.kind === 'URL'
                            ? 'url'
                            : 'default'
                    }
                    autoCapitalize={
                      row.kind === 'EMAIL' || row.kind === 'URL' ? 'none' : 'sentences'
                    }
                    editable={!isOffline && !saving}
                    style={[
                      styles.input,
                      isNote ? styles.noteInput : undefined,
                      typography.body,
                      {
                        color: colors.textPrimary,
                        backgroundColor: colors.bgCanvas,
                        borderColor: colors.borderHairline,
                        borderRadius: radii.xs,
                      },
                    ]}
                  />
                )}
              </View>
            );
          })}
        </View>

        {/* Add common fields */}
        <View style={styles.chipWrap}>
          {COMMON_ADD_FIELDS.filter((f) => f.kind !== 'BDAY' || !hasBirthday).map((field) => (
            <Pressable
              key={field.id}
              testID={`contact-editor-add-${field.id}`}
              disabled={isOffline || saving}
              onPress={() => handleAddField(field.kind)}
              accessibilityRole="button"
              accessibilityLabel={field.label}
              style={[
                styles.addFieldBtn,
                {
                  borderRadius: radii.pill,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Plus size={12} color={colors.accentText} strokeWidth={2.2} />
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                {field.label}
              </Text>
            </Pressable>
          ))}
        </View>

        {/* Collapsible More fields (Nickname, Job title, Anniversary, Other date, IM, Social) */}
        <Pressable
          testID="contact-editor-more-fields-toggle"
          onPress={() =>
            setMoreFieldsOpen((prev) => {
              const next = !prev;
              if (next && mode === 'create') {
                setCreateDetentIndex(1);
              }
              return next;
            })
          }
          accessibilityRole="button"
          accessibilityLabel="More fields"
          accessibilityState={{ expanded: moreFieldsOpen }}
          style={styles.collapseHeader}
        >
          {moreFieldsOpen ? (
            <ChevronDown size={15} color={colors.textSecondary} />
          ) : (
            <ChevronRight size={15} color={colors.textSecondary} />
          )}
          <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
            More fields
          </Text>
        </Pressable>

        {moreFieldsOpen ? (
          <View testID="contact-editor-more-fields" style={styles.chipWrap}>
            {MORE_ADD_FIELDS.map((field) => (
              <Pressable
                key={field.id}
                testID={`contact-editor-add-${field.id}`}
                disabled={isOffline || saving}
                onPress={() => handleAddField(field.kind, field.otherDate)}
                accessibilityRole="button"
                accessibilityLabel={`Add ${field.label}`}
                style={[
                  styles.addFieldBtn,
                  {
                    borderRadius: radii.pill,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.bgSubtle,
                  },
                ]}
              >
                <Plus size={12} color={colors.accentText} strokeWidth={2.2} />
                <Text style={[typography.caption, { color: colors.textPrimary }]}>
                  {field.label}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        </SwipeDismissSheetScrollView>

        <ContactPhotoCropModal
          visible={cropAsset !== null}
          asset={cropAsset}
          manipulator={photoManipulator}
          onCancel={() => setCropAsset(null)}
          onConfirm={handleConfirmInteractiveCrop}
        />
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  sheetInner: {
    flexShrink: 1,
    flexGrow: 1,
    minHeight: 0,
    flexDirection: 'column',
  },
  header: {
    borderBottomWidth: 1,
  },
  headerRow: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 6,
  },
  saveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 7,
    minHeight: 34,
  },
  scrollBody: {
    paddingBottom: 40,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
  },
  conflictCard: {
    borderWidth: 1,
  },
  conflictHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  conflictActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  smallBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  bookChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  bookDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  photoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  photoControls: {
    flex: 1,
    minWidth: 0,
    gap: 8,
  },
  cropConfirmBox: {
    borderWidth: 1,
  },
  inlineNote: {
    borderWidth: 1,
  },
  input: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 40,
  },
  noteInput: {
    minHeight: 72,
    textAlignVertical: 'top',
  },
  collapseHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
  },
  detailCard: {
    borderWidth: 1,
  },
  detailCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  labelPresetChip: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  addFieldBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
});
