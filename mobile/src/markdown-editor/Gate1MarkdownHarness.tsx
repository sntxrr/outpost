import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useTheme } from '@/theme';

import { MarkdownEditorSheet } from './MarkdownEditorSheet';
import { NativeMarkdownView } from './NativeMarkdownView';
import type {
  MarkdownAutocompleteSuggestions,
  MarkdownDomDiagnostics,
  MarkdownEditorMetrics,
  MarkdownEditorSheetHandle,
} from './types';

interface Gate1CheckResult {
  readonly status: 'idle' | 'pass' | 'fail';
  readonly detail: string;
}

const INITIAL_CHECK: Gate1CheckResult = { status: 'idle', detail: 'Not run yet' };

export const GATE1_SAMPLE_MARKDOWN = [
  '# Mobile Markdown Gate 1',
  '',
  'Review [[Launch Plan]] and track [[T-12|Verify IME composition]] before shipping.',
  '',
  '- [ ] Verify Styled / Raw toggle & formatting bar',
  '- [ ] Verify autocomplete >=44pt rows flip above keyboard',
  '- [x] Verify emoji data under connect-src none CSP',
  '',
  'Reference: [Outpost Docs](https://outpost.example/docs) #mobile #wave2',
].join('\n');

export const GATE1_SUGGESTIONS: MarkdownAutocompleteSuggestions = {
  notes: [
    { target: 'Launch Plan', label: 'Launch Plan', path: 'Projects/Launch Plan.md' },
    { target: 'Mobile Architecture', label: 'Mobile Architecture', path: 'Engineering/Mobile Architecture.md' },
    { target: 'Release Checklist', label: 'Release Checklist', path: 'Ops/Release Checklist.md' },
  ],
  tasks: [
    { id: 'tsk_12', ref: 'T-12', title: 'Verify IME composition on iOS & Android' },
    { id: 'tsk_18', ref: 'T-18', title: 'Audit keyboard autocomplete flip behavior' },
    { id: 'tsk_24', ref: 'T-24', title: 'Wire NativeMarkdownView into Task sheet' },
  ],
  tags: [
    { path: 'mobile', count: 14 },
    { path: 'wave2', count: 9 },
    { path: 'editor', count: 6 },
  ],
};

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/**
 * Interactive & self-verifying Gate 1b (#1116) harness running on iOS Simulator
 * and Android Emulator:
 * - C1: Warm Expo `"use dom"` CodeMirror 6 host, `connect-src 'none'` CSP,
 *       16px mobile font preserving pinch-zoom, and emojibase-data loading under CSP.
 * - C2: Styled / Raw toggle + formatting commands (`surface="task"` bar).
 * - C3: `>= 44pt` autocomplete rows flipping cleanly above the keyboard.
 * - C4: IME composition guard (no mid-composition overwrite) + NativeMarkdownView parity.
 */
