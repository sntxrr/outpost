/*
 * The kind of a file, worked out from its name: what the Kind label says and
 * which icon or category the UI shows.
 */
export type FileKind =
  | 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'document' | 'spreadsheet'
  | 'presentation' | 'archive' | 'code' | 'markdown' | 'text' | 'other';

const extensions: Record<string, FileKind> = {};
function register(kind: FileKind, list: string) {
  for (const extension of list.split(' ')) extensions[extension] = kind;
}
register('image', 'png jpg jpeg gif webp avif heic heif bmp tif tiff svg ico dng cr2 cr3 nef arw raf orf rw2');
register('video', 'mp4 m4v mov webm mkv avi wmv mpg mpeg 3gp');
register('audio', 'mp3 m4a aac wav flac ogg oga opus aif aiff wma');
register('pdf', 'pdf');
register('document', 'doc docx odt rtf pages epub');
register('spreadsheet', 'xls xlsx ods csv tsv numbers');
register('presentation', 'ppt pptx odp key');
register('archive', 'zip tar gz tgz bz2 xz 7z rar zst');
register('code', 'js mjs cjs ts tsx jsx json yaml yml toml xml html htm css scss go py rb rs java kt c h cpp hpp cs swift php sh bash zsh sql lua ini conf');
register('markdown', 'md markdown');
register('text', 'txt log text');

const labels: Record<FileKind, string> = {
  folder: 'Folder',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  pdf: 'PDF',
  document: 'Document',
  spreadsheet: 'Spreadsheet',
  presentation: 'Presentation',
  archive: 'Archive',
  code: 'Code',
  markdown: 'Markdown',
  text: 'Plain text',
  other: 'File',
};

export function fileExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function fileKind(item: { kind: 'folder' | 'file'; name: string }): FileKind {
  if (item.kind === 'folder') return 'folder';
  return extensions[fileExtension(item.name)] ?? 'other';
}

export function isFileKind(value: string): value is FileKind {
  return Object.hasOwn(labels, value);
}

export function fileKindLabel(kind: FileKind) {
  return labels[kind];
}
