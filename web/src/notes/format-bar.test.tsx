import type { EditorView } from '@codemirror/view';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Table2 } from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../components/ui/icon-button';
import {
  computeExpandedFormatBarWidth,
  emptyFormatState,
  FormatBar,
  formatBarCapabilities,
  shouldCollapseFormatBarInsert,
  type FormatBarInsertAction,
  type FormatBarSurface,
} from './format-bar';
import { MarkdownEditor } from './markdown-editor';
import * as tableEditor from './table-editor';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useSearch: () => undefined,
}));

const nullViewRef: { current: EditorView | null } = { current: null };

function renderBar(surface: FormatBarSurface, extraInsertActions?: readonly FormatBarInsertAction[]) {
  return renderToStaticMarkup(
    <TooltipProvider>
      <FormatBar
        viewRef={nullViewRef}
        active={emptyFormatState}
        surface={surface}
        extraInsertActions={extraInsertActions}
      />
    </TooltipProvider>,
  );
}

describe('formatBarCapabilities', () => {
  it('enables Table and Horizontal rule on Task descriptions (keeping @ item link off per ADR-0030) and all insert actions on Notes, Drive, Scratchpad, and Workbench', () => {
    expect(formatBarCapabilities('notes')).toEqual({ insertItemLink: true, insertTable: true, insertHorizontalRule: true, compactInsert: false });
    expect(formatBarCapabilities('drive')).toEqual({ insertItemLink: true, insertTable: true, insertHorizontalRule: true, compactInsert: false });
    expect(formatBarCapabilities('scratchpad')).toEqual({ insertItemLink: true, insertTable: true, insertHorizontalRule: true, compactInsert: false });
    expect(formatBarCapabilities('workbench')).toEqual({ insertItemLink: true, insertTable: true, insertHorizontalRule: true, compactInsert: true });
    expect(formatBarCapabilities('task')).toEqual({ insertItemLink: false, insertTable: true, insertHorizontalRule: true, compactInsert: false });
  });
});

describe('shouldCollapseFormatBarInsert', () => {
  it('never collapses when there are no insert actions', () => {
    expect(shouldCollapseFormatBarInsert({
      insertCount: 0,
      compactInsert: true,
      isPhone: true,
      containerWidth: 120,
      requiredWidth: 250,
      currentlyCollapsed: false,
    })).toBe(false);
  });

  it('always collapses on phone viewports and compact surfaces like Workbench', () => {
    expect(shouldCollapseFormatBarInsert({
      insertCount: 1,
      compactInsert: true,
      isPhone: false,
      containerWidth: 400,
      requiredWidth: 236,
      currentlyCollapsed: false,
    })).toBe(true);

    expect(shouldCollapseFormatBarInsert({
      insertCount: 1,
      compactInsert: false,
      isPhone: true,
      containerWidth: 366,
      requiredWidth: 236,
      currentlyCollapsed: false,
    })).toBe(true);
  });

  it('collapses desktop bars when container width is below required width and applies hysteresis before expanding', () => {
    const required = computeExpandedFormatBarWidth(5, 3, 32); // 5 primary + HR/@/Table = 300px
    expect(required).toBe(300);

    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 340,
      requiredWidth: required,
      currentlyCollapsed: false,
    })).toBe(false);

    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 290,
      requiredWidth: required,
      currentlyCollapsed: false,
    })).toBe(true);

    // Inside hysteresis band [300, 312): stays collapsed instead of oscillating.
    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 306,
      requiredWidth: required,
      currentlyCollapsed: true,
    })).toBe(true);

    // Past hysteresis band (>= 312): expands back cleanly.
    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 312,
      requiredWidth: required,
      currentlyCollapsed: true,
    })).toBe(false);
  });
});

