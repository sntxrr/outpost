import { useSyncExternalStore } from 'react';

export type RequestedSettingsSectionId =
  | 'appearance'
  | 'notifications'
  | 'mail'
  | 'calendar'
  | 'tasks'
  | 'security'
  | 'storage'
  | 'dev-diagnostics';

interface SettingsSectionRequest {
  readonly section: RequestedSettingsSectionId;
  readonly seq: number;
}

let currentRequest: SettingsSectionRequest | null = null;
let lastSelectedSection: RequestedSettingsSectionId | null = null;
let nextSeq = 1;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

export function requestSettingsSection(section: RequestedSettingsSectionId): void {
  currentRequest = { section, seq: nextSeq++ };
  notify();
}

export function consumeSettingsSectionRequest(seq: number): void {
  if (currentRequest && currentRequest.seq <= seq) {
    currentRequest = null;
    notify();
  }
}

export function takePendingSettingsSectionRequest(): RequestedSettingsSectionId | null {
  if (!currentRequest) {
    return null;
  }
  const section = currentRequest.section;
  currentRequest = null;
  return section;
}

export function subscribeSettingsSectionRequests(
  listener: (section: RequestedSettingsSectionId) => void,
): () => void {
  const onChange = () => {
    const next = takePendingSettingsSectionRequest();
    if (next) {
      listener(next);
    }
  };
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

export function getLastSelectedSettingsSection(): RequestedSettingsSectionId | null {
  return lastSelectedSection;
}

export function setLastSelectedSettingsSection(section: RequestedSettingsSectionId): void {
  lastSelectedSection = section;
}

export function resetLastSelectedSettingsSection(): void {
  lastSelectedSection = null;
}

export function resetSettingsSectionRequest(): void {
  lastSelectedSection = null;
  if (currentRequest === null) {
    return;
  }
  currentRequest = null;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): SettingsSectionRequest | null {
  return currentRequest;
}

export function useRequestedSettingsSection(): SettingsSectionRequest | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
