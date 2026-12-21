import type { OutpostApiClient } from '@outpost/api-client';
import type { ItemLinkCandidate, ItemLinkKind } from '@outpost/notes-editor-core';
import {
  KIND_BADGE_LABELS,
  markdownFormatBarCapabilities,
  parseItemLinkURI,
} from '@outpost/notes-editor-core';
import * as Clipboard from 'expo-clipboard';
import {
  Camera,
  Check,
  CircleAlert,
  Copy,
  ExternalLink,
  FileText,
  HardDrive,
  Image as ImageIcon,
  Paperclip,
  Pencil,
  X,
} from 'lucide-react-native';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import {
  WarmDomEditorHost,
  createSecureDomProps,
  useWarmDomHostSlot,
  useWarmDomLifecycle,
} from '@/editor-dom';
import { useBottomChromeInset, useResponsiveLayout } from '@/layout';
import { openInAppLink } from '@/navigation';
import { DriveFilePickerSheet } from '@/screens/drive/DriveFilePickerSheet';
import type { DriveUploadPickers } from '@/screens/drive/device-upload-pickers';
import type { DriveItem } from '@/screens/drive/drive-logic';
import type { CacheStore } from '@/storage';
import {
  ActionSheet,
  HairlineDivider,
  showToast,
  type ActionSheetAction,
  type ActionSheetIconComponent,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  createDeviceAttachSources,
  createTransferManagerAttachUploader,
  insertAttachmentMarkdownIntoDoc,
  type HeicToJpegConverter,
  type MarkdownAttachTarget,
  type MarkdownAttachUploader,
  type NotesAttachmentDestination,
  type TempFileDeleter,
} from './device-attach';
import { mobilePositionKey } from './dom-adapters';
import {
  attachmentMarkdownSource,
  isMarkdownInlineImageName,
  type AttachmentSyntax,
} from './editor-host';
import {
  createNativeHostResponder,
  markdownHostFeatures,
  type MarkdownEditorHost,
  type MarkdownHostRequestKind,
} from './host-bridge';
import {
  planMobileItemLinkOpen,
  planUnresolvedItemLinkOpen,
  unopenableItemLinkMessage,
  type MobileItemLinkOpenPlan,
} from './item-link-open';
import MarkdownEditorDom from './MarkdownEditorDom';
import { MarkdownFormattingBar } from './MarkdownFormattingBar';
import {
  MarkdownSearchSheet,
  type MarkdownSearchItem,
  type MarkdownSearchSection,
} from './MarkdownPickerSheets';
import {
  parseEditorPosition,
  sharedMarkdownPositionStore,
  type MarkdownPositionStore,
} from './position-store';
import {
  INITIAL_MARKDOWN_FORMAT_STATE,
  resolveMarkdownDomThemeTokens,
  type EditorMode,
  type MarkdownAutocompleteSuggestions,
  type MarkdownDomDiagnostics,
  type MarkdownDomLoadPayload,
  type MarkdownEditorDomRef,
  type MarkdownEditorMetrics,
  type MarkdownEditorSheetHandle,
  type MarkdownEditorSurface,
  type MarkdownFormatCommand,
  type MarkdownFormatState,
  type MarkdownWarmHostSlot,
} from './types';

/**
 * Delay (ms) on iOS after closing a React Native `<Modal>` (`ActionSheet` /
 * `SwipeDismissSheet`) before presenting a native picker (`PHPickerViewController`,
 * `UIImagePickerController`, `UIDocumentPickerViewController`) or a subsequent
 * `<Modal>` (`DriveFilePickerSheet` / `MarkdownSearchSheet`). Matches Mail
 * Composer's working UIKit modal-dismiss handoff.
 */
export const IOS_MODAL_DISMISS_HANDOFF_MS = 340;

type AttachFlowState =
  | { readonly phase: 'menu'; readonly token: string; readonly query: string }
  | { readonly phase: 'running'; readonly token: string; readonly query: string }
  | { readonly phase: 'drive-browse'; readonly token: string; readonly query: string }
  | { readonly phase: 'image-search'; readonly token: string; readonly query: string };

/** A screen-provided way to attach a file (photo library, camera, Drive browser). */
export interface MarkdownAttachSource {
  readonly id: string;
  readonly label: string;
  /** Resolves with the Markdown to insert (`![[photo.jpg]]`), or null when cancelled. */
  readonly run: (context: { readonly query: string }) => Promise<string | null>;
}

interface ItemLinkMenuState {
  readonly uri: string;
  readonly label: string;
  readonly source: string;
  readonly pos: number;
}

interface ItemSearchItem extends MarkdownSearchItem {
  readonly candidate: ItemLinkCandidate;
}

interface ImageSearchItem extends MarkdownSearchItem {
  readonly id: string;
}

