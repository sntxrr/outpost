import { syntaxTree } from '@codemirror/language';
import { Facet, type EditorState, type Range } from '@codemirror/state';
import { Decoration, type EditorView, WidgetType } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import {
  appendLabelNodes,
  buildLabelNodes,
  flattenLabelText,
  type ExternalLinkLabelNode,
} from './external-links';
import { idleSourceDecorations, revealSource } from './idle-source';
import { parseItemLinkURI, type ItemLinkKind, type ParsedItemLinkURI } from './item-link-uri';
import { frontmatterEnd } from './obsidian-syntax';
import './item-links.css';

export interface ItemLinkHostAdapter {
  open: (parsed: ParsedItemLinkURI, label: string) => Promise<void> | void;
}

export const itemLinkHostAdapter = Facet.define<ItemLinkHostAdapter, ItemLinkHostAdapter | undefined>({
  combine: (values) => values[0],
});

export type ItemLinkScope = ItemLinkHostAdapter;
export const itemLinkScope = itemLinkHostAdapter;

export interface ItemLinkCandidate {
  from: number;
  to: number;
  parsed: ParsedItemLinkURI;
  plainLabel: string;
  labelNodes: readonly ExternalLinkLabelNode[];
}

const EXCLUDED_SUBTREE_NODES = new Set([
  'Frontmatter',
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'Table',
  'ObsidianComment',
  'ObsidianCommentBlock',
  'Comment',
  'CommentBlock',
  'ProcessingInstruction',
  'ProcessingInstructionBlock',
  'ObsidianWikilink',
  'ObsidianEmbed',
  'Image',
  'HTMLTag',
  'HTMLBlock',
  'LinkReference',
]);

const KIND_LABELS: Record<ItemLinkKind, string> = {
  contact: 'Contact',
  email: 'Email',
  task: 'Task',
  event: 'Calendar event',
  file: 'Drive item',
  note: 'Note',
};

type IconElementDef = readonly [tag: 'path' | 'rect' | 'circle', attrs: Readonly<Record<string, string>>];

