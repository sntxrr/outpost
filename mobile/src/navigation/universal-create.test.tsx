import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, userEvent, waitFor } from '@testing-library/react-native';
import React, { useMemo } from 'react';
import { Dimensions, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { PREFERENCES_QUERY_KEY } from '@/calendar-primitives';
import {
  resetNotesCreateRequests,
  subscribeNotesCreateRequests,
  type NotesCreateRequest,
} from '@/screens/notes/notes-create-actions';
import { ThemeProvider } from '@/theme';

import { AppShell } from './AppShell';
import type { ShellRouteId } from './apps';
import { resetComposerBus, subscribeComposerRequests, type ComposerSeed } from './composer-bus';
import { ShellHeaderNewButton } from './ShellHeaderNewButton';
import { useShellHeaderSlot, type ShellHeaderSlotConfig } from './ShellHeaderSlot';
import {
  requestAppCreate,
  resetAppCreateRequests,
  subscribeAppCreateRequests,
  type AppCreateTarget,
} from './universal-create';

function NewButtonScreen({
  route,
  onPress,
  disabled = false,
}: {
  readonly route: ShellRouteId;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  const slot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: <Text>{route}</Text>,
      rightActions: (
        <ShellHeaderNewButton testID="screen-new-button" accessibilityLabel="New" onPress={onPress} disabled={disabled} />
      ),
    }),
    [disabled, onPress, route],
  );
  useShellHeaderSlot(route, slot);
  return <Text testID="screen-body">{route}</Text>;
}

