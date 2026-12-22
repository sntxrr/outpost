import { createOutpostClient, type components } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Platform, StyleSheet } from 'react-native';
import * as KeyboardController from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  BottomChromeInsetOffset,
  BottomChromeInsetProvider,
  type BottomChromeInsetStore,
} from '@/layout';
import { closeAllOverlayDetails, getOverlayDetailStack } from '@/navigation';
import { resetToastStore } from '@/surfaces';
import { getToastSnapshot } from '@/surfaces/toast-store';

import {
  ThemeProvider,
  fontFamilies,
  resolveTheme,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import {
  MIN_AUTOCOMPLETE_ROW_HEIGHT,
  computeAutocompletePlacement,
} from './autocomplete-position';
import { Gate1MarkdownHarness } from './Gate1MarkdownHarness';
import * as MarkdownEditorBarrel from './index';
import { parseInlineMarkdown, parseNativeMarkdownBlocks, toggleChecklistAtLine } from './markdown-parser';
import { IOS_MODAL_DISMISS_HANDOFF_MS, MarkdownEditorSheet } from './MarkdownEditorSheet';
import { MarkdownFormattingBar } from './MarkdownFormattingBar';
import { NativeMarkdownView } from './NativeMarkdownView';
import {
  INITIAL_MARKDOWN_FORMAT_STATE,
  resolveMarkdownDomThemeTokens,
  type EditorMode,
  type MarkdownEditorDomRef,
  type MarkdownEditorMetrics,
  type MarkdownEditorSheetHandle,
} from './types';

interface MockDomCallLog {
  readonly loadDocument: string[];
  readonly execCommand: string[];
  readonly insertText: string[];
  readonly setMode: string[];
  readonly setReadOnly: boolean[];
  readonly setKeyboardInset: number[];
  readonly focusEditor: (string | undefined)[];
  readonly blurEditor: number;
  readonly requestSnapshot: string[];
  readonly simulateComposition: { phase: string; text?: string }[];
  readonly hostResponses: { requestId: string; responseJson: string }[];
  readonly revealSourceAt: number[];
  readonly completeAttachment: { token: string; source: string; fallbackOffset?: number }[];
  readonly insertItemLink: { candidate: unknown; siblings: unknown }[];
}

interface MockDomHarness {
  lastProps: Record<string, unknown> | null;
  deferDomReady: boolean;
  calls: MockDomCallLog;
  triggerDomReady: () => void;
  triggerDocChange: (doc: string, localRevision: number) => void;
  triggerFormatState: (stateJson: string) => void;
  triggerModeChangeFromDom: (mode: EditorMode) => void;
  triggerAttachmentCompleted: (token: string, applied: boolean) => void;
  currentDoc: string;
}

const mockDomHarness: MockDomHarness = {
  lastProps: null,
  deferDomReady: false,
  calls: {
    loadDocument: [],
    execCommand: [],
    insertText: [],
    setMode: [],
    setReadOnly: [],
    setKeyboardInset: [],
    focusEditor: [],
    blurEditor: 0,
    requestSnapshot: [],
    simulateComposition: [],
    hostResponses: [],
    revealSourceAt: [],
    completeAttachment: [],
    insertItemLink: [],
  },
  triggerDomReady: () => undefined,
  triggerDocChange: () => undefined,
  triggerFormatState: () => undefined,
  triggerModeChangeFromDom: () => undefined,
  triggerAttachmentCompleted: () => undefined,
  currentDoc: '',
};

jest.mock('./MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native') as typeof import('react-native');

  const MockMarkdownEditorDom = ReactMod.forwardRef<
    MarkdownEditorDomRef,
    {
      readonly dom?: Record<string, unknown>;
      readonly themeTokensJson: string;
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
      readonly onFormatStateChange: (stateJson: string) => void;
      readonly onModeChange?: (mode: EditorMode) => void;
      readonly onDocumentLoaded?: (docKey: string, revision: number, elapsedMs: number) => void;
      readonly onAttachmentCompleted?: (token: string, applied: boolean) => void;
    }
  >(function MockMarkdownEditorDom(props, ref) {
    mockDomHarness.lastProps = props as unknown as Record<string, unknown>;
    mockDomHarness.triggerDomReady = props.onDomReady;
    mockDomHarness.triggerDocChange = (doc: string, localRevision: number) => {
      mockDomHarness.currentDoc = doc;
      props.onDocChange(doc, localRevision);
    };
    mockDomHarness.triggerFormatState = props.onFormatStateChange;
    mockDomHarness.triggerModeChangeFromDom = (mode: EditorMode) => {
      props.onModeChange?.(mode);
    };
    mockDomHarness.triggerAttachmentCompleted = (token: string, applied: boolean) => {
      props.onAttachmentCompleted?.(token, applied);
    };

    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson) => {
        if (typeof payloadJson === 'string') {
          mockDomHarness.calls.loadDocument.push(payloadJson);
          try {
            const parsed = JSON.parse(payloadJson) as {
              docKey?: string;
              revision?: number;
              doc?: string;
            };
            if (typeof parsed.doc === 'string') {
              mockDomHarness.currentDoc = parsed.doc;
            }
            if (parsed.docKey) {
              props.onDocumentLoaded?.(parsed.docKey, parsed.revision ?? 1, 1);
            }
          } catch {
            // ignore
          }
        }
      },
      execCommand: (cmd) => {
        if (typeof cmd === 'string') {
          mockDomHarness.calls.execCommand.push(cmd);
        }
      },
      insertText: (text) => {
        if (typeof text === 'string') {
          mockDomHarness.calls.insertText.push(text);
        }
      },
      setMode: (mode) => {
        if (typeof mode === 'string') {
          mockDomHarness.calls.setMode.push(mode);
          props.onModeChange?.(mode as EditorMode);
        }
      },
      setReadOnly: (nextReadOnly) => {
        if (typeof nextReadOnly === 'boolean') {
          mockDomHarness.calls.setReadOnly.push(nextReadOnly);
        }
      },
      setKeyboardInset: (insetPx) => {
        if (typeof insetPx === 'number') {
          mockDomHarness.calls.setKeyboardInset.push(insetPx);
        }
      },
      focusEditor: (position) => {
        mockDomHarness.calls.focusEditor.push(typeof position === 'string' ? position : undefined);
      },
      blurEditor: () => {
        (mockDomHarness.calls as { blurEditor: number }).blurEditor += 1;
      },
      requestSnapshot: (requestId) => {
        if (typeof requestId === 'string') {
          mockDomHarness.calls.requestSnapshot.push(requestId);
          props.onSnapshot(requestId, mockDomHarness.currentDoc);
        }
      },
      requestDiagnostics: () => undefined,
      simulateComposition: (phase, text) => {
        if (typeof phase === 'string') {
          mockDomHarness.calls.simulateComposition.push({
            phase,
            ...(typeof text === 'string' ? { text } : {}),
          });
        }
      },
      triggerAutocompleteProbe: () => undefined,
      deliverHostResponse: (requestId, responseJson) => {
        if (typeof requestId === 'string' && typeof responseJson === 'string') {
          mockDomHarness.calls.hostResponses.push({ requestId, responseJson });
        }
      },
      completeAttachment: (token, source, fallbackOffset) => {
        if (typeof token === 'string' && typeof source === 'string') {
          mockDomHarness.calls.completeAttachment.push({
            token,
            source,
            ...(typeof fallbackOffset === 'number' ? { fallbackOffset } : {}),
          });
        }
      },
      beginAttachmentAtCursor: () => undefined,
      insertItemLink: (candidateJson, siblingsJson) => {
        if (typeof candidateJson === 'string') {
          mockDomHarness.calls.insertItemLink.push({
            candidate: JSON.parse(candidateJson),
            siblings: typeof siblingsJson === 'string' ? JSON.parse(siblingsJson) : null,
          });
        }
      },
      openItemLinkPicker: () => undefined,
      revealSourceAt: (pos) => {
        if (typeof pos === 'number') mockDomHarness.calls.revealSourceAt.push(pos);
      },
    }));

    ReactMod.useEffect(() => {
      if (!mockDomHarness.deferDomReady) {
        props.onDomReady();
      }
    }, []);

    return ReactMod.createElement(View, { testID: 'mock-markdown-editor-dom' });
  });

  return {
    __esModule: true,
    default: MockMarkdownEditorDom,
  };
});

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

