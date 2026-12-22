import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { Facet, StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { idleSourceDecorations, revealSource, selectionTouches } from './idle-source';
import { decodeHtmlEntities, parseLinkTitle, unescapeMarkdown } from './markdown-text';
import { frontmatterEnd } from './obsidian-syntax';
import './external-links.css';

export type ExternalLinkKind = 'markdown' | 'autolink' | 'bare';

export interface ExternalLinkHostAdapter {
  /**
   * Optional plain-click handler for external links (used on mobile WebViews
   * to route taps to the native browser / WebBrowser). When omitted, standard
   * browser anchor navigation (`target="_blank" rel="noopener noreferrer"`) runs.
   */
  open: (href: string, kind: ExternalLinkKind) => Promise<void> | void;
}

export const externalLinkHostAdapter = Facet.define<
  ExternalLinkHostAdapter,
  ExternalLinkHostAdapter | undefined
>({
  combine: (values) => values[0],
});

export type ExternalLinkLabelNode =
  | { kind: 'text'; text: string }
  | { kind: 'bold' | 'italic' | 'strike' | 'code' | 'highlight'; children: readonly ExternalLinkLabelNode[] };

export interface ExternalLinkCandidate {
  from: number;
  to: number;
  href: string;
  plainLabel: string;
  labelNodes: readonly ExternalLinkLabelNode[];
  kind: ExternalLinkKind;
  tooltip?: string;
}

const ASCII_CONTROL_RE = /[\u0000-\u001F\u007F]/;
const HTTP_SCHEME_RE = /^https?:\/\/[^/\s?#]/i;
const WEBCAL_SCHEME_RE = /^webcals?:\/\/[^/\s?#]/i;
const MAILTO_SCHEME_RE = /^mailto:[^\s<>?#]+/i;
const MAILTO_RECIPIENT_RE = /^[^\s@<>]+@[^\s@<>]+$/;
const BARE_URL_RE = /(?:https?:\/\/|webcals?:\/\/|mailto:)[^\s<>"'`]+/gi;
const BARE_URL_BOUNDARY_BEFORE_RE = /[\s([{'"«“‘]/;
const BARE_URL_TRAILING_PUNCT_RE = /[.,;:!?'"”’»]/;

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

const SEGMENT_BREAK_NODES = new Set([
  'EmphasisMark',
  'StrikethroughMark',
  'ObsidianHighlightMark',
  'HeaderMark',
  'QuoteMark',
  'ListMark',
  'TaskMarker',
]);

function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) count++;
  }
  return count;
}

/**
 * Validates and normalizes an external URL strictly to `http:`, `https:`, or
 * `mailto:`. Rejects dangerous schemes (`javascript:`, `data:`, `vbscript:`),
 * control-character obfuscations, relative paths, incomplete `https://` stubs,
 * and internal schemes such as `outpost-item://`.
 */
export function parseSafeExternalURL(
  raw: string,
  options: { unescapeMarkdown?: boolean } = {},
): string | null {
  if (!raw || ASCII_CONTROL_RE.test(raw)) return null;

  let candidate = raw.trim();
  if (options.unescapeMarkdown && candidate.startsWith('<') && candidate.endsWith('>')) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate || candidate.includes('<') || candidate.includes('>') || ASCII_CONTROL_RE.test(candidate)) {
    return null;
  }

  if (options.unescapeMarkdown) {
    candidate = unescapeMarkdown(candidate);
    if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
  }

  const isHttp = HTTP_SCHEME_RE.test(candidate);
  const isWebcal = !isHttp && WEBCAL_SCHEME_RE.test(candidate);
  const isMailto = !isHttp && !isWebcal && MAILTO_SCHEME_RE.test(candidate);
  if (!isHttp && !isWebcal && !isMailto) return null;

  if (options.unescapeMarkdown && candidate.includes('&')) {
    candidate = decodeHtmlEntities(candidate);
    if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
    if (!(HTTP_SCHEME_RE.test(candidate) || WEBCAL_SCHEME_RE.test(candidate) || MAILTO_SCHEME_RE.test(candidate))) {
      return null;
    }
  }

  if (isWebcal) {
    const schemeMatch = /^(webcals?):\/\//i.exec(candidate);
    if (!schemeMatch) return null;
    const scheme = schemeMatch[1]!.toLowerCase();
    try {
      const parsedWebcal = new URL(candidate.replace(/^webcals?:\/\//i, 'https://'));
      if (!parsedWebcal.hostname) return null;
      return `${scheme}://${parsedWebcal.href.slice('https://'.length)}`;
    } catch {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (!parsed.hostname) return null;
    return parsed.href;
  }

  if (parsed.protocol === 'mailto:') {
    if (!parsed.pathname) return null;
    const recipients = parsed.pathname.split(',').map((entry) => entry.trim());
    if (recipients.length === 0 || recipients.some((entry) => !MAILTO_RECIPIENT_RE.test(entry))) {
      return null;
    }
    return parsed.href;
  }

  return null;
}

function trimBareUrlTrailing(raw: string): string {
  let value = raw;
  while (value.length > 0) {
    const last = value[value.length - 1]!;
    if (BARE_URL_TRAILING_PUNCT_RE.test(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(value, ')') > countChar(value, '(')) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(value, ']') > countChar(value, '[')) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(value, '}') > countChar(value, '{')) {
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return value;
}

export function findBareExternalLinks(text: string, baseOffset: number): ExternalLinkCandidate[] {
  const results: ExternalLinkCandidate[] = [];
  BARE_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL_RE.exec(text)) !== null) {
    const startIndex = match.index;
    if (startIndex > 0 && !BARE_URL_BOUNDARY_BEFORE_RE.test(text[startIndex - 1]!)) {
      continue;
    }
    const candidateText = trimBareUrlTrailing(match[0]);
    if (!candidateText) continue;
    const href = parseSafeExternalURL(candidateText);
    if (!href) continue;
    results.push({
      from: baseOffset + startIndex,
      to: baseOffset + startIndex + candidateText.length,
      href,
      plainLabel: candidateText,
      labelNodes: [{ kind: 'text', text: candidateText }],
      kind: 'bare',
      tooltip: href,
    });
  }
  return results;
}

function normalizeInlineText(text: string): string {
  return text.replace(/\r?\n/g, ' ');
}

export function buildLabelNodes(
  state: EditorState,
  parent: SyntaxNode,
  rangeFrom: number,
  rangeTo: number,
): ExternalLinkLabelNode[] {
  const nodes: ExternalLinkLabelNode[] = [];
  let cursor = rangeFrom;

  const pushText = (text: string) => {
    const normalized = normalizeInlineText(text);
    if (!normalized) return;
    const prev = nodes[nodes.length - 1];
    if (prev && prev.kind === 'text') {
      prev.text += normalized;
    } else {
      nodes.push({ kind: 'text', text: normalized });
    }
  };

  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.to <= rangeFrom) continue;
    if (child.from >= rangeTo) break;
    const childFrom = Math.max(child.from, rangeFrom);
    const childTo = Math.min(child.to, rangeTo);
    if (childFrom > cursor) {
      pushText(state.sliceDoc(cursor, childFrom));
    }

    switch (child.name) {
      case 'StrongEmphasis':
      case 'Emphasis':
      case 'Strikethrough':
      case 'ObsidianHighlight': {
        const markName = child.name === 'Strikethrough'
          ? 'StrikethroughMark'
          : child.name === 'ObsidianHighlight'
            ? 'ObsidianHighlightMark'
            : 'EmphasisMark';
        const kind = child.name === 'StrongEmphasis'
          ? 'bold'
          : child.name === 'Emphasis'
            ? 'italic'
            : child.name === 'Strikethrough'
              ? 'strike'
              : 'highlight';
        const marks = child.getChildren(markName);
        const innerFrom = marks[0]?.to ?? childFrom;
        const innerTo = marks.at(-1)?.from ?? childTo;
        if (innerFrom < innerTo) {
          nodes.push({ kind, children: buildLabelNodes(state, child, innerFrom, innerTo) });
        }
        break;
      }
      case 'InlineCode': {
        const marks = child.getChildren('CodeMark');
        const innerFrom = marks[0]?.to ?? childFrom;
        const innerTo = marks.at(-1)?.from ?? childTo;
        if (innerFrom < innerTo) {
          nodes.push({
            kind: 'code',
            children: [{ kind: 'text', text: normalizeInlineText(state.sliceDoc(innerFrom, innerTo)) }],
          });
        }
        break;
      }
      case 'Escape': {
        const escaped = state.sliceDoc(childFrom, childTo);
        pushText(escaped.startsWith('\\') && escaped.length > 1 ? escaped.slice(1) : escaped);
        break;
      }
      case 'Entity': {
        pushText(decodeHtmlEntities(state.sliceDoc(childFrom, childTo)));
        break;
      }
      case 'ObsidianComment': {
        pushText('…');
        break;
      }
      default: {
        pushText(unescapeMarkdown(state.sliceDoc(childFrom, childTo)));
        break;
      }
    }
    cursor = childTo;
  }

  if (cursor < rangeTo) {
    pushText(state.sliceDoc(cursor, rangeTo));
  }

  return nodes;
}

export function flattenLabelText(nodes: readonly ExternalLinkLabelNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.text;
    } else {
      out += flattenLabelText(node.children);
    }
  }
  return out;
}

export function appendLabelNodes(doc: Document, parent: HTMLElement, nodes: readonly ExternalLinkLabelNode[]) {
  for (const node of nodes) {
    if (node.kind === 'text') {
      parent.append(doc.createTextNode(node.text));
      continue;
    }
    let el: HTMLElement;
    switch (node.kind) {
      case 'bold':
        el = doc.createElement('strong');
        el.className = 'cm-styled-bold';
        break;
      case 'italic':
        el = doc.createElement('em');
        el.className = 'cm-styled-italic';
        break;
      case 'strike':
        el = doc.createElement('del');
        el.className = 'cm-styled-strike';
        break;
      case 'code':
        el = doc.createElement('code');
        el.className = 'cm-styled-inline-code';
        break;
      case 'highlight':
        el = doc.createElement('span');
        el.className = 'cm-styled-highlight';
        break;
    }
    appendLabelNodes(doc, el, node.children);
    parent.append(el);
  }
}

function mergeRanges(ranges: { from: number; to: number }[]): { from: number; to: number }[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: { from: number; to: number }[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const next = ranges[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.from <= prev.to) {
      if (next.to > prev.to) prev.to = next.to;
    } else {
      merged.push({ from: next.from, to: next.to });
    }
  }
  return merged;
}

const SMALL_DOC_PARSE_LIMIT = 100_000;
const SMALL_DOC_PARSE_TIMEOUT_MS = 500;

function readMarkdownSyntaxTree(state: EditorState) {
  if (state.doc.length <= SMALL_DOC_PARSE_LIMIT && !syntaxTreeAvailable(state, state.doc.length)) {
    return ensureSyntaxTree(state, state.doc.length, SMALL_DOC_PARSE_TIMEOUT_MS) ?? syntaxTree(state);
  }
  return syntaxTree(state);
}

export function collectExternalLinkCandidates(state: EditorState): ExternalLinkCandidate[] {
  const start = frontmatterEnd(state);
  const tree = readMarkdownSyntaxTree(state);
  const parseEnd = Math.min(state.doc.length, tree.length);
  if (start >= parseEnd) return [];

  const candidates: ExternalLinkCandidate[] = [];
  const excluded: { from: number; to: number }[] = [];

  tree.iterate({
    from: start,
    to: parseEnd,
    enter({ node, name, from, to }) {
      if (to <= start) return false;
      if (EXCLUDED_SUBTREE_NODES.has(name)) {
        excluded.push({ from, to });
        return false;
      }
      if (SEGMENT_BREAK_NODES.has(name)) {
        excluded.push({ from, to });
        return false;
      }

      if (name === 'Link') {
        excluded.push({ from, to });
        if (node.getChild('Image')) return false;
        const urlNode = node.getChild('URL');
        if (!urlNode) return false;
        const rawUrl = state.sliceDoc(urlNode.from, urlNode.to);
        const href = parseSafeExternalURL(rawUrl, { unescapeMarkdown: true });
        if (!href) return false;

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
        const fallbackText = rawUrl.startsWith('<') && rawUrl.endsWith('>') ? rawUrl.slice(1, -1).trim() : rawUrl.trim();
        const effectiveNodes: readonly ExternalLinkLabelNode[] = plainLabel
          ? labelNodes
          : [{ kind: 'text', text: fallbackText || href }];
        const effectivePlain = plainLabel || fallbackText || href;
        const linkTitle = parseLinkTitle(state, node);

        candidates.push({
          from,
          to,
          href,
          plainLabel: effectivePlain,
          labelNodes: effectiveNodes,
          kind: 'markdown',
          tooltip: linkTitle ? `${linkTitle} — ${href}` : href,
        });
        return false;
      }

      if (name === 'Autolink') {
        excluded.push({ from, to });
        const urlNode = node.getChild('URL');
        if (!urlNode) return false;
        const rawUrl = state.sliceDoc(urlNode.from, urlNode.to);
        const href = parseSafeExternalURL(rawUrl);
        if (!href) return false;
        candidates.push({
          from,
          to,
          href,
          plainLabel: rawUrl,
          labelNodes: [{ kind: 'text', text: rawUrl }],
          kind: 'autolink',
          tooltip: href,
        });
        return false;
      }
    },
  });

  // Never scan bare URLs past an incomplete syntax tree: Lezer pads tree.length
  // to doc.length even when parsing stopped early, which would otherwise match
  // URLs inside unparsed code fences, HTML comments, or tables until parsing finishes.
  if (syntaxTreeAvailable(state, parseEnd)) {
    const mergedExcluded = mergeRanges(excluded);
    let pos = start;
    for (const gap of mergedExcluded) {
      if (gap.from > pos) {
        const segFrom = pos;
        const segTo = Math.min(gap.from, parseEnd);
        if (segTo > segFrom) {
          candidates.push(...findBareExternalLinks(state.sliceDoc(segFrom, segTo), segFrom));
        }
      }
      if (gap.to > pos) pos = gap.to;
    }
    if (pos < parseEnd) {
      candidates.push(...findBareExternalLinks(state.sliceDoc(pos, parseEnd), pos));
    }
  }

  candidates.sort((a, b) => a.from - b.from || a.to - b.to);
  return candidates;
}

export class ExternalLinkWidget extends WidgetType {
  readonly labelKey: string;

  constructor(
    readonly href: string,
    readonly plainLabel: string,
    readonly labelNodes: readonly ExternalLinkLabelNode[],
    readonly kind: ExternalLinkKind,
    readonly readOnly: boolean,
    readonly tooltip?: string,
    readonly host?: ExternalLinkHostAdapter,
  ) {
    super();
    this.labelKey = JSON.stringify(labelNodes);
  }

  eq(other: ExternalLinkWidget): boolean {
    return this.href === other.href
      && this.labelKey === other.labelKey
      && this.kind === other.kind
      && this.readOnly === other.readOnly
      && this.tooltip === other.tooltip
      && this.host === other.host;
  }

  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const wrapper = doc.createElement('span');
    wrapper.className = 'cm-styled-external-link';
    wrapper.dataset.linkKind = this.kind;

    const anchor = doc.createElement('a');
    anchor.className = 'cm-styled-external-link-anchor';
    anchor.href = this.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    if (this.tooltip) anchor.title = this.tooltip;
    appendLabelNodes(doc, anchor, this.labelNodes);

    if (this.host) {
      const host = this.host;
      anchor.addEventListener('click', (event) => {
        if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          void host.open(this.href, this.kind);
        }
      });
    }

    wrapper.addEventListener('mousedown', (event) => {
      if (event.button === 0 && event.target instanceof HTMLElement && event.target.closest('button, a')) {
        event.preventDefault();
      }
    });

    if (this.readOnly) {
      wrapper.append(anchor);
      return wrapper;
    }

    const edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'cm-styled-external-link-edit';
    edit.textContent = 'Edit';
    edit.setAttribute('aria-label', `Edit link source: ${this.plainLabel}`);
    edit.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!wrapper.isConnected) return;
      revealSource(view, view.posAtDOM(wrapper));
    });

    wrapper.append(anchor, edit);
    return wrapper;
  }
}

