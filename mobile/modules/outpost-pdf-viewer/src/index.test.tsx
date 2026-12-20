import { render } from '@testing-library/react-native';
import React from 'react';
import * as ReactNative from 'react-native';
import * as JsxRuntime from 'react/jsx-runtime';

const nativeView = jest.fn((props: Record<string, unknown>) => <ReactNative.View {...props} testID="native-pdf" />);

/** Loads the wrapper fresh while sharing this file's React and renderer. */
function loadViewer(nativeAvailable: boolean): typeof import('./index') {
  let loaded: typeof import('./index') | undefined;
  jest.isolateModules(() => {
    jest.doMock('react', () => React);
    jest.doMock('react/jsx-runtime', () => JsxRuntime);
    jest.doMock('react-native', () => ReactNative);
    jest.doMock('expo-modules-core', () => ({
      requireOptionalNativeModule: (name: string) => (nativeAvailable && name === 'OutpostPdfViewer' ? {} : null),
      requireNativeViewManager: () => {
        return nativeView;
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require('./index') as typeof import('./index');
  });
  return loaded!;
}

describe('OutpostPdfViewer', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    nativeView.mockClear();
  });

  it('renders nothing where the native view is not registered (iOS, Expo Go)', async () => {
    const mod = loadViewer(false);
    expect(mod.isOutpostPdfViewerAvailable()).toBe(false);
    const screen = await render(<mod.OutpostPdfViewer uri="file:///doc.pdf" />);
    expect(screen.queryByTestId('native-pdf')).toBeNull();
  });

  it('passes a clamped page and unwraps native events', async () => {
    const mod = loadViewer(true);
    const onPageChange = jest.fn();
    const onError = jest.fn();
    const screen = await render(
      <mod.OutpostPdfViewer uri="file:///doc.pdf" page={-2.7} onPageChange={onPageChange} onError={onError} />
    );
    const host = screen.getByTestId('native-pdf');
    expect(host.props.page).toBe(0);
    host.props.onPageChange({ nativeEvent: { page: 3, pageCount: 9 } });
    host.props.onError({ nativeEvent: { code: 'password_protected', message: 'locked' } });
    expect(onPageChange).toHaveBeenCalledWith({ page: 3, pageCount: 9 });
    expect(onError).toHaveBeenCalledWith({ code: 'password_protected', message: 'locked' });
  });

  it('refuses remote URLs so the viewer never fetches over the network', async () => {
    const mod = loadViewer(true);
    expect(mod.isLocalPdfUri('https://example.com/a.pdf')).toBe(false);
    expect(mod.isLocalPdfUri('content://media/1')).toBe(true);
    const onError = jest.fn();
    const screen = await render(<mod.OutpostPdfViewer uri="https://example.com/a.pdf" onError={onError} />);
    expect(screen.getByTestId('native-pdf').props.uri).toBeNull();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'unsupported_uri' }));
  });
});
