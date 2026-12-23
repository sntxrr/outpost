import { Bell, CalendarDays, CalendarSync, Clock, HardDrive, Keyboard, Mail, NotebookPen, Plug, Shield, SquareCheckBig, UserRound, type LucideIcon } from 'lucide-react';

/*
 * The User Settings sections, in the order the section list shows them, and
 * the controls inside them that Ctrl+K can find. A control's `hash` is the id
 * of the element it lands on; the settings layout scrolls to it and focuses it.
 */

export type SettingsPath =
  | '/settings/profile'
  | '/settings/security'
  | '/settings/connected-apps'
  | '/settings/mail'
  | '/settings/calendar'
  | '/settings/calendar-contacts'
  | '/settings/tasks'
  | '/settings/notes'
  | '/settings/date-time'
  | '/settings/notifications'
  | '/settings/storage'
  | '/settings/shortcuts';

export interface SettingsSection {
  id: string;
  label: string;
  /** The page title, when it says more than the list label. */
  title?: string;
  icon: LucideIcon;
  to: SettingsPath;
  keywords: string[];
}

export interface SettingsControl {
  id: string;
  label: string;
  section: string;
  hash: string;
  keywords: string[];
}

export const settingsGroups: { label: string; sections: SettingsSection[] }[] = [
  {
    label: 'Account',
    sections: [
      { id: 'profile', label: 'Profile & Appearance', icon: UserRound, to: '/settings/profile', keywords: ['name', 'theme', 'dark mode', 'colors'] },
      { id: 'security', label: 'Security', icon: Shield, to: '/settings/security', keywords: ['password', 'sessions', 'devices', 'mobile', 'drive', 'wipe', 'qr', 'pairing', 'two-step', '2fa', 'activity', 'privacy', 'external lookups', 'maps'] },
      { id: 'connected-apps', label: 'Connected apps', icon: Plug, to: '/settings/connected-apps', keywords: ['app passwords', 'dav', 'caldav', 'carddav', 'mcp', 'ai assistants', 'oauth', 'tokens'] },
    ],
  },
  {
    label: 'Apps',
    sections: [
      { id: 'mail', label: 'Mail', icon: Mail, to: '/settings/mail', keywords: ['email', 'accounts', 'imap', 'smtp', 'views', 'mail views', 'vip', 'vips', 'invites', 'notifications', 'newsletters', 'purchases', 'receipts', 'shipping', 'signatures', 'rules', 'filters', 'senders', 'lists', 'unsubscribe', 'send checks', 'follow-up', 'follow up'] },
      { id: 'calendar', label: 'Calendar', icon: CalendarDays, to: '/settings/calendar',
        keywords: ['default calendar', 'birthdays', 'tasks', 'caldav', 'invites', 'invitations', 'auto-apply', 'import', 'ics', 'webcal', 'preferences'] },
      { id: 'calendar-contacts', label: 'Calendar & Contacts', title: 'Calendar & contacts accounts', icon: CalendarSync,
        to: '/settings/calendar-contacts', keywords: ['sync', 'dav', 'caldav', 'carddav', 'google', 'icloud'] },
      { id: 'tasks', label: 'Tasks', icon: SquareCheckBig, to: '/settings/tasks',
        keywords: ['auto-archive', 'archive', 'reminders', 'board', 'stages', 'preferences'] },
      { id: 'notes', label: 'Notes', icon: NotebookPen, to: '/settings/notes', keywords: ['note folders', 'attachments', 'editor width'] },
    ],
  },
  {
    label: 'General',
    sections: [
      { id: 'date-time', label: 'Date & time', icon: Clock, to: '/settings/date-time',
        keywords: ['date format', 'time format', 'time zone', 'timezone', 'week start', 'monday', 'sunday', '24 hour', '12 hour', 'iso', 'mdy', 'dmy', 'ymd', 'clock', 'utc'] },
      { id: 'notifications', label: 'Notifications', icon: Bell, to: '/settings/notifications', keywords: ['reminders', 'alerts', 'badge', 'follow-up', 'follow up'] },
      { id: 'storage', label: 'Storage', icon: HardDrive, to: '/settings/storage', keywords: ['space', 'quota', 'usage', 'disk'] },
      { id: 'shortcuts', label: 'Keyboard shortcuts', icon: Keyboard, to: '/settings/shortcuts', keywords: ['keys', 'hotkeys', 'keybindings'] },
    ],
  },
];

export const settingsSections = settingsGroups.flatMap((group) => group.sections);

