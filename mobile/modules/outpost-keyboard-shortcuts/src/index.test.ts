import {
  setOutpostKeyboardShortcutsNativeModuleForTests,
  subscribeNativeHardwareKeyShortcuts,
  type NativeHardwareKeyShortcutPayload,
  type NativeOutpostKeyboardShortcutsModule,
} from './index';

describe('outpost-keyboard-shortcuts native bridge', () => {
  afterEach(() => {
    setOutpostKeyboardShortcutsNativeModuleForTests(undefined);
  });

  it('safely returns a no-op unsubscribe when native module is absent', () => {
    const received: NativeHardwareKeyShortcutPayload[] = [];
    const unsubscribe = subscribeNativeHardwareKeyShortcuts(
      (payload) => received.push(payload),
      null,
    );
    expect(() => unsubscribe()).not.toThrow();
    expect(received).toEqual([]);
  });

  it('forwards native Cmd+K and Ctrl+K events and removes subscription on cleanup', () => {
    const holder: { listener: ((payload: NativeHardwareKeyShortcutPayload) => void) | null } = {
      listener: null,
    };
    const remove = jest.fn(() => {
      holder.listener = null;
    });
    const fakeModule: NativeOutpostKeyboardShortcutsModule = {
      addListener: jest.fn((eventName, listener) => {
        expect(eventName).toBe('onHardwareKeyShortcut');
        holder.listener = listener;
        return { remove };
      }),
    };

    const received: NativeHardwareKeyShortcutPayload[] = [];
    const unsubscribe = subscribeNativeHardwareKeyShortcuts(
      (payload) => received.push(payload),
      fakeModule,
    );

    holder.listener?.({ key: 'k', metaKey: true, ctrlKey: false });
    holder.listener?.({ key: 'k', metaKey: false, ctrlKey: true });
    expect(received).toEqual([
      { key: 'k', metaKey: true, ctrlKey: false },
      { key: 'k', metaKey: false, ctrlKey: true },
    ]);

    unsubscribe();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(holder.listener).toBeNull();
  });
});
