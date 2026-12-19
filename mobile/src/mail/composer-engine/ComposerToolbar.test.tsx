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
  it('dispatches formatting, indent/outdent, undo/redo, photo, attach, signature, and link actions', async () => {
    const callbacks = await renderToolbar();

    await fireEvent.press(screen.getByTestId('composer-tool-bold'));
    await fireEvent.press(screen.getByTestId('composer-tool-italic'));
    await fireEvent.press(screen.getByTestId('composer-tool-underline'));
    await fireEvent.press(screen.getByTestId('composer-tool-strike'));
    await fireEvent.press(screen.getByTestId('composer-tool-headingToggle'));
    await fireEvent.press(screen.getByTestId('composer-tool-bulletList'));
    await fireEvent.press(screen.getByTestId('composer-tool-orderedList'));
    await fireEvent.press(screen.getByTestId('composer-tool-indent'));
    await fireEvent.press(screen.getByTestId('composer-tool-outdent'));
    await fireEvent.press(screen.getByTestId('composer-tool-blockquote'));
    await fireEvent.press(screen.getByTestId('composer-tool-code'));
    await fireEvent.press(screen.getByTestId('composer-tool-undo'));
    // Redo is disabled (canRedo: false)
    await fireEvent.press(screen.getByTestId('composer-tool-redo'));

    expect(callbacks.onCommand.mock.calls.map(([cmd]) => cmd)).toEqual([
      'bold',
      'italic',
      'underline',
      'strike',
      'headingToggle',
      'bulletList',
      'orderedList',
      'indent',
      'outdent',
      'blockquote',
      'code',
      'undo',
    ]);

    await fireEvent.press(screen.getByTestId('composer-tool-photo'));
    await fireEvent.press(screen.getByTestId('composer-tool-attach'));
    await fireEvent.press(screen.getByTestId('composer-tool-signature'));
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