function collectExternalLinkDecorations(state: EditorState): Range<Decoration>[] {
  const host = state.facet(externalLinkHostAdapter);
  return collectExternalLinkCandidates(state).map((candidate) =>
    Decoration.replace({
      widget: new ExternalLinkWidget(
        candidate.href,
        candidate.plainLabel,
        candidate.labelNodes,
        candidate.kind,
        state.readOnly,
        candidate.tooltip,
        host,
      ),
    }).range(candidate.from, candidate.to),
  );
}

export const externalLinkWidgets = idleSourceDecorations(
  collectExternalLinkDecorations,
  (before, after) =>
    before.readOnly !== after.readOnly
    || before.facet(externalLinkHostAdapter) !== after.facet(externalLinkHostAdapter),
);

const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Validates a relative or fragment Markdown link destination (such as
 * `docs/adr/0025-foo.md`, `./notes.md`, `../README.md`, `/guide`, or `#intro`)
 * for path collapsing in Styled mode. Rejects every URI scheme (including
 * `http:`, `https:`, `mailto:`, `outpost-item:`, `javascript:`, `data:`,
 * `vbscript:`), protocol-relative URLs (`//...`), and control characters.
 */
export function parseSafeRelativeLinkDestination(
  raw: string,
  options: { unescapeMarkdown?: boolean } = {},
): string | null {
  if (!raw || ASCII_CONTROL_RE.test(raw)) return null;

  let candidate = raw.trim();
  if (options.unescapeMarkdown && candidate.startsWith('<') && candidate.endsWith('>')) {
    candidate = candidate.slice(1, -1).trim();
  }
  if (!candidate || candidate.includes('<') || candidate.includes('>') || ASCII_CONTROL_RE.test(candidate)) {
    return null;
  }

  if (options.unescapeMarkdown) {
    candidate = unescapeMarkdown(candidate);
    if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
    if (candidate.includes('&')) {
      candidate = decodeHtmlEntities(candidate);
      if (!candidate || ASCII_CONTROL_RE.test(candidate)) return null;
    }
  }

  if (candidate.startsWith('//') || URI_SCHEME_RE.test(candidate)) return null;
  return candidate;
}

