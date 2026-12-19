import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Keyboard } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { syntheticNoteFolders, syntheticNotes } from '@/synthetic';
import { ThemeProvider, type SurfaceStyle } from '@/theme';

import { FORMATTING_CONTROLS } from './FormattingBar';
import { NotesScreen } from './NotesScreen';

interface ViewportConfig {
  readonly width: number;
  readonly height: number;
  readonly insets?: { top: number; right: number; bottom: number; left: number };
  readonly surface?: SurfaceStyle;
}

async function renderNotes(viewport: ViewportConfig) {
  const {
    width,
    height,
    insets = { top: 0, right: 0, bottom: 0, left: 0 },
    surface = 'inset',
  } = viewport;

  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  const initialMetrics = {
    frame: { x: 0, y: 0, width, height },
    insets,
  };

  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId="graphite"
        initialMode="light"
        initialSurface={surface}
      >
        <NotesScreen />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('NotesScreen & keyboard-attached FormattingBar', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists synthetic notes, filters by folder, and opens/closes single-pane editor on upright phone', async () => {
    await renderNotes({
      width: 375,
      height: 667,
      insets: { top: 20, right: 0, bottom: 34, left: 0 },
    });

    // Starts on list pane in 1-pane phone mode.
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    expect(screen.queryByTestId('note-editor-pane')).toBeNull();

    // All folders + All Notes chip appear.
    expect(screen.getByTestId('notes-folder-all')).toBeTruthy();
    for (const folder of syntheticNoteFolders) {
      expect(screen.getByTestId(`notes-folder-${folder.id}`)).toBeTruthy();
    }

    // Pinned indicator appears on pinned synthetic notes.
    const firstNote = syntheticNotes[0]!;
    expect(screen.getByTestId(`note-pin-indicator-${firstNote.id}`)).toBeTruthy();

    // Filter to Field Notes folder.
    await fireEvent.press(screen.getByTestId('notes-folder-nfd_field_notes'));
    const fieldNotes = syntheticNotes.filter(
      (n) => n.note_folder_id === 'nfd_field_notes',
    );
    expect(screen.getByTestId(`note-row-${fieldNotes[0]!.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`note-row-${firstNote.id}`)).toBeNull();

    // Open a note into single-pane editor.
    await fireEvent.press(screen.getByTestId(`note-row-${fieldNotes[0]!.id}`));
    expect(screen.getByTestId('note-editor-pane')).toBeTruthy();
    expect(screen.getByTestId('note-title-input').props.value).toBe(
      fieldNotes[0]!.title,
    );

    // Return to list pane via Back button.
    await fireEvent.press(screen.getByTestId('notes-screen-back-button'));
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    expect(screen.queryByTestId('note-editor-pane')).toBeNull();
  });

  it('creates a new synthetic draft note in the active folder', async () => {
    await renderNotes({ width: 375, height: 667 });

    await fireEvent.press(screen.getByTestId('notes-folder-nfd_reference'));
    await fireEvent.press(screen.getByTestId('notes-new-button'));

    expect(screen.getByTestId('note-editor-pane')).toBeTruthy();
    expect(screen.getByTestId('note-title-input').props.value).toBe(
      'Untitled Note',
    );
    expect(screen.getByTestId('note-body-input').props.value).toBe('');
  });

  it('renders two-pane layout on 1024x768 tablet and applies Markdown formatting via KeyboardStickyView bar', async () => {
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());

    await renderNotes({
      width: 1024,
      height: 768,
      insets: { top: 24, right: 0, bottom: 20, left: 0 },
      surface: 'inset',
    });

    // Both panes visible simultaneously on >= 800pt tablet.
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    expect(screen.getByTestId('note-editor-pane')).toBeTruthy();
    expect(screen.queryByTestId('notes-formatting-bar')).toBeNull();

    const bodyInput = screen.getByTestId('note-body-input');
    await fireEvent.changeText(bodyInput, 'Calm daily driver');
    await fireEvent(bodyInput, 'focus');

    // FormattingBar mounts inside KeyboardStickyView with 0pt Flat Architectural margin offset.
    const stickyView = screen.getByTestId('notes-formatting-sticky-view');
    expect(stickyView.props.offset).toEqual({ closed: 0, opened: 0 });
    expect(screen.getByTestId('notes-formatting-bar')).toBeTruthy();
    expect(
      screen.getByTestId('notes-formatting-scroll').props.keyboardShouldPersistTaps,
    ).toBe('always');

    // Verify every primary formatting control is present and accessible.
    for (const control of FORMATTING_CONTROLS) {
      const btn = screen.getByTestId(`format-btn-${control.action}`);
      expect(btn.props.accessibilityRole).toBe('button');
      expect(btn.props.accessibilityLabel).toBe(control.label);
    }

    // More (...) menu toggles secondary actions like strikethrough and numbered list.
    expect(screen.queryByTestId('notes-formatting-more-menu')).toBeNull();
    await fireEvent.press(screen.getByTestId('format-btn-more'));
    expect(screen.getByTestId('notes-formatting-more-menu')).toBeTruthy();
    expect(screen.getByTestId('format-btn-strikethrough')).toBeTruthy();
    expect(screen.getByTestId('format-btn-numberedList')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('format-btn-more'));
    expect(screen.queryByTestId('notes-formatting-more-menu')).toBeNull();

    // Select "daily" (index 5..10) and apply Bold.
    await fireEvent(bodyInput, 'selectionChange', {
      nativeEvent: { selection: { start: 5, end: 10 } },
    });
    await fireEvent.press(screen.getByTestId('format-btn-bold'));
    expect(screen.getByTestId('note-body-input').props.value).toBe(
      'Calm **daily** driver',
    );

    // Apply Heading prefix to the line.
    await fireEvent.press(screen.getByTestId('format-btn-heading'));
    expect(screen.getByTestId('note-body-input').props.value).toBe(
      '## Calm **daily** driver',
    );

    // Dismiss keyboard hides FormattingBar and invokes Keyboard.dismiss().
    await fireEvent.press(screen.getByTestId('format-btn-dismiss-keyboard'));
    expect(dismissSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('notes-formatting-bar')).toBeNull();
  });

  it('anchors FormattingBar with upright phone tab-bar offset and compact 568x320 sideways offset', async () => {
    // 1. Upright phone (375x667, 34pt bottom inset -> 53 + 34 = 87pt offset).
    const upright = await renderNotes({
      width: 375,
      height: 667,
      insets: { top: 47, right: 0, bottom: 34, left: 0 },
    });

    await fireEvent.press(screen.getByTestId(`note-row-${syntheticNotes[0]!.id}`));
    await fireEvent(screen.getByTestId('note-body-input'), 'focus');
    expect(screen.getByTestId('notes-formatting-sticky-view').props.offset).toEqual({
      closed: 0,
      opened: 87,
    });
    await upright.unmount();

    // 2. Sideways compact phone (568x320 -> sideways-strip, 0pt opened offset).
    await renderNotes({
      width: 568,
      height: 320,
      insets: { top: 0, right: 0, bottom: 21, left: 44 },
    });

    await fireEvent.press(screen.getByTestId(`note-row-${syntheticNotes[0]!.id}`));
    await fireEvent(screen.getByTestId('note-title-input'), 'focus');

    expect(screen.getByTestId('notes-formatting-bar')).toBeTruthy();
    expect(screen.getByTestId('notes-formatting-sticky-view').props.offset).toEqual({
      closed: 0,
      opened: 0,
    });
  });

  it('hides FormattingBar when the software keyboard hides (e.g. Android Back button)', async () => {
    let keyboardDidHideHandler: (() => void) | undefined;
    jest.spyOn(Keyboard, 'addListener').mockImplementation((eventName, listener) => {
      if (eventName === 'keyboardDidHide') {
        keyboardDidHideHandler = listener as () => void;
      }
      return { remove: jest.fn() } as unknown as ReturnType<typeof Keyboard.addListener>;
    });

    await renderNotes({ width: 375, height: 667 });
    await fireEvent.press(screen.getByTestId(`note-row-${syntheticNotes[0]!.id}`));
    await fireEvent(screen.getByTestId('note-body-input'), 'focus');
    expect(screen.getByTestId('notes-formatting-bar')).toBeTruthy();

    expect(keyboardDidHideHandler).toBeDefined();
    await act(async () => {
      keyboardDidHideHandler?.();
    });
    expect(screen.queryByTestId('notes-formatting-bar')).toBeNull();
  });
});
