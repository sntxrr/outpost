export { EmailScreen, type EmailScreenProps } from './EmailScreen';
export { EmailFilterBar, type EmailFilterBarProps } from './EmailFilterBar';
export { EmailThreadView, type EmailThreadViewProps } from './EmailThreadView';
export {
  DEFAULT_MAIL_PREFERENCES,
  MAIL_DISPLAY_PREFERENCES_FILENAME,
  createMailDisplayPreferencesStore,
  flushMailPreferencesWrites,
  getMailPreferences,
  hydrateMailPreferences,
  resetMailPreferences,
  setMailPreferencesTextFileStore,
  setMailRowDensity,
  setShowMailAvatars,
  useMailPreferences,
  type MailDisplayPreferencesStore,
  type MailPreferences,
  type MailRowDensity,
  type UseMailPreferencesOptions,
} from './mail-preferences';
export { SwipeableEmailRow, type SwipeableEmailRowProps } from './SwipeableEmailRow';
export {
  EMAIL_FILTER_OPTIONS,
  formatAttachmentSize,
  getEmailFilterCounts,
  getInitials,
  matchesEmailFilter,
  splitInlineCodeSegments,
  type ArchivedUndoState,
  type EmailFilterOption,
  type EmailMailboxFilter,
  type InlineTextSegment,
} from './types';
