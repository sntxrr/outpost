import * as Clipboard from 'expo-clipboard';
import * as Sharing from 'expo-sharing';
import { Share } from 'react-native';

import type { AutomaticFileCache } from '@/storage/automatic-file-cache';
import { removeScopedCacheFile, writeScopedCacheFile } from '@/storage/scoped-cache-file';

/** Device actions behind the Note `⋯ → Share` choices and Copy, injectable for tests. */
export interface NoteShareActions {
  /** Share as text: the OS share sheet with the Note's Markdown. */
  readonly shareText: (title: string, markdown: string) => Promise<void>;
  /** Share `.md` file: writes the Markdown to a temporary file and hands it to the OS share sheet. */
  readonly shareMarkdownFile: (fileName: string, markdown: string) => Promise<void>;
  readonly copyText: (text: string) => Promise<void>;
}

/** Safe `.md` file name for sharing (keeps the title readable). */
export function noteShareFileName(title: string): string {
  const stem = title
    .trim()
    .replace(/\.md$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .slice(0, 120)
    .trim();
  return `${stem || 'Untitled Note'}.md`;
}

export function createNoteShareActions(options: {
  readonly automaticFileCache?: AutomaticFileCache | null;
  readonly automaticCacheDir?: string | null;
}): NoteShareActions {
  return {
    async shareText(title, markdown) {
      await Share.share({ title, message: markdown });
    },
    async shareMarkdownFile(fileName, markdown) {
      const filename = noteShareFileName(fileName);
      const written = await writeScopedCacheFile({
        automaticCache: options.automaticFileCache,
        automaticCacheDir: options.automaticCacheDir,
        subDir: 'exports',
        filename,
        bytes: new TextEncoder().encode(markdown),
        mimeType: 'text/markdown',
      });
      try {
        if (!(await Sharing.isAvailableAsync())) {
          throw new Error('Sharing files is not available on this device.');
        }
        await Sharing.shareAsync(written.uri, {
          mimeType: 'text/markdown',
          UTI: 'net.daringfireball.markdown',
          dialogTitle: `Share ${filename}`,
        });
      } finally {
        await removeScopedCacheFile({
          automaticCache: options.automaticFileCache,
          subDir: 'exports',
          filename,
          file: written.file,
        }).catch(() => undefined);
      }
    },
    async copyText(text) {
      await Clipboard.setStringAsync(text);
    },
  };
}
