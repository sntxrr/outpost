import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { SyntaxNode } from '@lezer/common';
import { findBareExternalLinks, parseSafeExternalURL, parseSafeRelativeLinkDestination } from './external-links';
import { parseItemLinkURI, type ItemLinkKind, type ParsedItemLinkURI } from './item-link-uri';
import { createItemKindIcon } from './item-links';
import { decodeHtmlEntities, parseLinkTitle } from './markdown-text';
import { obsidianSyntax } from './obsidian-syntax';

export type TableCellInlineNode =
  | { kind: 'text'; text: string }
  | { kind: 'bold' | 'italic' | 'strike' | 'highlight'; children: readonly TableCellInlineNode[] }
  | { kind: 'code'; text: string }
  | {
      kind: 'external-link';
      href: string;
      plainLabel: string;
      children: readonly TableCellInlineNode[];
      tooltip?: string;
      linkKind: 'markdown' | 'autolink' | 'bare';
    }
  | {
      kind: 'item-link';
      parsed: ParsedItemLinkURI;
      plainLabel: string;
      children: readonly TableCellInlineNode[];
    }
  | {
      kind: 'relative-link';
      destination: string;
      children: readonly TableCellInlineNode[];
      tooltip: string;
    }
  | { kind: 'wikilink'; target: string; label: string };

export interface TableCellPreviewHandlers {
  openItemLink?: (parsed: ParsedItemLinkURI, label: string) => Promise<void> | void;
  openWikilink?: (target: string, label: string) => Promise<void> | void;
}

const cellInlineParser = markdown({
  base: markdownLanguage,
  extensions: [obsidianSyntax],
  addKeymap: false,
}).language.parser;
const INLINE_PREFIX = 'x ';

const KIND_LABELS: Record<ItemLinkKind, string> = {
  contact: 'Contact',
  email: 'Email',
  task: 'Task',
  event: 'Calendar event',
  file: 'Drive item',
  note: 'Note',
};

function flattenInlineText(nodes: readonly TableCellInlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
      case 'code':
        out += node.text;
        break;
      case 'wikilink':
        out += node.label;
        break;
      default:
        out += flattenInlineText(node.children);
        break;
    }
  }
  return out;
}

function pushTextNode(nodes: TableCellInlineNode[], text: string): void {
  if (!text) return;
  const prev = nodes[nodes.length - 1];
  if (prev && prev.kind === 'text') {
    prev.text += text;
  } else {
    nodes.push({ kind: 'text', text });
  }
}

function pushPlainSegment(nodes: TableCellInlineNode[], segment: string, allowLinks: boolean): void {
  if (!segment) return;
  if (!allowLinks) {
    pushTextNode(nodes, segment);
    return;
  }
  const bareLinks = findBareExternalLinks(segment, 0);
  if (bareLinks.length === 0) {
    pushTextNode(nodes, segment);
    return;
  }
  let cursor = 0;
  for (const link of bareLinks) {
    if (link.from > cursor) {
      pushTextNode(nodes, segment.slice(cursor, link.from));
    }
    nodes.push({
      kind: 'external-link',
      href: link.href,
      plainLabel: link.plainLabel,
      children: [{ kind: 'text', text: link.plainLabel }],
      tooltip: link.tooltip,
      linkKind: 'bare',
    });
    cursor = link.to;
  }
  if (cursor < segment.length) {
    pushTextNode(nodes, segment.slice(cursor));
  }
}

