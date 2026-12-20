import { pickedCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { StateEffect, StateField, Text, type EditorState } from '@codemirror/state';
import { EditorView, getTooltip, keymap, showTooltip, type Tooltip } from '@codemirror/view';
import { editorProfile } from './editor-profile';
import { completeItemLink, notesAutocompletion } from './item-link-autocomplete';
import { completeWikilink } from './wikilink-editor';
import { completeNoteTag } from './tag-autocomplete';
import { formatSelection, insertLink, setBlockStyle, inlineFormats as formats, type InlineFormat as Format } from './format-commands';
import { attachmentHostAdapter, canCompleteInMarkdown, completeAttachment, openAttachmentPicker } from './attachment-actions';
import { focusTableCellEffect, interactiveTableEditorEnabled } from './table-editor';

export { formatSelection };

export const formattingKeys = keymap.of([
  { key: 'Mod-b', run: formatSelection('bold') },
  { key: 'Mod-i', run: formatSelection('italic') },
  { key: 'Mod-Shift-l', run: setBlockStyle('checklist') },
]);

const dismissFormatting = StateEffect.define<null>();

function createToolbar(view: EditorView) {
  const doc = view.dom.ownerDocument;
  const dom = doc.createElement('div');
  dom.className = 'cm-styled-toolbar';
  dom.setAttribute('role', 'toolbar');
  dom.setAttribute('aria-label', 'Text formatting');
  dom.setAttribute('focusgroup', 'toolbar wrap');
  for (const format of Object.keys(formats) as Format[]) {
    const { label, glyph } = formats[format];
    const button = doc.createElement('button');
    button.type = 'button';
    button.dataset.format = format;
    button.textContent = glyph;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.addEventListener('mousedown', (event) => {
      if (event.button === 0) event.preventDefault();
    });
    button.addEventListener('click', () => {
      formatSelection(format)(view);
      view.focus();
    });
    dom.append(button);
  }

  const linkButton = doc.createElement('button');
  linkButton.type = 'button';
  linkButton.dataset.format = 'link';
  linkButton.setAttribute('aria-label', 'Link');
  linkButton.title = 'Link';
  const svgNS = 'http://www.w3.org/2000/svg';
  const linkIcon = doc.createElementNS(svgNS, 'svg');
  linkIcon.setAttribute('viewBox', '0 0 24 24');
  linkIcon.setAttribute('width', '14');
  linkIcon.setAttribute('height', '14');
  linkIcon.setAttribute('fill', 'none');
  linkIcon.setAttribute('stroke', 'currentColor');
  linkIcon.setAttribute('stroke-width', '2');
  linkIcon.setAttribute('stroke-linecap', 'round');
  linkIcon.setAttribute('stroke-linejoin', 'round');
  linkIcon.setAttribute('aria-hidden', 'true');
  for (const d of ['M9 17H7A5 5 0 0 1 7 7h2', 'M15 7h2a5 5 0 1 1 0 10h-2', 'M8 12h8']) {
    const path = doc.createElementNS(svgNS, 'path');
    path.setAttribute('d', d);
    linkIcon.append(path);
  }
  linkButton.append(linkIcon);
  linkButton.addEventListener('mousedown', (event) => {
    if (event.button === 0) event.preventDefault();
  });
  linkButton.addEventListener('click', () => {
    insertLink(view);
    view.focus();
  });
  dom.append(linkButton);

  if (!('focusGroup' in dom)) installToolbarNavigation(dom);
  dom.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    view.focus();
    view.dispatch({ effects: dismissFormatting.of(null) });
  });
  return { dom, offset: { x: 0, y: 4 } };
}

export function syncToolbarTabStops(toolbar: HTMLElement) {
  const buttons = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button:not([hidden])'));
  const active = buttons.find((button) => !button.disabled && button.tabIndex === 0)
    ?? buttons.find((button) => !button.disabled)
    ?? buttons[0];
  for (const button of buttons) {
    button.tabIndex = button === active ? 0 : -1;
  }
}

export function installToolbarNavigation(toolbar: HTMLElement): () => void {
  const getButtons = () =>
    Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button:not([hidden])'))
      .filter((button) => !button.disabled);

  syncToolbarTabStops(toolbar);

  const onFocusIn = (event: FocusEvent) => {
    const buttons = getButtons();
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !buttons.includes(target)) return;
    for (const button of buttons) {
      button.tabIndex = button === target ? 0 : -1;
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const buttons = getButtons();
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0 || buttons.length === 0) return;
    const rtl = getComputedStyle(toolbar).direction === 'rtl';
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      case 'ArrowRight': next = current + (rtl ? -1 : 1); break;
      case 'ArrowLeft': next = current + (rtl ? 1 : -1); break;
      default: return;
    }
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  };

  toolbar.addEventListener('focusin', onFocusIn);
  toolbar.addEventListener('keydown', onKeyDown);
  return () => {
    toolbar.removeEventListener('focusin', onFocusIn);
    toolbar.removeEventListener('keydown', onKeyDown);
  };
}

function formattingTooltip(state: EditorState): Tooltip | null {
  if (state.facet(editorProfile) === 'mobile') return null;
  const { empty, from, to } = state.selection.main;
  return empty || state.readOnly ? null : { pos: from, end: to, above: true, create: createToolbar };
}

