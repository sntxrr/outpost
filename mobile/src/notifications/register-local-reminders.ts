import { createLocalRemindersController } from './local-reminders';
import { registerLocalRemindersFactory } from './local-reminders-seam';

/**
 * Registers Outpost's Wave 4 local-reminders controller (#1183) into
 * `RootProviders`'s local-reminders seam and Wave 3's
 * `setActiveBackgroundRefreshProvider` hook.
 */
export function registerDefaultLocalReminders(): () => void {
  return registerLocalRemindersFactory((context) => createLocalRemindersController(context));
}

registerDefaultLocalReminders();