describe('FormatBar rendering by surface', () => {
  for (const surface of ['notes', 'drive', 'scratchpad'] as const) {
    it(`renders @ Link Outpost item, Table, and Horizontal rule inline on desktop ${surface} without aria-pressed`, () => {
      const html = renderBar(surface);
      expect(html).toContain(`data-format-surface="${surface}"`);
      expect(html).toContain('data-overflow="expanded"');
      expect(html).toContain('aria-label="Link Outpost item"');
      expect(html).toContain('data-insert-action="item-link"');
      expect(html).toContain('aria-label="Table"');
      expect(html).toContain('data-insert-action="table"');
      expect(html).toContain('aria-label="Horizontal rule"');
      expect(html).toContain('data-insert-action="horizontal-rule"');
      expect(html).not.toContain('data-testid="notes-format-insert-trigger"');
      // Action buttons must not carry aria-pressed.
      const itemLinkButton = /<button[^>]*data-insert-action="item-link"[^>]*>/.exec(html)?.[0] ?? '';
      const tableButton = /<button[^>]*data-insert-action="table"[^>]*>/.exec(html)?.[0] ?? '';
      const hrButton = /<button[^>]*data-insert-action="horizontal-rule"[^>]*>/.exec(html)?.[0] ?? '';
      expect(itemLinkButton).not.toContain('aria-pressed');
      expect(tableButton).not.toContain('aria-pressed');
      expect(hrButton).not.toContain('aria-pressed');
    });
  }

  it('collapses secondary insert controls (@, Table, Horizontal rule) into the Insert menu on Workbench', () => {
    const html = renderBar('workbench');
    expect(html).toContain('data-format-surface="workbench"');
    expect(html).toContain('data-overflow="compact"');
    expect(html).toContain('data-testid="notes-format-insert-trigger"');
    expect(html).toContain('aria-label="Insert"');
    expect(html).not.toContain('data-insert-action="item-link"');
    expect(html).not.toContain('data-insert-action="table"');
    expect(html).not.toContain('data-insert-action="horizontal-rule"');
  });

  it('renders Text style, inline formatting, emoji, Table, and Horizontal rule on Task descriptions while omitting @ item link and Attach', () => {
    const html = renderBar('task');
    expect(html).toContain('data-format-surface="task"');
    expect(html).toContain('data-overflow="expanded"');
    expect(html).toContain('aria-label="Text style"');
    expect(html).toContain('aria-label="Bold"');
    expect(html).toContain('aria-label="Italic"');
    expect(html).toContain('aria-label="Checklist"');
    expect(html).toContain('aria-label="Link"');
    expect(html).toContain('aria-label="Insert emoji"');
    expect(html).toContain('aria-label="Table"');
    expect(html).toContain('data-insert-action="table"');
    expect(html).toContain('aria-label="Horizontal rule"');
    expect(html).toContain('data-insert-action="horizontal-rule"');
    expect(html).not.toContain('Link Outpost item');
    expect(html).not.toContain('data-insert-action="item-link"');
    expect(html).not.toContain('Attach');
    expect(html).not.toContain('notes-format-insert-trigger');
    const tableButton = /<button[^>]*data-insert-action="table"[^>]*>/.exec(html)?.[0] ?? '';
    const hrButton = /<button[^>]*data-insert-action="horizontal-rule"[^>]*>/.exec(html)?.[0] ?? '';
    expect(tableButton).not.toContain('aria-pressed');
    expect(hrButton).not.toContain('aria-pressed');
  });

  it('integrates extraInsertActions alongside @, Table, and Horizontal rule in the same inline/compact Insert group', () => {
    const extraActions: FormatBarInsertAction[] = [
      { id: 'custom-insert', label: 'Custom insert', icon: Table2, run: () => {} },
    ];

    const notesHtml = renderBar('notes', extraActions);
    expect(notesHtml).toContain('data-insert-action="item-link"');
    expect(notesHtml).toContain('data-insert-action="table"');
    expect(notesHtml).toContain('data-insert-action="horizontal-rule"');
    expect(notesHtml).toContain('data-insert-action="custom-insert"');

    const workbenchHtml = renderBar('workbench', extraActions);
    expect(workbenchHtml).toContain('data-overflow="compact"');
    expect(workbenchHtml).toContain('data-testid="notes-format-insert-trigger"');
    expect(workbenchHtml).not.toContain('data-insert-action="item-link"');
    expect(workbenchHtml).not.toContain('data-insert-action="table"');
    expect(workbenchHtml).not.toContain('data-insert-action="custom-insert"');
  });
});

describe('FormatBar active Styled table cell state', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('disables Text style and Checklist while keeping Bold, Italic, Link, @ Link Outpost item, Table, and Horizontal rule enabled', () => {
    vi.spyOn(tableEditor, 'hasActiveTableCell').mockReturnValue(true);

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <FormatBar
          viewRef={{ current: {} as EditorView }}
          active={{ bold: true, italic: true, strike: false, block: 'checklist' }}
          surface="notes"
        />
      </TooltipProvider>,
    );

    const buttonTag = (ariaLabel: string) =>
      new RegExp(`<button[^>]*aria-label="${ariaLabel}"[^>]*>`).exec(html)?.[0] ?? '';

    expect(buttonTag('Text style')).toContain('disabled=""');
    expect(buttonTag('Checklist')).toContain('disabled=""');
    expect(buttonTag('Checklist')).toContain('aria-pressed="false"');

    expect(buttonTag('Bold')).not.toContain('disabled=');
    expect(buttonTag('Bold')).toContain('aria-pressed="false"');
    expect(buttonTag('Italic')).not.toContain('disabled=');
    expect(buttonTag('Italic')).toContain('aria-pressed="false"');
    expect(buttonTag('Link')).not.toContain('disabled=');
    expect(buttonTag('Link Outpost item')).not.toContain('disabled=');
    expect(buttonTag('Table')).not.toContain('disabled=');
    expect(buttonTag('Horizontal rule')).not.toContain('disabled=');
  });
});

describe('StandaloneMarkdownEditor inline showFormatBar', () => {
  it('wraps the inline FormatBar in a standalone format slot when showFormatBar is true and omits it when false', () => {
    const queryClient = new QueryClient();
    const withBar = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MarkdownEditor
            standalone
            surface="task"
            showFormatBar
            docKey="tsk_1:0"
            userID="usr_1"
            initialContent=""
            testID="task-dialog-description"
            onChange={() => {}}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    expect(withBar).toContain('class="notes-format-slot notes-standalone-format-slot"');
    expect(withBar).toContain('data-testid="notes-format-bar"');
    expect(withBar).toContain('data-format-surface="task"');
    expect(withBar).toContain('data-insert-action="table"');
    expect(withBar).toContain('data-insert-action="horizontal-rule"');
    expect(withBar).not.toContain('data-insert-action="item-link"');

    const withoutBar = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MarkdownEditor
            standalone
            surface="task"
            docKey="tsk_1:0"
            userID="usr_1"
            initialContent=""
            testID="task-dialog-description"
            onChange={() => {}}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    expect(withoutBar).not.toContain('notes-standalone-format-slot');
    expect(withoutBar).not.toContain('data-testid="notes-format-bar"');
  });
});
