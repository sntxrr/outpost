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
  it('renders a single-stage bar without the two-stage overflow menu, old heading picker, or undo/redo', async () => {
    const callbacks = await renderToolbar();

    // Two-stage overflow (...), old H heading picker, and Undo/Redo are removed.
    expect(screen.queryByTestId('composer-tool-more')).toBeNull();
    expect(screen.queryByTestId('composer-more-menu')).toBeNull();
    expect(screen.queryByTestId('composer-tool-heading')).toBeNull();
    expect(screen.queryByTestId('composer-heading-picker')).toBeNull();
    expect(screen.queryByTestId('composer-tool-undo')).toBeNull();
    expect(screen.queryByTestId('composer-tool-redo')).toBeNull();

    // Main single-stage bar controls: Aa, Bold, Italic, Indent, Outdent, Link, Photo, Attach, Signature, Dismiss
    expect(screen.getByTestId('composer-formatting-sticky-view')).toBeTruthy();
    expect(screen.getByTestId('composer-tool-textStyle')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('composer-tool-bold'));
    await fireEvent.press(screen.getByTestId('composer-tool-italic'));
    await fireEvent.press(screen.getByTestId('composer-tool-indent'));
    await fireEvent.press(screen.getByTestId('composer-tool-outdent'));

    expect(callbacks.onCommand.mock.calls.map(([cmd]) => cmd)).toEqual([
      'bold',
      'italic',
      'indent',
      'outdent',
    ]);

    // Photo, Attach, Signature, and Dismiss keyboard are all directly on the main bar.
    await fireEvent.press(screen.getByTestId('composer-tool-photo'));
    await fireEvent.press(screen.getByTestId('composer-tool-attach'));
    await fireEvent.press(screen.getByTestId('composer-tool-signature'));
    await fireEvent.press(screen.getByTestId('composer-tool-dismiss-keyboard'));

    expect(callbacks.onInsertPhoto).toHaveBeenCalledTimes(1);
    expect(callbacks.onAttach).toHaveBeenCalledTimes(1);
    expect(callbacks.onPickSignature).toHaveBeenCalledTimes(1);
    expect(callbacks.onDismissKeyboard).toHaveBeenCalledTimes(1);
  });

  it('opens the unified Aa Text Style popup with Title, Heading, Subheading, Body, Bullets, Numbered, Quote, Underline, Strike, and Code', async () => {
    const callbacks = await renderToolbar();

    expect(screen.queryByTestId('composer-text-style-tray')).toBeNull();
    expect(screen.getByTestId('composer-tool-textStyle').props.accessibilityState?.expanded).toBe(
      false,
    );

    const styleChoices = [
      { testID: 'composer-style-title', label: 'Title', command: 'heading1' },
      { testID: 'composer-style-heading', label: 'Heading', command: 'heading2' },
      { testID: 'composer-style-subheading', label: 'Subheading', command: 'heading3' },
      { testID: 'composer-style-body', label: 'Body', command: 'paragraph' },
      { testID: 'composer-style-bullets', label: 'Bullets', command: 'bulletList' },
      { testID: 'composer-style-numbered', label: 'Numbered', command: 'orderedList' },
      { testID: 'composer-style-quote', label: 'Quote', command: 'blockquote' },
      { testID: 'composer-style-underline', label: 'Underline', command: 'underline' },
      { testID: 'composer-style-strike', label: 'Strikethrough', command: 'strike' },
      { testID: 'composer-style-code', label: 'Code', command: 'code' },
    ] as const;

    for (const choice of styleChoices) {
      await fireEvent.press(screen.getByTestId('composer-tool-textStyle'));
      expect(screen.getByTestId('composer-text-style-tray')).toBeTruthy();
      expect(screen.getByTestId('composer-tool-textStyle').props.accessibilityState?.expanded).toBe(
        true,
      );

      const btn = screen.getByTestId(choice.testID);
      expect(btn.props.accessibilityLabel).toBe(choice.label);
      await fireEvent.press(btn);

      // Selecting any choice closes the Aa tray cleanly.
      expect(screen.queryByTestId('composer-text-style-tray')).toBeNull();
    }

    expect(callbacks.onCommand.mock.calls.map(([cmd]) => cmd)).toEqual(
      styleChoices.map((c) => c.command),
    );
  });

  it('reflects active block and inline text styles in the Aa button and popup choices', async () => {
    await renderToolbar({
      toolbarState: {
        ...INITIAL_COMPOSER_TOOLBAR_STATE,
        headingLevel: 2,
        underline: true,
        strike: true,
        code: true,
      },
    });

    const aaButton = screen.getByTestId('composer-tool-textStyle');
    expect(aaButton.props.accessibilityState?.selected).toBe(true);

    await fireEvent.press(aaButton);
    expect(screen.getByTestId('composer-style-heading').props.accessibilityState?.selected).toBe(
      true,
    );
    expect(screen.getByTestId('composer-style-body').props.accessibilityState?.selected).toBe(
      false,
    );
    expect(screen.getByTestId('composer-style-underline').props.accessibilityState?.selected).toBe(
      true,
    );
    expect(screen.getByTestId('composer-style-strike').props.accessibilityState?.selected).toBe(
      true,
    );
    expect(screen.getByTestId('composer-style-code').props.accessibilityState?.selected).toBe(true);
  });

  it('keeps Link URL tray and Aa Text Style tray mutually exclusive, applies URLs, and unsets active links', async () => {
    const callbacks = await renderToolbar();

    // Open Aa tray, then press Link -> Aa closes and Link tray opens
    await fireEvent.press(screen.getByTestId('composer-tool-textStyle'));
    expect(screen.getByTestId('composer-text-style-tray')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('composer-tool-link'));
    expect(screen.queryByTestId('composer-text-style-tray')).toBeNull();
    expect(screen.getByTestId('composer-link-tray')).toBeTruthy();

    // Opening Aa closes Link tray
    await fireEvent.press(screen.getByTestId('composer-tool-textStyle'));
    expect(screen.queryByTestId('composer-link-tray')).toBeNull();
    expect(screen.getByTestId('composer-text-style-tray')).toBeTruthy();

    // Apply a URL via Link tray
    await fireEvent.press(screen.getByTestId('composer-tool-link'));
    await fireEvent.changeText(screen.getByTestId('composer-link-input'), 'outpost.example/docs');
    await fireEvent.press(screen.getByTestId('composer-link-apply'));
    expect(callbacks.onSetLink).toHaveBeenCalledWith('outpost.example/docs');
    expect(screen.queryByTestId('composer-link-tray')).toBeNull();

    // When cursor is already in a link, pressing Link dispatches unsetLink without opening the tray
    const unsetCallbacks = await renderToolbar({
      toolbarState: {
        ...INITIAL_COMPOSER_TOOLBAR_STATE,
        link: true,
      },
    });
    await fireEvent.press(screen.getByTestId('composer-tool-link'));
    expect(unsetCallbacks.onCommand).toHaveBeenCalledWith('unsetLink');
    expect(screen.queryByTestId('composer-link-tray')).toBeNull();
  });

  it('disables Indent and Outdent when the editor cannot indent or outdent', async () => {
    const callbacks = await renderToolbar({
      toolbarState: {
        ...INITIAL_COMPOSER_TOOLBAR_STATE,
        canIndent: false,
        canOutdent: false,
      },
    });

    const indentBtn = screen.getByTestId('composer-tool-indent');
    const outdentBtn = screen.getByTestId('composer-tool-outdent');
    expect(indentBtn.props.accessibilityState?.disabled).toBe(true);
    expect(outdentBtn.props.accessibilityState?.disabled).toBe(true);

    await fireEvent.press(indentBtn);
    await fireEvent.press(outdentBtn);
    expect(callbacks.onCommand).not.toHaveBeenCalled();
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
