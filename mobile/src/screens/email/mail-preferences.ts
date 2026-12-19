import { useSyncExternalStore } from 'react';

export interface MailPreferences {
  readonly showAvatars: boolean;
}

const DEFAULT_MAIL_PREFERENCES: MailPreferences = {
  showAvatars: true,
};

let currentPreferences: MailPreferences = DEFAULT_MAIL_PREFERENCES;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

export function getMailPreferences(): MailPreferences {
  return currentPreferences;
}

export function setShowMailAvatars(showAvatars: boolean): void {
  if (currentPreferences.showAvatars === showAvatars) {
    return;
  }
  currentPreferences = {
    ...currentPreferences,
    showAvatars,
  };
  notify();
}

export function resetMailPreferences(): void {
  currentPreferences = DEFAULT_MAIL_PREFERENCES;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMailPreferences(): MailPreferences & {
  readonly setShowAvatars: (showAvatars: boolean) => void;
} {
  const prefs = useSyncExternalStore(subscribe, getMailPreferences, getMailPreferences);
  return {
    ...prefs,
    setShowAvatars: setShowMailAvatars,
  };
}
