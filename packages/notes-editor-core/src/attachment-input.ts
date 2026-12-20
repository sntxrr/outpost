import { isolateHistory } from '@codemirror/commands';
import { Prec, Text } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { frontmatterEnd } from './obsidian-syntax';

class AttachmentRanges {
  readonly pending = new Set<{ from: number; to: number }>();

  update({ changes }: ViewUpdate) {
    if (changes.empty) return;
    for (const range of this.pending) {
      const { from, to } = range;
      range.from = changes.mapPos(from, 1);
      range.to = from === to ? range.from : changes.mapPos(to, -1);
    }
  }

  destroy() {
    this.pending.clear();
  }
}

const attachmentRanges = ViewPlugin.fromClass(AttachmentRanges);

export type AttachmentRange = NonNullable<ReturnType<typeof trackAttachmentRange>>;

export function trackAttachmentRange(view: EditorView, from: number, to = from) {
  const ranges = view.plugin(attachmentRanges)?.pending;
  if (!ranges || from < frontmatterEnd(view.state) || view.state.readOnly) return;
  const range = { from, to };
  const source = view.state.sliceDoc(from, to);
  ranges.add(range);
  return {
    current() {
      return ranges.has(range) && range.from <= range.to
        && view.state.sliceDoc(range.from, range.to) === source
        && range.from >= frontmatterEnd(view.state) ? range : undefined;
    },
    release() {
      ranges.delete(range);
    },
  };
}

export function insertAttachment(view: EditorView, range: AttachmentRange, source: string, leadingBreak = false) {
  const position = range.current();
  if (!position || view.state.readOnly) return false;
  const { from, to } = position;
  const insert = Text.of(leadingBreak ? ['', source] : [source]);
  const { main } = view.state.selection;
  const atInsertion = main.from === from && (main.empty || main.to === to);
  view.dispatch({
    changes: { from, to, insert },
    selection: atInsertion ? { anchor: from + insert.length } : undefined,
    userEvent: 'input',
    annotations: isolateHistory.of('full'),
  });
  return true;
}

function namePastedFile(file: File) {
  // Chromium gives copied screenshots a generic filename on every paste.
  if (file.type !== 'image/png' || file.name.toLowerCase() !== 'image.png') return file;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.getRandomValues(new Uint32Array(1))[0]!.toString(16);
  return new File([file], `Pasted image ${timestamp}-${suffix}.png`, { type: file.type, lastModified: file.lastModified });
}

export function attachmentInput(upload: (view: EditorView, files: File[], position: number) => void) {
  return [attachmentRanges, Prec.highest(EditorView.domEventHandlers({
    paste(event, view) {
      const clipboard = event.clipboardData;
      if (!clipboard?.files.length || clipboard.getData('text/plain')) return false;
      upload(view, Array.from(clipboard.files, namePastedFile), view.state.selection.main.head);
      return true;
    },
    dragover(event) {
      if (!event.dataTransfer?.types.includes('Files')) return false;
      event.dataTransfer.dropEffect = 'copy';
      return true;
    },
    drop(event, view) {
      if (!event.dataTransfer?.files.length) return false;
      const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
      upload(view, Array.from(event.dataTransfer.files), position ?? view.state.selection.main.head);
      return true;
    },
  }))];
}