export const settingsControls: SettingsControl[] = [
  { id: 'appearance', label: 'Appearance', section: 'profile', hash: 'appearance', keywords: ['theme', 'dark mode', 'light mode', 'palette', 'color mode'] },
  { id: 'appearance-sync', label: 'Sync appearance across devices', section: 'profile', hash: 'appearance-sync', keywords: ['sync', 'appearance', 'theme', 'dark mode', 'light mode', 'devices', 'mobile', 'desktop'] },
  { id: 'change-password', label: 'Change password', section: 'security', hash: 'change-password', keywords: ['password'] },
  { id: 'two-factor', label: 'Two-step verification', section: 'security', hash: 'two-factor', keywords: ['2fa', 'two-factor', 'totp', 'authenticator', 'recovery codes', 'two-step'] },
  { id: 'connect-mobile-app', label: 'Connect mobile app', section: 'security', hash: 'connect-mobile-app', keywords: ['mobile', 'phone', 'qr', 'pairing', 'ios', 'android'] },
  { id: 'external-lookups', label: 'Allow optional external lookups', section: 'security', hash: 'external-lookups', keywords: ['privacy', 'external lookups', 'external calls', 'maps', 'opt out', 'opt-out'] },
  { id: 'sessions', label: 'Signed-in devices', section: 'security', hash: 'sessions', keywords: ['sessions', 'sign out', 'devices', 'mobile', 'phone', 'drive', 'outpost drive', 'computer', 'remote wipe', 'wipe'] },
  { id: 'app-passwords', label: 'App passwords', section: 'connected-apps', hash: 'app-passwords', keywords: ['app password', 'dav password'] },
  { id: 'add-mail-account', label: 'Add a mail account', section: 'mail', hash: 'add-mail-account', keywords: ['imap', 'smtp', 'gmail', 'outlook', 'pop3'] },
  {
    id: 'mail-views',
    label: 'Mail views',
    section: 'mail',
    hash: 'mail-views',
    keywords: ['mail views', 'views', 'built-in views', 'vip', 'invites', 'notifications', 'newsletters', 'purchases', 'sidebar', 'hide views'],
  },
  {
    id: 'mail-vips',
    label: 'Manage VIPs',
    section: 'mail',
    hash: 'mail-vips',
    keywords: ['vip', 'vips', 'manage vips', 'vip senders', 'important senders', 'mail views'],
  },
  {
    id: 'mail-purchases-shipping',
    label: 'Include shipping & delivery updates in Purchases',
    section: 'mail',
    hash: 'mail-purchases-shipping',
    keywords: ['purchases', 'shipping', 'delivery', 'packages', 'tracking', 'receipts', 'mail views'],
  },
  {
    id: 'mail-purchases-reset',
    label: 'Reset Purchases learning',
    section: 'mail',
    hash: 'mail-purchases-reset',
    keywords: ['purchases', 'reset', 'learning', 'feedback', 'receipts', 'classifier', 'mail views'],
  },
  { id: 'mail-signatures', label: 'Signatures', section: 'mail', hash: 'mail-signatures', keywords: ['signature', 'signatures', 'email signature', 'sign-off', 'footer'] },
  { id: 'mail-rules', label: 'Rules', section: 'mail', hash: 'mail-rules', keywords: ['rules', 'mail rules', 'filters', 'auto-file', 'inbox rules', 'mailing list'] },
  { id: 'startup-inbox', label: 'Startup inbox', section: 'mail', hash: 'startup-inbox', keywords: ['startup inbox', 'default inbox', 'default from', 'from address', 'all inboxes'] },
  { id: 'undo-send', label: 'Undo send', section: 'mail', hash: 'undo-send', keywords: ['undo send', 'send delay', 'unsend'] },
  {
    id: 'mail-send-checks',
    label: 'Send checks',
    section: 'mail',
    hash: 'mail-send-checks',
    keywords: ['send checks', 'pre-send', 'guardrails', 'attachment', 'forgotten attachment', 'missing recipient', 'empty subject', 'schedule send', 'compose'],
  },
  {
    id: 'mail-suggest-follow-up',
    label: 'Suggest follow-up reminders',
    section: 'mail',
    hash: 'mail-suggest-follow-up',
    keywords: ['follow-up', 'follow up', 'follow-ups', 'suggest follow-up', 'reminder', 'reminders', 'compose', 'deadline'],
  },
  { id: 'mark-read-on-filing', label: 'Mark as read when filing', section: 'mail', hash: 'mark-read-on-filing', keywords: ['mark as read', 'mark read', 'unread', 'filing', 'trash', 'archive', 'move'] },
  { id: 'remote-images', label: 'Senders whose images always load', section: 'mail', hash: 'remote-images', keywords: ['images', 'remote content', 'pictures', 'senders', 'senders and lists'] },
  { id: 'unsubscribed-lists', label: 'Unsubscribed lists', section: 'mail', hash: 'unsubscribed-lists', keywords: ['unsubscribe', 'unsubscribed', 'mailing lists', 'newsletters', 'resubscribe', 'senders', 'senders and lists'] },
  { id: 'date-time-zone', label: 'Time zone', section: 'date-time', hash: 'date-time-zone', keywords: ['timezone', 'time zone', 'utc', 'calendar', 'clock', 'date'] },
  { id: 'date-time-date-format', label: 'Date format', section: 'date-time', hash: 'date-time-date-format', keywords: ['date format', 'mdy', 'dmy', 'ymd', 'iso', 'mm/dd/yyyy', 'dd/mm/yyyy', 'yyyy-mm-dd', 'date'] },
  { id: 'date-time-time-format', label: 'Time format', section: 'date-time', hash: 'date-time-time-format', keywords: ['12 hour', '24 hour', 'clock', 'time format', 'am', 'pm', 'calendar'] },
  { id: 'date-time-week-start', label: 'Week starts on', section: 'date-time', hash: 'date-time-week-start', keywords: ['week start', 'monday', 'sunday', 'calendar'] },
  { id: 'calendar-default', label: 'Default calendar', section: 'calendar', hash: 'calendar-default', keywords: ['default calendar', 'new event', 'invites', 'invitations', 'calendar'] },
  { id: 'calendar-birthdays', label: 'Show Birthdays calendar', section: 'calendar', hash: 'calendar-birthdays', keywords: ['birthdays', 'contacts', 'calendar'] },
  { id: 'calendar-birthdays-dav', label: 'Birthdays on other devices', section: 'calendar', hash: 'calendar-birthdays-dav', keywords: ['birthdays', 'caldav', 'dav', 'show on other devices', 'other devices', 'apple calendar', 'thunderbird', 'calendar'] },
  { id: 'calendar-tasks', label: 'Show Tasks calendar', section: 'calendar', hash: 'calendar-tasks', keywords: ['tasks', 'due dates', 'calendar'] },
  { id: 'calendar-tasks-dav', label: 'Tasks on other devices', section: 'calendar', hash: 'calendar-tasks-dav', keywords: ['tasks', 'caldav', 'dav', 'show on other devices', 'other devices', 'apple calendar', 'thunderbird', 'calendar'] },
  {
    id: 'calendar-auto-apply-trusted-mail-updates',
    label: 'Automatically apply trusted invite updates',
    section: 'calendar',
    hash: 'calendar-auto-apply-trusted-mail-updates',
    keywords: ['auto-apply', 'auto apply', 'automatic', 'trusted', 'verified', 'invites', 'invitations', 'updates', 'cancellations', 'guest replies', 'rsvp', 'email', 'mail', 'calendar'],
  },
  { id: 'calendar-import', label: 'Import events', section: 'calendar', hash: 'calendar-import', keywords: ['import', 'ics', 'ical', 'icalendar', 'calendar'] },
  { id: 'webcal-handler', label: 'Calendar link handler', section: 'calendar', hash: 'webcal-handler', keywords: ['default calendar link handler', 'webcal', 'protocol handler', 'calendar links', 'subscription', 'calendar'] },
  { id: 'dav-address', label: 'Use on other devices', section: 'calendar-contacts', hash: 'dav-address', keywords: ['caldav', 'carddav', 'dav', 'server address', 'iphone', 'thunderbird'] },
  { id: 'calendar-subscription', label: 'Subscribe to a calendar', section: 'calendar-contacts', hash: 'calendar-subscription', keywords: ['ics', 'ical', 'webcal', 'feed', 'subscription'] },
  { id: 'calendar-reminders', label: 'Calendar reminders', section: 'notifications', hash: 'calendar-reminders', keywords: ['reminders', 'desktop notifications'] },
  { id: 'mail-notifications', label: 'Mail notifications', section: 'notifications', hash: 'mail-notifications', keywords: ['new mail', 'unread badge', 'tab title'] },
  {
    id: 'mail-followup-notifications',
    label: 'Follow-up reminders',
    section: 'notifications',
    hash: 'mail-followup-notifications',
    keywords: ['follow-up', 'follow up', 'follow-ups', 'mail follow-up', 'desktop notifications', 'reminders'],
  },
  { id: 'tasks-auto-archive', label: 'Auto-archive finished tasks', section: 'tasks', hash: 'tasks-auto-archive', keywords: ['tasks', 'done', 'auto-archive', 'archive'] },
  { id: 'tasks-default-timed-reminder', label: 'Default reminder for timed tasks', section: 'tasks', hash: 'tasks-default-timed-reminder', keywords: ['tasks', 'reminder', 'timed', 'due time'] },
  { id: 'tasks-default-date-reminder', label: 'Default reminder for date-only tasks', section: 'tasks', hash: 'tasks-default-date-reminder', keywords: ['tasks', 'reminder', 'date-only', 'all-day'] },
  { id: 'tasks-date-reminder-time', label: 'Time of day for date-only reminders', section: 'tasks', hash: 'tasks-date-reminder-time', keywords: ['tasks', 'reminder', 'time', '9:00'] },
  { id: 'tasks-notifications', label: 'Tasks notifications', section: 'notifications', hash: 'tasks-notifications', keywords: ['tasks', 'reminders', 'desktop notifications', 'badge'] },
  { id: 'notes-editor-width', label: 'Editor width', section: 'notes', hash: 'notes-editor-width', keywords: ['notes', 'editor', 'width', 'standard', 'wide', 'full width'] },
];

export function settingsSection(id: string) {
  return settingsSections.find((section) => section.id === id);
}

/** Lowercased text Ctrl+K matches a settings entry against. */
export function settingsSearchText(entry: { label: string; keywords: string[] }) {
  return [entry.label, ...entry.keywords].join(' ').toLowerCase();
}

export const settingsHashes = new Set(settingsControls.map((control) => control.hash));