export interface MarkdownEditorSheetProps {
  readonly visible?: boolean;
  readonly warmImmediately?: boolean;
  readonly docKey: string;
  readonly initialMarkdown: string;
  readonly revision?: number;
  readonly title?: string;
  readonly placeholder?: string;
  readonly surface?: MarkdownEditorSurface;
  readonly initialMode?: EditorMode;
  readonly readOnly?: boolean;
  readonly showHeader?: boolean;
  /**
   * Whether to wrap the editor in its own tablet Work Surface card (`bgChrome`
   * surround, outer margin, rounded border, and shadow). Defaults to `showHeader`:
   * `true` for standalone full-screen sheets (such as the Task description modal)
   * and `false` when embedded inside an existing Work Surface (`NoteEditorPane`,
   * `ScratchpadView`, `NoteOverlayPane`, `WorkbenchDrawer`, `MarkdownFilePreview`).
   */
  readonly framed?: boolean;
  /**
   * Optional maximum reading width (in px/pt) applied to the prose column inside
   * CodeMirror while keeping the editor canvas and formatting bar full-bleed.
   */
  readonly contentMaxWidth?: number;
  readonly applyTopSafeArea?: boolean;
  /**
   * Overrides whether `MarkdownFormattingBar` pads its resting bottom edge with
   * `insets.bottom` when the keyboard is closed. Defaults to the inverse of the
   * enclosing `BottomChromeInsetProvider`'s `consumesBottomSafeArea`.
   */
  readonly applyBottomSafeArea?: boolean;
  /**
   * Explicit override for `<KeyboardStickyView>`'s `opened` offset. When
   * omitted, computed from `BottomChromeInsetProvider` + any tablet inset
   * margin + `extraBottomOffset`.
   */
  readonly toolbarOpenedOffset?: number;
  /**
   * Additional distance (in pt/dp) reserved by sibling UI rendered below this
   * editor inside the same column (e.g. a bottom template chip).
   */
  readonly extraBottomOffset?: number;
  readonly showFormattingBar?: boolean;
  readonly autocompleteSuggestions?: MarkdownAutocompleteSuggestions;
  readonly onChangeMarkdown?: (markdown: string) => void;
  readonly onDone?: (markdown: string) => void;
  readonly onClose?: () => void;
  readonly onFormatStateChange?: (state: MarkdownFormatState) => void;
  readonly onModeChange?: (mode: EditorMode) => void;
  readonly onDocumentLoaded?: (docKey: string, revision: number, elapsedMs: number) => void;
  readonly onMetricsChange?: (metrics: MarkdownEditorMetrics) => void;
  readonly onOpenNote?: (id: string, line?: number) => void;
  readonly onOpenTask?: (ref: string) => void;
  readonly onOpenExternalLink?: (href: string) => void;
  readonly onFilterTag?: (tag: string) => void;
  /** A tapped Item Link. Defaults to opening it in the app (`openInAppLink`). */
  readonly onOpenItemLink?: (uri: string, label: string) => void;
  /** A tapped non-image attachment. Defaults to opening the Drive file in the app. */
  readonly onOpenAttachment?: (id: string, name: string) => void;
  /**
   * Native services (search, link resolution, attachment images). Build it
   * with `createMobileMarkdownEditorHost`. Without one the editor works from
   * `autocompleteSuggestions` alone.
   */
  readonly host?: MarkdownEditorHost;
  /**
   * Extra Attach options from the screen. A source whose `id` matches a default
   * (`photo-library`, `camera`, `browse-files`, `browse-drive`) replaces it.
   */
  readonly attachSources?: readonly MarkdownAttachSource[];
  /**
   * Where the document lives. With it, Attach offers Photo library, Camera and
   * Browse files, uploading to the User's `notes_attachment_destination`.
   */
  readonly attachTarget?: MarkdownAttachTarget;
  /** Synced `notes_attachment_destination` (defaults to `attachments/` in the Note folder). */
  readonly attachDestination?: NotesAttachmentDestination | null;
  /** Overrides for the device pickers, HEIC converter, and uploader (tests). */
  readonly deviceAttach?: {
    readonly pickers?: DriveUploadPickers;
    readonly upload?: MarkdownAttachUploader;
    readonly convertHeicToJpeg?: HeicToJpegConverter;
    readonly deleteTempFile?: TempFileDeleter;
  };
  /** Optional API client for Attach -> Browse Drive (defaults to CoreRuntime `apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional cache store for offline Attach -> Browse Drive (defaults to MobileRuntime `storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional offline override for Attach -> Browse Drive (defaults to CoreRuntime reachability). */
  readonly isOffline?: boolean;
  /** Path of the current Note or Drive Markdown file (used to format relative attachment links). */
  readonly notePath?: string;
  /**
   * Preferred attachment link syntax (`notes_attachment_syntax`). Callers that also pass
   * `host` from `createMobileMarkdownEditorHost` should pass the same `attachmentSyntax`
   * to both so online and offline/fallback formatting stay identical.
   */
  readonly attachmentSyntax?: AttachmentSyntax;
  /**
   * Focus the editor when it opens, with the cursor at the end of the text and
   * the keyboard up (default true). When false, the remembered caret and
   * scroll for this document come back instead.
   */
  readonly autoFocus?: boolean;
  /** The Note or File being edited, left out of `@` results. */
  readonly currentItemId?: string;
  /** False for Drive `.md` files outside `Notes/`. */
  readonly supportsNoteWikilinks?: boolean;
  /** Overrides the remembered-position key (defaults from `surface` and `docKey`). */
  readonly positionKey?: string;
  readonly positionStore?: MarkdownPositionStore;
  /** Which warm web view to use; `Workbench` defaults to its own. */
  readonly hostSlot?: MarkdownWarmHostSlot;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Full-screen mobile Markdown editor sheet combining:
 * - Pre-warmed Expo `"use dom"` CodeMirror 6 editor (`MarkdownEditorDom`)
 * - Native `<KeyboardStickyView>` formatting bar (`MarkdownFormattingBar`)
 * - Styled / Raw toggle and Done / Close header
 * - Automatic WebView renderer-kill draft recovery
 * - Tablet 3-Surface styles (`Inset & Cards`, `Inset & Flat`, `Flat Architectural`)
 *   and single `Phone look` in Light & Dark modes.
 */
export const MarkdownEditorSheet = forwardRef<
  MarkdownEditorSheetHandle,
  MarkdownEditorSheetProps
>(function MarkdownEditorSheet(
  {
    visible = true,
    warmImmediately = true,
    docKey,
    initialMarkdown,
    revision,
    title = 'Description',
    placeholder = 'Write Markdown…',
    surface = 'task',
    initialMode = 'styled',
    readOnly = false,
    showHeader = true,
    framed,
    contentMaxWidth,
    applyTopSafeArea = true,
    applyBottomSafeArea,
    toolbarOpenedOffset,
    extraBottomOffset = 0,
    showFormattingBar = true,
    autocompleteSuggestions,
    onChangeMarkdown,
    onDone,
    onClose,
    onFormatStateChange,
    onModeChange,
    onDocumentLoaded,
    onMetricsChange,
    onOpenNote,
    onOpenTask,
    onOpenExternalLink,
    onFilterTag,
    onOpenItemLink,
    onOpenAttachment,
    host,
    attachSources,
    attachTarget,
    attachDestination,
    deviceAttach,
    apiClient: apiClientProp,
    cacheStore: cacheStoreProp,
    isOffline: isOfflineProp,
    notePath,
    attachmentSyntax,
    autoFocus = true,
    currentItemId,
    supportsNoteWikilinks,
    positionKey: positionKeyOverride,
    positionStore = sharedMarkdownPositionStore,
    hostSlot,
    style,
    testID = 'md-editor-sheet',
  },
  ref,
) {
  const positionKey = positionKeyOverride ?? mobilePositionKey(surface, docKey);
  const openPayloadExtras = useCallback(
    (posKey: string) => ({
      autoFocus: autoFocus && visible && !readOnly,
      positionKey: posKey,
      rememberedPosition: positionStore.read(posKey),
      ...(currentItemId ? { currentItemId } : {}),
    }),
    [autoFocus, currentItemId, positionStore, readOnly, visible],
  );
  const { theme } = useTheme();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const resolvedApiClient =
    apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const resolvedCacheStore =
    cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const resolvedIsOffline =
    isOfflineProp !== undefined ? isOfflineProp : coreRuntime?.reachability.status === 'offline';
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const bottomChromeInset = useBottomChromeInset();
  const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));

  const domRef = useRef<MarkdownEditorDomRef | null>(null);
  const revisionCounterRef = useRef(revision ?? 1);
  const latestPayloadRef = useRef<MarkdownDomLoadPayload>({
    docKey,
    revision: revision ?? 1,
    doc: initialMarkdown,
    mode: initialMode,
    readOnly,
    ...openPayloadExtras(positionKey),
  });
  const latestMarkdownRef = useRef<string>(initialMarkdown);
  const lastPropDocKeyRef = useRef(docKey);
  const lastPropRevisionRef = useRef(revision);
  const lastLocalRevisionRef = useRef(0);
  const domReadyCountRef = useRef(0);
  const lastDomSelectionRef = useRef<{ readonly anchor: number; readonly head: number } | null>(null);
  const attachOriginRef = useRef<{
    readonly token: string;
    readonly docKey: string;
    readonly domReadyCount: number;
    readonly offset: number | null;
  } | null>(null);
  const pendingAttachmentInsertRef = useRef<{
    readonly docKey: string;
    readonly token: string;
    readonly source: string;
    readonly fallbackOffset: number | null;
    readonly attemptedDom: boolean;
  } | null>(null);
  const onChangeMarkdownRef = useRef(onChangeMarkdown);
  useEffect(() => {
    onChangeMarkdownRef.current = onChangeMarkdown;
  }, [onChangeMarkdown]);
  const snapshotResolversRef = useRef<Map<string, (doc: string) => void>>(new Map());
  const diagnosticsResolversRef = useRef<
    Map<string, (diag: MarkdownDomDiagnostics | null) => void>
  >(new Map());
  const requestSeqRef = useRef(0);

  const [mode, setModeState] = useState<EditorMode>(initialMode);
  const modeRef = useRef<EditorMode>(initialMode);
  const lastReadOnlyRef = useRef<boolean>(readOnly);
  const [formatState, setFormatState] = useState<MarkdownFormatState>({
    ...INITIAL_MARKDOWN_FORMAT_STATE,
    mode: initialMode,
    readOnly,
  });
  const [lastLoadLatencyMs, setLastLoadLatencyMs] = useState<number | null>(null);

  const resolvedSurface = theme.effectiveSurface;
  const activeSurfaceMetrics = theme.surfaceMetrics;
  const resolvedFramed = framed ?? showHeader;
  const resolvedToolbarOpenedOffset =
    toolbarOpenedOffset ?? bottomChromeInset.height + extraBottomOffset;
  const resolvedApplyBottomSafeArea =
    applyBottomSafeArea ??
    (!bottomChromeInset.consumesBottomSafeArea && bottomChromeInset.height === 0);
  const domKeyboardInset =
    keyboardHeight > 0
      ? Math.max(0, Math.round(keyboardHeight - resolvedToolbarOpenedOffset))
      : 0;

  const themeTokens = useMemo(
    () => resolveMarkdownDomThemeTokens(theme, layout.isPhone),
    [theme, layout.isPhone],
  );
  const themeTokensJson = useMemo(() => JSON.stringify(themeTokens), [themeTokens]);
  const noteSuggestionsJson = useMemo(
    () => JSON.stringify(autocompleteSuggestions?.notes ?? []),
    [autocompleteSuggestions?.notes],
  );
  const taskSuggestionsJson = useMemo(
    () => JSON.stringify(autocompleteSuggestions?.tasks ?? []),
    [autocompleteSuggestions?.tasks],
  );
  const tagSuggestionsJson = useMemo(
    () => JSON.stringify(autocompleteSuggestions?.tags ?? []),
    [autocompleteSuggestions?.tags],
  );

  const domProps = useMemo(
    () =>
      createSecureDomProps({
        bgCanvas: themeTokens.bgCanvas,
        scrollEnabled: true,
      }),
    [themeTokens.bgCanvas],
  );

