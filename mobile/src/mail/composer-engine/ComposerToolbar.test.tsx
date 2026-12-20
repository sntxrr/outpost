import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '@/theme';

import { ComposerToolbar, type ComposerToolbarProps } from './ComposerToolbar';
import { INITIAL_COMPOSER_TOOLBAR_STATE } from './types';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

async function renderToolbar(overrides: Partial<ComposerToolbarProps> = {}) {
  const onCommand = jest.fn();
  const onSetLink = jest.fn();
  const onInsertPhoto = jest.fn();
  const onAttach = jest.fn();
  const onPickSignature = jest.fn();
  const onDismissKeyboard = jest.fn();
  const onSelectImageWidth = jest.fn();
  const onUpdateImageAlt = jest.fn();
  const onRemoveImage = jest.fn();
  const onClearImageSelection = jest.fn();

  await render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
        <ComposerToolbar
          toolbarState={{
            ...INITIAL_COMPOSER_TOOLBAR_STATE,
            canIndent: true,
            canOutdent: true,
            canUndo: true,
            canRedo: false,
          }}
          selectedImage={null}
          onCommand={onCommand}
          onSetLink={onSetLink}
          onInsertPhoto={onInsertPhoto}
          onAttach={onAttach}
          onPickSignature={onPickSignature}
          onDismissKeyboard={onDismissKeyboard}
          onSelectImageWidth={onSelectImageWidth}
          onUpdateImageAlt={onUpdateImageAlt}
          onRemoveImage={onRemoveImage}
          onClearImageSelection={onClearImageSelection}
          {...overrides}
        />
      </ThemeProvider>
    </SafeAreaProvider>,
  );

  return {
    onCommand,
    onSetLink,
    onInsertPhoto,
    onAttach,
    onPickSignature,
    onDismissKeyboard,
    onSelectImageWidth,
    onUpdateImageAlt,
    onRemoveImage,
    onClearImageSelection,
  };
}

