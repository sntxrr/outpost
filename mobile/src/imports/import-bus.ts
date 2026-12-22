import { useEffect } from 'react';

export type ImportSheetRequest =
  | {
      readonly kind: 'ics';
      readonly originalName: string;
      readonly intakeId?: string;
      readonly filePath?: string;
      readonly content?: string;
      readonly initialJobId?: string;
    }
  | {
      readonly kind: 'vcf';
      readonly originalName: string;
      readonly intakeId?: string;
      readonly filePath?: string;
      readonly content?: string;
      readonly initialJobId?: string;
    }
  | {
      readonly kind: 'webcal';
      readonly url: string;
      readonly initialName?: string;
      readonly initialJobId?: string;
    };

export interface ImportLaunchRequest {
  readonly seq: number;
  readonly request: ImportSheetRequest;
}

type ImportListener = (launch: ImportLaunchRequest) => void;

const listeners = new Set<ImportListener>();
let nextSeq = 1;
let pendingLaunch: ImportLaunchRequest | null = null;

/**
 * Opens Outpost's shared OS Import / Subscribe sheet (`OsImportSheetHost`) from
 * `ExternalIntentCoordinator`, in-app `webcal://` links, or Share Extension hand-offs.
 */
export function openImportSheet(request: ImportSheetRequest): ImportLaunchRequest {
  const launch: ImportLaunchRequest = {
    seq: nextSeq++,
    request,
  };
  pendingLaunch = launch;
  for (const listener of [...listeners]) {
    listener(launch);
  }
  return launch;
}

export function consumeImportRequest(seq: number): void {
  if (pendingLaunch && pendingLaunch.seq === seq) {
    pendingLaunch = null;
  }
}

export function takePendingImportRequest(): ImportLaunchRequest | null {
  const current = pendingLaunch;
  pendingLaunch = null;
  return current;
}

export function subscribeImportRequests(listener: ImportListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useImportSheetLauncher(
  onLaunch: (launch: ImportLaunchRequest) => void,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const unsubscribe = subscribeImportRequests(onLaunch);
    const pending = takePendingImportRequest();
    if (pending) {
      onLaunch(pending);
    }
    return unsubscribe;
  }, [onLaunch, enabled]);
}

export function resetImportBus(): void {
  listeners.clear();
  pendingLaunch = null;
  nextSeq = 1;
}