// Exact Lucide icon geometry matching TaskLinkIcon (Mail, Calendar, ContactRound, SquareCheckBig, File, BookOpen).
const KIND_ICON_NODES: Record<ItemLinkKind, readonly IconElementDef[]> = {
  email: [
    ['path', { d: 'm22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7' }],
    ['rect', { x: '2', y: '4', width: '20', height: '16', rx: '2' }],
  ],
  event: [
    ['path', { d: 'M8 2v3' }],
    ['path', { d: 'M16 2v3' }],
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
    ['path', { d: 'M3 9h18' }],
  ],
  contact: [
    ['path', { d: 'M16 2v2' }],
    ['path', { d: 'M17.915 21a6 6 0 10-12 0' }],
    ['path', { d: 'M8 2v2' }],
    ['circle', { cx: '12', cy: '11', r: '4' }],
    ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
  ],
  task: [
    ['path', { d: 'M21 10.656V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.344' }],
    ['path', { d: 'm9 11 3 3L22 4' }],
  ],
  file: [
    ['path', { d: 'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z' }],
    ['path', { d: 'M14 2v5a1 1 0 0 0 1 1h5' }],
  ],
  note: [
    ['path', { d: 'M12 5v16' }],
    ['path', { d: 'M20.001 19A2 2 0 0022 17V5a2 2 0 00-1.999-2L16 3.002A5 5 0 0012 5a5 5 0 00-4-2H4a2 2 0 00-2 2v12a2 2 0 001.999 2H8a5 5 0 014 2 5 5 0 014-2z' }],
  ],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

export function createItemKindIcon(
  doc: Document,
  kind: ItemLinkKind,
  className = 'cm-styled-item-link-icon',
): SVGElement | HTMLElement {
  const createSVG = typeof doc.createElementNS === 'function'
    ? (tag: string) => doc.createElementNS(SVG_NS, tag)
    : (tag: string) => doc.createElement(tag);
  const svg = createSVG('svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('data-item-icon', kind);
  for (const [tag, attrs] of KIND_ICON_NODES[kind]) {
    const child = createSVG(tag);
    for (const [name, value] of Object.entries(attrs)) {
      child.setAttribute(name, value);
    }
    svg.append(child);
  }
  return svg;
}

export function collectItemLinkCandidates(state: EditorState): ItemLinkCandidate[] {
  const start = frontmatterEnd(state);
  const tree = syntaxTree(state);
  const parseEnd = Math.min(state.doc.length, tree.length);
  if (start >= parseEnd) return [];

  const candidates: ItemLinkCandidate[] = [];

  tree.iterate({
    from: start,
    to: parseEnd,
    enter({ node, name, from, to }) {
      if (to <= start) return false;
      if (EXCLUDED_SUBTREE_NODES.has(name)) return false;
      if (name !== 'Link') return;
      if (node.getChild('Image')) return false;

      const urlNode = node.getChild('URL');
      if (!urlNode) return false;
      const rawUrl = state.sliceDoc(urlNode.from, urlNode.to);
      const parsed = parseItemLinkURI(rawUrl, { unescapeMarkdown: true });
      if (!parsed) return false;

      const marks = node.getChildren('LinkMark');
      const openBracket = marks.find((mark) => mark.from === from && state.sliceDoc(mark.from, mark.to) === '[');
      let closeBracket: SyntaxNode | undefined;
      for (const mark of marks) {
        if (mark.to <= urlNode.from && state.sliceDoc(mark.from, mark.to) === ']') {
          closeBracket = mark;
        }
      }
      if (!openBracket || !closeBracket || closeBracket.from < openBracket.to) return false;

      const labelNodes = buildLabelNodes(state, node, openBracket.to, closeBracket.from);
      const plainLabel = flattenLabelText(labelNodes).trim();
      const effectiveNodes: readonly ExternalLinkLabelNode[] = plainLabel
        ? labelNodes
        : [{ kind: 'text', text: parsed.targetID }];
      const effectivePlain = plainLabel || parsed.targetID;

      candidates.push({
        from,
        to,
        parsed,
        plainLabel: effectivePlain,
        labelNodes: effectiveNodes,
      });
      return false;
    },
  });

  candidates.sort((a, b) => a.from - b.from || a.to - b.to);
  return candidates;
}

export class ItemLinkWidget extends WidgetType {
  readonly labelKey: string;

  constructor(
    readonly parsed: ParsedItemLinkURI,
    readonly plainLabel: string,
    readonly labelNodes: readonly ExternalLinkLabelNode[],
    readonly readOnly: boolean,
    readonly scope?: ItemLinkScope,
  ) {
    super();
    this.labelKey = JSON.stringify(labelNodes);
  }

  eq(other: ItemLinkWidget): boolean {
    return this.parsed.rawURI === other.parsed.rawURI
      && this.labelKey === other.labelKey
      && this.readOnly === other.readOnly
      && this.scope === other.scope;
  }

  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const wrapper = doc.createElement('span');
    wrapper.className = 'cm-styled-item-link';
    wrapper.dataset.itemKind = this.parsed.kind;

    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.className = 'cm-styled-item-link-trigger';
    trigger.dataset.itemKind = this.parsed.kind;
    trigger.dataset.itemTargetId = this.parsed.targetID;
    trigger.title = `Open ${KIND_LABELS[this.parsed.kind]}: ${this.plainLabel}`;
    trigger.setAttribute('aria-description', `${KIND_LABELS[this.parsed.kind]} link`);

    const icon = createItemKindIcon(doc, this.parsed.kind);
    const labelSpan = doc.createElement('span');
    labelSpan.className = 'cm-styled-item-link-label';
    appendLabelNodes(doc, labelSpan, this.labelNodes);
    trigger.append(icon, labelSpan);

    let pending = false;
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (pending || !this.scope) return;
      pending = true;
      trigger.dataset.resolving = 'true';
      trigger.setAttribute('aria-busy', 'true');
      Promise.resolve(this.scope.open(this.parsed, this.plainLabel)).finally(() => {
        pending = false;
        delete trigger.dataset.resolving;
        trigger.removeAttribute('aria-busy');
      });
    });

    wrapper.addEventListener('mousedown', (event) => {
      if (event.button === 0 && event.target instanceof HTMLElement && event.target.closest('button')) {
        event.preventDefault();
      }
    });

    if (this.readOnly) {
      wrapper.append(trigger);
      return wrapper;
    }

    const edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'cm-styled-item-link-edit';
    edit.textContent = 'Edit';
    edit.setAttribute('aria-label', `Edit item link source: ${this.plainLabel}`);
    edit.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!wrapper.isConnected) return;
      revealSource(view, view.posAtDOM(wrapper));
    });

    wrapper.append(trigger, edit);
    return wrapper;
  }
}

function collectItemLinkDecorations(state: EditorState): Range<Decoration>[] {
  const scope = state.facet(itemLinkScope);
  return collectItemLinkCandidates(state).map((candidate) =>
    Decoration.replace({
      widget: new ItemLinkWidget(
        candidate.parsed,
        candidate.plainLabel,
        candidate.labelNodes,
        state.readOnly,
        scope,
      ),
    }).range(candidate.from, candidate.to),
  );
}

export const itemLinkWidgets = idleSourceDecorations(
  collectItemLinkDecorations,
  (before, after) =>
    before.readOnly !== after.readOnly
    || before.facet(itemLinkScope) !== after.facet(itemLinkScope),
);