export interface RelativeLinkCandidate {
  from: number;
  to: number;
  labelFrom: number;
  labelTo: number;
  destination: string;
  tooltip: string;
}

export function collectRelativeLinkCandidates(state: EditorState): RelativeLinkCandidate[] {
  const start = frontmatterEnd(state);
  const tree = readMarkdownSyntaxTree(state);
  const parseEnd = Math.min(state.doc.length, tree.length);
  if (start >= parseEnd) return [];

  const candidates: RelativeLinkCandidate[] = [];

  tree.iterate({
    from: start,
    to: parseEnd,
    enter({ node, name, from, to }) {
      if (to <= start) return false;
      if (EXCLUDED_SUBTREE_NODES.has(name) || SEGMENT_BREAK_NODES.has(name)) return false;
      if (name !== 'Link') return;
      if (node.getChild('Image')) return false;
      const urlNode = node.getChild('URL');
      if (!urlNode) return false;
      const rawUrl = state.sliceDoc(urlNode.from, urlNode.to);
      const destination = parseSafeRelativeLinkDestination(rawUrl, { unescapeMarkdown: true });
      if (!destination) return false;

      const marks = node.getChildren('LinkMark');
      const openBracket = marks.find((mark) => mark.from === from && state.sliceDoc(mark.from, mark.to) === '[');
      let closeBracket: SyntaxNode | undefined;
      for (const mark of marks) {
        if (mark.to <= urlNode.from && state.sliceDoc(mark.from, mark.to) === ']') {
          closeBracket = mark;
        }
      }
      if (!openBracket || !closeBracket || closeBracket.from <= openBracket.to) return false;
      if (!state.sliceDoc(openBracket.to, closeBracket.from).trim()) return false;

      const linkTitle = parseLinkTitle(state, node);
      candidates.push({
        from,
        to,
        labelFrom: openBracket.to,
        labelTo: closeBracket.from,
        destination,
        tooltip: linkTitle ? `${linkTitle} — ${destination}` : destination,
      });
      return false;
    },
  });

  return candidates;
}

