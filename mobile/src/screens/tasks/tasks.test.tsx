import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppShell } from '@/navigation';
import { syntheticTasks } from '@/synthetic';
import { getPaletteTokens, ThemeProvider, type PaletteId, type SurfaceStyle } from '@/theme';

import { TasksScreen } from './TasksScreen';

function mockWindow(width: number, height: number) {
  return jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
}

async function renderTasks(
  viewport: { width: number; height: number },
  options: {
    paletteId?: PaletteId;
    mode?: 'light' | 'dark';
    surface?: SurfaceStyle;
  } = {},
) {
  mockWindow(viewport.width, viewport.height);
  const initialMetrics = {
    frame: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
  };
  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId={options.paletteId ?? 'graphite'}
        initialMode={options.mode ?? 'light'}
        initialSurface={options.surface ?? 'inset'}
      >
        <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
          <TasksScreen />
        </AppShell>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('TasksScreen prototype', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders synthetic tasks on phone, toggles task completion and subtasks, and navigates detail pane', async () => {
    await renderTasks({ width: 375, height: 667 });

    const firstTask = syntheticTasks[0]!; // T-101, in_progress, 2/3 subtasks
    expect(screen.getByTestId(`task-list-row-${firstTask.id}`)).toBeTruthy();
    expect(screen.getByTestId(`task-subtask-progress-${firstTask.id}`)).toBeTruthy();

    const checkbox = screen.getByTestId(`task-checkbox-${firstTask.id}`);
    expect(checkbox.props.accessibilityState).toEqual({ checked: false });

    // Complete task -> checkbox becomes checked and Undo toast appears.
    await fireEvent.press(checkbox);
    expect(
      screen.getByTestId(`task-checkbox-${firstTask.id}`).props.accessibilityState,
    ).toEqual({ checked: true });
    expect(screen.getByTestId('tasks-undo-banner')).toBeTruthy();

    // Tap Undo -> restores to non-done state and dismisses toast.
    await fireEvent.press(screen.getByTestId('tasks-undo-button'));
    expect(
      screen.getByTestId(`task-checkbox-${firstTask.id}`).props.accessibilityState,
    ).toEqual({ checked: false });
    expect(screen.queryByTestId('tasks-undo-banner')).toBeNull();

    // Tap task row -> opens single-pane detail view and toggles remaining subtask (2/3 -> 3/3).
    await fireEvent.press(screen.getByTestId(`task-list-row-${firstTask.id}`));
    expect(screen.getByTestId('task-detail-pane')).toBeTruthy();
    expect(screen.getByTestId('task-detail-subtask-count').props.children).toBe('2/3');

    await fireEvent.press(screen.getByTestId('task-subtask-sub_101_3'));
    expect(screen.getByTestId('task-detail-subtask-count').props.children).toBe('3/3');

    // Back button returns to list.
    await fireEvent.press(screen.getByLabelText('Back to tasks'));
    expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
  });

  it.each([
    { label: 'narrow phone (320x568)', width: 320, height: 568 },
    { label: 'upright phone (375x667)', width: 375, height: 667 },
    { label: 'sideways phone (568x320)', width: 568, height: 320 },
    { label: 'compact tablet below 768pt (720x960)', width: 720, height: 960 },
  ])('hides the List / Board switcher on $label', async ({ width, height }) => {
    await renderTasks({ width, height });

    expect(screen.queryByTestId('tasks-view-switcher')).toBeNull();
    expect(screen.queryByTestId('tasks-board-view')).toBeNull();
    expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
  });

  it('folds the task list picker into ShellHeader and unifies the single status strip on phone', async () => {
    await renderTasks({ width: 375, height: 667 });

    // List picker lives inside ShellHeader's title slot (no duplicate list chips row).
    const titleSlot = screen.getByTestId('shell-header-title-slot');
    const picker = within(titleSlot).getByTestId('tasks-list-picker');
    expect(StyleSheet.flatten(picker.props.style).minHeight).toBeGreaterThanOrEqual(44);
    expect(screen.getByTestId('tasks-list-picker-count').props.children).toBe(
      syntheticTasks.length,
    );
    expect(screen.queryByTestId('tasks-list-chips-row')).toBeNull();

    // Unified chrome band: ShellHeader suppresses bottom hairline, toolbar renders on bgChrome with tight padding.
    const lightGraphite = getPaletteTokens('graphite', 'light').colors;
    expect(
      StyleSheet.flatten(screen.getByTestId('shell-header').props.style).borderBottomWidth,
    ).toBe(0);
    const toolbarStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-toolbar').props.style,
    );
    expect(toolbarStyle.backgroundColor).toBe(lightGraphite.bgChrome);
    expect(toolbarStyle.borderBottomWidth).toBe(1);
    expect(toolbarStyle.paddingTop).toBe(2);
    expect(toolbarStyle.paddingBottom).toBe(6);

    // Open list picker and switch to Personal -> filters visible tasks cleanly.
    await fireEvent.press(picker);
    await fireEvent.press(screen.getByTestId('tasks-list-filter-lst_personal'));
    const personalTasks = syntheticTasks.filter((t) => t.list_id === 'lst_personal');
    const nonPersonalTask = syntheticTasks.find((t) => t.list_id !== 'lst_personal')!;
    expect(screen.getByTestId('tasks-list-picker-count').props.children).toBe(
      personalTasks.length,
    );
    expect(screen.getByTestId(`task-list-row-${personalTasks[0]!.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`task-list-row-${nonPersonalTask.id}`)).toBeNull();
  });

  it('shows List / Board switcher on tablets >= 768pt, renders all Kanban columns, and moves tasks live', async () => {
    // Portrait tablet at 768pt threshold enables Board.
    const portraitView = await renderTasks({ width: 768, height: 1024 });
    expect(screen.getByTestId('tasks-view-switcher')).toBeTruthy();
    await portraitView.unmount();

    // Landscape 1024pt tablet: switch to Board and move a task from To Do -> Done.
    await renderTasks({ width: 1024, height: 768 }, { surface: 'inset' });

    expect(screen.getByTestId('tasks-view-switcher')).toBeTruthy();
    expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
    expect(screen.getByTestId('task-detail-pane')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('tasks-switch-board'));

    expect(screen.getByTestId('tasks-board-view')).toBeTruthy();
    expect(screen.getByTestId('tasks-board-column-todo')).toBeTruthy();
    expect(screen.getByTestId('tasks-board-column-in_progress')).toBeTruthy();
    expect(screen.getByTestId('tasks-board-column-done')).toBeTruthy();

    // Initial counts from syntheticTasks: 6 To Do, 4 In Progress, 4 Done.
    expect(screen.getByTestId('tasks-board-column-count-todo').props.children).toBe(6);
    expect(
      screen.getByTestId('tasks-board-column-count-in_progress').props.children,
    ).toBe(4);
    expect(screen.getByTestId('tasks-board-column-count-done').props.children).toBe(4);

    // Move T-103 from To Do -> Done via one-tap Move action.
    const todoTask = syntheticTasks.find((t) => t.column_id === 'todo')!;
    await fireEvent.press(
      screen.getByTestId(`tasks-board-move-${todoTask.id}-to-done`),
    );

    expect(screen.getByTestId('tasks-board-column-count-todo').props.children).toBe(5);
    expect(screen.getByTestId('tasks-board-column-count-done').props.children).toBe(5);

    // Filtering by list via ShellHeader picker narrows visible Board tasks accurately.
    await fireEvent.press(screen.getByTestId('tasks-list-picker'));
    await fireEvent.press(screen.getByTestId('tasks-list-filter-lst_personal'));
    const personalCount = syntheticTasks.filter(
      (t) => t.list_id === 'lst_personal',
    ).length;
    const displayedTotal =
      Number(screen.getByTestId('tasks-board-column-count-todo').props.children) +
      Number(screen.getByTestId('tasks-board-column-count-in_progress').props.children) +
      Number(screen.getByTestId('tasks-board-column-count-done').props.children);
    expect(displayedTotal).toBe(personalCount);
  });

  it('falls back cleanly from Board to List when a tablet window narrows below 768pt', async () => {
    await renderTasks({ width: 1024, height: 768 });
    await fireEvent.press(screen.getByTestId('tasks-switch-board'));
    expect(screen.getByTestId('tasks-board-view')).toBeTruthy();

    // Narrow the window below 768pt via React Native's Dimensions resize event.
    jest.restoreAllMocks();
    await act(async () => {
      Dimensions.set({
        window: { width: 720, height: 960, scale: 2, fontScale: 1 },
        screen: { width: 720, height: 960, scale: 2, fontScale: 1 },
      });
    });

    expect(screen.queryByTestId('tasks-view-switcher')).toBeNull();
    expect(screen.queryByTestId('tasks-board-view')).toBeNull();
    expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
  });

  it('renders unified Flat Architectural Board treatment on tablets regardless of saved desktop Surface style', async () => {
    const firstTaskId = syntheticTasks[0]!.id;

    for (const [paletteId, mode, surface] of [
      ['graphite', 'light', 'inset'],
      ['catppuccin', 'dark', 'hybrid'],
      ['nordic', 'dark', 'flat'],
    ] as const) {
      const view = await renderTasks(
        { width: 1024, height: 768 },
        { paletteId, mode, surface },
      );
      await fireEvent.press(screen.getByTestId('tasks-switch-board'));
      const surfaceStyle = StyleSheet.flatten(
        screen.getByTestId('tasks-board-surface').props.style,
      );
      const colStyle = StyleSheet.flatten(
        screen.getByTestId('tasks-board-column-todo').props.style,
      );
      const cardStyle = StyleSheet.flatten(
        screen.getByTestId(`tasks-board-card-${firstTaskId}`).props.style,
      );
      expect(surfaceStyle.margin).toBe(0);
      expect(surfaceStyle.borderRadius).toBe(0);
      expect(colStyle.borderRadius).toBe(0);
      expect(colStyle.borderRightWidth).toBe(1);
      expect(cardStyle.borderRadius).toBe(4);
      expect(cardStyle.shadowOpacity).toBeUndefined();
      await view.unmount();
    }
  });
});