export function Gate1MarkdownHarness({
  autoVerify = false,
}: {
  readonly autoVerify?: boolean;
}) {
  const { theme, mode, setMode } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const editorRef = useRef<MarkdownEditorSheetHandle | null>(null);
  const autoRunTriggeredRef = useRef(false);
  const docLoadedResolversRef = useRef<Map<string, () => void>>(new Map());

  const handleDocumentLoaded = useCallback((loadedDocKey: string) => {
    const resolve = docLoadedResolversRef.current.get(loadedDocKey);
    if (resolve) {
      docLoadedResolversRef.current.delete(loadedDocKey);
      resolve();
    }
  }, []);

  const waitForDocumentLoaded = useCallback((expectedDocKey: string): Promise<void> => {
    return new Promise<void>((resolve) => {
      docLoadedResolversRef.current.set(expectedDocKey, resolve);
    });
  }, []);

  const waitForDiagnostics = useCallback(
    async (
      predicate: (diag: MarkdownDomDiagnostics) => boolean,
      maxAttempts = 30,
    ): Promise<MarkdownDomDiagnostics | null> => {
      let last: MarkdownDomDiagnostics | null = null;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const diag = (await editorRef.current?.requestDiagnostics()) ?? null;
        last = diag;
        if (diag && predicate(diag)) {
          return diag;
        }
        await nextAnimationFrame();
      }
      return last;
    },
    [],
  );

  const [metrics, setMetrics] = useState<MarkdownEditorMetrics>({
    domReady: false,
    warmDurationMs: null,
    lastLoadLatencyMs: null,
    recoveryCount: 0,
  });
  const metricsRef = useRef<MarkdownEditorMetrics>(metrics);
  const handleMetricsChange = useCallback((next: MarkdownEditorMetrics) => {
    metricsRef.current = next;
    setMetrics(next);
  }, []);

  const [markdown, setMarkdown] = useState(GATE1_SAMPLE_MARKDOWN);
  const [showNativePreview, setShowNativePreview] = useState(false);
  const [lastLinkEvent, setLastLinkEvent] = useState<string>('none');
  const [check1, setCheck1] = useState<Gate1CheckResult>(INITIAL_CHECK);
  const [check2, setCheck2] = useState<Gate1CheckResult>(INITIAL_CHECK);
  const [check3, setCheck3] = useState<Gate1CheckResult>(INITIAL_CHECK);
  const [check4, setCheck4] = useState<Gate1CheckResult>(INITIAL_CHECK);

  const runCheck1 = useCallback(async (): Promise<{ ok: boolean; diag: MarkdownDomDiagnostics | null }> => {
    if (!metricsRef.current.domReady) {
      setCheck1({ status: 'fail', detail: 'DOM host not ready yet' });
      return { ok: false, diag: null };
    }
    const diag = await editorRef.current?.requestDiagnostics();
    if (!diag) {
      setCheck1({ status: 'fail', detail: 'Diagnostics request timed out' });
      return { ok: false, diag: null };
    }
    const cspOk = Boolean(diag.cspPolicy?.includes("connect-src 'none'"));
    const fontOk = diag.baseFontSizePx !== null && diag.baseFontSizePx >= 16;
    const zoomOk = diag.pinchZoomPreserved;
    const emojiOk = diag.emojiCount > 1000 && diag.emojiLoadError === null;
    const ok = cspOk && fontOk && zoomOk && emojiOk;
    setCheck1({
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `Platform=${Platform.OS} warm=${metricsRef.current.warmDurationMs ?? 0}ms CSP=connect-src:none font=${diag.baseFontSizePx}px zoom=ok emoji=${diag.emojiCount}`
        : `csp=${cspOk} font=${diag.baseFontSizePx} zoom=${zoomOk} emoji=${diag.emojiCount} err=${diag.emojiLoadError ?? 'none'}`,
    });
    return { ok, diag };
  }, []);

  const runCheck2 = useCallback(async (): Promise<boolean> => {
    const editor = editorRef.current;
    if (!editor) return false;
    const c2Key = `gate1-c2-${Date.now()}`;
    const loaded = waitForDocumentLoaded(c2Key);
    editor.loadDocument({
      docKey: c2Key,
      doc: 'Hello world',
      mode: 'styled',
    });
    await loaded;

    editor.setMode('raw');
    const rawDiag = await waitForDiagnostics((d) => d.mode === 'raw');
    editor.setMode('styled');
    const styledDiag = await waitForDiagnostics((d) => d.mode === 'styled');

    editor.focus('end');
    editor.insertText(' 🚀');
    editor.execCommand('bold');
    const afterEdit = await editor.flushMarkdown();
    editor.execCommand('undo');
    const afterUndo = await editor.flushMarkdown();

    const ok =
      rawDiag?.mode === 'raw' &&
      styledDiag?.mode === 'styled' &&
      afterEdit.includes('Hello world 🚀') &&
      afterUndo.length < afterEdit.length;

    setCheck2({
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `Styled↔Raw PASS, insertText+bold+undo PASS (len ${afterEdit.length} -> ${afterUndo.length})`
        : `raw=${rawDiag?.mode} styled=${styledDiag?.mode} edit="${afterEdit}" undo="${afterUndo}"`,
    });
    return ok;
  }, [waitForDiagnostics, waitForDocumentLoaded]);

  const runCheck3 = useCallback(async (): Promise<{ ok: boolean; diag: MarkdownDomDiagnostics | null }> => {
    const editor = editorRef.current;
    if (!editor) return { ok: false, diag: null };

    editor.triggerAutocompleteProbe('[[', 220);
    const diag = await waitForDiagnostics(
      (d) =>
        d.autocompleteVisible &&
        d.autocompletePlacement === 'above' &&
        (d.autocompleteOptionMinHeightPx ?? 0) >= 44,
    );

    const visible = Boolean(diag?.autocompleteVisible);
    const flippedAbove = diag?.autocompletePlacement === 'above';
    const rowHeightOk =
      diag?.autocompleteOptionMinHeightPx !== null &&
      diag?.autocompleteOptionMinHeightPx !== undefined &&
      diag.autocompleteOptionMinHeightPx >= 44;
    const aboveKeyboard =
      diag?.autocompleteBottomPx !== null &&
      diag?.autocompleteBottomPx !== undefined &&
      diag?.usableViewportBottomPx !== null &&
      diag?.usableViewportBottomPx !== undefined &&
      diag.autocompleteBottomPx <= diag.usableViewportBottomPx;

    const ok = visible && flippedAbove && rowHeightOk && aboveKeyboard;
    setCheck3({
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `Autocomplete flipped ABOVE keyboard (row=${diag?.autocompleteOptionMinHeightPx}px >=44px, bottom=${diag?.autocompleteBottomPx}px <= usable=${diag?.usableViewportBottomPx}px)`
        : `visible=${visible} placement=${diag?.autocompletePlacement} row=${diag?.autocompleteOptionMinHeightPx}px bottom=${diag?.autocompleteBottomPx}px usable=${diag?.usableViewportBottomPx}px`,
    });
    return { ok, diag: diag ?? null };
  }, [waitForDiagnostics]);

  const runCheck4 = useCallback(async (): Promise<boolean> => {
    const editor = editorRef.current;
    if (!editor) return false;
    const docKey = `gate1-ime-${Date.now()}`;
    const loaded = waitForDocumentLoaded(docKey);
    editor.loadDocument({ docKey, doc: 'IME: ', revision: 1, mode: 'styled' });
    await loaded;

    // Dispatch real DOM CompositionEvent('compositionstart') on view.contentDOM so
    // CodeMirror 6 sets view.compositionStarted / view.composing and holds incoming syncs.
    editor.focus('end');
    editor.simulateComposition('start');
    editor.loadDocument({ docKey, doc: 'REMOTE_OVERWRITE_DURING_IME', revision: 2 });
    const midDiag = await waitForDiagnostics((d) => d.viewComposing && d.composing);
    const heldDuringIme =
      Boolean(midDiag?.viewComposing) &&
      Boolean(midDiag?.composing) &&
      midDiag?.doc === 'IME: ';

    // Dispatch real DOM CompositionEvent('compositionend') with CJK text; deferred update
    // flushes cleanly only after CodeMirror clears view.composing / view.compositionStarted.
    editor.simulateComposition('end', '日本語テスト');
    const finalDiag = await waitForDiagnostics(
      (d) => !d.viewComposing && !d.composing && d.doc === 'REMOTE_OVERWRITE_DURING_IME',
    );
    const restoredAfterIme =
      finalDiag?.viewComposing === false &&
      finalDiag?.composing === false &&
      finalDiag?.doc === 'REMOTE_OVERWRITE_DURING_IME';

    // Restore interactive sample document for manual inspection.
    editor.loadDocument({
      docKey: 'gate1-interactive',
      doc: GATE1_SAMPLE_MARKDOWN,
      revision: 1,
      mode: 'styled',
    });

    const ok = heldDuringIme && restoredAfterIme;
    setCheck4({
      status: ok ? 'pass' : 'fail',
      detail: ok
        ? `IME CompositionEvent PASS (view.composing=true held external rev, flushed cleanly after compositionend)`
        : `heldDuringIme=${heldDuringIme} (midDoc="${midDiag?.doc}", viewComposing=${midDiag?.viewComposing}, composing=${midDiag?.composing}) restored=${restoredAfterIme} (finalDoc="${finalDiag?.doc}")`,
    });
    return ok;
  }, [waitForDiagnostics, waitForDocumentLoaded]);

  const runAllChecks = useCallback(async () => {
    const c1 = await runCheck1();
    const c2 = await runCheck2();
    const c3 = await runCheck3();
    const c4 = await runCheck4();
    console.log(
      'GATE1_MARKDOWN_VERIFICATION_REPORT',
      JSON.stringify({
        platform: Platform.OS,
        ok: c1.ok && c2 && c3.ok && c4,
        check1: c1.ok,
        check2: c2,
        check3: c3.ok,
        check4: c4,
        cspPolicy: c1.diag?.cspPolicy ?? null,
        baseFontSizePx: c1.diag?.baseFontSizePx ?? null,
        pinchZoomPreserved: c1.diag?.pinchZoomPreserved ?? null,
        emojiCount: c1.diag?.emojiCount ?? 0,
        emojiLoadError: c1.diag?.emojiLoadError ?? null,
        autocompletePlacement: c3.diag?.autocompletePlacement ?? null,
        autocompleteOptionMinHeightPx: c3.diag?.autocompleteOptionMinHeightPx ?? null,
        warmDurationMs: metricsRef.current.warmDurationMs,
        recoveryCount: metricsRef.current.recoveryCount,
      }),
    );
  }, [runCheck1, runCheck2, runCheck3, runCheck4]);

  useEffect(() => {
    if (autoVerify && metrics.domReady && !autoRunTriggeredRef.current) {
      autoRunTriggeredRef.current = true;
      void runAllChecks();
    }
  }, [autoVerify, metrics.domReady, runAllChecks]);

  const badgeColor = (status: Gate1CheckResult['status']) =>
    status === 'pass'
      ? colors.statusOk
      : status === 'fail'
        ? colors.statusErr
        : colors.textMuted;

  return (
    <SafeAreaView
      edges={['top', 'left', 'right']}
      style={[styles.safe, { backgroundColor: colors.bgChrome }]}
    >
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
          <Text style={[typography.heading, { color: colors.textPrimary }]}>
            Gate 1b · CodeMirror 6 Expo DOM
          </Text>
          <View style={styles.headerActions}>
            <Pressable
              testID="gate1-preview-toggle"
              onPress={() => setShowNativePreview((prev) => !prev)}
              style={[
                styles.chip,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: showNativePreview ? colors.selectionBg : colors.bgSubtle,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text
                style={[
                  typography.caption,
                  { color: showNativePreview ? colors.accentText : colors.textPrimary },
                ]}
              >
                {showNativePreview ? 'Editor' : 'Native View'}
              </Text>
            </Pressable>
            <Pressable
              testID="gate1-theme-toggle"
              onPress={() => setMode(mode === 'dark' ? 'light' : 'dark')}
              style={[
                styles.chip,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                {theme.colorMode === 'dark' ? 'Dark' : 'Light'}
              </Text>
            </Pressable>
          </View>
        </View>

        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          {metrics.domReady
            ? `Warm host ready (${metrics.warmDurationMs ?? 0}ms) · Recoveries: ${metrics.recoveryCount} · Last link: ${lastLinkEvent}`
            : 'Warming CodeMirror 6 Expo DOM host…'}
        </Text>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={[styles.buttonRow, { gap: spacing.xs }]}
        >
          <Pressable
            testID="gate1-run-all"
            onPress={() => {
              void runAllChecks();
            }}
            style={[styles.actionChip, { backgroundColor: colors.accent, borderRadius: radii.sm }]}
          >
            <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
              Run All 4 Checks
            </Text>
          </Pressable>
          <Pressable
            testID="gate1-probe-wikilink"
            onPress={() => editorRef.current?.triggerAutocompleteProbe('[[', 340)}
            style={[
              styles.actionChip,
              {
                borderColor: colors.borderHairline,
                borderWidth: 1,
                backgroundColor: colors.bgElevated,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textPrimary }]}>Probe [[</Text>
          </Pressable>
          <Pressable
            testID="gate1-probe-task"
            onPress={() => editorRef.current?.triggerAutocompleteProbe('[[T-', 340)}
            style={[
              styles.actionChip,
              {
                borderColor: colors.borderHairline,
                borderWidth: 1,
                backgroundColor: colors.bgElevated,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textPrimary }]}>Probe [[T-</Text>
          </Pressable>
          <Pressable
            testID="gate1-probe-tag"
            onPress={() => editorRef.current?.triggerAutocompleteProbe('#m', 340)}
            style={[
              styles.actionChip,
              {
                borderColor: colors.borderHairline,
                borderWidth: 1,
                backgroundColor: colors.bgElevated,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textPrimary }]}>Probe #tag</Text>
          </Pressable>
          <Pressable
            testID="gate1-probe-emoji"
            onPress={() => editorRef.current?.triggerAutocompleteProbe(':rock', 340)}
            style={[
              styles.actionChip,
              {
                borderColor: colors.borderHairline,
                borderWidth: 1,
                backgroundColor: colors.bgElevated,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textPrimary }]}>Probe :emoji:</Text>
          </Pressable>
        </ScrollView>

        <View
          testID="gate1-status-panel"
          style={[
            styles.statusPanel,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Text numberOfLines={2} style={[typography.caption, { color: badgeColor(check1.status) }]}>
            C1 [{check1.status.toUpperCase()}]: {check1.detail}
          </Text>
          <Text numberOfLines={2} style={[typography.caption, { color: badgeColor(check2.status) }]}>
            C2 [{check2.status.toUpperCase()}]: {check2.detail}
          </Text>
          <Text numberOfLines={2} style={[typography.caption, { color: badgeColor(check3.status) }]}>
            C3 [{check3.status.toUpperCase()}]: {check3.detail}
          </Text>
          <Text numberOfLines={2} style={[typography.caption, { color: badgeColor(check4.status) }]}>
            C4 [{check4.status.toUpperCase()}]: {check4.detail}
          </Text>
        </View>
      </View>

      {showNativePreview ? (
        <ScrollView
          testID="gate1-native-preview-scroll"
          style={[styles.nativePreview, { backgroundColor: colors.bgCanvas }]}
          contentContainerStyle={{ padding: spacing.md }}
        >
          <NativeMarkdownView
            markdown={markdown}
            onChangeMarkdown={setMarkdown}
            onPressNoteLink={(target) => setLastLinkEvent(`note:${target}`)}
            onPressTaskLink={(ref) => setLastLinkEvent(`task:${ref}`)}
            onPressExternalLink={(href) => setLastLinkEvent(`ext:${href}`)}
            onPressTag={(tag) => setLastLinkEvent(`tag:#${tag}`)}
          />
        </ScrollView>
      ) : (
        <MarkdownEditorSheet
          ref={editorRef}
          visible
          warmImmediately
          docKey="gate1-interactive"
          title="Task Description"
          applyTopSafeArea={false}
          initialMarkdown={markdown}
          surface="task"
          autocompleteSuggestions={GATE1_SUGGESTIONS}
          onChangeMarkdown={setMarkdown}
          onDocumentLoaded={handleDocumentLoaded}
          onMetricsChange={handleMetricsChange}
          onOpenNote={(id) => setLastLinkEvent(`note:${id}`)}
          onOpenTask={(ref) => setLastLinkEvent(`task:${ref}`)}
          onOpenExternalLink={(href) => setLastLinkEvent(`ext:${href}`)}
          onFilterTag={(tag) => setLastLinkEvent(`tag:#${tag}`)}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    borderBottomWidth: 1,
    paddingVertical: 8,
    gap: 6,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  chip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  buttonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 2,
  },
  actionChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  statusPanel: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 2,
  },
  nativePreview: {
    flex: 1,
  },
});
