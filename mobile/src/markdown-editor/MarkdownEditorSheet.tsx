import { Check, X } from 'lucide-react-native';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  WarmDomEditorHost,
  createSecureDomProps,
  useWarmDomLifecycle,
} from '@/editor-dom';
import { useResponsiveLayout } from '@/layout';
import { HairlineDivider, shadowTokenToStyle } from '@/surfaces';
import { surfaceMetrics, useTheme } from '@/theme';

import MarkdownEditorDom from './MarkdownEditorDom';
import { MarkdownFormattingBar } from './MarkdownFormattingBar';
import {
  INITIAL_MARKDOWN_FORMAT_STATE,
  resolveMarkdownDomThemeTokens,
  type EditorMode,
  type MarkdownAutocompleteSuggestions,
  type MarkdownDomDiagnostics,
  type MarkdownEditorDomRef,
  type MarkdownEditorLoadPayload,
  type MarkdownEditorMetrics,
  type MarkdownEditorSheetHandle,
  type MarkdownEditorSurface,
  type MarkdownFormatCommand,
  type MarkdownFormatState,
} from './types';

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
  readonly applyTopSafeArea?: boolean;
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
  readonly onOpenItemLink?: () => void;
  readonly onAttach?: () => void;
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
    applyTopSafeArea = true,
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
    onAttach,
    style,
    testID = 'md-editor-sheet',
  },
  ref,
) {
  const { theme } = useTheme();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));

  const domRef = useRef<MarkdownEditorDomRef | null>(null);
  const revisionCounterRef = useRef(revision ?? 1);
  const latestPayloadRef = useRef<MarkdownEditorLoadPayload>({
    docKey,
    revision: revision ?? 1,
    doc: initialMarkdown,
    mode: initialMode,
    readOnly,
  });
  const latestMarkdownRef = useRef<string>(initialMarkdown);
  const lastPropDocKeyRef = useRef(docKey);
  const lastPropRevisionRef = useRef(revision);
  const lastLocalRevisionRef = useRef(0);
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

  const resolvedSurface = layout.isPhone ? 'phone' : theme.savedSurface;
  const activeSurfaceMetrics = surfaceMetrics[resolvedSurface];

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
    (payload: MarkdownEditorLoadPayload) => {
      safeDomCall((target) => target.loadDocument?.(JSON.stringify(payload)));
    },
    [safeDomCall],
  );

  const handleRecover = useCallback(() => {
    // OS killed and recreated the WebView renderer process: automatically re-push
    // the latest React Native draft (preserving intentional empty string "").
    const base = latestPayloadRef.current;
    revisionCounterRef.current += 1;
    const recoveryPayload: MarkdownEditorLoadPayload = {
      ...base,
      revision: revisionCounterRef.current,
      doc: latestMarkdownRef.current,
      mode,
      readOnly,
    };
    latestPayloadRef.current = recoveryPayload;
    pushDocumentToDom(recoveryPayload);
  }, [mode, pushDocumentToDom, readOnly]);

  const lifecycle = useWarmDomLifecycle({
    warmImmediately,
    onRecover: handleRecover,
  });

  const handleDomReady = useCallback(() => {
    const recovered = lifecycle.notifyDomReady();
    if (!recovered) {
      pushDocumentToDom(latestPayloadRef.current);
    }
    const inset = keyboardHeight > 0 ? Math.round(keyboardHeight) : 0;
    if (inset > 0) {
      safeDomCall((target) => target.setKeyboardInset?.(inset));
    }
  }, [keyboardHeight, lifecycle, pushDocumentToDom, safeDomCall]);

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

    const incomingRevision = revision ?? revisionCounterRef.current + 1;
    revisionCounterRef.current = Math.max(revisionCounterRef.current + 1, incomingRevision);
    const nextPayload: MarkdownEditorLoadPayload = {
      docKey,
      revision: revisionCounterRef.current,
      doc: initialMarkdown,
      mode,
      readOnly,
    };
    latestPayloadRef.current = nextPayload;
    latestMarkdownRef.current = initialMarkdown;
    if (lifecycle.domReady) {
      pushDocumentToDom(nextPayload);
    }
  }, [docKey, initialMarkdown, lifecycle.domReady, mode, pushDocumentToDom, readOnly, revision]);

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
  // remaining overlap covered by keyboard + bar equals `keyboardHeight`.
  useEffect(() => {
    if (!lifecycle.domReady) return;
    const totalInset = keyboardHeight > 0 ? Math.round(keyboardHeight) : 0;
    safeDomCall((target) => target.setKeyboardInset?.(totalInset));
  }, [keyboardHeight, lifecycle.domReady, safeDomCall]);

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
    (doc: string, localRevision: number) => {
      latestMarkdownRef.current = doc;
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
    if (!lifecycle.domReady || !domRef.current?.requestSnapshot) {
      return Promise.resolve(latestMarkdownRef.current);
    }
    requestSeqRef.current += 1;
    const requestId = `md_snap_${requestSeqRef.current}`;
    return new Promise<string>((resolve) => {
      const timeout = setTimeout(() => {
        if (snapshotResolversRef.current.has(requestId)) {
          snapshotResolversRef.current.delete(requestId);
          resolve(latestMarkdownRef.current);
        }
      }, 1500);
      snapshotResolversRef.current.set(requestId, (doc) => {
        clearTimeout(timeout);
        resolve(doc);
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
        const fullPayload: MarkdownEditorLoadPayload = {
          docKey: payload.docKey,
          doc: payload.doc,
          revision: payload.revision ?? revisionCounterRef.current,
          mode: payload.mode ?? mode,
          readOnly: payload.readOnly ?? readOnly,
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
        safeDomCall((target) => target.focusEditor?.(position));
      },
      blur: () => {
        safeDomCall((target) => target.blurEditor?.());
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
      pushDocumentToDom,
      readOnly,
      requestDiagnostics,
      safeDomCall,
      setMode,
    ],
  );

  const { colors, radii, spacing, typography, shadows } = theme;
  const sheetShadow = activeSurfaceMetrics.workSurfaceUsesShadow
    ? shadowTokenToStyle(shadows.shadowSheet)
    : undefined;
  const isInsetTablet = !layout.isPhone && activeSurfaceMetrics.workSurfaceMargin > 0;
  const isCardedInset = resolvedSurface === 'inset';

  const headerNode = showHeader ? (
    <View
      testID="md-sheet-header"
      style={[
        styles.header,
        {
          backgroundColor: isCardedInset ? colors.bgElevated : colors.bgCanvas,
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

  return (
    <View
      testID={testID}
      style={[
        styles.outer,
        {
          backgroundColor: isInsetTablet ? colors.bgChrome : colors.bgCanvas,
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
            margin: isInsetTablet ? activeSurfaceMetrics.workSurfaceMargin : 0,
            borderRadius: isInsetTablet ? activeSurfaceMetrics.workSurfaceRadius : 0,
            borderWidth: activeSurfaceMetrics.workSurfaceBorderWidth,
            borderColor: colors.borderHairline,
          },
          sheetShadow,
        ]}
      >
        <View
          style={[
            styles.sheetInner,
            isInsetTablet && {
              borderRadius: activeSurfaceMetrics.workSurfaceRadius,
              overflow: 'hidden',
            },
          ]}
        >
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
                />
              ) : null}
            </WarmDomEditorHost>

            {visible && showFormattingBar ? (
              <MarkdownFormattingBar
                surface={surface}
                formatState={formatState}
                onCommand={execCommand}
                onInsertEmoji={insertText}
                onOpenItemLink={onOpenItemLink}
                onAttach={onAttach}
                onDismissKeyboard={handleDismissKeyboard}
              />
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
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
