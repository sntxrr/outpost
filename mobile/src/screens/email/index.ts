export { EmailScreen, type EmailScreenProps } from './EmailScreen';
export { EmailFilterBar, type EmailFilterBarProps } from './EmailFilterBar';
export { EmailThreadView, type EmailThreadViewProps } from './EmailThreadView';
export {
  getMailPreferences,
  resetMailPreferences,
  setShowMailAvatars,
  useMailPreferences,
  type MailPreferences,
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
