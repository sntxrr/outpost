import { presetWidthFor, type InlineImageSizePreset } from '@outpost/mail-composer-core';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Keyboard, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import {
  WarmDomEditorHost,
  createSecureDomProps,
  resolveDomEditorThemeTokens,
  useWarmDomLifecycle,
} from '@/editor-dom';
import { useTheme } from '@/theme';

import ComposeEditorDom from './ComposeEditorDom';
import { ComposerToolbar } from './ComposerToolbar';
import {
  INITIAL_COMPOSER_TOOLBAR_STATE,
  type ComposeEditorDomRef,
  type ComposerEngineHandle,
  type ComposerEngineMetrics,
  type ComposerFormatCommand,
  type ComposerToolbarState,
  type InsertInlineImagePayload,
  type LoadDraftPayload,
  type SelectedComposerImage,
} from './types';

export interface ComposerEngineEditorProps {
  /** Whether the composer surface is currently visible (false = pre-warmed hidden host). */
  readonly visible?: boolean;
  /** Warm the WebView immediately instead of waiting for InteractionManager idle. */
  readonly warmImmediately?: boolean;
  readonly placeholder?: string;
  readonly showToolbar?: boolean;
  readonly toolbarOpenedOffset?: number;
  readonly onHtmlChange?: (html: string, revision: number) => void;
  readonly onToolbarStateChange?: (state: ComposerToolbarState) => void;
  readonly onSelectedImageChange?: (selected: SelectedComposerImage | null) => void;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onMetricsChange?: (metrics: ComposerEngineMetrics) => void;
  readonly onInsertPhoto?: () => void;
  readonly onAttach?: () => void;
  readonly onPickSignature?: () => void;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Unified Wave 1 Mail Composer Engine wrapping a single pre-warmed Expo
 * `"use dom"` Tiptap v3 editor (`ComposeEditorDom`) with a native React Native
 * `<KeyboardStickyView>` formatting & inline-image resize toolbar.
 */
export const ComposerEngineEditor = forwardRef<ComposerEngineHandle, ComposerEngineEditorProps>(
  function ComposerEngineEditor(
    {
      visible = true,
      warmImmediately = true,
      placeholder = 'Write your message',
      showToolbar = true,
      toolbarOpenedOffset = 0,
      onHtmlChange,
      onToolbarStateChange,
      onSelectedImageChange,
      onFocusChange,
      onMetricsChange,
      onInsertPhoto,
      onAttach,
      onPickSignature,
      style,
      testID = 'mail-composer-engine',
    },
    ref,
  ) {
    const { theme } = useTheme();
    const domRef = useRef<ComposeEditorDomRef | null>(null);
    const revisionCounterRef = useRef(0);
    const latestDraftRef = useRef<LoadDraftPayload | null>(null);
    const latestHtmlRef = useRef<string | null>(null);
    const snapshotResolversRef = useRef<Map<string, (html: string) => void>>(new Map());
    const snapshotSeqRef = useRef(0);

    const [toolbarState, setToolbarState] = useState<ComposerToolbarState>(
      INITIAL_COMPOSER_TOOLBAR_STATE,
    );
    const [selectedImage, setSelectedImage] = useState<SelectedComposerImage | null>(null);
    const [lastSwapLatencyMs, setLastSwapLatencyMs] = useState<number | null>(null);

    const themeTokens = useMemo(() => resolveDomEditorThemeTokens(theme), [theme]);
    const themeTokensJson = useMemo(() => JSON.stringify(themeTokens), [themeTokens]);
    const domProps = useMemo(
      () =>
        createSecureDomProps({
          bgCanvas: themeTokens.bgCanvas,
          scrollEnabled: true,
        }),
      [themeTokens.bgCanvas],
    );

    const pushDraftToDom = useCallback((payload: LoadDraftPayload) => {
      domRef.current?.loadDraft?.(JSON.stringify(payload));
    }, []);

    const handleRecover = useCallback(() => {
      // Renderer process reloaded after OS kill: re-hydrate the latest known draft automatically.
      const base = latestDraftRef.current;
      if (!base) return;
      revisionCounterRef.current += 1;
      const recoveryPayload: LoadDraftPayload = {
        ...base,
        revision: revisionCounterRef.current,
        // Preserve intentional empty body `""` instead of resurrecting stale `base.html`.
        html: latestHtmlRef.current !== null ? latestHtmlRef.current : base.html,
      };
      latestDraftRef.current = recoveryPayload;
      pushDraftToDom(recoveryPayload);
    }, [pushDraftToDom]);

    const lifecycle = useWarmDomLifecycle({
      warmImmediately,
      onRecover: handleRecover,
    });

    const handleDomReady = useCallback(() => {
      const recovered = lifecycle.notifyDomReady();
      // Only push initial draft on first mount; recovery already pushed via onRecover.
      if (!recovered && latestDraftRef.current) {
        pushDraftToDom(latestDraftRef.current);
      }
    }, [lifecycle, pushDraftToDom]);

    useEffect(() => {
      onMetricsChange?.({
        domReady: lifecycle.domReady,
        warmDurationMs: lifecycle.warmDurationMs,
        lastSwapLatencyMs,
        recoveryCount: lifecycle.recoveryCount,
      });
    }, [
      lastSwapLatencyMs,
      lifecycle.domReady,
      lifecycle.recoveryCount,
      lifecycle.warmDurationMs,
      onMetricsChange,
    ]);

    const handleHtmlChange = useCallback(
      (html: string, revision: number) => {
        latestHtmlRef.current = html;
        if (revision > revisionCounterRef.current) {
          revisionCounterRef.current = revision;
        }
        onHtmlChange?.(html, revision);
      },
      [onHtmlChange],
    );

    const handleHtmlSnapshot = useCallback((requestId: string, html: string) => {
      latestHtmlRef.current = html;
      const resolve = snapshotResolversRef.current.get(requestId);
      if (resolve) {
        snapshotResolversRef.current.delete(requestId);
        resolve(html);
      }
    }, []);

    const handleDraftLoaded = useCallback(
      (_draftKey: string, _revision: number, elapsedMs: number) => {
        setLastSwapLatencyMs(elapsedMs);
      },
      [],
    );

    const handleToolbarStateChange = useCallback(
      (stateJson: string) => {
        try {
          const parsed = JSON.parse(stateJson) as ComposerToolbarState;
          setToolbarState(parsed);
          onToolbarStateChange?.(parsed);
        } catch {
          // Ignore malformed bridge message.
        }
      },
      [onToolbarStateChange],
    );

    const handleSelectedImageChange = useCallback(
      (selectedJson: string | null) => {
        if (!selectedJson) {
          setSelectedImage(null);
          onSelectedImageChange?.(null);
          return;
        }
        try {
          const parsed = JSON.parse(selectedJson) as SelectedComposerImage;
          setSelectedImage(parsed);
          onSelectedImageChange?.(parsed);
        } catch {
          setSelectedImage(null);
          onSelectedImageChange?.(null);
        }
      },
      [onSelectedImageChange],
    );

    const execCommand = useCallback((command: ComposerFormatCommand) => {
      domRef.current?.execCommand?.(command, null);
    }, []);

    const setLink = useCallback((href: string) => {
      domRef.current?.setLink?.(href);
    }, []);

    const setSelectedImageWidth = useCallback((width: number | null) => {
      domRef.current?.setSelectedImageWidth?.(width);
    }, []);

    const setSelectedImagePreset = useCallback(
      (preset: InlineImageSizePreset) => {
        setSelectedImageWidth(presetWidthFor(preset));
      },
      [setSelectedImageWidth],
    );

    const setSelectedImageAlt = useCallback((alt: string) => {
      domRef.current?.setSelectedImageAlt?.(alt);
    }, []);

    const removeSelectedImage = useCallback(() => {
      domRef.current?.removeSelectedImage?.();
    }, []);

    const clearImageSelection = useCallback(() => {
      domRef.current?.clearImageSelection?.();
    }, []);

    const handleDismissKeyboard = useCallback(() => {
      domRef.current?.blurEditor?.();
      Keyboard.dismiss();
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        loadDraft: (payload) => {
          revisionCounterRef.current += 1;
          const fullPayload: LoadDraftPayload = {
            ...payload,
            revision: payload.revision ?? revisionCounterRef.current,
          };
          latestDraftRef.current = fullPayload;
          latestHtmlRef.current = fullPayload.html;
          if (lifecycle.domReady) {
            pushDraftToDom(fullPayload);
          }
        },
        execCommand,
        setLink,
        insertInlineImage: (payload: InsertInlineImagePayload) => {
          if (latestDraftRef.current) {
            latestDraftRef.current = {
              ...latestDraftRef.current,
              previewMap: {
                ...latestDraftRef.current.previewMap,
                [payload.src]: payload.previewDataUrl,
              },
            };
          }
          domRef.current?.insertInlineImage?.(JSON.stringify(payload));
        },
        updatePreviewMap: (previewMap: Record<string, string>) => {
          if (latestDraftRef.current) {
            latestDraftRef.current = {
              ...latestDraftRef.current,
              previewMap: {
                ...latestDraftRef.current.previewMap,
                ...previewMap,
              },
            };
          }
          domRef.current?.updatePreviewMap?.(JSON.stringify(previewMap));
        },
        setSelectedImagePreset,
        setSelectedImageWidth,
        setSelectedImageAlt,
        removeSelectedImage,
        clearImageSelection,
        setSignatureHtml: (signatureHtml: string | null) => {
          domRef.current?.setSignatureHtml?.(signatureHtml);
        },
        focus: (position = 'start') => {
          domRef.current?.focusEditor?.(position);
        },
        blur: () => {
          domRef.current?.blurEditor?.();
        },
        selectFirstInlineImage: () => {
          domRef.current?.selectFirstInlineImage?.();
        },
        flushHtml: () => {
          if (!lifecycle.domReady || !domRef.current?.requestHtmlSnapshot) {
            return Promise.resolve(latestHtmlRef.current ?? '');
          }
          snapshotSeqRef.current += 1;
          const requestId = `snap_${snapshotSeqRef.current}`;
          return new Promise<string>((resolve) => {
            const timeout = setTimeout(() => {
              if (snapshotResolversRef.current.has(requestId)) {
                snapshotResolversRef.current.delete(requestId);
                resolve(latestHtmlRef.current ?? '');
              }
            }, 1500);
            snapshotResolversRef.current.set(requestId, (html) => {
              clearTimeout(timeout);
              resolve(html);
            });
            domRef.current?.requestHtmlSnapshot?.(requestId);
          });
        },
      }),
      [
        clearImageSelection,
        execCommand,
        lifecycle.domReady,
        pushDraftToDom,
        removeSelectedImage,
        setLink,
        setSelectedImageAlt,
        setSelectedImagePreset,
        setSelectedImageWidth,
      ],
    );

    return (
      <View testID={testID} style={[styles.container, style]}>
        <WarmDomEditorHost
          visible={visible}
          bgCanvas={themeTokens.bgCanvas}
          style={visible ? styles.editorFill : undefined}
        >
          {lifecycle.mounted ? (
            <ComposeEditorDom
              ref={domRef}
              dom={domProps}
              themeTokensJson={themeTokensJson}
              placeholder={placeholder}
              isDev={__DEV__}
              onDomReady={handleDomReady}
              onHtmlChange={handleHtmlChange}
              onHtmlSnapshot={handleHtmlSnapshot}
              onDraftLoaded={handleDraftLoaded}
              onToolbarStateChange={handleToolbarStateChange}
              onSelectedImageChange={handleSelectedImageChange}
              onFocusChange={onFocusChange}
            />
          ) : null}
        </WarmDomEditorHost>

        {visible && showToolbar ? (
          <ComposerToolbar
            toolbarState={toolbarState}
            selectedImage={selectedImage}
            onCommand={execCommand}
            onSetLink={setLink}
            onInsertPhoto={onInsertPhoto}
            onAttach={onAttach}
            onPickSignature={onPickSignature}
            onDismissKeyboard={handleDismissKeyboard}
            onSelectImageWidth={(width) => setSelectedImageWidth(width)}
            onUpdateImageAlt={setSelectedImageAlt}
            onRemoveImage={removeSelectedImage}
            onClearImageSelection={clearImageSelection}
            openedOffset={toolbarOpenedOffset}
          />
        ) : null}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  container: {
    flex: 1,
    position: 'relative',
  },
  editorFill: {
    flex: 1,
    paddingBottom: 46,
  },
});
