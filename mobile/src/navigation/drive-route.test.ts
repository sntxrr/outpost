import { buildDriveFolderHref, parseDriveFolderParams } from './apps';

describe('Drive folder route helper', () => {
  it('opens a folder with an item highlighted, like web /drive?folder=&select=', () => {
    expect(buildDriveFolderHref({ folderId: 'itm_folder', selectItemId: 'itm_note' })).toEqual({
      pathname: '/(tabs)/drive',
      params: { folder: 'itm_folder', select: 'itm_note' },
    });
  });

  it('opens the top of Drive for a Note with no parent folder', () => {
    expect(buildDriveFolderHref({ folderId: '', selectItemId: 'itm_note' })).toEqual({
      pathname: '/(tabs)/drive',
      params: { select: 'itm_note' },
    });
    expect(buildDriveFolderHref()).toEqual({ pathname: '/(tabs)/drive', params: {} });
  });

  it('reads back what it builds, ignoring blanks and repeated params', () => {
    const href = buildDriveFolderHref({ folderId: ' itm_folder ', selectItemId: 'itm_note' });
    expect(parseDriveFolderParams(href.params)).toEqual({
      folderId: 'itm_folder',
      selectItemId: 'itm_note',
    });
    expect(parseDriveFolderParams({ folder: ['itm_a', 'itm_b'], select: '  ' })).toEqual({
      folderId: 'itm_a',
      selectItemId: null,
    });
    expect(parseDriveFolderParams(undefined)).toEqual({ folderId: null, selectItemId: null });
  });
});
