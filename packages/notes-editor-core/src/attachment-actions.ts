import { closeCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Facet, type EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { frontmatterEnd } from './obsidian-syntax';

export interface AttachmentImageSuggestion {
  readonly id: string;
  readonly name: string;
  readonly path?: string;
}

export interface AttachmentResolveRequest {
  readonly target: string;
  readonly syntax: 'wiki' | 'relative';
}

export interface ResolvedAttachment {
  readonly id: string;
  readonly name: string;
  readonly modified_at?: string;
  readonly size_bytes?: number;
}

export type AttachmentResolveState =
  | { readonly status: 'pending'; readonly data?: undefined }
  | { readonly status: 'error'; readonly data?: undefined }
  | { readonly status: 'success'; readonly data: ResolvedAttachment };

/**
 * Pure host-adapter Facet for Markdown image embeds, Drive file links,
 * `![[` autocomplete, and attachment picker actions.
 */
export interface AttachmentHostAdapter {
  /** Opens the host attachment picker to insert an image/file at `[from, to]`. */
  openPicker?: (view: EditorView, from: number, to: number, query?: string) => void;
  /** Inserts an existing attachment chosen from `![[` autocomplete. */
  selectImage?: (view: EditorView, from: number, to: number, id: string) => void;
  /** Searches attachable images for `![[` autocomplete. */
  searchImages?: (query: string, signal: AbortSignal) => Promise<readonly AttachmentImageSuggestion[]>;
  /** Resolves a `![[...]]` or relative Markdown link into attachment metadata. */
  resolve?: (request: AttachmentResolveRequest, signal?: AbortSignal) => Promise<ResolvedAttachment>;
  /**
   * Optional reactive subscription (for example, backed by TanStack QueryObserver
   * on web). When omitted, `AttachmentWidget` falls back to calling `resolve()`.
   */
  subscribeResolve?: (
    request: AttachmentResolveRequest,
    onUpdate: (state: AttachmentResolveState) => void,
  ) => () => void;
  /** Builds the inline image `<img src>` URL for a resolved attachment. */
  contentURL?: (attachment: ResolvedAttachment, versionKey: string) => string;
  /** Builds the file download `<a href>` URL for a resolved non-image attachment. */
  downloadURL?: (attachment: ResolvedAttachment) => string;
}

export const attachmentHostAdapter = Facet.define<
  AttachmentHostAdapter,
  AttachmentHostAdapter | undefined
>({
  combine: (values) => {
    if (values.length === 0) return undefined;
    if (values.length === 1) return values[0];
    return Object.assign({}, ...values);
  },
});

export function canCompleteInMarkdown(state: EditorState, pos: number) {
  if (state.readOnly || !state.selection.main.empty || pos < frontmatterEnd(state)) return false;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  const node = tree.resolveInner(pos, -1).cursor();
  do {
    if (['FencedCode', 'CodeBlock', 'InlineCode', 'ObsidianComment', 'Frontmatter'].includes(node.name)) return false;
  } while (node.parent());
  return true;
}

export const openAttachmentPicker: Completion = {
  label: 'Embed Drive image',
  apply(view, _completion, from, to) {
    closeCompletion(view);
    view.state.facet(attachmentHostAdapter)?.openPicker?.(view, from, to);
  },
};

export const completeAttachment: CompletionSource = async (context) => {
  const { state, pos } = context;
  const adapter = state.facet(attachmentHostAdapter);
  if (!adapter?.openPicker || !canCompleteInMarkdown(state, pos)) return null;
  const match = context.matchBefore(/!\[\[[^\][|\r\n]{0,120}/);
  if (!match || match.from < frontmatterEnd(state)) return null;
  const query = match.text.slice(3);
  const openPicker = adapter.openPicker;
  const browse: Completion = {
    ...openAttachmentPicker,
    apply(view, _completion, from, to) {
      closeCompletion(view);
      openPicker(view, from, to, query);
    },
  };
  const options = [browse];
  if (query.trim() && adapter.searchImages && adapter.selectImage) {
    const controller = new AbortController();
    context.addEventListener('abort', () => controller.abort(), { onDocChange: true });
    const matches = await adapter.searchImages(query, controller.signal).catch(() => undefined);
    if (context.aborted) return null;
    const selectImage = adapter.selectImage;
    for (const item of matches ?? []) {
      options.push({
        label: item.name,
        detail: item.path,
        type: 'image',
        apply(view, _completion, from, to) {
          closeCompletion(view);
          selectImage(view, from, to, item.id);
        },
      });
    }
  }
  // CodeMirror automatically adds a closing bracket. Replace only the closer
  // that belongs to the in-progress embed.
  const suffix = state.sliceDoc(pos, Math.min(state.doc.length, pos + 2));
  return { from: match.from, to: pos + (/^\]{1,2}/.exec(suffix)?.[0].length ?? 0), options, filter: false };
};
