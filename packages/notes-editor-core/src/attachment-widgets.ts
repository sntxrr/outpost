import { syntaxTree } from '@codemirror/language';
import { type EditorState, type Range } from '@codemirror/state';
import { Decoration, WidgetType, type EditorView } from '@codemirror/view';
import {
  attachmentHostAdapter,
  type AttachmentHostAdapter,
  type AttachmentResolveRequest,
  type AttachmentResolveState,
} from './attachment-actions';
import { idleSourceDecorations, revealSource } from './idle-source';
import { frontmatterEnd } from './obsidian-syntax';

type Asset = {
  syntax: 'wiki' | 'relative';
  target: string;
  label: string;
  image: boolean;
  dimensions?: { width: number; height?: number };
};

const cleanMarkdown = (text: string) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');

function imageDimensions(size?: string) {
  const match = size?.trim().match(/^([1-9]\d{0,4})(?:x([1-9]\d{0,4}))?$/i);
  return match ? { width: Number(match[1]), height: match[2] ? Number(match[2]) : undefined } : undefined;
}

function relativeTarget(url: string) {
  let raw = url.startsWith('<') && url.endsWith('>') ? url.slice(1, -1) : url;
  // Match only Workspace-relative references. Never resolve a browser URL or
  // pass authored Markdown to an href or src.
  if (/^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/i.test(raw)) return;
  raw = cleanMarkdown(raw).split(/[?#]/, 1)[0]!;
  try {
    return decodeURIComponent(raw) || undefined;
  } catch {
    return undefined;
  }
}

function subscribeAttachment(
  adapter: AttachmentHostAdapter,
  request: AttachmentResolveRequest,
  onUpdate: (state: AttachmentResolveState) => void,
): () => void {
  if (adapter.subscribeResolve) {
    return adapter.subscribeResolve(request, onUpdate);
  }
  if (!adapter.resolve) {
    onUpdate({ status: 'error' });
    return () => {};
  }
  const controller = new AbortController();
  let disposed = false;
  onUpdate({ status: 'pending' });
  void adapter.resolve(request, controller.signal).then(
    (data) => {
      if (!disposed) onUpdate({ status: 'success', data });
    },
    () => {
      if (!disposed) onUpdate({ status: 'error' });
    },
  );
  return () => {
    disposed = true;
    controller.abort();
  };
}

const disposeWidget = new WeakMap<HTMLElement, () => void>();

class AttachmentWidget extends WidgetType {
  constructor(
    readonly adapter: AttachmentHostAdapter,
    readonly asset: Asset,
    readonly source: string,
  ) {
    super();
  }

  eq(other: AttachmentWidget) {
    return this.adapter === other.adapter && this.source === other.source;
  }

  toDOM(view: EditorView) {
    const doc = view.dom.ownerDocument;
    const { asset, adapter } = this;
    const wrapper = doc.createElement('span');
    wrapper.className = 'cm-note-attachment';
    const showSource = doc.createElement('button');
    showSource.type = 'button';
    showSource.className = 'cm-note-attachment-source';
    showSource.setAttribute('aria-label', `Edit ${asset.image ? 'image' : 'file link'} source: ${asset.label}`);
    showSource.addEventListener('mousedown', (event) => {
      if (event.button === 0) event.preventDefault();
    });
    showSource.addEventListener('click', () => revealSource(view, view.posAtDOM(wrapper)));
    wrapper.append(showSource);

    let rendered: string | undefined;
    const render = (state: AttachmentResolveState) => {
      const key = state.status === 'success'
        ? [state.data.id, state.data.modified_at, state.data.size_bytes].join(':')
        : state.status;
      if (rendered === key) return;
      rendered = key;
      if (state.status !== 'success') {
        showSource.textContent = asset.image
          ? `${state.status === 'pending' ? 'Loading image' : 'Image unavailable'}: ${asset.label}`
          : this.source;
        wrapper.replaceChildren(showSource);
        return;
      }
      const data = state.data;
      if (asset.image) {
        const src = adapter.contentURL?.(data, key);
        if (!src) {
          showSource.textContent = `Image unavailable: ${asset.label}`;
          wrapper.replaceChildren(showSource);
          view.requestMeasure();
          return;
        }
        const image = doc.createElement('img');
        image.alt = asset.label;
        image.decoding = 'async';
        if (asset.dimensions) {
          const { width, height } = asset.dimensions;
          image.width = width;
          if (height) {
            image.height = height;
            image.style.aspectRatio = `${width} / ${height}`;
          }
        }
        image.addEventListener('load', () => view.requestMeasure());
        image.addEventListener('error', () => {
          if (showSource.contains(image)) showSource.textContent = `Image unavailable: ${asset.label}`;
          view.requestMeasure();
        });
        image.src = src;
        showSource.replaceChildren(image);
        wrapper.replaceChildren(showSource);
      } else {
        const link = doc.createElement('a');
        link.href = adapter.downloadURL?.(data) ?? '#';
        link.download = data.name;
        link.textContent = asset.label;
        showSource.textContent = 'Edit source';
        showSource.classList.add('cm-note-file-edit');
        wrapper.replaceChildren(link, showSource);
      }
      view.requestMeasure();
    };

    const unsubscribe = subscribeAttachment(
      adapter,
      { target: asset.target, syntax: asset.syntax },
      render,
    );
    disposeWidget.set(wrapper, unsubscribe);
    return wrapper;
  }

  destroy(dom: HTMLElement) {
    disposeWidget.get(dom)?.();
    disposeWidget.delete(dom);
  }
}

function collectAttachments(state: EditorState) {
  const adapter = state.facet(attachmentHostAdapter);
  const decorations: Range<Decoration>[] = [];
  if (!adapter || (!adapter.resolve && !adapter.subscribeResolve)) return decorations;
  const start = frontmatterEnd(state);
  syntaxTree(state).iterate({
    from: start,
    enter({ node, name, from, to }) {
      if (to <= start || ['Frontmatter', 'ObsidianComment', 'Table', 'InlineCode'].includes(name)) return false;
      if (name !== 'ObsidianEmbed' && name !== 'Image' && name !== 'Link') return;
      if (state.doc.lineAt(from).number !== state.doc.lineAt(to).number) return false;
      const source = state.sliceDoc(from, to);
      let asset: Asset;
      if (name === 'ObsidianEmbed') {
        const [path, size] = source.slice(3, -2).split('|', 2);
        const target = path?.split('#', 1)[0]?.trim();
        if (!target) return false;
        asset = { syntax: 'wiki', target, image: true, label: target.split('/').at(-1)!, dimensions: imageDimensions(size) };
      } else {
        const url = node.getChild('URL');
        const close = node.getChildren('LinkMark')[1];
        const target = url && relativeTarget(state.sliceDoc(url.from, url.to));
        const image = name === 'Image';
        if (!target || !close || (!image && (node.getChild('Image') || /\.md$/i.test(target)))) return;
        const rawLabel = state.sliceDoc(from + (image ? 2 : 1), close.from);
        const suffix = image ? /(?<!\\)\|([^|]+)$/.exec(rawLabel) : null;
        const dimensions = imageDimensions(suffix?.[1]);
        const label = cleanMarkdown(dimensions ? rawLabel.slice(0, suffix!.index).trimEnd() : rawLabel);
        asset = { syntax: 'relative', target, image, label: label || target.split('/').at(-1)!, dimensions };
      }
      decorations.push(Decoration.replace({ widget: new AttachmentWidget(adapter, asset, source) }).range(from, to));
      return false;
    },
  });
  return decorations;
}

export const attachmentWidgets = idleSourceDecorations(
  collectAttachments,
  (before, after) => before.facet(attachmentHostAdapter) !== after.facet(attachmentHostAdapter),
);