function buildInlineNodes(
  docText: string,
  parent: SyntaxNode,
  rangeFrom: number,
  rangeTo: number,
  allowLinks: boolean,
): TableCellInlineNode[] {
  const nodes: TableCellInlineNode[] = [];
  let cursor = rangeFrom;

  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.to <= rangeFrom) continue;
    if (child.from >= rangeTo) break;
    const childFrom = Math.max(child.from, rangeFrom);
    const childTo = Math.min(child.to, rangeTo);
    if (childFrom > cursor) {
      pushPlainSegment(nodes, docText.slice(cursor, childFrom), allowLinks);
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
          nodes.push({
            kind,
            children: buildInlineNodes(docText, child, innerFrom, innerTo, allowLinks),
          });
        } else {
          pushTextNode(nodes, docText.slice(childFrom, childTo));
        }
        break;
      }

      case 'InlineCode': {
        const marks = child.getChildren('CodeMark');
        const innerFrom = marks[0]?.to ?? childFrom;
        const innerTo = marks.at(-1)?.from ?? childTo;
        if (innerFrom < innerTo) {
          let codeText = docText.slice(innerFrom, innerTo);
          // CommonMark §6.1: strip one leading + trailing space when both exist and not all spaces.
          if (codeText.length >= 2 && codeText.startsWith(' ') && codeText.endsWith(' ') && /[^ ]/.test(codeText)) {
            codeText = codeText.slice(1, -1);
          }
          nodes.push({ kind: 'code', text: codeText });
        } else {
          pushTextNode(nodes, docText.slice(childFrom, childTo));
        }
        break;
      }

      case 'Link': {
        const urlNode = allowLinks && !child.getChild('Image') ? child.getChild('URL') : null;
        if (!urlNode) {
          pushTextNode(nodes, docText.slice(childFrom, childTo));
          break;
        }
        const rawUrl = docText.slice(urlNode.from, urlNode.to);
        const marks = child.getChildren('LinkMark');
        const openBracket = marks.find((mark) => mark.from === child.from && docText.slice(mark.from, mark.to) === '[');
        let closeBracket: SyntaxNode | undefined;
        for (const mark of marks) {
          if (mark.to <= urlNode.from && docText.slice(mark.from, mark.to) === ']') {
            closeBracket = mark;
          }
        }
        if (!openBracket || !closeBracket || closeBracket.from < openBracket.to) {
          pushTextNode(nodes, docText.slice(childFrom, childTo));
          break;
        }

        const itemParsed = parseItemLinkURI(rawUrl, { unescapeMarkdown: true });
        if (itemParsed) {
          const labelChildren = buildInlineNodes(docText, child, openBracket.to, closeBracket.from, false);
          const plainLabel = flattenInlineText(labelChildren).trim();
          const effectiveChildren: readonly TableCellInlineNode[] = plainLabel
            ? labelChildren
            : [{ kind: 'text', text: itemParsed.targetID }];
          nodes.push({
            kind: 'item-link',
            parsed: itemParsed,
            plainLabel: plainLabel || itemParsed.targetID,
            children: effectiveChildren,
          });
          break;
        }

        const safeHref = parseSafeExternalURL(rawUrl, { unescapeMarkdown: true });
        if (safeHref) {
          const labelChildren = buildInlineNodes(docText, child, openBracket.to, closeBracket.from, false);
          const plainLabel = flattenInlineText(labelChildren).trim();
          const fallbackText = rawUrl.startsWith('<') && rawUrl.endsWith('>') ? rawUrl.slice(1, -1).trim() : rawUrl.trim();
          const effectiveChildren: readonly TableCellInlineNode[] = plainLabel
            ? labelChildren
            : [{ kind: 'text', text: fallbackText || safeHref }];
          const effectivePlain = plainLabel || fallbackText || safeHref;
          const linkTitle = parseLinkTitle(docText, child);
          nodes.push({
            kind: 'external-link',
            href: safeHref,
            plainLabel: effectivePlain,
            children: effectiveChildren,
            tooltip: linkTitle ? `${linkTitle} — ${safeHref}` : safeHref,
            linkKind: 'markdown',
          });
          break;
        }

        const relativeDestination = parseSafeRelativeLinkDestination(rawUrl, { unescapeMarkdown: true });
        if (relativeDestination && closeBracket.from > openBracket.to) {
          const labelChildren = buildInlineNodes(docText, child, openBracket.to, closeBracket.from, false);
          if (flattenInlineText(labelChildren).trim()) {
            const linkTitle = parseLinkTitle(docText, child);
            nodes.push({
              kind: 'relative-link',
              destination: relativeDestination,
              children: labelChildren,
              tooltip: linkTitle ? `${linkTitle} — ${relativeDestination}` : relativeDestination,
            });
            break;
          }
        }

        // Reject dangerous or unsupported schemes as inert plain text (never a link).
        pushTextNode(nodes, docText.slice(childFrom, childTo));
        break;
      }

      case 'Autolink': {
        const urlNode = allowLinks ? child.getChild('URL') : null;
        if (urlNode) {
          const rawUrl = docText.slice(urlNode.from, urlNode.to);
          const safeHref = parseSafeExternalURL(rawUrl);
          if (safeHref) {
            nodes.push({
              kind: 'external-link',
              href: safeHref,
              plainLabel: rawUrl,
              children: [{ kind: 'text', text: rawUrl }],
              tooltip: safeHref,
              linkKind: 'autolink',
            });
            break;
          }
        }
        pushTextNode(nodes, docText.slice(childFrom, childTo));
        break;
      }

      case 'URL': {
        const segment = docText.slice(childFrom, childTo);
        const validBoundary = childFrom <= INLINE_PREFIX.length || /[\s([{'"«“‘]/.test(docText[childFrom - 1]!);
        pushPlainSegment(nodes, segment, allowLinks && validBoundary);
        break;
      }

      case 'ObsidianWikilink': {
        if (allowLinks) {
          const target = docText.slice(child.from + 2, child.to - 2);
          if (target.length <= 4096 && target.trim()) {
            const delimiter = target.indexOf('|');
            const label = (delimiter < 0 ? target : target.slice(delimiter + 1).trim() || target.slice(0, delimiter)).trim();
            nodes.push({ kind: 'wikilink', target, label });
            break;
          }
        }
        pushTextNode(nodes, docText.slice(childFrom, childTo));
        break;
      }

      case 'ObsidianComment': {
        pushTextNode(nodes, '…');
        break;
      }

      case 'Escape': {
        const escaped = docText.slice(childFrom, childTo);
        pushTextNode(nodes, escaped.startsWith('\\') && escaped.length > 1 ? escaped.slice(1) : escaped);
        break;
      }

      case 'Entity': {
        pushTextNode(nodes, decodeHtmlEntities(docText.slice(childFrom, childTo)));
        break;
      }

      default: {
        // Keep unknown/HTML tags as inert plain text (never interpret raw HTML).
        pushTextNode(nodes, docText.slice(childFrom, childTo));
        break;
      }
    }

    cursor = childTo;
  }

  if (cursor < rangeTo) {
    pushPlainSegment(nodes, docText.slice(cursor, rangeTo), allowLinks);
  }

  return nodes;
}

/**
 * Parses a single-line GFM table cell's logical text into inline preview AST
 * nodes using the same CommonMark + GFM + Obsidian syntax parser as the main
 * editor while preventing block-level constructs (`#`, `-`, `>`, `---`, etc.).
 */
export function parseTableCellInline(rawCellText: string): TableCellInlineNode[] {
  const singleLine = rawCellText.replace(/\r\n|\r|\n/g, ' ');
  if (!singleLine) return [];
  const prefixed = INLINE_PREFIX + singleLine;
  const tree = cellInlineParser.parse(prefixed);
  const paragraph = tree.topNode.firstChild ?? tree.topNode;
  return buildInlineNodes(prefixed, paragraph, INLINE_PREFIX.length, prefixed.length, true);
}

/** Returns true when rendering the inline AST produces formatted elements or text differing from raw Markdown. */
export function hasFormattedInlinePreview(rawCellText: string, nodes: readonly TableCellInlineNode[]): boolean {
  if (nodes.length === 0) return rawCellText.length > 0;
  return !(nodes.length === 1 && nodes[0]!.kind === 'text' && nodes[0]!.text === rawCellText);
}

function appendInlineDOM(
  doc: Document,
  parent: HTMLElement,
  nodes: readonly TableCellInlineNode[],
  handlers: TableCellPreviewHandlers,
): void {
  for (const node of nodes) {
    switch (node.kind) {
      case 'text': {
        parent.append(doc.createTextNode(node.text));
        break;
      }
      case 'bold': {
        const el = doc.createElement('strong');
        el.className = 'cm-styled-bold';
        appendInlineDOM(doc, el, node.children, handlers);
        parent.append(el);
        break;
      }
      case 'italic': {
        const el = doc.createElement('em');
        el.className = 'cm-styled-italic';
        appendInlineDOM(doc, el, node.children, handlers);
        parent.append(el);
        break;
      }
      case 'strike': {
        const el = doc.createElement('del');
        el.className = 'cm-styled-strike';
        appendInlineDOM(doc, el, node.children, handlers);
        parent.append(el);
        break;
      }
      case 'highlight': {
        const el = doc.createElement('span');
        el.className = 'cm-styled-highlight';
        appendInlineDOM(doc, el, node.children, handlers);
        parent.append(el);
        break;
      }
      case 'code': {
        const el = doc.createElement('code');
        el.className = 'cm-styled-inline-code';
        el.textContent = node.text;
        parent.append(el);
        break;
      }
      case 'external-link': {
        const anchor = doc.createElement('a');
        anchor.className = 'cm-styled-external-link-anchor cm-table-cell-link';
        anchor.href = node.href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.dataset.linkKind = node.linkKind;
        if (node.tooltip) anchor.title = node.tooltip;
        appendInlineDOM(doc, anchor, node.children, handlers);
        parent.append(anchor);
        break;
      }
      case 'item-link': {
        const icon = createItemKindIcon(doc, node.parsed.kind);
        const labelSpan = doc.createElement('span');
        labelSpan.className = 'cm-styled-item-link-label';
        appendInlineDOM(doc, labelSpan, node.children, handlers);

        if (handlers.openItemLink) {
          const openItemLink = handlers.openItemLink;
          const button = doc.createElement('button');
          button.type = 'button';
          button.className = 'cm-styled-item-link-trigger cm-table-cell-item-link';
          button.dataset.itemKind = node.parsed.kind;
          button.dataset.itemTargetId = node.parsed.targetID;
          button.title = `Open ${KIND_LABELS[node.parsed.kind]}: ${node.plainLabel}`;
          button.setAttribute('aria-description', `${KIND_LABELS[node.parsed.kind]} link`);
          button.append(icon, labelSpan);

          let pending = false;
          button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (pending) return;
            pending = true;
            button.dataset.resolving = 'true';
            button.setAttribute('aria-busy', 'true');
            Promise.resolve(openItemLink(node.parsed, node.plainLabel)).finally(() => {
              pending = false;
              delete button.dataset.resolving;
              button.removeAttribute('aria-busy');
            });
          });

          parent.append(button);
        } else {
          const span = doc.createElement('span');
          span.className = 'cm-styled-item-link-trigger cm-table-cell-item-link';
          span.dataset.itemKind = node.parsed.kind;
          span.dataset.itemTargetId = node.parsed.targetID;
          span.append(icon, labelSpan);
          parent.append(span);
        }
        break;
      }
      case 'relative-link': {
        const span = doc.createElement('span');
        span.className = 'cm-styled-relative-link';
        span.title = node.tooltip;
        appendInlineDOM(doc, span, node.children, handlers);
        parent.append(span);
        break;
      }
      case 'wikilink': {
        if (handlers.openWikilink) {
          const openWikilink = handlers.openWikilink;
          const button = doc.createElement('button');
          button.type = 'button';
          button.className = 'cm-styled-wikilink cm-table-cell-wikilink';
          button.dataset.wikilinkTarget = node.target;
          button.title = `Open note: ${node.label}`;
          button.textContent = node.label;

          let pending = false;
          button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (pending) return;
            pending = true;
            button.dataset.resolving = 'true';
            button.setAttribute('aria-busy', 'true');
            Promise.resolve(openWikilink(node.target, node.label)).finally(() => {
              pending = false;
              delete button.dataset.resolving;
              button.removeAttribute('aria-busy');
            });
          });

          parent.append(button);
        } else {
          const span = doc.createElement('span');
          span.className = 'cm-styled-wikilink';
          span.dataset.wikilinkTarget = node.target;
          span.textContent = node.label;
          parent.append(span);
        }
        break;
      }
    }
  }
}

/**
 * Renders the styled inline Markdown preview of `rawCellText` into `container`.
 * Returns whether the rendered preview contains formatted elements/transforms.
 */
export function renderTableCellPreview(
  container: HTMLElement,
  rawCellText: string,
  handlers: TableCellPreviewHandlers,
): boolean {
  const doc = container.ownerDocument;
  const nodes = parseTableCellInline(rawCellText);
  container.replaceChildren();
  appendInlineDOM(doc, container, nodes, handlers);
  return hasFormattedInlinePreview(rawCellText, nodes);
}
