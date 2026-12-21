import { imagePagerItems, mimeTypeForName, pickImageVariant, resolveDrivePreviewKind } from './preview-kind';
import { driveFile } from './preview-test-utils';

describe('Drive preview kind', () => {
  it('lets the server’s content-inspected handler choose the viewer', () => {
    const file = driveFile('itm_1', 'scan');
    expect(resolveDrivePreviewKind(file, { handler: 'pdf' })).toBe('pdf');
    expect(resolveDrivePreviewKind(file, { handler: 'table' })).toBe('table');
    expect(resolveDrivePreviewKind(file, { handler: 'svg' })).toBe('text');
    expect(resolveDrivePreviewKind(driveFile('itm_2', 'Budget.xlsx'), { handler: 'fallback' })).toBe('native');
  });

  it('guesses from the name offline, and sends Office files to the OS', () => {
    expect(resolveDrivePreviewKind(driveFile('a', 'IMG_1.HEIC'))).toBe('image');
    expect(resolveDrivePreviewKind(driveFile('b', 'clip.mov'))).toBe('video');
    expect(resolveDrivePreviewKind(driveFile('c', 'voice.m4a'))).toBe('audio');
    expect(resolveDrivePreviewKind(driveFile('d', 'main.go'))).toBe('text');
    expect(resolveDrivePreviewKind(driveFile('e', 'people.csv'))).toBe('table');
    expect(resolveDrivePreviewKind(driveFile('f', 'Deck.key'))).toBe('native');
    expect(resolveDrivePreviewKind(driveFile('g', 'Report.docx'))).toBe('native');
  });

  it('opens .md files in the editor, but .markdown and hidden .md files read-only as text', () => {
    expect(resolveDrivePreviewKind(driveFile('m', 'README.md'), { handler: 'text' })).toBe('markdown');
    expect(resolveDrivePreviewKind(driveFile('n', 'notes.markdown'))).toBe('text');
    expect(resolveDrivePreviewKind(driveFile('h', '.todo.md', { hidden: true }), { handler: 'text' })).toBe('text');
  });

  it('pages only across the images in the folder, keeping on-screen order', () => {
    const a = driveFile('a', 'a.jpg');
    const doc = driveFile('d', 'notes.txt');
    const b = driveFile('b', 'b.png');
    expect(imagePagerItems(b, [a, doc, b]).map((item) => item.id)).toEqual(['a', 'b']);
    // Opened from search with no image siblings: just that image.
    expect(imagePagerItems(a, [doc]).map((item) => item.id)).toEqual(['a']);
  });

  it('shows the original for animations and small images, the display preview otherwise', () => {
    expect(pickImageVariant({ display_preview_supported: true, preserve_animation: true })).toBe('content');
    expect(pickImageVariant({ display_preview_supported: true })).toBe('preview');
    expect(pickImageVariant({ display_preview_supported: false })).toBe('content');
    expect(pickImageVariant(null)).toBe('content');
  });

  it('gives the OS the server’s MIME type unless it is the generic octet-stream', () => {
    expect(mimeTypeForName('Report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(mimeTypeForName('Lease.pdf', 'application/octet-stream')).toBe('application/pdf');
    expect(mimeTypeForName('Roadmap.key', 'application/octet-stream')).toBe('application/octet-stream');
    expect(mimeTypeForName('Roadmap.key')).toBeUndefined();
  });
});