  const safeDomCall = useCallback((invoke: (target: MarkdownEditorDomRef) => unknown) => {
    const target = domRef.current;
    if (!target) return;
    try {
      const result = invoke(target);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Ignore transient native detach races; next DOM_READY re-hydrates automatically.
    }
  }, []);

  const pushDocumentToDom = useCallback(
    (payload: MarkdownDomLoadPayload) => {
      safeDomCall((target) => target.loadDocument?.(JSON.stringify(payload)));
    },
    [safeDomCall],
  );

  /**
   * Consumes any queued attachment insertion for the active document (from WebView
   * eviction/reload or pre-DOM_READY completion), merges it into `latestMarkdownRef`,
   * and notifies `onChangeMarkdown` so the note persists immediately.
   */
  const consumePendingAttachmentIntoDraft = useCallback((): boolean => {
    const pending = pendingAttachmentInsertRef.current;
    if (!pending || pending.docKey !== latestPayloadRef.current.docKey) {
      return false;
    }
    pendingAttachmentInsertRef.current = null;
    const nextDoc = insertAttachmentMarkdownIntoDoc(
      latestMarkdownRef.current,
      pending.source,
      pending.fallbackOffset,
    );
    latestMarkdownRef.current = nextDoc;
    latestPayloadRef.current = {
      ...latestPayloadRef.current,
      doc: nextDoc,
    };
    onChangeMarkdownRef.current?.(nextDoc);
    return true;
  }, []);

  const handleRecover = useCallback(() => {
    // OS killed and recreated the WebView renderer process: merge any pending
    // attachment insertion that didn't land before eviction, then re-push the
    // latest React Native draft (preserving intentional empty string "").
    consumePendingAttachmentIntoDraft();
    const base = latestPayloadRef.current;
    revisionCounterRef.current += 1;
    const recoveryPayload: MarkdownDomLoadPayload = {
      ...base,
      ...(base.positionKey ? { rememberedPosition: positionStore.read(base.positionKey) } : {}),
      autoFocus: false,
      revision: revisionCounterRef.current,
      doc: latestMarkdownRef.current,
      mode,
      readOnly,
    };
    latestPayloadRef.current = recoveryPayload;
    pushDocumentToDom(recoveryPayload);
  }, [consumePendingAttachmentIntoDraft, mode, positionStore, pushDocumentToDom, readOnly]);

  const ownsWarmSlot = useWarmDomHostSlot(hostSlot ?? (surface === 'workbench' ? 'workbench' : 'primary'));
  const lifecycle = useWarmDomLifecycle({
    // A sheet whose slot is already warm elsewhere mounts its web view on first use instead.
    warmImmediately: warmImmediately && (ownsWarmSlot || visible),
    deferMount: !ownsWarmSlot && !visible,
    onRecover: handleRecover,
  });

  // Read by imperative calls, which can land between DOM_READY and the re-render that
  // publishes `lifecycle.domReady`.
  const domReadyRef = useRef(lifecycle.domReady);
  const pendingFocusRef = useRef<{ readonly position?: 'start' | 'end' | 'all' } | null>(null);
  useLayoutEffect(() => {
    domReadyRef.current = lifecycle.domReady;
  }, [lifecycle.domReady]);

  const handleDomReady = useCallback(() => {
    domReadyRef.current = true;
    domReadyCountRef.current += 1;
    const recovered = lifecycle.notifyDomReady();
    const pendingFocus = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (!recovered) {
      consumePendingAttachmentIntoDraft();
      const payload = pendingFocus
        ? { ...latestPayloadRef.current, autoFocus: false }
        : latestPayloadRef.current;
      pushDocumentToDom(payload);
    }
    if (pendingFocus && !readOnly) {
      safeDomCall((target) => target.focusEditor?.(pendingFocus.position));
    }
    const inset = domKeyboardInset;
    if (inset > 0) {
      safeDomCall((target) => target.setKeyboardInset?.(inset));
    }
  }, [consumePendingAttachmentIntoDraft, domKeyboardInset, lifecycle, pushDocumentToDom, readOnly, safeDomCall]);