describe('ComposerToolbar (<KeyboardStickyView> formatting & image resize bar)', () => {
  it('dispatches main bar formatting, H1-H4 picker, overflow tools, photo, attach, signature, and link actions without undo/redo', async () => {
    const callbacks = await renderToolbar();

    // Undo and Redo are intentionally omitted from the toolbar.
    expect(screen.queryByTestId('composer-tool-undo')).toBeNull();
    expect(screen.queryByTestId('composer-tool-redo')).toBeNull();

    // Main bar controls (Bold, Italic, Bullet list, Photo, Signature directly on main bar)
    await fireEvent.press(screen.getByTestId('composer-tool-bold'));
    await fireEvent.press(screen.getByTestId('composer-tool-italic'));
    await fireEvent.press(screen.getByTestId('composer-tool-bulletList'));

    // Heading picker (H -> Normal, H1, H2, H3, H4)
    expect(screen.queryByTestId('composer-heading-picker')).toBeNull();
    await fireEvent.press(screen.getByTestId('composer-tool-heading'));
    expect(screen.getByTestId('composer-heading-picker')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('composer-tool-heading1'));
    expect(screen.queryByTestId('composer-heading-picker')).toBeNull();

    await fireEvent.press(screen.getByTestId('composer-tool-heading'));
    await fireEvent.press(screen.getByTestId('composer-tool-heading2'));
    await fireEvent.press(screen.getByTestId('composer-tool-heading'));
    await fireEvent.press(screen.getByTestId('composer-tool-heading3'));
    await fireEvent.press(screen.getByTestId('composer-tool-heading'));
    await fireEvent.press(screen.getByTestId('composer-tool-heading4'));
    await fireEvent.press(screen.getByTestId('composer-tool-heading'));
    await fireEvent.press(screen.getByTestId('composer-tool-paragraph'));

    // Overflow (...) menu controls (Underline, Strike, Numbered, Indent, Outdent, Quote, Code, Attach)
    for (const cmd of [
      'underline',
      'strike',
      'orderedList',
      'indent',
      'outdent',
      'blockquote',
      'code',
    ] as const) {
      await fireEvent.press(screen.getByTestId('composer-tool-more'));
      expect(screen.getByTestId('composer-more-menu')).toBeTruthy();
      await fireEvent.press(screen.getByTestId(`composer-tool-${cmd}`));
    }

    expect(callbacks.onCommand.mock.calls.map(([cmd]) => cmd)).toEqual([
      'bold',
      'italic',
      'bulletList',
      'heading1',
      'heading2',
      'heading3',
      'heading4',
      'paragraph',
      'underline',
      'strike',
      'orderedList',
      'indent',
      'outdent',
      'blockquote',
      'code',
    ]);

    // Photo & Signature are directly on the main bar; Attach is inside the overflow menu.
    await fireEvent.press(screen.getByTestId('composer-tool-photo'));
    await fireEvent.press(screen.getByTestId('composer-tool-signature'));
    await fireEvent.press(screen.getByTestId('composer-tool-more'));
    await fireEvent.press(screen.getByTestId('composer-tool-attach'));
    await fireEvent.press(screen.getByTestId('composer-tool-dismiss-keyboard'));

    expect(callbacks.onInsertPhoto).toHaveBeenCalledTimes(1);
    expect(callbacks.onAttach).toHaveBeenCalledTimes(1);
    expect(callbacks.onPickSignature).toHaveBeenCalledTimes(1);
    expect(callbacks.onDismissKeyboard).toHaveBeenCalledTimes(1);

    // Link sheet applies URL
    await fireEvent.press(screen.getByTestId('composer-tool-link'));
    await fireEvent.changeText(screen.getByTestId('composer-link-input'), 'outpost.example/docs');
    await fireEvent.press(screen.getByTestId('composer-link-apply'));
    expect(callbacks.onSetLink).toHaveBeenCalledWith('outpost.example/docs');
  });

  it('shows quick Indent/Outdent controls on the main bar while inside a list', async () => {
    const callbacks = await renderToolbar({
      toolbarState: {
        ...INITIAL_COMPOSER_TOOLBAR_STATE,
        bulletList: true,
        canIndent: true,
        canOutdent: true,
      },
    });

    await fireEvent.press(screen.getByTestId('composer-tool-quick-indent'));
    await fireEvent.press(screen.getByTestId('composer-tool-quick-outdent'));

    expect(callbacks.onCommand.mock.calls.map(([cmd]) => cmd)).toEqual(['indent', 'outdent']);
  });

  it('shows contextual NodeSelection inline-image resize bar and disables presets wider than naturalWidth', async () => {
    const callbacks = await renderToolbar({
      selectedImage: {
        pos: 42,
        src: '/api/v1/mail/drafts/drf_01/attachments/att_01',
        alt: 'Diagram',
        width: 240,
        naturalWidth: 320,
        naturalHeight: 200,
      },
    });

    expect(screen.getByTestId('composer-image-resize-bar')).toBeTruthy();

    // Small (240 <= 320) and Original are enabled; Medium (480) and Large (640) are disabled.
    const smallBtn = screen.getByTestId('composer-image-preset-small');
    const mediumBtn = screen.getByTestId('composer-image-preset-medium');
    const largeBtn = screen.getByTestId('composer-image-preset-large');
    const originalBtn = screen.getByTestId('composer-image-preset-original');

    expect(smallBtn.props.accessibilityState?.disabled).toBe(false);
    expect(mediumBtn.props.accessibilityState?.disabled).toBe(true);
    expect(largeBtn.props.accessibilityState?.disabled).toBe(true);
    expect(originalBtn.props.accessibilityState?.disabled).toBe(false);

    await fireEvent.press(mediumBtn);
    await fireEvent.press(largeBtn);
    expect(callbacks.onSelectImageWidth).not.toHaveBeenCalled();

    await fireEvent.press(originalBtn);
    expect(callbacks.onSelectImageWidth).toHaveBeenCalledWith(null, 'original');

    await fireEvent.press(smallBtn);
    expect(callbacks.onSelectImageWidth).toHaveBeenCalledWith(240, 'small');

    // Alt text editor
    await fireEvent.press(screen.getByTestId('composer-image-alt-toggle'));
    await fireEvent.changeText(screen.getByTestId('composer-image-alt-input'), 'Updated diagram');
    await fireEvent.press(screen.getByTestId('composer-image-alt-save'));
    expect(callbacks.onUpdateImageAlt).toHaveBeenCalledWith('Updated diagram');

    // Remove and Done buttons
    await fireEvent.press(screen.getByTestId('composer-image-remove'));
    expect(callbacks.onRemoveImage).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('composer-image-done'));
    expect(callbacks.onClearImageSelection).toHaveBeenCalledTimes(1);
  });
});
