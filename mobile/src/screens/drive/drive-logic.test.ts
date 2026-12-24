import {
  acceptedJobId,
  canAddToTasks,
  defaultDriveSort,
  describeDriveJob,
  driveJobFraction,
  driveScopeTitle,
  formatDriveSize,
  planDriveBulkActions,
  resolveDriveLayout,
  sortDriveItems,
  validateDriveName,
  type DriveItem,
} from './drive-logic';

function item(overrides: Partial<DriveItem> & Pick<DriveItem, 'id' | 'name'>): DriveItem {
  return {
    kind: 'file',
    path: overrides.name,
    hidden: false,
    starred: false,
    size_bytes: 0,
    ...overrides,
  };
}

describe('resolveDriveLayout', () => {
  it('uses the synced All files override at the top of Drive and the folder override inside a folder', () => {
    expect(resolveDriveLayout({ scope: { kind: 'folder', folderId: null }, rootLayout: 'grid', fallback: 'list' })).toBe('grid');
    expect(
      resolveDriveLayout({ scope: { kind: 'folder', folderId: 'fld_a' }, folderLayout: 'list', rootLayout: 'grid', fallback: 'grid' }),
    ).toBe('list');
  });

  it('falls back to drive_layout, except inside top-level Photos and Videos which open as a grid', () => {
    expect(resolveDriveLayout({ scope: { kind: 'folder', folderId: null }, rootLayout: 'default', fallback: 'list' })).toBe('list');
    expect(
      resolveDriveLayout({
        scope: { kind: 'folder', folderId: 'fld_trip' },
        folderLayout: 'default',
        fallback: 'list',
        breadcrumbs: [
          { id: 'fld_photos', name: 'Photos', hidden: false },
          { id: 'fld_trip', name: 'Trip', hidden: false },
        ],
      }),
    ).toBe('grid');
    // Views other than folders never read a folder override.
    expect(resolveDriveLayout({ scope: { kind: 'recent' }, folderLayout: 'grid', fallback: 'list' })).toBe('list');
  });
});

describe('Drive action rules', () => {
  it('only lets files be added to Tasks', () => {
    expect(canAddToTasks(item({ id: 'a', name: 'a.pdf' }))).toBe(true);
    expect(canAddToTasks(item({ id: 'b', name: 'Folder', kind: 'folder' }))).toBe(false);
    expect(canAddToTasks(null)).toBe(false);
  });

  it('turns write actions off offline with a "Needs connection" reason, and stars unless every item is starred', () => {
    const items = [item({ id: 'a', name: 'a', starred: true }), item({ id: 'b', name: 'b' })];
    const online = planDriveBulkActions(items, { isOffline: false });
    expect(online).toMatchObject({ canMove: true, canTrash: true, starTarget: true, canAddToTasks: false, disabledReason: null });
    expect(planDriveBulkActions([items[0]!], { isOffline: false })).toMatchObject({ starTarget: false, canAddToTasks: true });

    const offline = planDriveBulkActions(items, { isOffline: true });
    expect(offline).toMatchObject({ canMove: false, canCopy: false, canTrash: false, canStar: false, disabledReason: 'Needs connection' });
  });

  it('plans bidirectional offlineTarget, single-only Rename/Share file, and offline-queueable Trash', () => {
    const fileA = item({ id: 'a', name: 'a.pdf' });
    const fileB = item({ id: 'b', name: 'b.pdf' });
    const dir = item({ id: 'd', name: 'Docs', kind: 'folder' });

    expect(
      planDriveBulkActions([fileA, fileB], {
        isOffline: false,
        markedOfflineIds: new Set(['a']),
      }),
    ).toMatchObject({
      offlineTarget: true,
      canRename: false,
      canShareFile: false,
    });

    expect(
      planDriveBulkActions([fileA, fileB], {
        isOffline: false,
        markedOfflineIds: new Set(['a', 'b']),
      }),
    ).toMatchObject({
      offlineTarget: false,
    });

    expect(
      planDriveBulkActions([fileA], {
        isOffline: true,
        markedOfflineIds: new Set(['a']),
        canQueueOfflineTrash: true,
      }),
    ).toMatchObject({
      offlineTarget: false,
      canRename: false,
      canShareFile: true,
      canTrash: true,
    });

    expect(planDriveBulkActions([dir], { isOffline: false })).toMatchObject({
      canRename: true,
      canShareFile: false,
    });
  });

  it('rejects blank, reserved and slash names', () => {
    expect(validateDriveName('  ')).toBe('Enter a name.');
    expect(validateDriveName('..')).toBe('That name is reserved.');
    expect(validateDriveName('a/b')).toMatch(/can’t contain/);
    expect(validateDriveName(' Report.pdf ')).toBeNull();
  });
});

describe('S3 job helpers', () => {
  it('reads job_id only from 202 Accepted bodies', () => {
    expect(acceptedJobId({ job_id: 'job_1' })).toBe('job_1');
    expect(acceptedJobId({ items: [] })).toBeNull();
    expect(acceptedJobId(undefined)).toBeNull();
  });

  it('describes progress, failure and completion in plain words', () => {
    const running = { operation: 'trash', status: 'running', name: 'Photos', progress: { completed: 3, total: 10 } } as const;
    expect(describeDriveJob(running)).toBe('Moving to Trash “Photos”… · 3 of 10');
    expect(driveJobFraction(running)).toBeCloseTo(0.3);
    expect(describeDriveJob({ operation: 'purge', status: 'running', name: 'Old.pdf' })).toBe('Deleting permanently “Old.pdf”…');
    expect(describeDriveJob({ operation: 'purge', status: 'succeeded', name: 'Old.pdf' })).toBe('Deleted permanently “Old.pdf”');
    expect(describeDriveJob({ operation: 'empty', status: 'failed' })).toBe('Couldn’t finish: emptying trash');
    expect(driveJobFraction({ status: 'queued' })).toBeNull();
    expect(driveJobFraction({ status: 'succeeded' })).toBe(1);
  });
});

describe('sorting and formatting', () => {
  it('keeps folders first and sorts files by size or name in either direction', () => {
    const rows = [
      item({ id: 'small', name: 'b.txt', size_bytes: 10 }),
      item({ id: 'dir', name: 'z-folder', kind: 'folder' }),
      item({ id: 'big', name: 'a.txt', size_bytes: 900 }),
    ];
    expect(sortDriveItems(rows, 'size', 'desc').map((row) => row.id)).toEqual(['dir', 'big', 'small']);
    expect(sortDriveItems(rows, 'name', 'asc').map((row) => row.id)).toEqual(['dir', 'big', 'small']);
  });

  it('formats sizes in base 1024 and names views', () => {
    expect(formatDriveSize(0)).toBe('0 bytes');
    expect(formatDriveSize(1)).toBe('1 byte');
    expect(formatDriveSize(1536)).toBe('1.5 KB');
    expect(formatDriveSize(5 * 1024 * 1024 * 1024)).toBe('5 GB');
    expect(driveScopeTitle({ kind: 'folder', folderId: null })).toBe('All files');
    expect(driveScopeTitle({ kind: 'folder', folderId: 'f' }, [{ id: 'f', name: 'Projects', hidden: false }])).toBe('Projects');
    expect(driveScopeTitle({ kind: 'tag', tag: 'work' })).toBe('#work');
    expect(defaultDriveSort({ kind: 'recent' })).toEqual({ sort: 'modified', order: 'desc' });
  });
});
