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
    const pendingInlineImagesRef = useRef<InsertInlineImagePayload[]>([]);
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

    const safeDomCall = useCallback((invoke: (target: ComposeEditorDomRef) => unknown) => {
      const target = domRef.current;
      if (!target) {
        return;
      }
      try {
        const result = invoke(target);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // Ignore transient native view detach races; next DOM_READY re-syncs state.
      }
    }, []);

    const pushDraftToDom = useCallback(
      (payload: LoadDraftPayload) => {
        safeDomCall((target) => target.loadDraft?.(JSON.stringify(payload)));
      },
      [safeDomCall],
    );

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
      if (pendingInlineImagesRef.current.length > 0) {
        const queued = pendingInlineImagesRef.current.splice(0, pendingInlineImagesRef.current.length);
        for (const item of queued) {
          safeDomCall((target) => target.insertInlineImage?.(JSON.stringify(item)));
        }
      }
    }, [lifecycle, pushDraftToDom, safeDomCall]);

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

    const execCommand = useCallback(
      (command: ComposerFormatCommand) => {
        safeDomCall((target) => target.execCommand?.(command, null));
      },
      [safeDomCall],
    );

    const setLink = useCallback(
      (href: string) => {
        safeDomCall((target) => target.setLink?.(href));
      },
      [safeDomCall],
    );

    const setSelectedImageWidth = useCallback(
      (width: number | null) => {
        safeDomCall((target) => target.setSelectedImageWidth?.(width));
      },
      [safeDomCall],
    );

    const setSelectedImagePreset = useCallback(
      (preset: InlineImageSizePreset) => {
        setSelectedImageWidth(presetWidthFor(preset));
      },
      [setSelectedImageWidth],
    );

    const setSelectedImageAlt = useCallback(
      (alt: string) => {
        safeDomCall((target) => target.setSelectedImageAlt?.(alt));
      },
      [safeDomCall],
    );

    const removeSelectedImage = useCallback(() => {
      safeDomCall((target) => target.removeSelectedImage?.());
    }, [safeDomCall]);

    const clearImageSelection = useCallback(() => {
      safeDomCall((target) => target.clearImageSelection?.());
    }, [safeDomCall]);

    const handleDismissKeyboard = useCallback(() => {
      safeDomCall((target) => target.blurEditor?.());
      Keyboard.dismiss();
    }, [safeDomCall]);

    useImperativeHandle(
      ref,
      () => ({
        loadDraft: (payload) => {
          revisionCounterRef.current += 1;
          pendingInlineImagesRef.current = [];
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
          if (!lifecycle.domReady || !domRef.current?.insertInlineImage) {
            pendingInlineImagesRef.current.push(payload);
            return;
          }
          safeDomCall((target) => target.insertInlineImage?.(JSON.stringify(payload)));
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
          safeDomCall((target) => target.updatePreviewMap?.(JSON.stringify(previewMap)));
        },
        setSelectedImagePreset,
        setSelectedImageWidth,
        setSelectedImageAlt,
        removeSelectedImage,
        clearImageSelection,
        setSignatureHtml: (signatureHtml: string | null) => {
          safeDomCall((target) => target.setSignatureHtml?.(signatureHtml));
        },
        focus: (position = 'start') => {
          safeDomCall((target) => target.focusEditor?.(position));
        },
        blur: () => {
          safeDomCall((target) => target.blurEditor?.());
        },
        selectFirstInlineImage: () => {
          safeDomCall((target) => target.selectFirstInlineImage?.());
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
            safeDomCall((target) => target.requestHtmlSnapshot?.(requestId));
          });
        },
      }),
      [
        clearImageSelection,
        execCommand,
        lifecycle.domReady,
        pushDraftToDom,
        removeSelectedImage,
        safeDomCall,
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
