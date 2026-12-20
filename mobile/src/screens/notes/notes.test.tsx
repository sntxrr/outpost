import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Keyboard, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppShell } from '@/navigation';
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
        <AppShell activeRoute="notes" onNavigate={jest.fn()}>
          <NotesScreen />
        </AppShell>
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

    // Starts on list pane in 1-pane phone mode with folder picker in ShellHeader and no redundant strip.
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    expect(screen.queryByTestId('note-editor-pane')).toBeNull();
    expect(screen.queryByTestId('notes-folder-strip-bar')).toBeNull();

    const titleSlot = screen.getByTestId('shell-header-title-slot');
    const folderPicker = within(titleSlot).getByTestId('notes-folder-picker');
    expect(StyleSheet.flatten(folderPicker.props.style).minHeight).toBeGreaterThanOrEqual(44);

    // Opening the header title trigger opens the Notes App Drawer with views, folders, tags, and Recently deleted.
    await fireEvent.press(folderPicker);
    expect(screen.getByTestId('notes-app-drawer-overlay')).toBeTruthy();
    expect(screen.getByTestId('notes-folder-all')).toBeTruthy();
    expect(screen.getByTestId('notes-view-pinned')).toBeTruthy();
    expect(screen.getByTestId('notes-view-scratchpad')).toBeTruthy();
    expect(screen.getByTestId('notes-drawer-tags-section')).toBeTruthy();
    expect(screen.getByTestId('notes-view-deleted')).toBeTruthy();
    for (const folder of syntheticNoteFolders) {
      expect(screen.getByTestId(`notes-folder-${folder.id}`)).toBeTruthy();
    }

    // Pinned indicator appears on pinned synthetic notes.
    const firstNote = syntheticNotes[0]!;
    expect(screen.getByTestId(`note-pin-indicator-${firstNote.id}`)).toBeTruthy();

    // Filter to Field Notes folder via App Drawer (auto-closes overlay drawer).
    await fireEvent.press(screen.getByTestId('notes-folder-nfd_field_notes'));
    expect(screen.queryByTestId('notes-app-drawer-overlay')).toBeNull();
    const fieldNotes = syntheticNotes.filter(
      (n) => n.note_folder_id === 'nfd_field_notes',
    );
    expect(screen.getByTestId(`note-row-${fieldNotes[0]!.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`note-row-${firstNote.id}`)).toBeNull();

    // Filter by tag inside the Notes App Drawer.
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-folder-all'));
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-drawer-tag-print'));
    const printNote = syntheticNotes.find((n) => n.tags.includes('print'))!;
    expect(screen.getByTestId(`note-row-${printNote.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`note-row-${firstNote.id}`)).toBeNull();
    await fireEvent.press(screen.getByTestId('notes-drawer-tags-clear'));
    await fireEvent.press(screen.getByTestId('notes-folder-nfd_field_notes'));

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

  it('creates a new synthetic draft note in the active folder from ShellHeader without a redundant sub-bar', async () => {
    await renderNotes({ width: 375, height: 667 });

    // + New Note lives inside ShellHeader's right action slot with >=44pt touch target.
    const rightActions = screen.getByTestId('shell-header-right-actions');
    const newButton = within(rightActions).getByTestId('notes-new-button');
    const newButtonStyle = StyleSheet.flatten(newButton.props.style);
    expect(newButtonStyle.minHeight).toBeGreaterThanOrEqual(44);
    expect(newButtonStyle.minWidth).toBeGreaterThanOrEqual(44);

    // Redundant "All Notes" sub-bar and folder pill strip are removed from NotesListPane.
    expect(screen.queryByTestId('notes-list-header-bar')).toBeNull();
    expect(screen.queryByTestId('notes-folder-strip-bar')).toBeNull();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);

    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-folder-nfd_reference'));
    await fireEvent.press(newButton);

    expect(screen.getByTestId('note-editor-pane')).toBeTruthy();
    expect(screen.getByTestId('note-title-input').props.value).toBe(
      'Untitled Note',
    );
    expect(screen.getByTestId('note-body-input').props.value).toBe('');

    // Opening single-pane detail editor restores ShellHeader bottom hairline.
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);
  });

  it('renders two-pane layout on 1024x768 tablet and applies Markdown formatting via KeyboardStickyView bar', async () => {
    const dismissSpy = jest.spyOn(Keyboard, 'dismiss').mockImplementation(jest.fn());

    await renderNotes({
      width: 1024,
      height: 768,
      insets: { top: 24, right: 0, bottom: 20, left: 0 },
      surface: 'inset',
    });

    // Both panes visible simultaneously on >= 800pt tablet; ShellHeader keeps its hairline and hosts + New Note beside Workbench.
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    expect(screen.getByTestId('note-editor-pane')).toBeTruthy();
    expect(screen.queryByTestId('notes-list-header-bar')).toBeNull();
    expect(
      within(screen.getByTestId('shell-header-right-actions')).getByTestId('notes-new-button'),
    ).toBeTruthy();
    expect(screen.getByTestId('shell-workbench-toggle')).toBeTruthy();
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(1);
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
      opened: 67,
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