async function renderShell(options: {
  readonly width: number;
  readonly height: number;
  readonly route?: ShellRouteId;
  readonly templatesFolderId?: string;
  readonly newDisabled?: boolean;
}) {
  const { width, height, route = 'email' } = options;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  queryClient.setQueryData(PREFERENCES_QUERY_KEY, {
    etag: '"p1"',
    notes_templates_folder_id: options.templatesFolderId ?? '',
  });
  const onNavigate = jest.fn();
  const onPressNew = jest.fn();
  await render(
    <QueryClientProvider client={queryClient}>
      <SafeAreaProvider
        initialMetrics={{ frame: { x: 0, y: 0, width, height }, insets: { top: 20, right: 0, bottom: 20, left: 0 } }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <AppShell activeRoute={route} onNavigate={onNavigate}>
            <NewButtonScreen route={route} onPress={onPressNew} disabled={options.newDisabled} />
          </AppShell>
        </ThemeProvider>
      </SafeAreaProvider>
    </QueryClientProvider>,
  );
  return { onNavigate, onPressNew, queryClient };
}

async function openUniversalCreate() {
  await fireEvent(screen.getByTestId('screen-new-button'), 'longPress');
  expect(screen.getByTestId('universal-create-sheet')).toBeTruthy();
}

describe('Universal Create (long-press + New)', () => {
  afterEach(async () => {
    await cleanup();
    resetAppCreateRequests();
    resetNotesCreateRequests();
    resetComposerBus();
    jest.restoreAllMocks();
  });

  it('a tap still runs the App’s own + New; a long-press opens every create action', async () => {
    const { onPressNew } = await renderShell({ width: 390, height: 844 });
    await fireEvent.press(screen.getByTestId('screen-new-button'));
    expect(onPressNew).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('universal-create-sheet')).toBeNull();

    await openUniversalCreate();
    expect(onPressNew).toHaveBeenCalledTimes(1);
    for (const label of ['New Email', 'New Event', 'New Task', 'New Note', 'Scratchpad', 'Upload to Drive']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    // No templates folder configured → no "New from template".
    expect(screen.queryByText('New from template')).toBeNull();

    await fireEvent.press(screen.getByTestId('universal-create-sheet-backdrop'));
    await waitFor(() => expect(screen.queryByTestId('universal-create-sheet')).toBeNull());
  });

  it('a disabled + New (Contacts offline) ignores taps but still opens Universal Create on long-press', async () => {
    const { onPressNew } = await renderShell({ width: 390, height: 844, route: 'contacts', newDisabled: true });
    // A real touch (fireEvent.press would call the wrapper's own onPress prop directly).
    await userEvent.setup().press(screen.getByTestId('screen-new-button'));
    expect(onPressNew).not.toHaveBeenCalled();
    expect(screen.queryByTestId('universal-create-sheet')).toBeNull();

    await userEvent.setup().longPress(screen.getByTestId('screen-new-button'));
    expect(screen.getByTestId('universal-create-sheet')).toBeTruthy();
    expect(screen.getByText('New Task')).toBeTruthy();
  });

  it('offers "New from template" only when a templates folder is set, and routes it to Notes', async () => {
    const notesRequests: NotesCreateRequest[] = [];
    subscribeNotesCreateRequests((request) => notesRequests.push(request));
    const { onNavigate } = await renderShell({ width: 390, height: 844, templatesFolderId: 'itm_templates' });

    await openUniversalCreate();
    await fireEvent.press(screen.getByTestId('universal-create-note-template'));
    expect(onNavigate).toHaveBeenCalledWith('notes');
    expect(notesRequests).toEqual([{ kind: 'new-from-template' }]);
    expect(screen.queryByTestId('universal-create-sheet')).toBeNull();
  });

  it.each<{ readonly id: string; readonly route: ShellRouteId; readonly target: AppCreateTarget }>([
    { id: 'event', route: 'calendar', target: 'calendar' },
    { id: 'task', route: 'tasks', target: 'tasks' },
    { id: 'drive-upload', route: 'drive', target: 'drive' },
  ])('"$id" switches to $route and asks it to start creating', async ({ id, route, target }) => {
    const received: AppCreateTarget[] = [];
    const unsubscribe = subscribeAppCreateRequests(target, () => received.push(target));
    const { onNavigate } = await renderShell({ width: 390, height: 844, route: 'email' });

    await openUniversalCreate();
    await fireEvent.press(screen.getByTestId(`universal-create-${id}`));
    expect(onNavigate).toHaveBeenCalledWith(route);
    expect(received).toEqual([target]);
    unsubscribe();
  });

  it('"New Email" opens the composer over the current App without switching Apps', async () => {
    const seeds: ComposerSeed[] = [];
    const unsubscribe = subscribeComposerRequests((request) => seeds.push(request.seed));
    const { onNavigate } = await renderShell({ width: 390, height: 844, route: 'tasks' });

    await openUniversalCreate();
    await fireEvent.press(screen.getByTestId('universal-create-email'));
    expect(seeds).toEqual([expect.objectContaining({ mode: 'new' })]);
    expect(onNavigate).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('"New Note" and "Scratchpad" on a phone go to Notes', async () => {
    const notesRequests: NotesCreateRequest[] = [];
    subscribeNotesCreateRequests((request) => notesRequests.push(request));
    const { onNavigate } = await renderShell({ width: 390, height: 844 });

    await openUniversalCreate();
    await fireEvent.press(screen.getByTestId('universal-create-note'));
    await openUniversalCreate();
    await fireEvent.press(screen.getByTestId('universal-create-scratchpad'));
    expect(onNavigate.mock.calls).toEqual([['notes'], ['notes']]);
    expect(notesRequests).toEqual([{ kind: 'new-note' }, { kind: 'open-scratchpad' }]);
  });

  it('"Scratchpad" on a tablet opens Workbench on its Scratchpad tab over the current App', async () => {
    const notesRequests: NotesCreateRequest[] = [];
    subscribeNotesCreateRequests((request) => notesRequests.push(request));
    const { onNavigate } = await renderShell({ width: 1024, height: 768, route: 'calendar' });

    expect(screen.queryByTestId('workbench-drawer')).toBeNull();
    await openUniversalCreate();
    await fireEvent.press(screen.getByTestId('universal-create-scratchpad'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();
    expect(screen.getByTestId('workbench-tab-scratchpad').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(onNavigate).not.toHaveBeenCalled();
    expect(notesRequests).toEqual([]);
  });
});

describe('App create request bus', () => {
  afterEach(() => resetAppCreateRequests());

  it('holds a request made before the App mounts and delivers it once to the first listener', () => {
    requestAppCreate('calendar');
    const first = jest.fn();
    const second = jest.fn();
    const unsubFirst = subscribeAppCreateRequests('calendar', first);
    const unsubSecond = subscribeAppCreateRequests('calendar', second);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    // Requests for other Apps never reach it.
    requestAppCreate('drive');
    expect(first).toHaveBeenCalledTimes(1);

    act(() => requestAppCreate('calendar'));
    expect(first).toHaveBeenCalledTimes(2);
    unsubFirst();
    unsubSecond();
  });
});
