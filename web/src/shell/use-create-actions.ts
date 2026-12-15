/*
 * Shared Universal Create live availability, icons, and execution hook.
 *
 * Used by both HeaderNew (Split + New button & chevron menu) and HeaderSearch
 * (position-0 `create:` operator) so labels, ordering, availability, and
 * execution stay identical across both surfaces.
 */
import { useNavigate } from '@tanstack/react-router';
import {
  BookUser,
  CalendarClock,
  CalendarDays,
  CalendarPlus,
  FilePlus2,
  FolderPlus,
  FolderUp,
  LayoutTemplate,
  SquareCheckBig,
  SquarePen,
  Upload,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useDriveUploads } from '../drive/uploads';
import { openCompose } from '../mail/compose/store';
import { requestWorkbenchQuickAdd } from '../workbench/workbench-store';
import {
  createActionById,
  createPillarForPath,
  mergeCreateAvailability,
  runRegisteredCreateHandler,
  useCreateRegistry,
  type CreateActionAvailability,
  type CreateActionDefinition,
  type CreateActionId,
  type CreateActionSeed,
  type CreatePillar,
} from './create-actions';

export const createActionIcons: Record<CreateActionId, LucideIcon> = {
  'mail.compose': SquarePen,
  'mail.meetingInvite': CalendarClock,
  'drive.upload': Upload,
  'drive.uploadFolder': FolderUp,
  'drive.newFolder': FolderPlus,
  'notes.newNote': FilePlus2,
  'notes.newFolder': FolderPlus,
  'notes.fromTemplate': LayoutTemplate,
  'calendar.newEvent': CalendarPlus,
  'calendar.newCalendar': CalendarDays,
  'contacts.newContact': UserPlus,
  'contacts.newAddressBook': BookUser,
  'tasks.newTask': SquareCheckBig,
};

export interface DispatchCreateActionDeps {
  activePillar: CreatePillar | null;
  availability: Partial<Record<CreateActionId, CreateActionAvailability>>;
  navigate: (options: { to: CreateActionDefinition['path'] }) => unknown;
  queuePendingCreate: (action: CreateActionId, seed?: CreateActionSeed) => number;
}

export function dispatchCreateAction(
  action: CreateActionDefinition,
  seed: CreateActionSeed | undefined,
  {
    activePillar,
    availability,
    navigate,
    queuePendingCreate,
  }: DispatchCreateActionDeps,
): void {
  const state = availability[action.id];
  if (state?.disabled || state?.hidden) return;
  const trimmedTitle = seed?.title?.trim();
  const trimmedDescription = seed?.description?.trim();
  const normalizedSeed: CreateActionSeed | undefined =
    trimmedTitle || trimmedDescription
      ? {
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...(trimmedDescription ? { description: trimmedDescription } : {}),
        }
      : undefined;
  if (runRegisteredCreateHandler(action.id, normalizedSeed)) return;
  if (action.id === 'mail.compose') {
    if (activePillar !== 'mail') void navigate({ to: '/mail' });
    void openCompose(normalizedSeed ? { subject: normalizedSeed.title } : undefined);
    return;
  }
  if (action.id === 'mail.meetingInvite') {
    if (activePillar !== 'mail') void navigate({ to: '/mail' });
    void openCompose({
      ...(normalizedSeed?.title ? { subject: normalizedSeed.title } : {}),
      startWithInvite: true,
    });
    return;
  }
  // Cross-Pillar task creation opens Workbench without leaving the active Pillar.
  // Inside `/tasks`, fall through to `queuePendingCreate` so clicks arriving before
  // LazyTasksPage finishes mounting are consumed by TasksPage instead of going to
  // Workbench (which suppresses task quick-add while on `/tasks`).
  if (action.id === 'tasks.newTask' && activePillar !== 'tasks') {
    requestWorkbenchQuickAdd(normalizedSeed);
    return;
  }
  queuePendingCreate(action.id, normalizedSeed);
  if (activePillar !== action.pillar) {
    void navigate({ to: action.path });
  }
}

/**
 * Drops a queued create request if the user leaves the Pillar it was waiting
 * on before that Pillar finishes mounting and consuming it.
 */
export function clearStalePendingCreateOnPillarChange(
  prevPillar: CreatePillar | null,
  nextPillar: CreatePillar | null,
): void {
  if (!prevPillar || prevPillar === nextPillar) return;
  const pending = useCreateRegistry.getState().pendingRequest;
  if (!pending) return;
  if (createActionById(pending.action).pillar === prevPillar) {
    useCreateRegistry.getState().clearPendingCreate(pending.id);
  }
}

export function useCreateActions(path: string) {
  const navigate = useNavigate();
  const { canWrite, limit, readOnly } = useDriveUploads();
  const activePillar = createPillarForPath(path);
  const availabilityByPillar = useCreateRegistry((s) => s.availabilityByPillar);
  const queuePendingCreate = useCreateRegistry((s) => s.queuePendingCreate);

  const prevPillarRef = useRef(activePillar);
  useEffect(() => {
    const prevPillar = prevPillarRef.current;
    prevPillarRef.current = activePillar;
    clearStalePendingCreateOnPillarChange(prevPillar, activePillar);
  }, [activePillar]);

  const availability = useMemo<Partial<Record<CreateActionId, CreateActionAvailability>>>(() => {
    const pillarOverrides = mergeCreateAvailability(availabilityByPillar);
    const driveUploadUnavailable = readOnly || !canWrite || !limit;
    const driveWriteUnavailable = readOnly || !canWrite;
    return {
      'drive.upload': { disabled: driveUploadUnavailable },
      'drive.uploadFolder': { disabled: driveUploadUnavailable },
      'drive.newFolder': { disabled: driveWriteUnavailable },
      'notes.newNote': { disabled: driveWriteUnavailable },
      'notes.newFolder': { disabled: driveWriteUnavailable },
      'notes.fromTemplate': { hidden: true, disabled: driveWriteUnavailable },
      ...pillarOverrides,
    };
  }, [availabilityByPillar, canWrite, limit, readOnly]);

  const triggerAction = useCallback((action: CreateActionDefinition, seed?: CreateActionSeed) => {
    dispatchCreateAction(action, seed, {
      activePillar,
      availability,
      navigate,
      queuePendingCreate,
    });
  }, [activePillar, availability, navigate, queuePendingCreate]);

  return { activePillar, availability, triggerAction };
}