const hiddenRelativeLinkMark = Decoration.replace({});

function buildRelativeLinkDecorations(state: EditorState, candidates: readonly RelativeLinkCandidate[]): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const candidate of candidates) {
    if (selectionTouches(state, candidate.from, candidate.to)) continue;
    ranges.push(
      hiddenRelativeLinkMark.range(candidate.from, candidate.labelFrom),
      Decoration.mark({
        class: 'cm-styled-relative-link',
        attributes: { title: candidate.tooltip },
      }).range(candidate.labelFrom, candidate.labelTo),
      hiddenRelativeLinkMark.range(candidate.labelTo, candidate.to),
    );
  }
  return Decoration.set(ranges, true);
}

export const relativeLinkDecorations = StateField.define<{
  candidates: RelativeLinkCandidate[];
  visible: DecorationSet;
}>({
  create(state) {
    const candidates = collectRelativeLinkCandidates(state);
    return { candidates, visible: buildRelativeLinkDecorations(state, candidates) };
  },
  update(value, transaction) {
    const { startState, state } = transaction;
    if (transaction.docChanged || syntaxTree(startState) !== syntaxTree(state)) {
      const candidates = collectRelativeLinkCandidates(state);
      return { candidates, visible: buildRelativeLinkDecorations(state, candidates) };
    }
    if (!startState.selection.eq(state.selection)) {
      return { candidates: value.candidates, visible: buildRelativeLinkDecorations(state, value.candidates) };
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.visible),
});