const formatting = StateField.define<Tooltip | null>({
  create: formattingTooltip,
  update(tooltip, transaction) {
    if (transaction.effects.some((effect) => effect.is(dismissFormatting))) return null;
    if (transaction.docChanged || !transaction.startState.selection.eq(transaction.state.selection)) {
      return formattingTooltip(transaction.state);
    }
    return tooltip;
  },
  provide: (field) => showTooltip.from(field),
});

function slashCommand(
  label: string,
  template: string,
  selection?: { from: number; to?: number },
  options?: { focusFirstTableCell?: boolean },
): Completion {
  return {
    label,
    apply(view, completion, from, to) {
      const { doc } = view.state;
      const line = doc.lineAt(from);
      const indent = from - line.from;
      const padding = ' '.repeat(indent);
      // Keep the inserted block separate from adjoining prose, quotes, and tables.
      const blankBefore = line.number > 1 && doc.line(line.number - 1).text.trim() !== '';
      const blankAfter = line.number < doc.lines && doc.line(line.number + 1).text.trim() !== '';
      const lines = template.split('\n').map((text, index) => index || blankBefore ? padding + text : text);
      if (blankBefore) lines.unshift('');
      if (blankAfter) lines.push('');
      const insert = Text.of(lines);
      const start = from + (blankBefore ? 1 + indent : 0);
      const position = (offset: number) => start + offset + (template.slice(0, offset).match(/\n/g)?.length ?? 0) * indent;
      const anchor = position(selection?.from ?? template.length);
      const head = selection?.to === undefined ? anchor : position(selection.to);
      const focusTable = options?.focusFirstTableCell && view.state.facet(interactiveTableEditorEnabled);
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor, head },
        ...(focusTable ? { effects: focusTableCellEffect.of({ tablePos: start, row: 0, col: 0, caret: 'all' }) } : {}),
        annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
        userEvent: 'input.complete',
        scrollIntoView: true,
      });
    },
  };
}

const slashCommands = [
  slashCommand('Heading 1', '# '),
  slashCommand('Heading 2', '## '),
  slashCommand('Heading 3', '### '),
  slashCommand('Checklist', '- [ ] '),
  slashCommand('Tip callout', '> [!tip] Tip\n> '),
  slashCommand('Warning callout', '> [!warning] Warning\n> '),
  slashCommand('Info callout', '> [!info] Info\n> '),
  slashCommand('Note callout', '> [!note] Note\n> '),
  slashCommand('Danger callout', '> [!danger] Danger\n> '),
  slashCommand('Code block', '```\n\n```', { from: 4 }),
  slashCommand('Table', '| Column A | Column B |\n| --- | --- |\n|  |  |', { from: 2, to: 10 }, { focusFirstTableCell: true }),
  slashCommand('Divider', '---'),
];

export type OpenTemplatePicker = (insert: (source: string) => void) => void;

function templateCommand(open: OpenTemplatePicker): Completion {
  return {
    label: 'Template',
    apply(view, completion, from, to) {
      const { doc } = view.state;
      open((source) => {
        if (!view.dom.isConnected || view.state.doc !== doc || view.state.readOnly) {
          throw new Error('The note changed. Close the picker and type /template again.');
        }
        const insert = Text.of(source.split(/\r?\n/));
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
          userEvent: 'input.complete',
          scrollIntoView: true,
        });
      });
    },
  };
}

const completeSlash = (openTemplate?: OpenTemplatePicker): CompletionSource => ({ state, pos }) => {
  if (!canCompleteInMarkdown(state, pos)) return null;
  const line = state.doc.lineAt(pos);
  const text = line.text.replace(/\r$/, '');
  const match = /^( {0,3})\/[a-z0-9 -]*$/i.exec(text);
  if (!match || pos !== line.from + text.length) return null;
  const indent = match[1]!.length;
  const query = text.slice(indent + 1).toLowerCase();
  const commands = [...slashCommands];
  if (openTemplate) commands.push(templateCommand(openTemplate));
  if (state.facet(attachmentHostAdapter)?.openPicker) commands.push(openAttachmentPicker);
  const options = commands.filter(({ label }) => label.toLowerCase().includes(query));
  if (!options.length) return null;
  return {
    from: line.from + indent,
    options,
    filter: false,
    getMatch(completion) {
      const start = completion.label.toLowerCase().indexOf(query);
      return query ? [start, start + query.length] : [];
    },
  };
};

export const styledActions = (openTemplate?: OpenTemplatePicker) => [
  formatting,
  notesAutocompletion([completeSlash(openTemplate), completeAttachment, completeWikilink, completeNoteTag, completeItemLink]),
  EditorView.contentAttributes.of({ 'aria-keyshortcuts': 'Alt+F10' }),
  keymap.of([
    {
      key: 'Alt-F10',
      run(view) {
        const tooltip = view.state.field(formatting);
        const toolbar = tooltip && getTooltip(view, tooltip)?.dom;
        const button = toolbar?.querySelector<HTMLButtonElement>('button:not([tabindex="-1"])');
        if (!button) return false;
        button.focus({ preventScroll: true });
        return true;
      },
    },
  ]),
];
