import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkbenchStore } from '../workbench/workbench-store';
import { createActionById, registerCreateHandlers, useCreateRegistry } from './create-actions';
import { clearStalePendingCreateOnPillarChange, dispatchCreateAction } from './use-create-actions';

describe('dispatchCreateAction', () => {
  afterEach(() => {
    useCreateRegistry.getState().clearPendingCreate();
    useWorkbenchStore.getState().reset();
  });

  it('queues pendingCreate instead of opening Workbench when tasks.newTask fires on /tasks before TasksPage mounts', () => {
    const navigate = vi.fn();

    dispatchCreateAction(createActionById('tasks.newTask'), { title: '  Follow up  ' }, {
      activePillar: 'tasks',
      availability: {},
      navigate,
      queuePendingCreate: useCreateRegistry.getState().queuePendingCreate,
    });

    expect(useCreateRegistry.getState().pendingRequest).toMatchObject({
      action: 'tasks.newTask',
      seed: { title: 'Follow up' },
    });
    expect(useWorkbenchStore.getState().open).toBe(false);
    expect(useWorkbenchStore.getState().quickAddRequest).toBeNull();
    expect(useWorkbenchStore.getState().phoneQuickAddOpen).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens Workbench quick-add without queueing pendingCreate when tasks.newTask fires outside /tasks', () => {
    const navigate = vi.fn();

    dispatchCreateAction(createActionById('tasks.newTask'), { title: 'Call plumber' }, {
      activePillar: 'drive',
      availability: {},
      navigate,
      queuePendingCreate: useCreateRegistry.getState().queuePendingCreate,
    });

    expect(useCreateRegistry.getState().pendingRequest).toBeNull();
    expect(useWorkbenchStore.getState().open).toBe(true);
    expect(useWorkbenchStore.getState().quickAddRequest).toMatchObject({
      seed: 'Call plumber',
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('runs the mounted Tasks handler synchronously on /tasks without queueing or opening Workbench', () => {
    const navigate = vi.fn();
    const handler = vi.fn();
    const cleanup = registerCreateHandlers({ 'tasks.newTask': handler });

    try {
      dispatchCreateAction(createActionById('tasks.newTask'), undefined, {
        activePillar: 'tasks',
        availability: {},
        navigate,
        queuePendingCreate: useCreateRegistry.getState().queuePendingCreate,
      });

      expect(handler).toHaveBeenCalledTimes(1);
      expect(useCreateRegistry.getState().pendingRequest).toBeNull();
      expect(useWorkbenchStore.getState().open).toBe(false);
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('navigates only when queueing a pendingCreate for a different Pillar', () => {
    const navigate = vi.fn();

    dispatchCreateAction(createActionById('calendar.newEvent'), { title: 'Sync' }, {
      activePillar: 'calendar',
      availability: {},
      navigate,
      queuePendingCreate: useCreateRegistry.getState().queuePendingCreate,
    });
    expect(useCreateRegistry.getState().pendingRequest).toMatchObject({
      action: 'calendar.newEvent',
      seed: { title: 'Sync' },
    });
    expect(navigate).not.toHaveBeenCalled();

    dispatchCreateAction(createActionById('calendar.newEvent'), { title: 'Review' }, {
      activePillar: 'drive',
      availability: {},
      navigate,
      queuePendingCreate: useCreateRegistry.getState().queuePendingCreate,
    });
    expect(useCreateRegistry.getState().pendingRequest).toMatchObject({
      action: 'calendar.newEvent',
      seed: { title: 'Review' },
    });
    expect(navigate).toHaveBeenCalledWith({ to: '/calendar' });
  });

  it('clears a stale same-Pillar pendingCreate when leaving that Pillar before it mounts, without clearing cross-Pillar requests', () => {
    // Same-Pillar request queued while /tasks is loading, then user leaves /tasks.
    useCreateRegistry.getState().queuePendingCreate('tasks.newTask', { title: 'Draft' });
    clearStalePendingCreateOnPillarChange('tasks', 'tasks');
    expect(useCreateRegistry.getState().pendingRequest?.action).toBe('tasks.newTask');
    clearStalePendingCreateOnPillarChange('tasks', 'mail');
    expect(useCreateRegistry.getState().pendingRequest).toBeNull();

    // Cross-Pillar request queued on /drive targeting /calendar stays intact on /drive -> /calendar transition.
    useCreateRegistry.getState().queuePendingCreate('calendar.newEvent', { title: 'Sync' });
    clearStalePendingCreateOnPillarChange('drive', 'calendar');
    expect(useCreateRegistry.getState().pendingRequest?.action).toBe('calendar.newEvent');
  });
});
