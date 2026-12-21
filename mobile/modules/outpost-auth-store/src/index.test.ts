import { createNativeAuthStoreBridge } from './index';

// `jest.mock` is hoisted above the import, so the bridge sees this fake module.
const mockRefresh = jest.fn();

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({ refresh: mockRefresh }),
}));

describe('createNativeAuthStoreBridge', () => {
  beforeEach(() => {
    mockRefresh.mockReset();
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
});
