import { createMemoryAuthStoreBridge, createNativeAuthStoreBridge } from './index';

// `jest.mock` is hoisted above the import, so the bridge sees this fake module.
const mockRefresh = jest.fn();
const mockGetSignInMarker = jest.fn();
const mockUpdateSignInMarkerUserId = jest.fn();
const mockGetSharedCapabilities = jest.fn();
const mockSetSharedCapabilities = jest.fn();
const mockGetSharedAppLock = jest.fn();
const mockSetSharedAppLock = jest.fn();
const mockGetSharedDriveFolders = jest.fn();
const mockSetSharedDriveFolders = jest.fn();
const mockClearSharedMetadata = jest.fn();

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({
    refresh: mockRefresh,
    getSignInMarker: mockGetSignInMarker,
    updateSignInMarkerUserId: mockUpdateSignInMarkerUserId,
    getSharedCapabilities: mockGetSharedCapabilities,
    setSharedCapabilities: mockSetSharedCapabilities,
    getSharedAppLock: mockGetSharedAppLock,
    setSharedAppLock: mockSetSharedAppLock,
    getSharedDriveFolders: mockGetSharedDriveFolders,
    setSharedDriveFolders: mockSetSharedDriveFolders,
    clearSharedMetadata: mockClearSharedMetadata,
  }),
}));

describe('createNativeAuthStoreBridge', () => {
  beforeEach(() => {
    mockRefresh.mockReset();
    mockGetSignInMarker.mockReset();
    mockUpdateSignInMarkerUserId.mockReset();
    mockGetSharedCapabilities.mockReset();
    mockSetSharedCapabilities.mockReset();
    mockGetSharedAppLock.mockReset();
    mockSetSharedAppLock.mockReset();
    mockGetSharedDriveFolders.mockReset();
    mockSetSharedDriveFolders.mockReset();
    mockClearSharedMetadata.mockReset();
  });

  it('hands the background lock limit to the native refresh and reads back lock_timeout', async () => {
    mockRefresh.mockResolvedValue({
      status: 'transient_error',
      message: 'Another refresh is in progress; skipped this refresh.',
      errorCode: 'lock_timeout',
    });

    const result = await createNativeAuthStoreBridge().refresh({ force: true, lockTimeoutMs: 3000 });

    expect(mockRefresh).toHaveBeenCalledWith(expect.objectContaining({ force: true, lockTimeoutMs: 3000 }));
    expect(result).toMatchObject({ status: 'transient_error', errorCode: 'lock_timeout' });
  });

  it('sends no lock limit for an ordinary foreground refresh, so it waits its turn', async () => {
    mockRefresh.mockResolvedValue({ status: 'not_needed' });

    await createNativeAuthStoreBridge().refresh({});

    expect(mockRefresh).toHaveBeenCalledWith(expect.objectContaining({ lockTimeoutMs: null }));
  });

  it('parses optional userId on sign-in marker and bridges shared non-auth metadata helpers', async () => {
    const bridge = createNativeAuthStoreBridge();
    mockGetSignInMarker.mockResolvedValue({
      signedIn: true,
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_1',
      userId: 'usr_alice',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    mockUpdateSignInMarkerUserId.mockResolvedValue(undefined);
    mockGetSharedCapabilities.mockResolvedValue({
      instanceUrl: 'https://outpost.example.com',
      capabilities: ['drive_write_etag', 'scratchpad_append'],
      serverVersion: '1.0.5',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    mockSetSharedCapabilities.mockResolvedValue(undefined);
    mockGetSharedAppLock.mockResolvedValue({ appLockEnabled: true });
    mockSetSharedAppLock.mockResolvedValue(undefined);
    mockGetSharedDriveFolders.mockResolvedValue({
      instanceUrl: 'https://outpost.example.com',
      userId: 'usr_alice',
      folders: [{ id: 'fld_1', name: 'Docs', parentId: null, path: '/Docs' }],
      lastUsedFolderId: 'fld_1',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    mockSetSharedDriveFolders.mockResolvedValue(undefined);
    mockClearSharedMetadata.mockResolvedValue(undefined);

    expect(await bridge.getSignInMarker()).toEqual({
      signedIn: true,
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_1',
      userId: 'usr_alice',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    await bridge.updateSignInMarkerUserId?.('usr_alice');
    expect(mockUpdateSignInMarkerUserId).toHaveBeenCalledWith('usr_alice');

    expect(await bridge.getSharedCapabilities?.()).toMatchObject({
      capabilities: ['drive_write_etag', 'scratchpad_append'],
      serverVersion: '1.0.5',
    });
    await bridge.setSharedAppLock?.({ appLockEnabled: true });
    expect(mockSetSharedAppLock).toHaveBeenCalledWith({ appLockEnabled: true });
    expect(await bridge.getSharedAppLock?.()).toEqual({ appLockEnabled: true });
    expect(await bridge.getSharedDriveFolders?.()).toMatchObject({
      lastUsedFolderId: 'fld_1',
      folders: [{ id: 'fld_1', name: 'Docs', parentId: null, path: '/Docs' }],
    });
    await bridge.clearSharedMetadata?.();
    expect(mockClearSharedMetadata).toHaveBeenCalledTimes(1);
  });

  it('memory bridge keeps non-auth shared metadata isolated from sign-in state and wipes it on clearCredentials', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true });
    await bridge.setSharedAppLock?.({ appLockEnabled: true });
    await bridge.setSharedCapabilities?.({
      instanceUrl: 'https://outpost.example.com',
      capabilities: ['drive_write_etag'],
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    await bridge.setSharedDriveFolders?.({
      instanceUrl: 'https://outpost.example.com',
      userId: 'usr_alice',
      folders: [{ id: 'fld_1', name: 'Private' }],
      updatedAt: '2026-12-22T00:00:00.000Z',
    });

    // Non-auth metadata never flips sign-in state.
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(await bridge.getSharedAppLock?.()).toEqual({ appLockEnabled: true });

    await bridge.clearCredentials();
    expect(await bridge.getSharedCapabilities?.()).toBeNull();
    expect(await bridge.getSharedAppLock?.()).toEqual({ appLockEnabled: false });
    expect(await bridge.getSharedDriveFolders?.()).toBeNull();
  });
});
