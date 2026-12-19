import type { components } from '@outpost/api-client';
import type { InlineImageSizePreset } from '@outpost/mail-composer-core';

import type { MailDraftCalendarInvite } from '../../../calendar-primitives';

export type MailAccountResource = components['schemas']['MailAccountResource'];
export type MailAddress = components['schemas']['MailAddress'];
export type MailDraftAttachment = components['schemas']['MailDraftAttachment'];
export type MailDraftBody = components['schemas']['MailDraftBody'];
export type MailDraftResource = components['schemas']['MailDraftResource'];
export type MailFollowUpSpec = components['schemas']['MailFollowUpSpec'];
export type MailIdentityResource = components['schemas']['MailIdentityResource'];
export type MailOutboxResource = components['schemas']['MailOutboxResource'];
export type MailSignatureResource = components['schemas']['MailSignatureResource'];
export type RecipientSuggestion = components['schemas']['RecipientSuggestion'];

export interface ComposerRecipientChip {
  readonly email: string;
  readonly name?: string;
}

export interface ComposerAttachmentItem {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly inline: boolean;
  readonly contentUrl?: string;
  readonly sourcePartId?: string;
  readonly localStagedId?: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly animated?: boolean;
  readonly uploading?: boolean;
  readonly error?: string;
}

export interface ComposerPreferencesSnapshot {
  readonly mail_startup_account_id?: string;
  readonly mail_inline_image_size?: InlineImageSizePreset;
  readonly mail_send_checks_enabled?: boolean;
  readonly mail_suggest_follow_up?: boolean;
  readonly mail_undo_send_seconds?: 0 | 5 | 10 | 30;
  readonly calendar_timezone?: string;
  readonly calendar_time_format?: '12h' | '24h';
  readonly calendar_week_start?: 'sunday' | 'monday';
  readonly date_format?: 'auto' | 'mdy' | 'dmy' | 'ymd';
  readonly calendar_default_id?: string;
  readonly mail_invite_calendar_id?: string;
  readonly etag?: string;
}

export interface ComposerDraftState {
  readonly localDraftId: string;
  readonly serverDraftId: string | null;
  readonly etag: string | null;
  readonly accountId: string;
  readonly identityId: string;
  readonly mode: 'new' | 'reply' | 'reply_all' | 'forward' | 'draft';
  readonly sourceMessageId: string;
  readonly sourceKind: '' | 'reply' | 'reply_all' | 'forward';
  readonly to: readonly ComposerRecipientChip[];
  readonly cc: readonly ComposerRecipientChip[];
  readonly bcc: readonly ComposerRecipientChip[];
  readonly subject: string;
  readonly plainText: boolean;
  /** Editable body HTML WITHOUT the `<div data-signature="">` block. */
  readonly bodyHtml: string;
  /** Swappable signature HTML (inner or `<div data-signature="">` block), or null when none. */
  readonly signatureHtml: string | null;
  /** Active Workspace signature ID (`sig_...`), `''` for No signature, or `null` for custom/edited. */
  readonly signatureId: string | null;
  /** Editable plain-text body (used when `plainText` is true). */
  readonly bodyText: string;
  /** Collapsed quoted original HTML for reply/forward (read-only via MailHtmlReader). */
  readonly quoteHtml: string;
  readonly attachments: readonly ComposerAttachmentItem[];
  readonly inlineImages: readonly ComposerAttachmentItem[];
  readonly previewMap: Readonly<Record<string, string>>;
  readonly calendarInvite: MailDraftCalendarInvite | null;
  readonly followUp: MailFollowUpSpec | null;
  readonly dirty: boolean;
}

export interface UndoSendToastState {
  readonly outboxId: string;
  readonly subject: string;
  readonly recipientsSummary: string;
  readonly secondsRemaining: number;
  readonly totalSeconds: number;
  readonly scheduledDeliverAt?: string | null;
}

export type ComposerSaveStatus = 'idle' | 'saving' | 'saved' | 'offline_saved' | 'error';

export type ComposerPresentationState = 'closed' | 'open' | 'minimized';