function TestProviders({
  children,
  mode = 'light',
  surface = 'flat',
  metrics = INITIAL_METRICS,
}: {
  readonly children: React.ReactNode;
  readonly mode?: ResolvedColorMode;
  readonly surface?: SurfaceStyle;
  readonly metrics?: typeof INITIAL_METRICS;
}) {
  return (
    <SafeAreaProvider initialMetrics={metrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
        {children}
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

describe('keyboard-safe autocomplete placement (>= 44pt rows)', () => {
  it('places suggestions below the cursor when room above the keyboard is ample', () => {
    const placement = computeAutocompletePlacement({
      viewportHeight: 800,
      keyboardInset: 320,
      cursorTop: 120,
      cursorBottom: 144,
      itemCount: 4,
    });

    expect(placement.placement).toBe('below');
    expect(placement.rowHeight).toBeGreaterThanOrEqual(MIN_AUTOCOMPLETE_ROW_HEIGHT);
    expect(placement.rowHeight).toBeGreaterThanOrEqual(44);
    expect(placement.top).toBeGreaterThanOrEqual(144);
    expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(800 - 320);
  });

  it('flips suggestions cleanly above the cursor when the cursor sits near the keyboard', () => {
    const placement = computeAutocompletePlacement({
      viewportHeight: 800,
      keyboardInset: 340,
      cursorTop: 410,
      cursorBottom: 434,
      itemCount: 5,
    });

    expect(placement.placement).toBe('above');
    expect(placement.rowHeight).toBeGreaterThanOrEqual(44);
    expect(placement.top).toBeGreaterThanOrEqual(8);
    expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(410);
  });

  it('enforces >= 44pt minimum row height even if caller passes a smaller value', () => {
    const placement = computeAutocompletePlacement({
      viewportHeight: 667,
      keyboardInset: 300,
      cursorTop: 310,
      cursorBottom: 332,
      itemCount: 3,
      rowHeight: 28,
    });

    expect(placement.rowHeight).toBe(44);
    expect(placement.placement).toBe('above');
    expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(310);
  });

  it('keeps flipped popup strictly above the keyboard even if the cursor scrolled below usableBottom', () => {
    const placement = computeAutocompletePlacement({
      viewportHeight: 600,
      keyboardInset: 340,
      cursorTop: 520,
      cursorBottom: 544,
      itemCount: 5,
    });

    expect(placement.placement).toBe('above');
    expect(placement.top).toBeGreaterThanOrEqual(8);
    expect(placement.top + placement.maxHeight).toBeLessThanOrEqual(600 - 340);
  });
});

describe('NativeMarkdownView (zero-WebView native RN Markdown renderer)', () => {
  it('keeps single line breaks inside a paragraph and shows extra blank lines as space', async () => {
    const markdown = 'Line one\nLine two\n\n\n\nAfter a gap\n- item\n\nTail\n\n';
    const blocks = parseNativeMarkdownBlocks(markdown);
    expect(blocks.map((block) => block.kind)).toEqual(['paragraph', 'blank', 'paragraph', 'bullet', 'blank', 'paragraph']);
    expect(blocks[1]).toMatchObject({ kind: 'blank', lines: 3, lineIndex: 2 });
    expect(blocks[4]).toMatchObject({ kind: 'blank', lines: 1 });
    // Trailing blank lines add nothing; leading ones neither.
    expect(parseNativeMarkdownBlocks('\n\nHello\n\n\n').map((b) => b.kind)).toEqual(['paragraph']);

    await render(
      <TestProviders>
        <NativeMarkdownView markdown={markdown} testID="native-md-breaks" />
      </TestProviders>,
    );
    expect(screen.getByText('Line one\nLine two')).toBeTruthy();
    const spacer = screen.getByTestId('native-md-blank-2', { includeHiddenElements: true });
    // Three blank lines read as three empty lines (body line height 22).
    expect(spacer.props.style).toEqual(expect.objectContaining({ height: 66 }));
  });

  it('renders headings, bullets, numbered lists, quotes, code, interactive checkboxes, and tappable links', async () => {
    const onToggleCheckbox = jest.fn();
    const onChangeMarkdown = jest.fn();
    const onPressNoteLink = jest.fn();
    const onPressTaskLink = jest.fn();
    const onPressExternalLink = jest.fn();

    const sampleMarkdown = [
      '# Release Notes',
      '',
      '- Ship [[Launch Plan]] before Friday',
      '- Follow up on [[T-12|Fix swipe bug]]',
      '1. Check [Outpost Docs](https://outpost.example/docs)',
      '2. Ignore [Unsafe](javascript:alert(1))',
      '- [ ] Verify iOS Simulator',
      '- [x] Verify Android Emulator',
      '> Calm, cohesive mobile experience',
      '```ts',
      'const ready = true;',
      '```',
    ].join('\n');

    await render(
      <TestProviders>
        <NativeMarkdownView
          markdown={sampleMarkdown}
          onToggleCheckbox={onToggleCheckbox}
          onChangeMarkdown={onChangeMarkdown}
          onPressNoteLink={onPressNoteLink}
          onPressTaskLink={onPressTaskLink}
          onPressExternalLink={onPressExternalLink}
        />
      </TestProviders>,
    );

    expect(screen.getByText('Release Notes')).toBeTruthy();
    expect(screen.getByText('const ready = true;')).toBeTruthy();

    // Toggle unchecked checklist item (line index 6) -> checked
    const uncheckedBox = screen.getByTestId('native-md-checkbox-6');
    expect(uncheckedBox.props.accessibilityState?.checked).toBe(false);
    // ~22px visual checkbox inside a ~40x40px tap target (22 + 9*2 = 40)
    const checkboxStyle = StyleSheet.flatten(uncheckedBox.props.style);
    expect(checkboxStyle.width).toBe(22);
    expect(checkboxStyle.height).toBe(22);
    expect(uncheckedBox.props.hitSlop).toBe(9);
    await fireEvent.press(uncheckedBox);
    expect(onToggleCheckbox).toHaveBeenCalledWith(
      6,
      true,
      expect.stringContaining('- [x] Verify iOS Simulator'),
    );
    expect(onChangeMarkdown).toHaveBeenCalledWith(
      expect.stringContaining('- [x] Verify iOS Simulator'),
    );

    // Toggle checked checklist item (line index 7) -> unchecked
    const checkedBox = screen.getByTestId('native-md-checkbox-7');
    expect(checkedBox.props.accessibilityState?.checked).toBe(true);
    await fireEvent.press(checkedBox);
    expect(onToggleCheckbox).toHaveBeenCalledWith(
      7,
      false,
      expect.stringContaining('- [ ] Verify Android Emulator'),
    );

    // Tappable [[Note]] wikilink
    await fireEvent.press(screen.getByTestId('native-md-note-link-Launch Plan'));
    expect(onPressNoteLink).toHaveBeenCalledWith('Launch Plan', undefined);

    // Tappable [[T-12|Fix swipe bug]] task link
    await fireEvent.press(screen.getByTestId('native-md-task-link-T-12'));
    expect(onPressTaskLink).toHaveBeenCalledWith('T-12', 'Fix swipe bug');

    // Tappable safe external link
    await fireEvent.press(screen.getByTestId('native-md-external-link-https://outpost.example/docs'));
    expect(onPressExternalLink).toHaveBeenCalledWith('https://outpost.example/docs');

    // Dangerous javascript: link must NOT render as an interactive external link
    expect(screen.queryByTestId('native-md-external-link-javascript:alert(1)')).toBeNull();
  });

  it('keeps screen-reader focus on individual checkboxes/links, exposes item text in checkbox labels, and uses static Inter bold fonts for iOS', async () => {
    const onPressBody = jest.fn();
    await render(
      <TestProviders>
        <NativeMarkdownView
          markdown={'# Bold Heading\n\nShip **bold text** now\n- [ ] Verify iOS Simulator\n- [x] Verify Android Emulator'}
          onChangeMarkdown={jest.fn()}
          onPressBody={onPressBody}
        />
      </TestProviders>,
    );

    // Outer onPressBody wrapper must NOT swallow VoiceOver/TalkBack focus for inner controls
    const bodyPressable = screen.getByTestId('native-markdown-view-body-pressable');
    expect(bodyPressable.props.accessible).toBe(false);

    // Checkboxes expose descriptive item text + completion state
    expect(screen.getByTestId('native-md-checkbox-3').props.accessibilityLabel).toBe(
      'Verify iOS Simulator, not completed',
    );
    expect(screen.getByTestId('native-md-checkbox-4').props.accessibilityLabel).toBe(
      'Verify Android Emulator, completed',
    );

    // Headings and bold inline spans use static Inter bold font family (iOS ignores fontWeight on Inter_400Regular)
    const headingEl = screen.getByText('Bold Heading');
    const headingStyles = Array.isArray(headingEl.props.style)
      ? Object.assign({}, ...headingEl.props.style.filter(Boolean))
      : headingEl.props.style;
    expect(headingStyles.fontFamily).toBe(fontFamilies.sans.bold);

    const boldEl = screen.getByText('bold text');
    const boldStyles = Array.isArray(boldEl.props.style)
      ? Object.assign({}, ...boldEl.props.style.filter(Boolean))
      : boldEl.props.style;
    expect(boldStyles.fontFamily).toBe(fontFamilies.sans.bold);
  });

  it('preserves mixed CRLF/LF endings and exact checkbox whitespace, and handles inline edge cases', () => {
    // Mixed CRLF/LF + indented tab prefix + multi-space after ]
    const mixed = '# Title\r\n\t- [ ]   Indented task\r\n- [x] LF task\nTail line';
    const toggled1 = toggleChecklistAtLine(mixed, 1);
    expect(toggled1).toBe('# Title\r\n\t- [x]   Indented task\r\n- [x] LF task\nTail line');
    const toggled2 = toggleChecklistAtLine(toggled1, 2);
    expect(toggled2).toBe('# Title\r\n\t- [x]   Indented task\r\n- [ ] LF task\nTail line');

    // snake_case_name must NOT be italicized
    const snakeNodes = parseInlineMarkdown('Keep snake_case_name and _real italic_ distinct');
    expect(snakeNodes.some((n) => n.kind === 'italic')).toBe(true);
    expect(
      snakeNodes.some(
        (n) =>
          n.kind === 'italic' &&
          n.children.some((c) => c.kind === 'text' && c.text.includes('case')),
      ),
    ).toBe(false);

    // All-digit #42 must NOT become a tag pill, while #wave2 does
    const tagNodes = parseInlineMarkdown('Issue #42 tracked under #wave2');
    expect(tagNodes.filter((n) => n.kind === 'tag')).toEqual([{ kind: 'tag', tag: 'wave2' }]);

    // Balanced parentheses in Markdown URLs work cleanly
    const wikiNodes = parseInlineMarkdown(
      'See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) for details',
    );
    expect(wikiNodes).toContainEqual({
      kind: 'externalLink',
      href: 'https://en.wikipedia.org/wiki/Foo_(bar)',
      label: 'Foo',
    });
  });
});

describe('MarkdownFormattingBar (<KeyboardStickyView> formatting bar)', () => {
  it('exposes the unified formatting bar on surface="task" (including Table and HR, omitting only @ Item Link and Attach)', async () => {
    const onCommand = jest.fn();
    const onAttach = jest.fn();
    const onOpenItemLink = jest.fn();
    const onDismissKeyboard = jest.fn();

    await render(
      <TestProviders>
        <MarkdownFormattingBar
          surface="task"
          formatState={{
            ...INITIAL_MARKDOWN_FORMAT_STATE,
            canUndo: true,
            canRedo: true,
            canIndent: true,
            canOutdent: true,
          }}
          onCommand={onCommand}
          onOpenItemLink={onOpenItemLink}
          onAttach={onAttach}
          onDismissKeyboard={onDismissKeyboard}
        />
      </TestProviders>,
    );

    // Hidden on Task descriptions: @ Item Link (Contacts-only per ADR-0030) and Attach (non-file-backed)
    expect(screen.queryByTestId('md-tool-itemLink')).toBeNull();
    expect(screen.queryByTestId('md-tool-attach')).toBeNull();
    // Removed everywhere (`:emoji:` shortcodes still work in the editor itself)
    expect(screen.queryByTestId('md-tool-undo')).toBeNull();
    expect(screen.queryByTestId('md-tool-redo')).toBeNull();
    expect(screen.queryByTestId('md-tool-emoji')).toBeNull();
    expect(screen.queryByTestId('md-emoji-tray')).toBeNull();

    // Text Style (Aa), Bold, Italic, Checklist, Indent, Outdent, Link, Table, HR, Dismiss
    await fireEvent.press(screen.getByTestId('md-tool-bold'));
    await fireEvent.press(screen.getByTestId('md-tool-italic'));
    await fireEvent.press(screen.getByTestId('md-tool-checklist'));
    await fireEvent.press(screen.getByTestId('md-tool-indent'));
    await fireEvent.press(screen.getByTestId('md-tool-outdent'));
    await fireEvent.press(screen.getByTestId('md-tool-link'));
    await fireEvent.press(screen.getByTestId('md-tool-table'));
    await fireEvent.press(screen.getByTestId('md-tool-horizontalRule'));

    // Text Style (Aa) opens style picker and dispatches block/inline style commands
    expect(screen.queryByTestId('md-text-style-tray')).toBeNull();
    await fireEvent.press(screen.getByTestId('md-tool-textStyle'));
    expect(screen.getByTestId('md-text-style-tray')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('md-style-heading'));
    expect(screen.queryByTestId('md-text-style-tray')).toBeNull();

    expect(onCommand.mock.calls.map(([cmd]) => cmd)).toEqual([
      'bold',
      'italic',
      'checklist',
      'indent',
      'outdent',
      'link',
      'table',
      'horizontalRule',
      'heading',
    ]);

    await fireEvent.press(screen.getByTestId('md-tool-dismiss-keyboard'));
    expect(onDismissKeyboard).toHaveBeenCalledTimes(1);
    expect(onOpenItemLink).not.toHaveBeenCalled();
    expect(onAttach).not.toHaveBeenCalled();
  });

  it.each([
    { surface: 'note' as const, expectsItemLink: true, expectsAttach: true },
    { surface: 'drive' as const, expectsItemLink: true, expectsAttach: true },
    { surface: 'scratchpad' as const, expectsItemLink: true, expectsAttach: false },
    { surface: 'workbench' as const, expectsItemLink: true, expectsAttach: false },
    { surface: 'task' as const, expectsItemLink: false, expectsAttach: false },
  ])(
    'enforces formatting bar parity on surface="$surface" (Attach strictly file-backed)',
    async ({ surface, expectsItemLink, expectsAttach }) => {
      const onCommand = jest.fn();
      const onOpenItemLink = jest.fn();
      const onAttach = jest.fn();

      await render(
        <TestProviders>
          <MarkdownFormattingBar
            surface={surface}
            formatState={{
              ...INITIAL_MARKDOWN_FORMAT_STATE,
              canIndent: true,
              canOutdent: true,
            }}
            onCommand={onCommand}
            onOpenItemLink={onOpenItemLink}
            onAttach={onAttach}
            onDismissKeyboard={jest.fn()}
          />
        </TestProviders>,
      );

      // Shared core controls across all 5 surfaces
      for (const id of [
        'md-tool-textStyle',
        'md-tool-bold',
        'md-tool-italic',
        'md-tool-checklist',
        'md-tool-indent',
        'md-tool-outdent',
        'md-tool-link',
        'md-tool-table',
        'md-tool-horizontalRule',
        'md-tool-dismiss-keyboard',
      ]) {
        expect(screen.getByTestId(id)).toBeTruthy();
      }

      if (expectsItemLink) {
        await fireEvent.press(screen.getByTestId('md-tool-itemLink'));
        expect(onOpenItemLink).toHaveBeenCalledTimes(1);
      } else {
        expect(screen.queryByTestId('md-tool-itemLink')).toBeNull();
      }

      if (expectsAttach) {
        await fireEvent.press(screen.getByTestId('md-tool-attach'));
        expect(onAttach).toHaveBeenCalledTimes(1);
      } else {
        expect(screen.queryByTestId('md-tool-attach')).toBeNull();
      }

      await fireEvent.press(screen.getByTestId('md-tool-table'));
      await fireEvent.press(screen.getByTestId('md-tool-horizontalRule'));
      expect(onCommand.mock.calls.map(([cmd]) => cmd)).toEqual(['table', 'horizontalRule']);
    },
  );

  it('omits duplicate closed bottom safe-area padding when applyBottomSafeArea is false', async () => {
    const keyboardStateSpy = jest
      .spyOn(KeyboardController, 'useKeyboardState')
      .mockImplementation((selector) =>
        selector
          ? selector({
              isVisible: false,
              height: 0,
              duration: 0,
              timestamp: 0,
              target: -1,
              type: 'default',
              appearance: 'dark',
            })
          : ({
              isVisible: false,
              height: 0,
              duration: 0,
              timestamp: 0,
              target: -1,
              type: 'default',
              appearance: 'dark',
            } as never),
      );

    try {
      const { rerender } = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 47, right: 0, bottom: 34, left: 0 },
          }}
        >
          <ThemeProvider>
            <MarkdownFormattingBar
              surface="note"
              formatState={INITIAL_MARKDOWN_FORMAT_STATE}
              onCommand={jest.fn()}
              onDismissKeyboard={jest.fn()}
              applyBottomSafeArea={false}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      const embeddedStyle = StyleSheet.flatten(
        screen.getByTestId('markdown-formatting-bar').props.style,
      );
      expect(embeddedStyle.paddingBottom).toBe(0);

      await rerender(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 47, right: 0, bottom: 34, left: 0 },
          }}
        >
          <ThemeProvider>
            <MarkdownFormattingBar
              surface="task"
              formatState={INITIAL_MARKDOWN_FORMAT_STATE}
              onCommand={jest.fn()}
              onDismissKeyboard={jest.fn()}
              applyBottomSafeArea={true}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      const modalStyle = StyleSheet.flatten(
        screen.getByTestId('markdown-formatting-bar').props.style,
      );
      expect(modalStyle.paddingBottom).toBe(34);
    } finally {
      keyboardStateSpy.mockRestore();
    }
  });

  it('clamps openedOffset to short hardware keyboards and gates keyboardSkirt to iOS software keyboards', async () => {
    const originalOs = Platform.OS;
    let kbState = {
      isVisible: true,
      height: 336,
      duration: 250,
      timestamp: 1,
      target: 1,
      type: 'default',
      appearance: 'dark',
    };
    const keyboardStateSpy = jest
      .spyOn(KeyboardController, 'useKeyboardState')
      .mockImplementation((selector) => (selector ? selector(kbState as never) : (kbState as never)));

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      const { rerender } = await render(
        <TestProviders>
          <MarkdownFormattingBar
            surface="note"
            formatState={INITIAL_MARKDOWN_FORMAT_STATE}
            onCommand={jest.fn()}
            onDismissKeyboard={jest.fn()}
            openedOffset={85}
            applyBottomSafeArea={false}
          />
        </TestProviders>,
      );

      expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
        closed: 0,
        opened: 85,
      });
      expect(screen.getByTestId('markdown-formatting-keyboard-skirt')).toBeTruthy();

      // Short hardware keyboard accessory bar (55pt < 85pt bottom chrome): clamp offset and hide skirt.
      kbState = { ...kbState, height: 55 };
      await rerender(
        <TestProviders>
          <MarkdownFormattingBar
            surface="note"
            formatState={INITIAL_MARKDOWN_FORMAT_STATE}
            onCommand={jest.fn()}
            onDismissKeyboard={jest.fn()}
            openedOffset={85}
            applyBottomSafeArea={false}
          />
        </TestProviders>,
      );
      expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
        closed: 0,
        opened: 55,
      });
      expect(screen.queryByTestId('markdown-formatting-keyboard-skirt')).toBeNull();

      // Android renders a compact 8dp seam skirt behind the opaque software keyboard
      // (vs 40pt on iOS for iOS 26's rounded corners) so sub-pixel text never peeks under the bar.
      kbState = { ...kbState, height: 320 };
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
      await rerender(
        <TestProviders>
          <MarkdownFormattingBar
            surface="note"
            formatState={INITIAL_MARKDOWN_FORMAT_STATE}
            onCommand={jest.fn()}
            onDismissKeyboard={jest.fn()}
            openedOffset={85}
            applyBottomSafeArea={false}
          />
        </TestProviders>,
      );
      expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
        closed: 0,
        opened: 85,
      });
      const androidSkirtStyle = StyleSheet.flatten(
        screen.getByTestId('markdown-formatting-keyboard-skirt').props.style,
      );
      expect(androidSkirtStyle.height).toBe(8);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
      keyboardStateSpy.mockRestore();
    }
  });

  it('renders embedded tablet MarkdownEditorSheet frameless on one uniform canvas and composes BottomChromeInsetOffset', async () => {
    const dimSpy = jest
      .spyOn(Dimensions, 'get')
      .mockReturnValue({ width: 1280, height: 800, scale: 2, fontScale: 1 });
    const keyboardStateSpy = jest
      .spyOn(KeyboardController, 'useKeyboardState')
      .mockImplementation((selector) => {
        const state = {
          isVisible: true,
          height: 360,
          duration: 250,
          timestamp: 1,
          target: 1,
          type: 'default',
          appearance: 'dark',
        };
        return selector ? selector(state as never) : (state as never);
      });

    try {
      await render(
        <TestProviders>
          <BottomChromeInsetProvider height={0} consumesBottomSafeArea={false}>
            <BottomChromeInsetOffset amount={12}>
              <MarkdownEditorSheet
                visible
                warmImmediately
                docKey="nte_tablet"
                initialMarkdown="Hello"
                surface="note"
                showHeader={false}
                framed={false}
                contentMaxWidth={760}
                applyTopSafeArea={false}
              />
            </BottomChromeInsetOffset>
          </BottomChromeInsetProvider>
        </TestProviders>,
      );

      const frameStyle = StyleSheet.flatten(
        screen.getByTestId('md-sheet-surface-flat').props.style,
      );
      expect(frameStyle.margin).toBe(0);
      expect(frameStyle.borderRadius).toBe(0);
      expect(frameStyle.borderWidth).toBe(0);
      expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
        closed: 0,
        opened: 12,
      });
      expect(mockDomHarness.lastProps?.contentMaxWidth).toBe(760);
    } finally {
      dimSpy.mockRestore();
      keyboardStateSpy.mockRestore();
    }
  });

  it('consumes BottomChromeInsetProvider in MarkdownEditorSheet for openedOffset, closed padding, and net DOM keyboard inset', async () => {
    const keyboardStateSpy = jest
      .spyOn(KeyboardController, 'useKeyboardState')
      .mockImplementation((selector) => {
        const state = {
          isVisible: true,
          height: 336,
          duration: 250,
          timestamp: 1,
          target: 1,
          type: 'default',
          appearance: 'dark',
        };
        return selector ? selector(state as never) : (state as never);
      });

    let extraHeight = 0;
    const listeners = new Set<() => void>();
    const extraHeightStore: BottomChromeInsetStore = {
      getHeight: () => extraHeight,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };

    try {
      await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 47, right: 0, bottom: 34, left: 0 },
          }}
        >
          <ThemeProvider>
            <BottomChromeInsetProvider
              height={85}
              consumesBottomSafeArea
              extraHeightStore={extraHeightStore}
            >
              <MarkdownEditorSheet
                visible
                warmImmediately
                docKey="nte_inset"
                initialMarkdown="Hello"
                surface="note"
                showHeader={false}
                applyTopSafeArea={false}
              />
            </BottomChromeInsetProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await act(async () => {
        mockDomHarness.triggerDomReady();
      });

      expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
        closed: 0,
        opened: 85,
      });
      expect(mockDomHarness.calls.setKeyboardInset).toContain(251);

      // Minimize bar appears dynamically: offset grows to 133 and net DOM inset shrinks to 203.
      await act(async () => {
        extraHeight = 48;
        listeners.forEach((l) => l());
      });

      expect(screen.getByTestId('markdown-formatting-sticky-view').props.offset).toEqual({
        closed: 0,
        opened: 133,
      });
      expect(mockDomHarness.calls.setKeyboardInset).toContain(203);
    } finally {
      keyboardStateSpy.mockRestore();
    }
  });
});