  // Sync incoming prop changes for docKey / external revision cleanly into DOM
  // without clobbering imperative `loadDocument()` calls when mode toggles.
  useEffect(() => {
    const propKeyChanged = docKey !== lastPropDocKeyRef.current;
    const propRevChanged =
      revision !== undefined &&
      (lastPropRevisionRef.current === undefined || revision > lastPropRevisionRef.current);
    lastPropDocKeyRef.current = docKey;
    lastPropRevisionRef.current = revision;
    if (!propKeyChanged && !propRevChanged) return;

    if (propKeyChanged) {
      pendingFocusRef.current = null;
      pendingAttachmentInsertRef.current = null;
      attachOriginRef.current = null;
      lastDomSelectionRef.current = null;
    }

    const incomingRevision = revision ?? revisionCounterRef.current + 1;
    revisionCounterRef.current = Math.max(revisionCounterRef.current + 1, incomingRevision);
    const nextPayload: MarkdownDomLoadPayload = {
      docKey,
      revision: revisionCounterRef.current,
      doc: initialMarkdown,
      mode,
      readOnly,
      ...(propKeyChanged
        ? openPayloadExtras(positionKey)
        : {
            autoFocus: pendingFocusRef.current !== null && !readOnly,
            ...(currentItemId ? { currentItemId } : {}),
          }),
    };
    latestPayloadRef.current = nextPayload;
    latestMarkdownRef.current = initialMarkdown;
    if (lifecycle.domReady) {
      pushDocumentToDom(nextPayload);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open-time extras are read when the document changes, not on every focus or visibility change
  }, [docKey, initialMarkdown, lifecycle.domReady, mode, pushDocumentToDom, readOnly, revision]);

  // A warm editor shown again for the same document: focus at the end, keyboard up.
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const becameVisible = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!becameVisible || !autoFocus || readOnly) return;
    if (lifecycle.domReady) {
      safeDomCall((target) => target.focusEditor?.('end'));
    } else {
      // The document goes over on DOM_READY; ask it to focus when it lands.
      latestPayloadRef.current = { ...latestPayloadRef.current, autoFocus: true };
    }
  }, [autoFocus, lifecycle.domReady, readOnly, safeDomCall, visible]);

  // ---- Native services for the web view (search, link resolution, images) ----
  const hostRef = useRef(host);
  useEffect(() => {
    hostRef.current = host;
  }, [host]);
  const responderRef = useRef(createNativeHostResponder(() => hostRef.current));
  useEffect(() => {
    const responder = responderRef.current;
    return () => responder.abortAll();
  }, []);
  const hostFeaturesJson = useMemo(() => JSON.stringify(markdownHostFeatures(host)), [host]);

  const handleHostRequest = useCallback(
    (requestId: string, kind: MarkdownHostRequestKind, payloadJson: string) => {
      void responderRef.current.answer(requestId, kind, payloadJson).then((responseJson) => {
        safeDomCall((target) => target.deliverHostResponse?.(requestId, responseJson));
      });
    },
    [safeDomCall],
  );

  const handleSavePosition = useCallback(
    (itemKey: string, positionJson: string) => {
      const position = parseEditorPosition(positionJson);
      if (position) positionStore.save(itemKey, position);
    },
    [positionStore],
  );

  // A short notice above the formatting bar for unopenable links or attach errors. Tap to dismiss.
  const [linkNotice, setLinkNotice] = useState<{
    readonly message: string;
    readonly tone: 'neutral' | 'error';
  } | null>(null);

  const reportAttachError = useCallback((message: string) => {
    const text = message.trim() || 'Could not attach the file.';
    setLinkNotice({ message: text, tone: 'error' });
    showToast({
      id: 'markdown-attach-error',
      tone: 'error',
      message: text,
    });
  }, []);

  const openRoutedLink = useCallback(
    (uri: string, label: string, kind: ItemLinkKind | undefined, extra?: { status?: 'trashed'; message?: string }) => {
      const result = openInAppLink(uri, {
        label,
        ...(extra?.status ? { initialStatus: extra.status } : {}),
        ...(extra?.message ? { statusMessage: extra.message } : {}),
      });
      if (!result.handled) {
        setLinkNotice({ message: extra?.message ?? unopenableItemLinkMessage(kind), tone: 'neutral' });
      }
    },
    [],
  );

  const handleOpenAttachment = useCallback(
    (id: string, name: string) => {
      if (onOpenAttachment) onOpenAttachment(id, name);
      else openRoutedLink(`outpost-item://file/${encodeURIComponent(id)}`, name, 'file');
    },
    [onOpenAttachment, openRoutedLink],
  );

  const runItemLinkPlan = useCallback(
    (plan: MobileItemLinkOpenPlan, kind: ItemLinkKind) => {
      switch (plan.kind) {
        case 'notice':
          setLinkNotice({ message: plan.message, tone: 'neutral' });
          return;
        case 'note':
          if (onOpenNote) onOpenNote(plan.id);
          else openRoutedLink(`outpost-item://note/${encodeURIComponent(plan.id)}`, plan.title, 'note');
          return;
        case 'file':
          handleOpenAttachment(plan.id, plan.title);
          return;
        case 'link':
          openRoutedLink(plan.uri, plan.label, kind, {
            ...(plan.status ? { status: plan.status } : {}),
            ...(plan.message ? { message: plan.message } : {}),
          });
      }
    },
    [handleOpenAttachment, onOpenNote, openRoutedLink],
  );

  const itemLinkOpenAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => itemLinkOpenAbortRef.current?.abort(), []);

  const handleOpenItemLink = useCallback(
    (uri: string, label: string) => {
      setLinkNotice(null);
      if (onOpenItemLink) {
        onOpenItemLink(uri, label);
        return;
      }
      const parsed = parseItemLinkURI(uri);
      if (!parsed) {
        openRoutedLink(uri, label, undefined);
        return;
      }
      const resolve = hostRef.current?.resolveItemLink;
      if (!resolve) {
        runItemLinkPlan(planUnresolvedItemLinkOpen(parsed, label), parsed.kind);
        return;
      }
      // Look the link up first (moved, trashed, deleted), like web does.
      itemLinkOpenAbortRef.current?.abort();
      const controller = new AbortController();
      itemLinkOpenAbortRef.current = controller;
      void resolve(parsed, controller.signal)
        .then((resolved) =>
          resolved ? planMobileItemLinkOpen(resolved, parsed, label) : planUnresolvedItemLinkOpen(parsed, label),
        )
        // Offline or a server error: open the link as written.
        .catch(() => planUnresolvedItemLinkOpen(parsed, label))
        .then((plan) => {
          if (controller.signal.aborted) return;
          itemLinkOpenAbortRef.current = null;
          runItemLinkPlan(plan, parsed.kind);
        });
    },
    [onOpenItemLink, openRoutedLink, runItemLinkPlan],
  );

  // ---- `@` Item Link search sheet and long-press menu ----
  const [itemSearchOpen, setItemSearchOpen] = useState(false);
  const [itemLinkMenu, setItemLinkMenu] = useState<ItemLinkMenuState | null>(null);

  const searchItemLinks = useCallback(
    async (query: string, signal: AbortSignal): Promise<readonly MarkdownSearchSection<ItemSearchItem>[]> => {
      const searchItems = hostRef.current?.searchItems;
      if (!searchItems) return [];
      const groups = await searchItems(
        { q: query, kinds: ['note', 'file', 'event', 'email', 'contact', 'task'], limit: 6 },
        signal,
      );
      return groups.map((group) => ({
        key: group.kind,
        title: KIND_BADGE_LABELS[group.kind],
        items: group.items
          .filter((candidate) => !(currentItemId && candidate.targetID === currentItemId))
          .map((candidate) => ({
            key: `${candidate.kind}:${candidate.targetID}:${candidate.recurrenceID ?? ''}`,
            title: candidate.title,
            ...(candidate.subtitle ? { subtitle: candidate.subtitle } : {}),
            candidate,
          })),
      }));
    },
    [currentItemId],
  );

  const handlePickItemLink = useCallback(
    (item: ItemSearchItem, section: MarkdownSearchSection<ItemSearchItem>) => {
      setItemSearchOpen(false);
      const siblings = section.key === 'note' ? section.items.map((entry) => entry.candidate) : [];
      safeDomCall((target) =>
        target.insertItemLink?.(JSON.stringify(item.candidate), JSON.stringify(siblings)),
      );
    },
    [safeDomCall],
  );

  const handleToolbarItemLink = useCallback(() => {
    if (hostRef.current?.searchItems) {
      setItemSearchOpen(true);
    } else {
      safeDomCall((target) => target.openItemLinkPicker?.());
    }
  }, [safeDomCall]);

  const handleItemLinkLongPress = useCallback(
    (uri: string, label: string, source: string, pos: number) => {
      setItemLinkMenu({ uri, label, source, pos });
    },
    [],
  );

  const handleItemLinkMenuAction = useCallback(
    (action: string) => {
      const menu = itemLinkMenu;
      setItemLinkMenu(null);
      if (!menu) return;
      if (action === 'open') handleOpenItemLink(menu.uri, menu.label);
      if (action === 'edit') safeDomCall((target) => target.revealSourceAt?.(menu.pos));
      if (action === 'copy') void Clipboard.setStringAsync(menu.source).catch(() => undefined);
    },
    [handleOpenItemLink, itemLinkMenu, safeDomCall],
  );

  // ---- Attach (toolbar, `![[` Browse, pasted files) ----
  const [attachFlow, setAttachFlow] = useState<AttachFlowState | null>(null);
  const [driveBrowseBusy, setDriveBrowseBusy] = useState(false);
  const [driveBrowseError, setDriveBrowseError] = useState<string | null>(null);
  const attachTokenRef = useRef<string | null>(null);
  const attachAbortRef = useRef<AbortController | null>(null);
  const pendingAttachHandoffRef = useRef<{ readonly token: string; readonly run: () => void } | null>(null);
  const attachHandoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchedSyntaxRef = useRef<AttachmentSyntax | null>(null);
  const resolveSyntaxRef = useRef<(signal: AbortSignal) => Promise<AttachmentSyntax>>(async () => 'wiki');

  const clearPendingAttachHandoff = useCallback(() => {
    pendingAttachHandoffRef.current = null;
    if (attachHandoffTimerRef.current !== null) {
      clearTimeout(attachHandoffTimerRef.current);
      attachHandoffTimerRef.current = null;
    }
  }, []);

  /** Answers one attach request. A request that was already replaced or cancelled is ignored. */
  const finishAttachment = useCallback(
    (token: string | null, source: string | null) => {
      if (!token || attachTokenRef.current !== token) return;
      clearPendingAttachHandoff();
      const origin = attachOriginRef.current;
      attachOriginRef.current = null;
      attachTokenRef.current = null;
      attachAbortRef.current?.abort();
      attachAbortRef.current = null;
      setAttachFlow(null);
      setDriveBrowseBusy(false);
      setDriveBrowseError(null);

      const activeDocKey = latestPayloadRef.current.docKey;
      if (origin && origin.docKey !== activeDocKey) {
        return;
      }

      if (!source) {
        if (domReadyRef.current && (!origin || domReadyCountRef.current === origin.domReadyCount)) {
          safeDomCall((target) => target.completeAttachment?.(token, ''));
        }
        return;
      }

      const fallbackOffset = origin?.offset ?? null;

      // Case 1: WebView has not reached DOM_READY yet — queue insertion until DOM_READY.
      if (!domReadyRef.current) {
        pendingAttachmentInsertRef.current = {
          docKey: activeDocKey,
          token,
          source,
          fallbackOffset,
          attemptedDom: false,
        };
        return;
      }

      // Case 2: WebView was evicted and already reloaded while Camera/picker/upload ran,
      // wiping the DOM's tracked AttachmentRange for `token`. Merge cleanly into the
      // draft and push the updated document into the recovered WebView.
      if (origin !== null && domReadyCountRef.current > origin.domReadyCount) {
        pendingAttachmentInsertRef.current = null;
        const nextDoc = insertAttachmentMarkdownIntoDoc(
          latestMarkdownRef.current,
          source,
          fallbackOffset,
        );
        revisionCounterRef.current += 1;
        const nextPayload: MarkdownDomLoadPayload = {
          ...latestPayloadRef.current,
          revision: revisionCounterRef.current,
          doc: nextDoc,
          autoFocus: false,
          mode: modeRef.current,
          readOnly: lastReadOnlyRef.current,
        };
        latestMarkdownRef.current = nextDoc;
        latestPayloadRef.current = nextPayload;
        onChangeMarkdownRef.current?.(nextDoc);
        pushDocumentToDom(nextPayload);
        if (!lastReadOnlyRef.current) {
          safeDomCall((target) => target.focusEditor?.());
        }
        return;
      }

      // Case 3: WebView appears live, or may be mid-eviction before firing its recovery
      // DOM_READY. Send `completeAttachment` and keep a recovery copy until the WebView
      // confirms `onAttachmentCompleted(token, true)` (or emits an updated doc).
      pendingAttachmentInsertRef.current = {
        docKey: activeDocKey,
        token,
        source,
        fallbackOffset,
        attemptedDom: true,
      };
      safeDomCall((target) => target.completeAttachment?.(token, source));
    },
    [clearPendingAttachHandoff, pushDocumentToDom, safeDomCall],
  );

  const handleAttachmentCompleted = useCallback((token: string, applied: boolean) => {
    const pending = pendingAttachmentInsertRef.current;
    if (!pending || pending.token !== token) return;
    if (applied || lastReadOnlyRef.current) {
      pendingAttachmentInsertRef.current = null;
    }
  }, []);

  const cancelPendingAttachment = useCallback(() => {
    finishAttachment(attachTokenRef.current, null);
  }, [finishAttachment]);

  const canBrowseDrive = Boolean(
    host?.attachmentSourceForItem || resolvedApiClient || resolvedCacheStore,
  );

  // Photo library, Camera and Browse files upload into the User's attachment folder,
  // so they need the network, an API client and somewhere to upload through.
  const deviceUploader = useMemo<MarkdownAttachUploader | null>(() => {
    if (deviceAttach?.upload) return deviceAttach.upload;
    const manager = mobileRuntime?.driveTransferManager;
    return manager ? createTransferManagerAttachUploader(manager) : null;
  }, [deviceAttach?.upload, mobileRuntime?.driveTransferManager]);

  const surfaceCapabilities = markdownFormatBarCapabilities(surface);

  const deviceSources = useMemo<readonly MarkdownAttachSource[]>(() => {
    if (!surfaceCapabilities.attach || !attachTarget || !resolvedApiClient || resolvedIsOffline || !deviceUploader) {
      return [];
    }
    return createDeviceAttachSources({
      apiClient: resolvedApiClient,
      upload: deviceUploader,
      target: attachTarget,
      destination: attachDestination,
      notePath: notePath ?? '',
      resolveSyntax: () => resolveSyntaxRef.current(new AbortController().signal),
      attachmentSourceForItem: (itemId, signal) =>
        hostRef.current?.attachmentSourceForItem?.(itemId, signal) ?? Promise.resolve(null),
      ...(deviceAttach?.pickers ? { pickers: deviceAttach.pickers } : {}),
      ...(deviceAttach?.convertHeicToJpeg ? { convertHeicToJpeg: deviceAttach.convertHeicToJpeg } : {}),
      ...(deviceAttach?.deleteTempFile ? { deleteTempFile: deviceAttach.deleteTempFile } : {}),
      onError: (message) => {
        if (attachTokenRef.current !== null) {
          reportAttachError(message);
        }
      },
    });
  }, [
    attachDestination,
    attachTarget,
    deviceAttach?.convertHeicToJpeg,
    deviceAttach?.deleteTempFile,
    deviceAttach?.pickers,
    deviceUploader,
    notePath,
    reportAttachError,
    resolvedApiClient,
    resolvedIsOffline,
    surfaceCapabilities.attach,
  ]);

  const allAttachSources = useMemo<readonly MarkdownAttachSource[]>(() => {
    const custom = attachSources ?? [];
    const customIds = new Set(custom.map((source) => source.id));
    return [...deviceSources.filter((source) => !customIds.has(source.id)), ...custom];
  }, [attachSources, deviceSources]);

  const canAttach =
    surfaceCapabilities.attach &&
    !readOnly &&
    (Boolean(host?.searchImages && host.attachmentSourceForItem) ||
      canBrowseDrive ||
      allAttachSources.length > 0);

  const attachActions = useMemo(() => {
    const iconForSource = (sourceId: string): ActionSheetIconComponent => {
      if (sourceId === 'photo-library') return ImageIcon;
      if (sourceId === 'camera') return Camera;
      if (sourceId === 'browse-files') return FileText;
      if (sourceId === 'browse-drive') return HardDrive;
      return Paperclip;
    };
    const sourceAction = (source: MarkdownAttachSource) => ({
      id: `source:${source.id}`,
      label: source.label,
      icon: iconForSource(source.id),
    });
    const hasCustomDriveSource = allAttachSources.some((source) => source.id === 'browse-drive');
    const leading = allAttachSources.filter((source) => source.id === 'photo-library' || source.id === 'camera');
    const trailing = allAttachSources.filter((source) => source.id !== 'photo-library' && source.id !== 'camera');
    return [
      ...leading.map(sourceAction),
      ...(host?.searchImages && host.attachmentSourceForItem
        ? [{ id: 'drive-image', label: 'Image from Drive', icon: ImageIcon }]
        : []),
      ...(canBrowseDrive && !hasCustomDriveSource
        ? [{ id: 'browse-drive', label: 'Browse Drive', icon: HardDrive }]
        : []),
      ...trailing.map(sourceAction),
    ];
  }, [allAttachSources, canBrowseDrive, host]);

  const handleRequestAttach = useCallback(
    (token: string, query: string) => {
      cancelPendingAttachment();
      if (attachActions.length === 0) {
        // Nowhere to attach from: release the spot instead of opening an empty tray.
        safeDomCall((target) => target.completeAttachment?.(token, ''));
        return;
      }
      attachTokenRef.current = token;
      attachOriginRef.current = {
        token,
        docKey: latestPayloadRef.current.docKey,
        domReadyCount: domReadyCountRef.current,
        offset: lastDomSelectionRef.current?.head ?? null,
      };
      setAttachFlow({ phase: 'menu', token, query });
    },
    [attachActions.length, cancelPendingAttachment, safeDomCall],
  );

  // A pending attach belongs to the document it was started in.
  useEffect(() => {
    cancelPendingAttachment();
    pendingAttachmentInsertRef.current = null;
    attachOriginRef.current = null;
    lastDomSelectionRef.current = null;
    setLinkNotice(null);
  }, [cancelPendingAttachment, docKey]);
  useEffect(
    () => () => {
      clearPendingAttachHandoff();
      attachAbortRef.current?.abort();
    },
    [clearPendingAttachHandoff],
  );

  // Launch the chosen native picker or follow-up sheet strictly AFTER the Attach
  // ActionSheet `<Modal>` has unmounted. On iOS, waiting for UIKit's modal teardown
  // prevents PHPickerViewController / UIImagePickerController / UIDocumentPickerViewController
  // and follow-up modals from being silently dropped by UIKit.
  const attachMenuVisible = attachFlow?.phase === 'menu';
  useEffect(() => {
    if (attachMenuVisible) return;
    const handoff = pendingAttachHandoffRef.current;
    if (!handoff) return;
    pendingAttachHandoffRef.current = null;
    const execute = () => {
      if (attachTokenRef.current !== handoff.token) return;
      handoff.run();
    };
    if (Platform.OS === 'ios') {
      if (attachHandoffTimerRef.current !== null) {
        clearTimeout(attachHandoffTimerRef.current);
      }
      attachHandoffTimerRef.current = setTimeout(() => {
        attachHandoffTimerRef.current = null;
        execute();
      }, IOS_MODAL_DISMISS_HANDOFF_MS);
      return;
    }
    execute();
  }, [attachMenuVisible]);

  const handleAttachAction = useCallback(
    (id: string) => {
      if (attachFlow?.phase !== 'menu') return;
      const { token, query } = attachFlow;
      if (id === 'drive-image') {
        pendingAttachHandoffRef.current = {
          token,
          run: () => setAttachFlow({ phase: 'image-search', token, query }),
        };
        setAttachFlow({ phase: 'running', token, query });
        return;
      }
      if (id === 'browse-drive') {
        setDriveBrowseError(null);
        pendingAttachHandoffRef.current = {
          token,
          run: () => setAttachFlow({ phase: 'drive-browse', token, query }),
        };
        setAttachFlow({ phase: 'running', token, query });
        return;
      }
      const source = allAttachSources.find((entry) => `source:${entry.id}` === id);
      if (!source) {
        finishAttachment(token, null);
        return;
      }
      pendingAttachHandoffRef.current = {
        token,
        run: () => {
          void source
            .run({ query })
            .then((markdown) => finishAttachment(token, markdown))
            .catch((err) => {
              if (attachTokenRef.current === token) {
                reportAttachError(err instanceof Error ? err.message : 'Could not attach the file.');
              }
              finishAttachment(token, null);
            });
        },
      };
      setAttachFlow({ phase: 'running', token, query });
    },
    [allAttachSources, attachFlow, finishAttachment, reportAttachError],
  );

  const resolveNotesAttachmentSyntax = useCallback(
    async (signal: AbortSignal): Promise<AttachmentSyntax> => {
      if (attachmentSyntax) {
        return attachmentSyntax;
      }
      if (resolvedApiClient && !resolvedIsOffline) {
        try {
          const res = await resolvedApiClient.GET('/api/v1/me/preferences', { signal });
          const syntax = res.data?.notes_attachment_syntax;
          if (syntax === 'wiki' || syntax === 'markdown') {
            fetchedSyntaxRef.current = syntax;
            return syntax;
          }
        } catch {
          // Fall back to the last fetched preference or default wiki syntax.
        }
      }
      return fetchedSyntaxRef.current ?? 'wiki';
    },
    [attachmentSyntax, resolvedApiClient, resolvedIsOffline],
  );
  resolveSyntaxRef.current = resolveNotesAttachmentSyntax;

  const handlePickDriveFiles = useCallback(
    async (files: readonly DriveItem[]) => {
      const token = attachTokenRef.current;
      if (!token || files.length === 0) {
        cancelPendingAttachment();
        return;
      }
      attachAbortRef.current?.abort();
      const controller = new AbortController();
      attachAbortRef.current = controller;
      setDriveBrowseBusy(true);
      setDriveBrowseError(null);
      try {
        const sourceFor = !resolvedIsOffline ? hostRef.current?.attachmentSourceForItem : undefined;
        let cachedSyntax: AttachmentSyntax | null = null;
        const getSyntax = async (): Promise<AttachmentSyntax> => {
          if (cachedSyntax === null) {
            cachedSyntax = await resolveNotesAttachmentSyntax(controller.signal);
          }
          return cachedSyntax;
        };

        const snippets: string[] = [];
        for (const file of files) {
          if (controller.signal.aborted) {
            return;
          }
          let markdown: string | null = null;
          if (sourceFor) {
            markdown = await sourceFor(file.id, controller.signal);
          }
          if (!markdown) {
            const syntax = await getSyntax();
            const isImage = isMarkdownInlineImageName(file.name);
            const fullPath = file.path || file.name;
            markdown = attachmentMarkdownSource(
              notePath ?? '',
              {
                name: file.name,
                path: fullPath,
                // Without server-side disambiguation, use the full Workspace path so
                // duplicate filenames in different folders never resolve to the wrong file.
                wiki_target: fullPath,
              },
              isImage,
              syntax,
            );
          }
          if (markdown) {
            snippets.push(markdown);
          }
        }
        if (controller.signal.aborted) {
          return;
        }
        finishAttachment(token, snippets.length > 0 ? snippets.join('\n') : null);
      } catch (err) {
        if (!controller.signal.aborted) {
          const message = err instanceof Error ? err.message : 'Could not attach from Drive.';
          setDriveBrowseError(message);
          setDriveBrowseBusy(false);
          showToast({
            id: 'markdown-attach-error',
            tone: 'error',
            message,
          });
        }
      }
    },
    [cancelPendingAttachment, finishAttachment, notePath, resolveNotesAttachmentSyntax, resolvedIsOffline],
  );

  const searchDriveImages = useCallback(
    async (query: string, signal: AbortSignal): Promise<readonly MarkdownSearchSection<ImageSearchItem>[]> => {
      const searchImages = hostRef.current?.searchImages;
      if (!searchImages) return [];
      const items = await searchImages(query, signal);
      return [
        {
          key: 'images',
          title: 'Images',
          items: items.map((item) => ({
            key: item.id,
            id: item.id,
            title: item.name,
            ...(item.path ? { subtitle: item.path } : {}),
          })),
        },
      ];
    },
    [],
  );

  const handlePickDriveImage = useCallback(
    (item: ImageSearchItem) => {
      const token = attachTokenRef.current;
      const sourceFor = hostRef.current?.attachmentSourceForItem;
      setAttachFlow((prev) => (prev ? { ...prev, phase: 'running' } : null));
      if (!sourceFor) {
        finishAttachment(token, null);
        return;
      }
      attachAbortRef.current?.abort();
      const controller = new AbortController();
      attachAbortRef.current = controller;
      void sourceFor(item.id, controller.signal)
        .then((markdown) => finishAttachment(token, markdown))
        .catch((err) => {
          if (!controller.signal.aborted) {
            reportAttachError(err instanceof Error ? err.message : 'Could not attach image from Drive.');
          }
          finishAttachment(token, null);
        });
    },
    [finishAttachment, reportAttachError],
  );

  const handleToolbarAttach = useCallback(() => {
    safeDomCall((target) => target.beginAttachmentAtCursor?.());
  }, [safeDomCall]);

  // Forward post-mount `readOnly` prop changes cleanly into the mounted DOM editor.
  useEffect(() => {
    if (readOnly === lastReadOnlyRef.current) return;
    lastReadOnlyRef.current = readOnly;
    latestPayloadRef.current = {
      ...latestPayloadRef.current,
      readOnly,
    };
    setFormatState((prev) => (prev.readOnly === readOnly ? prev : { ...prev, readOnly }));
    if (lifecycle.domReady) {
      safeDomCall((target) => target.setReadOnly?.(readOnly));
    }
  }, [lifecycle.domReady, readOnly, safeDomCall]);

  // Forward native keyboard overlap into DOM so autocomplete flips cleanly above keyboard.
  // `editorFill` already reserves `paddingBottom: 46` for `MarkdownFormattingBar`, so the
  // remaining overlap inside the editor equals `keyboardHeight` minus bottom chrome offset.
  useEffect(() => {
    if (!lifecycle.domReady) return;
    safeDomCall((target) => target.setKeyboardInset?.(domKeyboardInset));
  }, [domKeyboardInset, lifecycle.domReady, safeDomCall]);

  useEffect(() => {
    onMetricsChange?.({
      domReady: lifecycle.domReady,
      warmDurationMs: lifecycle.warmDurationMs,
      lastLoadLatencyMs,
      recoveryCount: lifecycle.recoveryCount,
    });
  }, [
    lastLoadLatencyMs,
    lifecycle.domReady,
    lifecycle.recoveryCount,
    lifecycle.warmDurationMs,
    onMetricsChange,
  ]);

  const handleDocChange = useCallback(
    (doc: string, localRevision: number, changedDocKey?: string | null) => {
      // A late edit from the document this warm editor just left must never
      // be saved over the one now open.
      if (changedDocKey && changedDocKey !== latestPayloadRef.current.docKey) return;
      latestMarkdownRef.current = doc;
      const pending = pendingAttachmentInsertRef.current;
      if (
        pending &&
        pending.attemptedDom &&
        pending.docKey === latestPayloadRef.current.docKey &&
        doc.includes(pending.source)
      ) {
        pendingAttachmentInsertRef.current = null;
      }
      if (localRevision > lastLocalRevisionRef.current) {
        lastLocalRevisionRef.current = localRevision;
      }
      onChangeMarkdown?.(doc);
    },
    [onChangeMarkdown],
  );

  const handleSnapshot = useCallback((requestId: string, doc: string) => {
    latestMarkdownRef.current = doc;
    const resolve = snapshotResolversRef.current.get(requestId);
    if (resolve) {
      snapshotResolversRef.current.delete(requestId);
      resolve(doc);
    }
  }, []);

  const handleDiagnostics = useCallback((requestId: string, diagnosticsJson: string) => {
    const resolve = diagnosticsResolversRef.current.get(requestId);
    if (!resolve) return;
    diagnosticsResolversRef.current.delete(requestId);
    try {
      resolve(JSON.parse(diagnosticsJson) as MarkdownDomDiagnostics);
    } catch {
      resolve(null);
    }
  }, []);

  const handleDocumentLoaded = useCallback(
    (loadedDocKey: string, loadedRevision: number, elapsedMs: number) => {
      setLastLoadLatencyMs(elapsedMs);
      onDocumentLoaded?.(loadedDocKey, loadedRevision, elapsedMs);
    },
    [onDocumentLoaded],
  );

  const handleFormatStateChange = useCallback(
    (stateJson: string) => {
      try {
        const parsed = JSON.parse(stateJson) as MarkdownFormatState;
        if (parsed.selection && typeof parsed.selection.head === 'number') {
          lastDomSelectionRef.current = parsed.selection;
        }
        setFormatState(parsed);
        modeRef.current = parsed.mode;
        setModeState(parsed.mode);
        onFormatStateChange?.(parsed);
      } catch {
        // Ignore malformed bridge payloads.
      }
    },
    [onFormatStateChange],
  );

  const handleModeChangeFromDom = useCallback(
    (nextMode: EditorMode) => {
      if (nextMode === modeRef.current) {
        return;
      }
      modeRef.current = nextMode;
      setModeState(nextMode);
      onModeChange?.(nextMode);
    },
    [onModeChange],
  );

  const setMode = useCallback(
    (nextMode: EditorMode) => {
      if (nextMode === modeRef.current) {
        return;
      }
      modeRef.current = nextMode;
      setModeState(nextMode);
      safeDomCall((target) => target.setMode?.(nextMode));
      onModeChange?.(nextMode);
    },
    [onModeChange, safeDomCall],
  );

  const execCommand = useCallback(
    (command: MarkdownFormatCommand) => {
      safeDomCall((target) => target.execCommand?.(command));
    },
    [safeDomCall],
  );

  const insertText = useCallback(
    (text: string) => {
      safeDomCall((target) => target.insertText?.(text));
    },
    [safeDomCall],
  );

  const flushMarkdown = useCallback((): Promise<string> => {
    const mergePendingIfMissing = (doc: string): string => {
      const pending = pendingAttachmentInsertRef.current;
      if (!pending || pending.docKey !== latestPayloadRef.current.docKey) {
        return doc;
      }
      pendingAttachmentInsertRef.current = null;
      if (pending.attemptedDom && doc.includes(pending.source)) {
        return doc;
      }
      const nextDoc = insertAttachmentMarkdownIntoDoc(doc, pending.source, pending.fallbackOffset);
      latestMarkdownRef.current = nextDoc;
      latestPayloadRef.current = { ...latestPayloadRef.current, doc: nextDoc };
      onChangeMarkdownRef.current?.(nextDoc);
      return nextDoc;
    };

    if (!lifecycle.domReady || !domRef.current?.requestSnapshot) {
      return Promise.resolve(mergePendingIfMissing(latestMarkdownRef.current));
    }
    requestSeqRef.current += 1;
    const requestId = `md_snap_${requestSeqRef.current}`;
    return new Promise<string>((resolve) => {
      const timeout = setTimeout(() => {
        if (snapshotResolversRef.current.has(requestId)) {
          snapshotResolversRef.current.delete(requestId);
          resolve(mergePendingIfMissing(latestMarkdownRef.current));
        }
      }, 1500);
      snapshotResolversRef.current.set(requestId, (doc) => {
        clearTimeout(timeout);
        resolve(mergePendingIfMissing(doc));
      });
      safeDomCall((target) => target.requestSnapshot?.(requestId));
    });
  }, [lifecycle.domReady, safeDomCall]);

  const requestDiagnostics = useCallback((): Promise<MarkdownDomDiagnostics | null> => {
    if (!lifecycle.domReady || !domRef.current?.requestDiagnostics) {
      return Promise.resolve(null);
    }
    requestSeqRef.current += 1;
    const requestId = `md_diag_${requestSeqRef.current}`;
    return new Promise<MarkdownDomDiagnostics | null>((resolve) => {
      const timeout = setTimeout(() => {
        if (diagnosticsResolversRef.current.has(requestId)) {
          diagnosticsResolversRef.current.delete(requestId);
          resolve(null);
        }
      }, 4000);
      diagnosticsResolversRef.current.set(requestId, (diag) => {
        clearTimeout(timeout);
        resolve(diag);
      });
      safeDomCall((target) => target.requestDiagnostics?.(requestId));
    });
  }, [lifecycle.domReady, safeDomCall]);

  const handleDismissKeyboard = useCallback(() => {
    safeDomCall((target) => target.blurEditor?.());
    Keyboard.dismiss();
  }, [safeDomCall]);

  const handleDonePress = useCallback(() => {
    void flushMarkdown().then((doc) => {
      onDone?.(doc);
    });
  }, [flushMarkdown, onDone]);

  useImperativeHandle(
    ref,
    () => ({
      loadDocument: (payload) => {
        revisionCounterRef.current = Math.max(
          revisionCounterRef.current + 1,
          payload.revision ?? revisionCounterRef.current + 1,
        );
        const switching = payload.docKey !== latestPayloadRef.current.docKey;
        if (switching) {
          pendingFocusRef.current = null;
          pendingAttachmentInsertRef.current = null;
          attachOriginRef.current = null;
          lastDomSelectionRef.current = null;
        }
        const fullPayload: MarkdownDomLoadPayload = {
          docKey: payload.docKey,
          doc: payload.doc,
          revision: payload.revision ?? revisionCounterRef.current,
          mode: payload.mode ?? mode,
          readOnly: payload.readOnly ?? readOnly,
          ...(switching
            ? openPayloadExtras(positionKeyOverride ?? mobilePositionKey(surface, payload.docKey))
            : { autoFocus: pendingFocusRef.current !== null && !(payload.readOnly ?? readOnly) }),
        };
        latestPayloadRef.current = fullPayload;
        latestMarkdownRef.current = fullPayload.doc;
        if (lifecycle.domReady) {
          pushDocumentToDom(fullPayload);
        }
      },
      execCommand,
      insertText,
      setMode,
      focus: (position) => {
        if (readOnly) return;
        if (!domReadyRef.current) {
          // The editor is still booting: queue the exact focus request until DOM_READY
          // fires, preserving it across same-document revision bumps (e.g. title commit).
          pendingFocusRef.current = { position };
          latestPayloadRef.current = { ...latestPayloadRef.current, autoFocus: true };
          return;
        }
        pendingFocusRef.current = null;
        safeDomCall((target) => target.focusEditor?.(position));
      },
      blur: () => {
        pendingFocusRef.current = null;
        if (!domReadyRef.current) {
          latestPayloadRef.current = { ...latestPayloadRef.current, autoFocus: false };
        }
        safeDomCall((target) => target.blurEditor?.());
      },
      revealSourceAt: (pos) => {
        safeDomCall((target) => target.revealSourceAt?.(pos));
      },
      flushMarkdown,
      requestDiagnostics,
      simulateComposition: (phase, text) => {
        safeDomCall((target) => target.simulateComposition?.(phase, text));
      },
      triggerAutocompleteProbe: (triggerText, keyboardInsetPx) => {
        safeDomCall((target) =>
          target.triggerAutocompleteProbe?.(triggerText, keyboardInsetPx),
        );
      },
    }),
    [
      execCommand,
      flushMarkdown,
      insertText,
      lifecycle.domReady,
      mode,
      openPayloadExtras,
      positionKeyOverride,
      pushDocumentToDom,
      readOnly,
      requestDiagnostics,
      safeDomCall,
      setMode,
      surface,
    ],
  );

  const { colors, radii, spacing, typography } = theme;

  const headerNode = showHeader ? (
    <View
      testID="md-sheet-header"
      style={[
        styles.header,
        {
          backgroundColor: colors.bgCanvas,
          paddingHorizontal: activeSurfaceMetrics.contentPaddingHorizontal,
          paddingTop:
            layout.isPhone && applyTopSafeArea
              ? Math.max(spacing.xs, insets.top)
              : spacing.sm,
          paddingBottom: spacing.sm,
        },
      ]}
    >
      <View style={styles.headerLeft}>
        {onClose ? (
          <Pressable
            testID="md-sheet-close"
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close editor"
            style={({ pressed }) => [
              styles.headerIconButton,
              {
                borderRadius: radii.sm,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <X size={20} color={colors.textSecondary} strokeWidth={2} />
          </Pressable>
        ) : null}
        <Text
          numberOfLines={1}
          style={[typography.heading, { color: colors.textPrimary, flexShrink: 1 }]}
        >
          {title}
        </Text>
      </View>

      <View style={[styles.headerRight, { gap: spacing.xs }]}>
        {/* Styled / Raw segmented toggle */}
        <View
          testID="md-sheet-mode-toggle"
          accessibilityRole="tablist"
          style={[
            styles.modeSegment,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Pressable
            testID="md-sheet-mode-styled"
            onPress={() => setMode('styled')}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === 'styled' }}
            style={[
              styles.modeOption,
              {
                borderRadius: Math.max(2, radii.sm - 2),
                backgroundColor: mode === 'styled' ? colors.bgElevated : 'transparent',
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                {
                  color: mode === 'styled' ? colors.textPrimary : colors.textSecondary,
                  fontWeight: mode === 'styled' ? '600' : '500',
                },
              ]}
            >
              Styled
            </Text>
          </Pressable>
          <Pressable
            testID="md-sheet-mode-raw"
            onPress={() => setMode('raw')}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === 'raw' }}
            style={[
              styles.modeOption,
              {
                borderRadius: Math.max(2, radii.sm - 2),
                backgroundColor: mode === 'raw' ? colors.bgElevated : 'transparent',
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                {
                  color: mode === 'raw' ? colors.textPrimary : colors.textSecondary,
                  fontWeight: mode === 'raw' ? '600' : '500',
                },
              ]}
            >
              Raw
            </Text>
          </Pressable>
        </View>

        {onDone ? (
          <Pressable
            testID="md-sheet-done"
            onPress={handleDonePress}
            accessibilityRole="button"
            accessibilityLabel="Done editing"
            style={({ pressed }) => [
              styles.doneButton,
              {
                backgroundColor: pressed ? colors.accentHover : colors.accent,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Check size={15} color={colors.accentFg} strokeWidth={2.4} />
            <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
              Done
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  ) : null;

  const linkNoticeBanner = linkNotice ? (
    <Pressable
      testID="md-link-notice"
      onPress={() => setLinkNotice(null)}
      accessibilityRole={linkNotice.tone === 'error' ? 'alert' : 'button'}
      accessibilityHint="Dismisses this message"
      accessibilityLiveRegion={linkNotice.tone === 'error' ? 'assertive' : 'polite'}
      style={[
        styles.linkNotice,
        {
          backgroundColor: linkNotice.tone === 'error' ? colors.bgElevated : colors.bgSubtle,
          borderTopColor: linkNotice.tone === 'error' ? colors.statusErr : colors.borderHairline,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.sm,
        },
      ]}
    >
      {linkNotice.tone === 'error' ? (
        <CircleAlert size={15} color={colors.statusErr} strokeWidth={2} />
      ) : null}
      <Text
        style={[
          typography.caption,
          styles.linkNoticeText,
          { color: linkNotice.tone === 'error' ? colors.statusErr : colors.textSecondary },
        ]}
      >
        {linkNotice.message}
      </Text>
      {linkNotice.tone === 'error' ? (
        <X size={14} color={colors.textMuted} strokeWidth={2} />
      ) : null}
    </Pressable>
  ) : null;

  return (
    <View
      testID={testID}
      style={[
        styles.outer,
        {
          backgroundColor: colors.bgCanvas,
        },
        style,
      ]}
    >
      <View
        testID={`md-sheet-surface-${resolvedSurface}`}
        style={[
          styles.sheetFrame,
          {
            backgroundColor: colors.bgCanvas,
            margin: 0,
            borderRadius: 0,
            borderWidth: resolvedFramed ? activeSurfaceMetrics.workSurfaceBorderWidth : 0,
            borderColor: colors.borderHairline,
          },
        ]}
      >
        <View style={styles.sheetInner}>
          {headerNode}
          {showHeader && activeSurfaceMetrics.usesHairlineDividers ? <HairlineDivider /> : null}

          <View style={styles.editorContainer}>
            <WarmDomEditorHost
              visible={visible}
              bgCanvas={themeTokens.bgCanvas}
              testID="markdown-warm-dom-host"
              style={visible ? styles.editorFill : undefined}
            >
              {lifecycle.mounted ? (
                <MarkdownEditorDom
                  ref={domRef}
                  dom={domProps}
                  themeTokensJson={themeTokensJson}
                  surface={surface}
                  initialMode={initialMode}
                  placeholder={placeholder}
                  isDev={__DEV__}
                  noteSuggestionsJson={noteSuggestionsJson}
                  taskSuggestionsJson={taskSuggestionsJson}
                  tagSuggestionsJson={tagSuggestionsJson}
                  onDomReady={handleDomReady}
                  onDocChange={handleDocChange}
                  onSnapshot={handleSnapshot}
                  onDiagnostics={handleDiagnostics}
                  onDocumentLoaded={handleDocumentLoaded}
                  onFormatStateChange={handleFormatStateChange}
                  onModeChange={handleModeChangeFromDom}
                  onOpenNote={onOpenNote}
                  onOpenTask={onOpenTask}
                  onOpenExternalLink={onOpenExternalLink}
                  onFilterTag={onFilterTag}
                  hostFeaturesJson={hostFeaturesJson}
                  supportsNoteWikilinks={supportsNoteWikilinks}
                  canAttach={canAttach}
                  onHostRequest={handleHostRequest}
                  onOpenItemLink={handleOpenItemLink}
                  onItemLinkLongPress={handleItemLinkLongPress}
                  onRequestAttach={handleRequestAttach}
                  onAttachmentCompleted={handleAttachmentCompleted}
                  onOpenAttachment={handleOpenAttachment}
                  contentMaxWidth={contentMaxWidth}
                  onSavePosition={handleSavePosition}
                />
              ) : null}
            </WarmDomEditorHost>

            {visible && !showFormattingBar ? linkNoticeBanner : null}

            {visible && showFormattingBar ? (
              <MarkdownFormattingBar
                surface={surface}
                formatState={formatState}
                onCommand={execCommand}
                onOpenItemLink={surfaceCapabilities.insertItemLink ? handleToolbarItemLink : undefined}
                onAttach={canAttach ? handleToolbarAttach : undefined}
                onDismissKeyboard={handleDismissKeyboard}
                openedOffset={resolvedToolbarOpenedOffset}
                applyBottomSafeArea={resolvedApplyBottomSafeArea}
                topSlot={linkNoticeBanner}
              />
            ) : null}
          </View>

          <MarkdownSearchSheet<ItemSearchItem>
            visible={itemSearchOpen}
            title="Link an item"
            placeholder="Search Notes, Files, Events, Emails, Contacts, Tasks…"
            emptyHint="Type to search everything in this Workspace."
            search={searchItemLinks}
            onSelect={handlePickItemLink}
            onDismiss={() => setItemSearchOpen(false)}
            testID="md-item-link-search"
          />

          <ActionSheet
            visible={itemLinkMenu !== null}
            title={itemLinkMenu?.label || 'Item link'}
            actions={[
              {
                id: 'open',
                label: 'Open',
                icon: ExternalLink,
                dismissOnPress: false,
                testID: 'md-item-link-menu-open',
                onPress: () => handleItemLinkMenuAction('open'),
              },
              ...(readOnly
                ? []
                : [
                    {
                      id: 'edit',
                      label: 'Edit link',
                      icon: Pencil,
                      dismissOnPress: false,
                      testID: 'md-item-link-menu-edit',
                      onPress: () => handleItemLinkMenuAction('edit'),
                    },
                  ]),
              {
                id: 'copy',
                label: 'Copy link',
                icon: Copy,
                dismissOnPress: false,
                testID: 'md-item-link-menu-copy',
                onPress: () => handleItemLinkMenuAction('copy'),
              },
            ]}
            onDismiss={() => setItemLinkMenu(null)}
            testID="md-item-link-menu"
          />

          <ActionSheet
            visible={attachFlow?.phase === 'menu'}
            title="Attach"
            actions={attachActions.map(
              (action): ActionSheetAction => ({
                id: action.id,
                label: action.label,
                icon: action.icon,
                dismissOnPress: false,
                testID: `md-attach-menu-${action.id}`,
                onPress: () => handleAttachAction(action.id),
              }),
            )}
            onDismiss={cancelPendingAttachment}
            testID="md-attach-menu"
          />

          <DriveFilePickerSheet
            visible={attachFlow?.phase === 'drive-browse'}
            title="Browse Drive"
            confirmLabel="Insert"
            apiClient={resolvedApiClient}
            cacheStore={resolvedCacheStore}
            isOffline={resolvedIsOffline}
            busy={driveBrowseBusy}
            errorMessage={driveBrowseError}
            onConfirm={(files) => void handlePickDriveFiles(files)}
            onDismiss={() => {
              if (!driveBrowseBusy) {
                cancelPendingAttachment();
              }
            }}
            testID="md-drive-file-picker"
          />

          <MarkdownSearchSheet<ImageSearchItem>
            visible={attachFlow?.phase === 'image-search'}
            title="Image from Drive"
            placeholder="Search Drive images…"
            initialQuery={attachFlow?.query ?? ''}
            emptyHint="Type to search images in Drive."
            search={searchDriveImages}
            onSelect={handlePickDriveImage}
            onDismiss={cancelPendingAttachment}
            testID="md-image-search"
          />
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  linkNotice: {
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  linkNoticeText: {
    flex: 1,
    minWidth: 0,
  },
  outer: {
    flex: 1,
    minHeight: 0,
  },
  sheetFrame: {
    flex: 1,
    minHeight: 0,
  },
  sheetInner: {
    flex: 1,
    minHeight: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  headerIconButton: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  modeSegment: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    padding: 2,
  },
  modeOption: {
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  doneButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  editorContainer: {
    flex: 1,
    position: 'relative',
    minHeight: 0,
  },
  editorFill: {
    flex: 1,
    paddingBottom: 46,
  },
});
