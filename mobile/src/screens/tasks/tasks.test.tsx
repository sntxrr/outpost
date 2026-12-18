import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';

import { syntheticTasks } from '@/synthetic';
import { ThemeProvider, type PaletteId, type SurfaceStyle } from '@/theme';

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
  return render(
    <ThemeProvider
      initialPaletteId={options.paletteId ?? 'graphite'}
      initialMode={options.mode ?? 'light'}
      initialSurface={options.surface ?? 'inset'}
    >
      <TasksScreen />
    </ThemeProvider>,
  );
}

describe('TasksScreen prototype', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders synthetic tasks on phone, toggles task completion and subtasks, and navigates detail pane', async () => {
    await renderTasks({ width: 375, height: 667 });

    const firstTask = syntheticTasks[0]!; // OUT-101, in_progress, 2/3 subtasks
    expect(screen.getByTestId(`task-list-row-${firstTask.id}`)).toBeTruthy();
    expect(screen.getByTestId(`task-subtask-progress-${firstTask.id}`)).toBeTruthy();

    const checkbox = screen.getByTestId(`task-checkbox-${firstTask.id}`);
    expect(checkbox.props.accessibilityState).toEqual({ checked: false });

    // Complete task -> checkbox becomes checked.
    await fireEvent.press(checkbox);
    expect(
      screen.getByTestId(`task-checkbox-${firstTask.id}`).props.accessibilityState,
    ).toEqual({ checked: true });

    // Uncheck -> restores to non-done state.
    await fireEvent.press(screen.getByTestId(`task-checkbox-${firstTask.id}`));
    expect(
      screen.getByTestId(`task-checkbox-${firstTask.id}`).props.accessibilityState,
    ).toEqual({ checked: false });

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

    // Move OUT-103 from To Do -> Done via one-tap Move action.
    const todoTask = syntheticTasks.find((t) => t.column_id === 'todo')!;
    await fireEvent.press(
      screen.getByTestId(`tasks-board-move-${todoTask.id}-to-done`),
    );

    expect(screen.getByTestId('tasks-board-column-count-todo').props.children).toBe(5);
    expect(screen.getByTestId('tasks-board-column-count-done').props.children).toBe(5);

    // Filtering by list narrows visible Board tasks accurately.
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

  it('renders distinct Board treatments across Inset & Cards, Inset & Flat, and Flat Architectural', async () => {
    const firstTaskId = syntheticTasks[0]!.id;

    // Inset & Cards: rounded column cards + 8pt elevated cards
    const insetView = await renderTasks(
      { width: 1024, height: 768 },
      { paletteId: 'graphite', mode: 'light', surface: 'inset' },
    );
    await fireEvent.press(screen.getByTestId('tasks-switch-board'));
    const insetColStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-board-column-todo').props.style,
    );
    const insetCardStyle = StyleSheet.flatten(
      screen.getByTestId(`tasks-board-card-${firstTaskId}`).props.style,
    );
    expect(insetColStyle.borderRadius).toBe(10);
    expect(insetCardStyle.borderRadius).toBe(8);
    expect(insetCardStyle.shadowOpacity).toBeGreaterThan(0);
    await insetView.unmount();

    // Inset & Flat (hybrid): elevated WorkSurface sheet + flush hairline columns + flat bordered 8pt cards
    const hybridView = await renderTasks(
      { width: 1024, height: 768 },
      { paletteId: 'catppuccin', mode: 'dark', surface: 'hybrid' },
    );
    await fireEvent.press(screen.getByTestId('tasks-switch-board'));
    const hybridSurfaceStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-board-surface').props.style,
    );
    const hybridColStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-board-column-todo').props.style,
    );
    const hybridCardStyle = StyleSheet.flatten(
      screen.getByTestId(`tasks-board-card-${firstTaskId}`).props.style,
    );
    expect(hybridSurfaceStyle.margin).toBe(12);
    expect(hybridSurfaceStyle.borderRadius).toBe(10);
    expect(hybridColStyle.borderRadius).toBe(0);
    expect(hybridColStyle.borderRightWidth).toBe(1);
    expect(hybridCardStyle.borderRadius).toBe(8);
    expect(hybridCardStyle.shadowOpacity).toBeUndefined();
    await hybridView.unmount();

    // Flat Architectural: full-bleed WorkSurface + hairline columns + tight 4pt card corners
    const flatView = await renderTasks(
      { width: 1024, height: 768 },
      { paletteId: 'nordic', mode: 'dark', surface: 'flat' },
    );
    await fireEvent.press(screen.getByTestId('tasks-switch-board'));
    const flatSurfaceStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-board-surface').props.style,
    );
    const flatCardStyle = StyleSheet.flatten(
      screen.getByTestId(`tasks-board-card-${firstTaskId}`).props.style,
    );
    expect(flatSurfaceStyle.margin).toBe(0);
    expect(flatSurfaceStyle.borderRadius).toBe(0);
    expect(flatCardStyle.borderRadius).toBe(4);
    expect(flatCardStyle.shadowOpacity).toBeUndefined();
    await flatView.unmount();
  });
});