describe('production barrel & flat resolved DOM palette tokens', () => {
  it('excludes the dev-only Gate1MarkdownHarness from the production barrel', () => {
    expect('Gate1MarkdownHarness' in MarkdownEditorBarrel).toBe(false);
    expect('GATE1_SAMPLE_MARKDOWN' in MarkdownEditorBarrel).toBe(false);
    expect('GATE1_SUGGESTIONS' in MarkdownEditorBarrel).toBe(false);
  });

  it('resolves flat Light and Dark CSS palette tokens without CSS light-dark()', () => {
    for (const mode of ['light', 'dark'] as const) {
      const theme = resolveTheme({
        paletteId: 'graphite',
        mode,
        systemColorScheme: mode,
        isPhone: false,
      });
      const tokens = resolveMarkdownDomThemeTokens(theme, false);
      expect(tokens.colorMode).toBe(mode);
      expect(tokens.surfaceStyle).toBe('flat');
      expect(tokens.bgCanvas).toBe(theme.colors.bgCanvas);
      expect(tokens.accentSoft).toBe(theme.colors.accentSoft);
      for (const value of Object.values(tokens)) {
        expect(String(value)).not.toContain('light-dark(');
      }
    }
  });
});

describe('MarkdownEditorSheet (warm DOM host, Styled/Raw toggle, readOnly sync, renderer-kill recovery)', () => {
  beforeEach(() => {
    mockDomHarness.lastProps = null;
    mockDomHarness.deferDomReady = false;
    mockDomHarness.calls.loadDocument.length = 0;
    mockDomHarness.calls.execCommand.length = 0;
    mockDomHarness.calls.insertText.length = 0;
    mockDomHarness.calls.setMode.length = 0;
    mockDomHarness.calls.setReadOnly.length = 0;
    mockDomHarness.calls.setKeyboardInset.length = 0;
    mockDomHarness.calls.focusEditor.length = 0;
    (mockDomHarness.calls as { blurEditor: number }).blurEditor = 0;
    mockDomHarness.calls.requestSnapshot.length = 0;
    mockDomHarness.calls.simulateComposition.length = 0;
    mockDomHarness.calls.hostResponses.length = 0;
    mockDomHarness.calls.revealSourceAt.length = 0;
    mockDomHarness.calls.completeAttachment.length = 0;
    mockDomHarness.calls.insertItemLink.length = 0;
    mockDomHarness.currentDoc = '';
  });

  it('the toolbar @ opens a native search sheet and inserts the picked item', async () => {
    const searchItems = jest.fn(async () => [
      {
        kind: 'task' as const,
        items: [
          { kind: 'task' as const, targetID: 'tsk_9', title: 'Ship the editor', taskRef: 'T-9', subtitle: 'T-9 · Doing' },
          { kind: 'task' as const, targetID: 'nte_self', title: 'Self', taskRef: 'T-10' },
        ],
      },
    ]);
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_self"
          initialMarkdown=""
          surface="note"
          currentItemId="nte_self"
          host={{ searchItems }}
        />
      </TestProviders>,
    );
    await fireEvent.press(screen.getByTestId('md-tool-itemLink'));
    await fireEvent.changeText(screen.getByTestId('md-item-link-search-input'), 'ship');
    const row = await screen.findByTestId('md-item-link-search-item-task:tsk_9:');
    expect(screen.queryByTestId('md-item-link-search-item-task:nte_self:')).toBeNull();
    await fireEvent.press(row);
    expect(mockDomHarness.calls.insertItemLink).toEqual([
      {
        candidate: { kind: 'task', targetID: 'tsk_9', title: 'Ship the editor', taskRef: 'T-9', subtitle: 'T-9 · Doing' },
        siblings: [],
      },
    ]);
    expect(searchItems).toHaveBeenCalledWith(expect.objectContaining({ q: 'ship' }), expect.any(AbortSignal));
  });

  it('opens with the cursor at the end and the keyboard up', async () => {
    await render(
      <TestProviders>
        <MarkdownEditorSheet visible warmImmediately docKey="nte_1" initialMarkdown="Hello" surface="note" />
      </TestProviders>,
    );
    const first = JSON.parse(mockDomHarness.calls.loadDocument[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({ docKey: 'nte_1', autoFocus: true, positionKey: 'note:nte_1' });
    expect(mockDomHarness.lastProps?.dom).toEqual(
      expect.objectContaining({ keyboardDisplayRequiresUserAction: false }),
    );
  });

  it('does not steal focus when autoFocus is off or the editor is read-only, and restores the remembered position instead', async () => {
    const position = { anchor: 3, head: 3, scrollTop: 120, scrollLeft: 0 };
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_2"
          initialMarkdown="Hello world"
          surface="note"
          autoFocus={false}
          positionStore={{ read: (key) => (key === 'note:nte_2' ? position : undefined), save: jest.fn() }}
        />
      </TestProviders>,
    );
    const first = JSON.parse(mockDomHarness.calls.loadDocument[0]!) as Record<string, unknown>;
    expect(first.autoFocus).toBe(false);
    expect(first.rememberedPosition).toEqual(position);
  });

  it('answers web view requests through the native host and saves positions natively', async () => {
    const searchNotes = jest.fn(async (query: string) => [{ target: query, label: query }]);
    const save = jest.fn();
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_3"
          initialMarkdown=""
          surface="note"
          host={{ searchNotes }}
          positionStore={{ read: () => undefined, save }}
        />
      </TestProviders>,
    );
    expect(JSON.parse(String(mockDomHarness.lastProps?.hostFeaturesJson))).toMatchObject({
      searchNotes: true,
      searchItems: false,
    });
    const onHostRequest = mockDomHarness.lastProps?.onHostRequest as (id: string, kind: string, json: string) => void;
    await act(async () => {
      onHostRequest('mdh_1', 'searchNotes', JSON.stringify({ query: 'Plan' }));
    });
    await waitFor(() =>
      expect(mockDomHarness.calls.hostResponses).toEqual([
        { requestId: 'mdh_1', responseJson: JSON.stringify({ ok: true, value: [{ target: 'Plan', label: 'Plan' }] }) },
      ]),
    );

    const onSavePosition = mockDomHarness.lastProps?.onSavePosition as (key: string, json: string) => void;
    onSavePosition('note:nte_3', JSON.stringify({ anchor: 1, head: 1, scrollTop: 5, scrollLeft: 0 }));
    onSavePosition('note:nte_3', 'not json');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('note:nte_3', { anchor: 1, head: 1, scrollTop: 5, scrollLeft: 0 });
  });

  it('long-pressing an Item Link offers Open, Edit and Copy; Edit reveals the link source', async () => {
    const onOpenItemLink = jest.fn();
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_4"
          initialMarkdown="See [Ship](outpost-item://task/tsk_1)"
          surface="note"
          onOpenItemLink={onOpenItemLink}
        />
      </TestProviders>,
    );
    const longPress = mockDomHarness.lastProps?.onItemLinkLongPress as (
      uri: string, label: string, source: string, pos: number,
    ) => void;
    await act(async () => {
      longPress('outpost-item://task/tsk_1', 'Ship', '[Ship](outpost-item://task/tsk_1)', 4);
    });
    expect(screen.getByTestId('md-item-link-menu-open')).toBeTruthy();
    expect(screen.getByTestId('md-item-link-menu-copy')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('md-item-link-menu-edit'));
    expect(mockDomHarness.calls.revealSourceAt).toEqual([4]);

    await act(async () => {
      longPress('outpost-item://task/tsk_1', 'Ship', '[Ship](outpost-item://task/tsk_1)', 4);
    });
    await fireEvent.press(screen.getByTestId('md-item-link-menu-open'));
    expect(onOpenItemLink).toHaveBeenCalledWith('outpost-item://task/tsk_1', 'Ship');
  });

  it('Attach lists the screen\'s sources and inserts what the chosen source returns for that request', async () => {
    const run = jest.fn(async () => '![[photo.jpg]]');
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_5"
          initialMarkdown=""
          surface="note"
          attachSources={[{ id: 'library', label: 'Photo library', run }]}
        />
      </TestProviders>,
    );
    expect(screen.getByTestId('md-tool-attach')).toBeTruthy();
    const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
    await act(async () => {
      requestAttach('att_1', '');
    });
    await fireEvent.press(screen.getByTestId('md-attach-menu-source:library'));
    await waitFor(() =>
      expect(mockDomHarness.calls.completeAttachment).toEqual([{ token: 'att_1', source: '![[photo.jpg]]' }]),
    );
  });

  it('Attach with nowhere to attach from releases the spot instead of opening an empty tray', async () => {
    await render(
      <TestProviders>
        <MarkdownEditorSheet visible warmImmediately docKey="nte_6" initialMarkdown="" surface="note" />
      </TestProviders>,
    );
    expect(mockDomHarness.lastProps?.canAttach).toBe(false);
    expect(screen.queryByTestId('md-tool-attach')).toBeNull();
    const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
    await act(async () => {
      requestAttach('att_9', '');
    });
    expect(mockDomHarness.calls.completeAttachment).toEqual([{ token: 'att_9', source: '' }]);
    expect(screen.queryByTestId('md-attach-menu')).toBeNull();
  });

  it('Attach offers Photo library, Camera, Image from Drive, Browse Drive and Browse files; device picks upload to the synced attachment folder and insert synced-syntax links', async () => {
    const requests: { method: string; path: string; body: unknown }[] = [];
    const uploadedItems: Record<string, { name: string; path: string }> = {
      itm_photo: { name: 'IMG_0042.jpg', path: 'Notes/Work/attachments/IMG_0042.jpg' },
      itm_doc: { name: 'Budget (v2).pdf', path: 'Notes/Work/attachments/Budget (v2).pdf' },
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const body = req.method === 'POST' ? JSON.parse(await req.text()) : undefined;
      requests.push({ method: req.method, path: url.pathname, body });
      if (req.method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
        return new Response(JSON.stringify({ id: 'fld_attachments', name: 'attachments', kind: 'folder' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      const itemMatch = /^\/api\/v1\/drive\/items\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && itemMatch && uploadedItems[itemMatch[1]!]) {
        const item = uploadedItems[itemMatch[1]!]!;
        return new Response(
          JSON.stringify({ id: itemMatch[1], kind: 'file', hidden: false, starred: false, size_bytes: 10, ...item }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };
    const apiClient = createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch });
    const upload = jest.fn(async (asset: { name: string }, parentId: string | null) => {
      expect(parentId).toBe('fld_attachments');
      return { id: asset.name.endsWith('.jpg') ? 'itm_photo' : 'itm_doc' };
    });
    const pickers = {
      pickLibrary: jest.fn(async () => [{ uri: 'file:///picker/IMG_0042.jpg', name: 'IMG_0042.jpg', mimeType: 'image/jpeg' }]),
      captureCamera: jest.fn(async () => []),
      pickDocuments: jest.fn(async () => [{ uri: 'file:///picker/budget.pdf', name: 'Budget (v2).pdf' }]),
    };
    const host = {
      searchImages: jest.fn(async () => []),
      // No server formatting for these items: the editor formats them itself.
      attachmentSourceForItem: jest.fn(async () => null),
    };

    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_attach_device"
          initialMarkdown=""
          surface="note"
          host={host}
          apiClient={apiClient}
          isOffline={false}
          notePath="Notes/Work/Plan.md"
          attachmentSyntax="markdown"
          attachTarget={{ parentId: 'fld_work', noteFolderId: 'fld_work' }}
          attachDestination={{ location: 'note_folder' }}
          deviceAttach={{ pickers, upload }}
        />
      </TestProviders>,
    );
    const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;

    await act(async () => {
      requestAttach('att_photo', '');
    });
    const menuIds = [
      'md-attach-menu-source:photo-library',
      'md-attach-menu-source:camera',
      'md-attach-menu-drive-image',
      'md-attach-menu-browse-drive',
      'md-attach-menu-source:browse-files',
    ];
    for (const id of menuIds) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }

    // Photo library -> `attachments/` inside the Note folder, then a relative Markdown image.
    await fireEvent.press(screen.getByTestId('md-attach-menu-source:photo-library'));
    await waitFor(() =>
      expect(mockDomHarness.calls.completeAttachment).toEqual([
        { token: 'att_photo', source: '![](attachments/IMG_0042.jpg)' },
      ]),
    );
    expect(requests.find((r) => r.method === 'POST')?.body).toEqual({
      name: 'attachments',
      parent_id: 'fld_work',
      reuse_existing: true,
    });
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ uri: 'file:///picker/IMG_0042.jpg', name: 'IMG_0042.jpg' }),
      'fld_attachments',
    );

    // Camera cancelled -> the spot is released with nothing inserted.
    await act(async () => {
      requestAttach('att_camera', '');
    });
    await fireEvent.press(screen.getByTestId('md-attach-menu-source:camera'));
    await waitFor(() =>
      expect(mockDomHarness.calls.completeAttachment.at(-1)).toEqual({ token: 'att_camera', source: '' }),
    );
    expect(upload).toHaveBeenCalledTimes(1);

    // Browse files -> a plain Markdown link (not `![[...]]`) to the uploaded file.
    await act(async () => {
      requestAttach('att_file', '');
    });
    await fireEvent.press(screen.getByTestId('md-attach-menu-source:browse-files'));
    await waitFor(() =>
      expect(mockDomHarness.calls.completeAttachment.at(-1)).toEqual({
        token: 'att_file',
        source: '[Budget (v2).pdf](attachments/Budget%20%28v2%29.pdf)',
      }),
    );
  });

  it('Attach device sources stay out of the tray offline', async () => {
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_attach_offline"
          initialMarkdown=""
          surface="note"
          apiClient={createOutpostClient({ baseUrl: 'https://outpost.example.test' })}
          isOffline
          attachTarget={{ parentId: 'fld_work', noteFolderId: 'fld_work' }}
          deviceAttach={{ upload: jest.fn() }}
        />
      </TestProviders>,
    );
    const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
    await act(async () => {
      requestAttach('att_off', '');
    });
    expect(screen.queryByTestId('md-attach-menu-source:photo-library')).toBeNull();
    expect(screen.queryByTestId('md-attach-menu-source:camera')).toBeNull();
    expect(screen.queryByTestId('md-attach-menu-source:browse-files')).toBeNull();
  });

  it('Attach -> Browse Drive opens DriveFilePickerSheet and inserts Drive images and files respecting notes_attachment_syntax', async () => {
    const driveRoot: components['schemas']['Item'][] = [
      {
        id: 'fld_assets',
        kind: 'folder',
        name: 'Assets',
        path: 'Assets',
        hidden: false,
        starred: false,
        size_bytes: 0,
      },
      {
        id: 'itm_pdf',
        kind: 'file',
        name: 'Design Spec.pdf',
        path: 'Design Spec.pdf',
        hidden: false,
        starred: false,
        size_bytes: 64_000,
      },
    ];
    const driveAssets: components['schemas']['Item'][] = [
      {
        id: 'itm_diagram',
        kind: 'file',
        name: 'diagram.png',
        path: 'Assets/diagram.png',
        hidden: false,
        starred: false,
        size_bytes: 18_000,
      },
    ];

    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/drive/items') {
        const parentId = url.searchParams.get('parent_id');
        return new Response(
          JSON.stringify({
            items: parentId === 'fld_assets' ? driveAssets : driveRoot,
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/me/preferences') {
        return new Response(
          JSON.stringify({ notes_attachment_syntax: 'markdown' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. With host.attachmentSourceForItem (wiki syntax)
    const attachmentSourceForItem = jest.fn(async (itemId: string) =>
      itemId === 'itm_diagram' ? '![[diagram.png]]' : '[Design Spec.pdf](../Design%20Spec.pdf)',
    );
    const view = await render(
      <QueryClientProvider client={queryClient}>
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="nte_drive_wiki"
            initialMarkdown=""
            surface="note"
            apiClient={apiClient}
            host={{ attachmentSourceForItem }}
            notePath="Notes/Plan.md"
            attachmentSyntax="wiki"
          />
        </TestProviders>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('md-tool-attach')).toBeTruthy();
    const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (
      token: string,
      query: string,
    ) => void;
    await act(async () => {
      requestAttach('att_wiki_1', '');
    });
    await fireEvent.press(screen.getByTestId('md-attach-menu-browse-drive'));
    await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-fld_assets'));
    await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-itm_diagram'));
    await fireEvent.press(screen.getByTestId('md-drive-file-picker-confirm'));

    await waitFor(() => {
      expect(mockDomHarness.calls.completeAttachment).toContainEqual({
        token: 'att_wiki_1',
        source: '![[diagram.png]]',
      });
    });
    expect(attachmentSourceForItem).toHaveBeenCalledWith('itm_diagram', expect.any(AbortSignal));

    // 2. Synced notes_attachment_syntax: 'markdown' (fetched from /api/v1/me/preferences when attachmentSyntax prop is omitted)
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="drv_md_rel"
            initialMarkdown=""
            surface="drive"
            apiClient={apiClient}
            notePath="Notes/Plan.md"
          />
        </TestProviders>
      </QueryClientProvider>,
    );

    const requestAttachRel = mockDomHarness.lastProps?.onRequestAttach as (
      token: string,
      query: string,
    ) => void;
    await act(async () => {
      requestAttachRel('att_rel_1', '');
    });
    await fireEvent.press(screen.getByTestId('md-attach-menu-browse-drive'));
    await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-itm_pdf'));
    await fireEvent.press(screen.getByTestId('md-drive-file-picker-item-fld_assets'));
    await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-itm_diagram'));
    await fireEvent.press(screen.getByTestId('md-drive-file-picker-confirm'));

    await waitFor(() => {
      expect(mockDomHarness.calls.completeAttachment).toContainEqual({
        token: 'att_rel_1',
        source: '[Design Spec.pdf](../Design%20Spec.pdf)\n![](../Assets/diagram.png)',
      });
    });

    // 3. Fallback wiki syntax without host.attachmentSourceForItem uses full path to avoid ambiguity
    await view.rerender(
      <QueryClientProvider client={queryClient}>
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="drv_md_wiki_fallback"
            initialMarkdown=""
            surface="drive"
            apiClient={apiClient}
            notePath="Notes/Plan.md"
            attachmentSyntax="wiki"
          />
        </TestProviders>
      </QueryClientProvider>,
    );
    const requestAttachFallbackWiki = mockDomHarness.lastProps?.onRequestAttach as (
      token: string,
      query: string,
    ) => void;
    await act(async () => {
      requestAttachFallbackWiki('att_wiki_fb', '');
    });
    await fireEvent.press(screen.getByTestId('md-attach-menu-browse-drive'));
    await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-fld_assets'));
    await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-itm_diagram'));
    await fireEvent.press(screen.getByTestId('md-drive-file-picker-confirm'));

    await waitFor(() => {
      expect(mockDomHarness.calls.completeAttachment).toContainEqual({
        token: 'att_wiki_fb',
        source: '![[Assets/diagram.png]]',
      });
    });

    await view.unmount();
    queryClient.clear();
  });

  it('closes the shared ActionSheet before launching Photo Library on iOS (avoiding UIKit modal race), cancels on doc switch, and launches immediately on Android', async () => {
    const originalOs = Platform.OS;
    jest.useFakeTimers();

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
        return new Response(JSON.stringify({ id: 'fld_att', name: 'attachments', kind: 'folder' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/drive/items/itm_lib') {
        return new Response(
          JSON.stringify({
            id: 'itm_lib',
            kind: 'file',
            name: 'IMG_1.jpg',
            path: 'Notes/attachments/IMG_1.jpg',
            hidden: false,
            starred: false,
            size_bytes: 100,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };
    const apiClient = createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch });
    const pickLibrary = jest.fn(async () => [
      { uri: 'file:///lib/IMG_1.jpg', name: 'IMG_1.jpg', mimeType: 'image/jpeg' },
    ]);
    const captureCamera = jest.fn(async () => []);
    const upload = jest.fn(async () => ({ id: 'itm_lib' }));

    try {
      Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
      const view = await render(
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="nte_ios_handoff"
            initialMarkdown=""
            surface="note"
            apiClient={apiClient}
            isOffline={false}
            notePath="Notes/Plan.md"
            attachmentSyntax="markdown"
            attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
            attachDestination={{ location: 'note_folder' }}
            deviceAttach={{ pickers: { pickLibrary, captureCamera }, upload }}
          />
        </TestProviders>,
      );

      const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttach('att_ios_1', '');
      });
      expect(screen.getByTestId('md-attach-menu')).toBeTruthy();
      expect(screen.getByTestId('md-attach-menu-grab-handle')).toBeTruthy();

      // Press Photo library: sheet unmounts immediately, picker waits for iOS modal dismiss handoff.
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:photo-library'));
      expect(screen.queryByTestId('md-attach-menu')).toBeNull();
      expect(pickLibrary).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(IOS_MODAL_DISMISS_HANDOFF_MS - 1);
      });
      expect(pickLibrary).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(1);
        await Promise.resolve();
      });
      expect(pickLibrary).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(mockDomHarness.calls.completeAttachment).toContainEqual({
          token: 'att_ios_1',
          source: '![](attachments/IMG_1.jpg)',
        }),
      );

      // Switching documents before the iOS handoff fires cancels the pending Camera launch.
      await act(async () => {
        requestAttach('att_ios_cancel', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:camera'));
      expect(captureCamera).not.toHaveBeenCalled();
      await view.rerender(
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="nte_ios_other"
            initialMarkdown=""
            surface="note"
            apiClient={apiClient}
            isOffline={false}
            notePath="Notes/Other.md"
            attachmentSyntax="markdown"
            attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
            attachDestination={{ location: 'note_folder' }}
            deviceAttach={{ pickers: { pickLibrary, captureCamera }, upload }}
          />
        </TestProviders>,
      );
      await act(async () => {
        jest.advanceTimersByTime(IOS_MODAL_DISMISS_HANDOFF_MS + 100);
        await Promise.resolve();
      });
      expect(captureCamera).not.toHaveBeenCalled();

      // On Android, modal closes first and picker launches immediately with no iOS delay.
      Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
      pickLibrary.mockClear();
      const requestAttachAndroid = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttachAndroid('att_android_1', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:photo-library'));
      expect(screen.queryByTestId('md-attach-menu')).toBeNull();
      expect(pickLibrary).toHaveBeenCalledTimes(1);

      await view.unmount();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
      jest.useRealTimers();
    }
  });

  it('survives WebView eviction/reload during Camera HEIC capture both when reload precedes upload and when upload precedes reload', async () => {
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });

    const uploadedItems: Record<string, { name: string; path: string }> = {
      itm_77: { name: 'IMG_77.jpg', path: 'Notes/attachments/IMG_77.jpg' },
      itm_88: { name: 'IMG_88.jpg', path: 'Notes/attachments/IMG_88.jpg' },
      itm_99: { name: 'IMG_99.jpg', path: 'Notes/attachments/IMG_99.jpg' },
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
        return new Response(JSON.stringify({ id: 'fld_att', name: 'attachments', kind: 'folder' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      const match = /^\/api\/v1\/drive\/items\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && match && uploadedItems[match[1]!]) {
        const item = uploadedItems[match[1]!]!;
        return new Response(
          JSON.stringify({ id: match[1], kind: 'file', hidden: false, starred: false, size_bytes: 512, ...item }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };
    const apiClient = createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch });

    // --- Case A: WebView evicted & reloaded BEFORE Camera upload finishes ---
    let resolveCameraA!: (value: readonly { uri: string; name: string; mimeType: string }[]) => void;
    const captureCameraA = jest.fn(
      () =>
        new Promise<readonly { uri: string; name: string; mimeType: string }[]>((resolve) => {
          resolveCameraA = resolve;
        }),
    );
    const convertHeicToJpeg = jest.fn(async (uri: string) => ({ uri: `${uri}.tmp.jpg` }));
    const deleteTempFile = jest.fn(async () => undefined);
    const uploadA = jest.fn(async (asset: { uri: string; name: string; mimeType?: string | null }) => {
      expect(asset).toEqual({
        uri: 'file:///camera/IMG_77.HEIC.tmp.jpg',
        name: 'IMG_77.jpg',
        mimeType: 'image/jpeg',
      });
      return { id: 'itm_77' };
    });
    const onChangeA = jest.fn();
    const initialDocA = '---\ntags: [field]\n---\nSite notes';

    try {
      const viewA = await render(
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="nte_cam_a"
            initialMarkdown={initialDocA}
            surface="note"
            apiClient={apiClient}
            isOffline={false}
            notePath="Notes/Field.md"
            attachmentSyntax="markdown"
            attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
            attachDestination={{ location: 'note_folder' }}
            deviceAttach={{
              pickers: { captureCamera: captureCameraA },
              upload: uploadA,
              convertHeicToJpeg,
              deleteTempFile,
            }}
            onChangeMarkdown={onChangeA}
          />
        </TestProviders>,
      );

      // Caret sits at the end of "Site notes".
      await act(async () => {
        mockDomHarness.triggerFormatState(
          JSON.stringify({
            ...INITIAL_MARKDOWN_FORMAT_STATE,
            selection: { anchor: initialDocA.length, head: initialDocA.length },
          }),
        );
      });

      const requestAttachA = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttachA('att_cam_a', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:camera'));
      expect(captureCameraA).toHaveBeenCalledTimes(1);

      // OS evicts & reloads the WebView while Camera is open.
      await act(async () => {
        mockDomHarness.triggerDomReady();
      });
      const loadCountAfterReload = mockDomHarness.calls.loadDocument.length;

      // User accepts photo -> HEIC converts to JPEG -> uploads -> delegates to the LIVE
      // recovered WebView via completeAttachment with fallbackOffset (never clobbering
      // live typing with a wholesale loadDocument).
      await act(async () => {
        resolveCameraA([{ uri: 'file:///camera/IMG_77.HEIC', name: 'IMG_77.HEIC', mimeType: 'image/heic' }]);
      });

      await waitFor(() => {
        expect(mockDomHarness.calls.completeAttachment).toContainEqual({
          token: 'att_cam_a',
          source: '![](attachments/IMG_77.jpg)',
          fallbackOffset: initialDocA.length,
        });
      });
      expect(mockDomHarness.calls.loadDocument).toHaveLength(loadCountAfterReload);
      expect(deleteTempFile).toHaveBeenCalledWith('file:///camera/IMG_77.HEIC.tmp.jpg');
      await viewA.unmount();

      // --- Case B: Upload finishes WHILE WebView is evicted (before second DOM_READY) ---
      mockDomHarness.calls.loadDocument.length = 0;
      mockDomHarness.calls.completeAttachment.length = 0;
      const onChangeB = jest.fn();
      const sheetRefB = React.createRef<MarkdownEditorSheetHandle>();
      const viewB = await render(
        <TestProviders>
          <MarkdownEditorSheet
            ref={sheetRefB}
            visible
            warmImmediately
            docKey="nte_cam_b"
            initialMarkdown="Morning log"
            surface="note"
            apiClient={apiClient}
            isOffline={false}
            notePath="Notes/Log.md"
            attachmentSyntax="markdown"
            attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
            attachDestination={{ location: 'note_folder' }}
            deviceAttach={{
              pickers: {
                captureCamera: async () => [
                  { uri: 'file:///camera/IMG_88.HEIC', name: 'IMG_88.HEIC', mimeType: 'image/heic' },
                ],
              },
              upload: async () => ({ id: 'itm_88' }),
              convertHeicToJpeg,
              deleteTempFile,
            }}
            onChangeMarkdown={onChangeB}
          />
        </TestProviders>,
      );

      const requestAttachB = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttachB('att_cam_b', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:camera'));
      await waitFor(() =>
        expect(mockDomHarness.calls.completeAttachment).toContainEqual({
          token: 'att_cam_b',
          source: '![](attachments/IMG_88.jpg)',
        }),
      );

      // Evicted WebView never acked onAttachmentCompleted; now reloaded WebView fires DOM_READY!
      await act(async () => {
        mockDomHarness.triggerDomReady();
      });

      expect(onChangeB).toHaveBeenCalledWith('Morning log\n![](attachments/IMG_88.jpg)');
      const recoveredB = JSON.parse(mockDomHarness.calls.loadDocument.at(-1)!) as { doc: string };
      expect(recoveredB.doc).toBe('Morning log\n![](attachments/IMG_88.jpg)');

      // A subsequent reload does NOT duplicate the attachment.
      await act(async () => {
        mockDomHarness.triggerDomReady();
      });
      const reloadedAgainB = JSON.parse(mockDomHarness.calls.loadDocument.at(-1)!) as { doc: string };
      expect(reloadedAgainB.doc).toBe('Morning log\n![](attachments/IMG_88.jpg)');
      await viewB.unmount();

      // --- Case C: Token-based ack avoids substring false positives when note already links the same file ---
      mockDomHarness.calls.loadDocument.length = 0;
      mockDomHarness.calls.completeAttachment.length = 0;
      const viewC = await render(
        <TestProviders>
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="nte_cam_c"
            initialMarkdown={'Existing ![](attachments/IMG_99.jpg)'}
            surface="note"
            apiClient={apiClient}
            isOffline={false}
            notePath="Notes/Live.md"
            attachmentSyntax="markdown"
            attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
            attachDestination={{ location: 'note_folder' }}
            deviceAttach={{
              pickers: {
                captureCamera: async () => [
                  { uri: 'file:///camera/IMG_99.jpg', name: 'IMG_99.jpg', mimeType: 'image/jpeg' },
                ],
              },
              upload: async () => ({ id: 'itm_99' }),
            }}
          />
        </TestProviders>,
      );

      const requestAttachC = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttachC('att_cam_c', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:camera'));
      await waitFor(() =>
        expect(mockDomHarness.calls.completeAttachment).toContainEqual({
          token: 'att_cam_c',
          source: '![](attachments/IMG_99.jpg)',
        }),
      );
      // Non-reloaded live attach does NOT pass fallbackOffset (honors core intentional false).
      expect(mockDomHarness.calls.completeAttachment.at(-1)?.fallbackOffset).toBeUndefined();
      // A doc change that merely already contains the same link does NOT falsely clear pending
      // without `onAttachmentCompleted`; once `onAttachmentCompleted` acks, reload won't duplicate.
      await act(async () => {
        mockDomHarness.triggerDocChange('Existing ![](attachments/IMG_99.jpg)\n![](attachments/IMG_99.jpg)', 1);
        mockDomHarness.triggerAttachmentCompleted('att_cam_c', true);
      });
      await act(async () => {
        mockDomHarness.triggerDomReady();
      });
      const recoveredC = JSON.parse(mockDomHarness.calls.loadDocument.at(-1)!) as { doc: string };
      expect(recoveredC.doc).toBe('Existing ![](attachments/IMG_99.jpg)\n![](attachments/IMG_99.jpg)');
      await viewC.unmount();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    }
  });

  it('surfaces Browse Files and Browse Drive upload errors via global error toast and a visible notice above the formatting bar (never hidden behind it)', async () => {
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
    resetToastStore();

    const driveRoot: components['schemas']['Item'][] = [
      {
        id: 'itm_pdf',
        kind: 'file',
        name: 'Report.pdf',
        path: 'Report.pdf',
        hidden: false,
        starred: false,
        size_bytes: 1200,
      },
    ];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
        return new Response(JSON.stringify({ id: 'fld_att', name: 'attachments', kind: 'folder' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/drive/items') {
        return new Response(
          JSON.stringify({ items: driveRoot, has_more: false, next_cursor: null, breadcrumbs: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };
    const apiClient = createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      const view = await render(
        <QueryClientProvider client={queryClient}>
          <TestProviders>
            <MarkdownEditorSheet
              visible
              warmImmediately
              docKey="nte_err_surface"
              initialMarkdown="Draft"
              surface="note"
              apiClient={apiClient}
              host={{
                attachmentSourceForItem: async () => {
                  throw new Error('Drive file is no longer accessible.');
                },
              }}
              isOffline={false}
              notePath="Notes/Draft.md"
              attachmentSyntax="markdown"
              attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
              attachDestination={{ location: 'note_folder' }}
              deviceAttach={{
                pickers: {
                  pickDocuments: async () => [
                    { uri: 'file:///docs/huge.pdf', name: 'huge.pdf', mimeType: 'application/pdf' },
                  ],
                },
                upload: async () => {
                  throw new Error('Storage quota exceeded.');
                },
              }}
            />
          </TestProviders>
        </QueryClientProvider>,
      );

      const requestAttach = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttach('att_err_1', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:browse-files'));

      // 1. With formatting bar visible: error renders cleanly inside KeyboardStickyView
      // directly ABOVE the formatting bar (never obscured behind it, and without a duplicate toast).
      const stickyView = screen.getByTestId('markdown-formatting-sticky-view');
      const notice = await within(stickyView).findByTestId('md-link-notice');
      expect(notice.props.accessibilityRole).toBe('alert');
      expect(within(notice).getByText('Storage quota exceeded.')).toBeTruthy();
      expect(getToastSnapshot()).toHaveLength(0);

      // Dismissing the inline notice clears it cleanly.
      await fireEvent.press(notice);
      expect(screen.queryByTestId('md-link-notice')).toBeNull();

      // 2. Browse Drive failure surfaces inline inside DriveFilePickerSheet without a duplicate toast.
      await act(async () => {
        requestAttach('att_err_drive', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-browse-drive'));
      await fireEvent.press(await screen.findByTestId('md-drive-file-picker-item-itm_pdf'));
      await fireEvent.press(screen.getByTestId('md-drive-file-picker-confirm'));

      const pickerError = await screen.findByTestId('md-drive-file-picker-error');
      expect(pickerError.props.children).toBe('Drive file is no longer accessible.');
      expect(getToastSnapshot()).toHaveLength(0);

      // 3. When the formatting bar is hidden, upload errors fall back to global showToast({ tone: 'error' }).
      await view.rerender(
        <QueryClientProvider client={queryClient}>
          <TestProviders>
            <MarkdownEditorSheet
              visible
              warmImmediately
              showFormattingBar={false}
              docKey="nte_err_toast"
              initialMarkdown="Draft"
              surface="note"
              apiClient={apiClient}
              isOffline={false}
              notePath="Notes/Draft.md"
              attachmentSyntax="markdown"
              attachTarget={{ parentId: 'fld_notes', noteFolderId: 'fld_notes' }}
              attachDestination={{ location: 'note_folder' }}
              deviceAttach={{
                pickers: {
                  pickDocuments: async () => [
                    { uri: 'file:///docs/huge.pdf', name: 'huge.pdf', mimeType: 'application/pdf' },
                  ],
                },
                upload: async () => {
                  throw new Error('Storage quota exceeded.');
                },
              }}
            />
          </TestProviders>
        </QueryClientProvider>,
      );

      const requestAttachToast = mockDomHarness.lastProps?.onRequestAttach as (token: string, query: string) => void;
      await act(async () => {
        requestAttachToast('att_err_toast', '');
      });
      await fireEvent.press(screen.getByTestId('md-attach-menu-source:browse-files'));
      await waitFor(() => {
        expect(getToastSnapshot()).toContainEqual(
          expect.objectContaining({
            id: 'markdown-attach-error',
            tone: 'error',
            message: 'Storage quota exceeded.',
          }),
        );
      });

      await view.unmount();
    } finally {
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
      await act(async () => {
        resetToastStore();
      });
      queryClient.clear();
    }
  });

  it('a tapped Item Link is looked up first: deleted items explain themselves, trashed and moved ones open with their status', async () => {
    closeAllOverlayDetails();
    const resolveItemLink = jest.fn(async ({ targetID }: { targetID: string }) =>
      targetID === 'tsk_gone'
        ? { kind: 'task' as const, status: 'deleted' as const, target_id: 'tsk_gone', title: '', canonical_uri: 'outpost-item://task/tsk_gone' }
        : targetID === 'tsk_old'
          ? { kind: 'task' as const, status: 'trashed' as const, target_id: 'tsk_old', title: 'Old', canonical_uri: 'outpost-item://task/tsk_old' }
          : { kind: 'contact' as const, status: 'live' as const, target_id: 'cnt_new', title: 'Maya Lin', canonical_uri: 'outpost-item://contact/cnt_new' },
    );
    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="nte_7"
          initialMarkdown=""
          surface="note"
          host={{ resolveItemLink }}
        />
      </TestProviders>,
    );
    const open = mockDomHarness.lastProps?.onOpenItemLink as (uri: string, label: string) => void;
    try {
      await act(async () => {
        open('outpost-item://task/tsk_gone', 'Gone');
      });
      expect(await screen.findByText('This task was deleted.')).toBeTruthy();
      expect(getOverlayDetailStack()).toHaveLength(0);
      await fireEvent.press(screen.getByTestId('md-link-notice'));
      expect(screen.queryByTestId('md-link-notice')).toBeNull();

      await act(async () => {
        open('outpost-item://task/tsk_old', 'Old');
      });
      await waitFor(() => expect(getOverlayDetailStack()).toHaveLength(1));
      expect(getOverlayDetailStack()[0]).toMatchObject({ status: 'trashed', statusMessage: 'This task is in the trash.' });

      await act(async () => {
        open('outpost-item://contact/cnt_old', 'Maya');
      });
      await waitFor(() => expect(getOverlayDetailStack()).toHaveLength(2));
      expect(getOverlayDetailStack()[1]!.target).toMatchObject({ id: 'cnt_new', label: 'Maya Lin' });
      expect(resolveItemLink).toHaveBeenCalledTimes(3);
    } finally {
      closeAllOverlayDetails();
    }
  });

  it('a pre-warmed sheet opened before its web view is ready still focuses with the keyboard up', async () => {
    const view = await render(
      <TestProviders>
        <MarkdownEditorSheet visible={false} warmImmediately docKey="nte_w" initialMarkdown="Draft" surface="note" />
      </TestProviders>,
    );
    await view.rerender(
      <TestProviders>
        <MarkdownEditorSheet visible warmImmediately docKey="nte_w" initialMarkdown="Draft" surface="note" />
      </TestProviders>,
    );
    // The mock web view reports DOM_READY when it mounts, which here is after the sheet was shown.
    await waitFor(() => expect(mockDomHarness.calls.loadDocument).toHaveLength(1));
    const load = JSON.parse(mockDomHarness.calls.loadDocument[0]!) as { docKey: string; autoFocus?: boolean };
    expect(load).toMatchObject({ docKey: 'nte_w', autoFocus: true });
  });

  it('queues imperative focus across pre-DOM_READY startup even across same-doc revision updates, and cancels if blurred or switched', async () => {
    mockDomHarness.deferDomReady = true;
    const sheetRef = React.createRef<MarkdownEditorSheetHandle>();
    const view = await render(
      <TestProviders>
        <MarkdownEditorSheet
          ref={sheetRef}
          visible
          warmImmediately
          docKey="note:new:1"
          revision={1}
          initialMarkdown=""
          surface="note"
          autoFocus={false}
        />
      </TestProviders>,
    );

    // WebView is not DOM_READY yet: imperative focus('end') is queued.
    expect(mockDomHarness.calls.focusEditor).toEqual([]);
    sheetRef.current?.focus('end');
    expect(mockDomHarness.calls.focusEditor).toEqual([]);

    // Same docKey receives a revision bump (e.g. title commit saving the new note) before DOM_READY:
    // queued focus MUST survive!
    await view.rerender(
      <TestProviders>
        <MarkdownEditorSheet
          ref={sheetRef}
          visible
          warmImmediately
          docKey="note:new:1"
          revision={2}
          initialMarkdown=""
          surface="note"
          autoFocus={false}
        />
      </TestProviders>,
    );

    // When DOM_READY finally fires, loadDocument loads without conflicting autoFocus and focusEditor('end') runs once.
    await act(async () => {
      mockDomHarness.triggerDomReady();
    });
    expect(mockDomHarness.calls.loadDocument).toHaveLength(1);
    const loaded = JSON.parse(mockDomHarness.calls.loadDocument[0]!) as { autoFocus?: boolean };
    expect(loaded.autoFocus).toBe(false);
    expect(mockDomHarness.calls.focusEditor).toEqual(['end']);
    await view.unmount();

    // Verify blur() before DOM_READY cancels queued focus cleanly.
    mockDomHarness.calls.loadDocument.length = 0;
    mockDomHarness.calls.focusEditor.length = 0;
    const blurRef = React.createRef<MarkdownEditorSheetHandle>();
    const blurView = await render(
      <TestProviders>
        <MarkdownEditorSheet
          ref={blurRef}
          visible
          warmImmediately
          docKey="note:new:2"
          revision={1}
          initialMarkdown=""
          surface="note"
          autoFocus={false}
        />
      </TestProviders>,
    );
    blurRef.current?.focus('start');
    blurRef.current?.blur();
    await act(async () => {
      mockDomHarness.triggerDomReady();
    });
    expect(mockDomHarness.calls.focusEditor).toEqual([]);
    await blurView.unmount();
  });

  it('drops a late edit from the document the warm editor just left', async () => {
    const onChangeMarkdown = jest.fn();
    const view = await render(
      <TestProviders>
        <MarkdownEditorSheet visible warmImmediately docKey="nte_a" initialMarkdown="A" surface="note" onChangeMarkdown={onChangeMarkdown} />
      </TestProviders>,
    );
    await act(async () => {
      mockDomHarness.triggerDomReady();
    });
    await view.rerender(
      <TestProviders>
        <MarkdownEditorSheet visible warmImmediately docKey="nte_b" initialMarkdown="B" surface="note" onChangeMarkdown={onChangeMarkdown} />
      </TestProviders>,
    );
    const onDocChange = mockDomHarness.lastProps?.onDocChange as (doc: string, rev: number, docKey: string | null) => void;
    await act(async () => {
      onDocChange('A plus late typing', 1, 'nte_a');
    });
    expect(onChangeMarkdown).not.toHaveBeenCalled();
    await act(async () => {
      onDocChange('B edited', 1, 'nte_b');
    });
    expect(onChangeMarkdown).toHaveBeenCalledWith('B edited');
  });

  it('passes secure DOMProps, toggles Styled/Raw without duplicate onModeChange, runs formatting commands, and flushes on Done', async () => {
    const onChangeMarkdown = jest.fn();
    const onModeChange = jest.fn();
    const onDocumentLoaded = jest.fn();
    const onDone = jest.fn();
    const onClose = jest.fn();
    const sheetRef = React.createRef<MarkdownEditorSheetHandle>();

    await render(
      <TestProviders mode="dark" surface="hybrid">
        <MarkdownEditorSheet
          ref={sheetRef}
          visible
          warmImmediately
          docKey="task-42"
          title="Task description"
          initialMarkdown={'# Plan\n- [ ] Ship Gate 1b'}
          surface="task"
          onChangeMarkdown={onChangeMarkdown}
          onModeChange={onModeChange}
          onDocumentLoaded={onDocumentLoaded}
          onDone={onDone}
          onClose={onClose}
        />
      </TestProviders>,
    );

    // Locked-down secure DOMProps from Wave 1 editor-dom foundation
    const domProps = mockDomHarness.lastProps?.dom as Record<string, unknown>;
    expect(domProps.useExpoDOMWebView).toBe(true);
    expect(domProps.unstable_useExpoModulesBridge).toBe(false);
    expect(domProps.hideKeyboardAccessoryView).toBe(true);
    expect(domProps.style).toEqual(expect.objectContaining({ flex: 1 }));

    // Flat resolved dark palette tokens with zero light-dark()
    const tokensJson = String(mockDomHarness.lastProps?.themeTokensJson ?? '');
    expect(tokensJson).toContain('"colorMode":"dark"');
    expect(tokensJson).not.toContain('light-dark(');

    // Initial draft loaded on first DOM_READY and notifies onDocumentLoaded
    expect(mockDomHarness.calls.loadDocument).toHaveLength(1);
    expect(JSON.parse(mockDomHarness.calls.loadDocument[0]!).doc).toBe('# Plan\n- [ ] Ship Gate 1b');
    expect(onDocumentLoaded).toHaveBeenCalledWith('task-42', 1, 1);

    // Toggle Styled -> Raw -> Styled: even though mock DOM echoes onModeChange, callback fires ONCE per change
    await fireEvent.press(screen.getByTestId('md-sheet-mode-raw'));
    expect(mockDomHarness.calls.setMode).toEqual(['raw']);
    expect(onModeChange.mock.calls).toEqual([['raw']]);

    await fireEvent.press(screen.getByTestId('md-sheet-mode-styled'));
    expect(mockDomHarness.calls.setMode).toEqual(['raw', 'styled']);
    expect(onModeChange.mock.calls).toEqual([['raw'], ['styled']]);

    // Imperative composition bridge forwards start/end cleanly to DOM
    sheetRef.current?.simulateComposition('start');
    sheetRef.current?.simulateComposition('end', '日本語');
    expect(mockDomHarness.calls.simulateComposition).toEqual([
      { phase: 'start' },
      { phase: 'end', text: '日本語' },
    ]);

    // Formatting bar command forwards to DOM bridge
    await fireEvent.press(screen.getByTestId('md-tool-bold'));
    expect(mockDomHarness.calls.execCommand).toContain('bold');

    // Edit in DOM and tap Done -> flushes snapshot and calls onDone with latest text
    await act(async () => {
      mockDomHarness.triggerDocChange('# Plan\n- [x] Shipped Gate 1b', 1);
    });
    expect(onChangeMarkdown).toHaveBeenCalledWith('# Plan\n- [x] Shipped Gate 1b');

    await fireEvent.press(screen.getByTestId('md-sheet-done'));
    await waitFor(() => {
      expect(onDone).toHaveBeenCalledWith('# Plan\n- [x] Shipped Gate 1b');
    });
    expect(mockDomHarness.calls.requestSnapshot).toHaveLength(1);
  });

  it('forwards post-mount readOnly prop updates into the mounted DOM editor', async () => {
    const view = await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="task-readonly"
          initialMarkdown="Editable"
          readOnly={false}
        />
      </TestProviders>,
    );

    expect(mockDomHarness.calls.setReadOnly).toEqual([]);

    await view.rerender(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="task-readonly"
          initialMarkdown="Editable"
          readOnly
        />
      </TestProviders>,
    );
    expect(mockDomHarness.calls.setReadOnly).toEqual([true]);

    await view.rerender(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="task-readonly"
          initialMarkdown="Editable"
          readOnly={false}
        />
      </TestProviders>,
    );
    expect(mockDomHarness.calls.setReadOnly).toEqual([true, false]);
  });

  it('recovers unsaved draft automatically when the OS kills and reloads the WebView renderer', async () => {
    const metricsBox: { current: MarkdownEditorMetrics | null } = { current: null };

    await render(
      <TestProviders>
        <MarkdownEditorSheet
          visible
          warmImmediately
          docKey="task-recover"
          initialMarkdown="Initial text"
          onMetricsChange={(metrics) => {
            metricsBox.current = metrics;
          }}
        />
      </TestProviders>,
    );

    expect(mockDomHarness.calls.loadDocument).toHaveLength(1);
    expect(metricsBox.current?.recoveryCount).toBe(0);

    // User types new unsaved text inside DOM
    await act(async () => {
      mockDomHarness.triggerDocChange('Unsaved text typed before OS renderer kill', 1);
    });

    // Simulate WebView renderer kill + reload firing a second DOM_READY
    await act(async () => {
      mockDomHarness.triggerDomReady();
    });

    expect(metricsBox.current?.recoveryCount).toBe(1);
    expect(mockDomHarness.calls.loadDocument).toHaveLength(2);
    const recoveredPayload = JSON.parse(mockDomHarness.calls.loadDocument[1]!) as {
      docKey: string;
      doc: string;
      revision: number;
    };
    expect(recoveredPayload.docKey).toBe('task-recover');
    expect(recoveredPayload.doc).toBe('Unsaved text typed before OS renderer kill');
    expect(recoveredPayload.revision).toBeGreaterThan(1);

    // Also confirm intentional empty draft "" is preserved on a subsequent renderer kill
    await act(async () => {
      mockDomHarness.triggerDocChange('', 2);
    });
    await act(async () => {
      mockDomHarness.triggerDomReady();
    });

    expect(metricsBox.current?.recoveryCount).toBe(2);
    expect(mockDomHarness.calls.loadDocument).toHaveLength(3);
    expect(JSON.parse(mockDomHarness.calls.loadDocument[2]!).doc).toBe('');
  });

  it('renders Flat Architectural on tablets and single Phone look on phones across Light and Dark modes', async () => {
    const originalWindow = Dimensions.get('window');
    const originalScreen = Dimensions.get('screen');
    const tabletMetrics = {
      frame: { x: 0, y: 0, width: 1024, height: 768 },
      insets: { top: 24, right: 0, bottom: 20, left: 0 },
    };

    try {
      await act(async () => {
        Dimensions.set({
          window: { width: 1024, height: 768, scale: 2, fontScale: 1 },
          screen: { width: 1024, height: 768, scale: 2, fontScale: 1 },
        });
      });

      for (const mode of ['light', 'dark'] as const) {
        const view = await render(
          <TestProviders mode={mode} metrics={tabletMetrics}>
            <MarkdownEditorSheet
              visible
              warmImmediately
              docKey={`tablet-${mode}`}
              initialMarkdown="Surface check"
            />
          </TestProviders>,
        );

        expect(screen.getByTestId('md-editor-sheet')).toBeTruthy();
        expect(screen.getByTestId('md-sheet-surface-flat')).toBeTruthy();
        await view.unmount();
      }

      await act(async () => {
        Dimensions.set({
          window: { width: 390, height: 844, scale: 3, fontScale: 1 },
          screen: { width: 390, height: 844, scale: 3, fontScale: 1 },
        });
      });
      const phoneView = await render(
        <TestProviders mode="dark">
          <MarkdownEditorSheet
            visible
            warmImmediately
            docKey="phone-surface-check"
            initialMarkdown="Phone look check"
          />
        </TestProviders>,
      );
      expect(screen.getByTestId('md-sheet-surface-phone')).toBeTruthy();
      await phoneView.unmount();
    } finally {
      await act(async () => {
        Dimensions.set({ window: originalWindow, screen: originalScreen });
      });
    }
  });
});

describe('Gate1MarkdownHarness', () => {
  it('renders the editor harness and switches cleanly to interactive NativeMarkdownView preview', async () => {
    await render(
      <TestProviders>
        <Gate1MarkdownHarness />
      </TestProviders>,
    );

    expect(screen.getByTestId('gate1-status-panel')).toBeTruthy();
    expect(screen.getByTestId('md-editor-sheet')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('gate1-preview-toggle'));
    expect(screen.getByTestId('gate1-native-preview-scroll')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('native-md-task-link-T-12'));
    expect(screen.getByText(/Last link: task:T-12/)).toBeTruthy();
  });
});
