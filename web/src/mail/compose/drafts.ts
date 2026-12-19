import { apiClient } from '../../api/client';
import { requireData, checkResponse } from '../../api/result';
import type { components } from '../../api/schema';
import { validEventDuration } from '../../calendar/event-timing';
import { safeHttpURL } from '../../calendar/links';
import { resolveDateTimePrefs } from '../../lib/date-time';
import type { MailIdentity } from '../identities';
import { addressOf, splitRecipients } from './recipient-field';
import { withoutSignatureHTML, withoutSignatureText, type SignatureContent } from './signature';

export type MailDraft = components['schemas']['MailDraftResource'];
export type MailDraftCalendarInvite = components['schemas']['MailDraftCalendarInvite'];
export type MailFollowUpSpec = components['schemas']['MailFollowUpSpec'];
export type MailOutboxEntry = components['schemas']['MailOutboxResource'];
export type MailReplySeed = components['schemas']['MailReplySeed'];
type MailAddress = components['schemas']['MailAddress'];
type MailDraftAttachment = components['schemas']['MailDraftAttachment'];
type Problem = { code?: string; detail?: string };

// A file on the message. A stored one has its id; a file of the forwarded
// message that is not stored on the draft yet names its part instead, and
// the server copies it in on the next save.
export interface ComposeAttachment {
  id: string;
  sourcePartID: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

// An image stored on the draft and shown in the body by its address.
export interface ComposeInlineImage {
  url: string;
  sizeBytes: number;
  contentType?: string;
  width?: number;
  height?: number;
  animated?: boolean;
}

// What the sheet edits. Recipients are the chip strings the user typed:
// `jane@example.com` or `"Jane Doe" <jane@example.com>`.
export interface ComposeFields {
  accountID: string;
  // The Sending Identity the message goes out as. Empty means the account's
  // primary identity, its own address.
  identityID: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyHTML: string;
  // The original message quoted below the reply. Empty once the user quotes
  // it inline or removes it, and for a new message.
  quoteHTML: string;
  // The message this answers. Fixed when the draft is first stored.
  source: { messageID: string; kind: 'reply' | 'reply_all' | 'forward' } | null;
  // The files on the message, in order.
  attachments: ComposeAttachment[];
  // The images stored on the draft. Those bodyHTML shows are sent with it.
  inlineImages: ComposeInlineImage[];
  // Plain-text mode: the body is bodyText and the message goes out as
  // text/plain only. null until the User picks: the account's default.
  plainText: boolean | null;
  bodyText: string;
  // Optional meeting invitation attached to the draft ("Outlook flow").
  // null means no invite; non-null means an invite is attached and sent on Send.
  calendarInvite: MailDraftCalendarInvite | null;
  // Optional Follow-up Reminder armed on this draft.
  // null means no follow-up; non-null arms a reminder on send/schedule.
  followUp: MailFollowUpSpec | null;
}

// The stored draft the sheet is writing to, and the version it last saw.
export interface DraftRef {
  id: string;
  etag: string;
}

export function toAddress(entry: string): MailAddress {
  const address = addressOf(entry);
  const name = entry.endsWith('>') ? entry.slice(0, entry.lastIndexOf('<')).trim().replace(/^"(.*)"$/u, '$1').trim() : '';
  return name ? { name, address } : { address };
}

export function fromAddress({ name, address }: MailAddress): string {
  if (!name) return address;
  return /[",;<>@]/u.test(name) ? `"${name.replaceAll('"', '')}" <${address}>` : `${name} <${address}>`;
}

export function fieldsFromDraft(draft: MailDraft): ComposeFields {
  return {
    accountID: draft.account_id,
    identityID: draft.identity_id,
    to: (draft.to ?? []).map(fromAddress),
    cc: (draft.cc ?? []).map(fromAddress),
    bcc: (draft.bcc ?? []).map(fromAddress),
    subject: draft.subject,
    bodyHTML: draft.body_html,
    quoteHTML: draft.quote_html,
    source: draft.source_kind && draft.source_message_id
      ? { messageID: draft.source_message_id, kind: draft.source_kind }
      : null,
    attachments: (draft.attachments ?? []).filter((file) => !file.inline).map(attachmentFromDraft),
    inlineImages: (draft.attachments ?? []).filter((file) => file.inline).map(inlineImageFromDraft),
    plainText: draft.plain_text,
    bodyText: draft.body_text ?? '',
    calendarInvite: draft.calendar_invite ? { ...draft.calendar_invite } : null,
    followUp: draft.follow_up ? { ...draft.follow_up } : null,
  };
}

export function attachmentFromDraft(file: MailDraftAttachment): ComposeAttachment {
  return {
    id: file.id, sourcePartID: file.source_part_id ?? '', filename: file.filename,
    contentType: file.content_type, sizeBytes: file.size_bytes,
  };
}

export function inlineImageFromDraft(file: MailDraftAttachment): ComposeInlineImage {
  return {
    url: file.content_url,
    sizeBytes: file.size_bytes,
    contentType: file.content_type,
    ...(file.width && file.width > 0 ? { width: file.width } : {}),
    ...(file.height && file.height > 0 ? { height: file.height } : {}),
    ...(file.animated ? { animated: true } : {}),
  };
}

// keptFiles is the sheet's copy trimmed to the files that still exist, for
// keeping it over a newer stored one. A file removed elsewhere is gone for
// good. When the draft itself is gone (`stored` is null), its uploads went
// with it: forwarded files are copied from the original again, and images
// stored on the old draft leave the body.
export function keptFiles(fields: ComposeFields, stored: MailDraft | null): ComposeFields {
  if (stored) {
    const ids = new Set((stored.attachments ?? []).map((file) => file.id));
    const storedInlineByURL = new Map(
      (stored.attachments ?? []).filter((file) => file.inline).map((file) => [file.content_url, inlineImageFromDraft(file)]),
    );
    return {
      ...fields,
      attachments: fields.attachments.filter((file) => !file.id || ids.has(file.id)),
      inlineImages: fields.inlineImages
        .filter((image) => storedInlineByURL.has(image.url))
        .map((image) => storedInlineByURL.get(image.url) ?? image),
    };
  }
  let bodyHTML = fields.bodyHTML;
  if (fields.inlineImages.length > 0) {
    const doc = new DOMParser().parseFromString(bodyHTML, 'text/html');
    doc.body.querySelectorAll('img').forEach((img) => img.remove());
    bodyHTML = doc.body.innerHTML;
  }
  return {
    ...fields,
    bodyHTML,
    attachments: fields.attachments.filter((file) => file.sourcePartID).map((file) => ({ ...file, id: '' })),
    inlineImages: [],
  };
}

// An editor with nothing typed still holds an empty paragraph, and a new
// message holds its identity's signature (signature, while untouched).
export function isBlank(fields: ComposeFields, signature?: SignatureContent): boolean {
  const strippedHTML = fields.plainText ? '' : withoutSignatureHTML(fields.bodyHTML, signature);
  const text = fields.plainText
    ? withoutSignatureText(fields.bodyText, signature).trim()
    : strippedHTML.replace(/<[^>]*>/gu, '').trim() ||
      (fields.plainText === null ? withoutSignatureText(fields.bodyText, signature).trim() : '');
  return fields.to.length + fields.cc.length + fields.bcc.length === 0 && !fields.subject.trim() && !text &&
    !fields.quoteHTML && fields.attachments.length === 0 && !fields.calendarInvite && !fields.followUp && !/<img\b/u.test(strippedHTML);
}

// Whether a current-session new-message composer is blank (or holds only the
// untouched auto-inserted signature) and should be discarded and closed instead
// of saved or minimised. Reopened drafts, replies, forwards, and drafts with
// any recipients (including uncommitted input), subject, attachments, uploads,
// or body copy beyond the untouched signature are always preserved.
export function isDiscardableNewDraft({
  isReopenedDraft,
  isReplyOrForward,
  fields,
  signature,
  hasUncommittedRecipients,
  hasUploads,
}: {
  isReopenedDraft: boolean;
  isReplyOrForward: boolean;
  fields: ComposeFields;
  signature?: SignatureContent;
  hasUncommittedRecipients: boolean;
  hasUploads: boolean;
}): boolean {
  if (isReopenedDraft || isReplyOrForward) return false;
  if (hasUncommittedRecipients || hasUploads) return false;
  return isBlank(fields, signature);
}

/**
 * Merges uncommitted recipient input text (e.g. typed into To/Cc/Bcc without
 * pressing Enter before browser/Android Back fires) into a copy of `fields`.
 * Returns the original `fields` object unchanged when nothing is pending.
 */
export function mergePendingRecipients(
  fields: ComposeFields,
  pending: Partial<Record<'to' | 'cc' | 'bcc', string>>,
): ComposeFields {
  const extraTo = pending.to ? splitRecipients(pending.to) : [];
  const extraCc = pending.cc ? splitRecipients(pending.cc) : [];
  const extraBcc = pending.bcc ? splitRecipients(pending.bcc) : [];
  if (extraTo.length === 0 && extraCc.length === 0 && extraBcc.length === 0) {
    return fields;
  }
  return {
    ...fields,
    ...(extraTo.length > 0 ? { to: [...fields.to, ...extraTo] } : {}),
    ...(extraCc.length > 0 ? { cc: [...fields.cc, ...extraCc] } : {}),
    ...(extraBcc.length > 0 ? { bcc: [...fields.bcc, ...extraBcc] } : {}),
  };
}

/**
 * Whether closing Compose on phone should force-save a draft even when its
 * snapshot still matches `openedWith`. Only external hand-offs that opt in via
 * `persistOnClose` (e.g. `mailto:` on phone) force-save before extra edits;
 * desktop closes, untouched in-app prefilled drafts (such as Contacts "Email"),
 * and untouched replies close cleanly without creating junk drafts.
 */
export function shouldForceSaveDraftOnClose({
  isPhone,
  isReopenedDraft,
  isReplyOrForward,
  persistOnClose = false,
  fields,
  signature,
}: {
  isPhone: boolean;
  isReopenedDraft: boolean;
  isReplyOrForward: boolean;
  persistOnClose?: boolean;
  fields: ComposeFields;
  signature?: SignatureContent;
}): boolean {
  if (!isPhone || !persistOnClose || isReopenedDraft || isReplyOrForward) return false;
  return !isBlank(fields, signature);
}

/**
 * Whether closing Compose on phone should display the `"Draft saved"` toast
 * with an `Open` action button.
 */
export function shouldShowPhoneDraftSavedToast({
  isPhone,
  discarded,
  savedDraftID,
}: {
  isPhone: boolean;
  discarded: boolean;
  savedDraftID: string | null | undefined;
}): boolean {
  return isPhone && !discarded && Boolean(savedDraftID);
}

const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
const isoWallRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

function isValidDraftStart(value: string, allDay: boolean): boolean {
  return allDay ? isoDateRe.test(value) : isoWallRe.test(value);
}

function isValidDraftRecurrence(
  rec: NonNullable<MailDraftCalendarInvite['recurrence']>,
  start: string,
): boolean {
  if (rec.frequency === 'none') return false;
  if (rec.interval !== undefined && (!Number.isInteger(rec.interval) || rec.interval < 1 || rec.interval > 999)) {
    return false;
  }
  if (rec.count !== undefined && (!Number.isInteger(rec.count) || rec.count < 1 || rec.count > 10000)) {
    return false;
  }
  if (rec.until) {
    if (!isoDateRe.test(rec.until)) return false;
    if (start.length >= 10 && rec.until < start.slice(0, 10)) return false;
  }
  return true;
}

/**
 * Sanitizes a draft's calendar invite for persistence. Unfinished or invalid
 * sub-fields (e.g. a half-typed video URL or end <= start while editing) are
 * omitted on draft save so autosave never fails and blocks saving the email's
 * subject, recipients, or body. Send validation still checks the raw invite.
 */
export function cleanDraftCalendarInvite(invite: MailDraftCalendarInvite): MailDraftCalendarInvite {
  const allDay = Boolean(invite.all_day);
  const calendarID = invite.calendar_id?.trim() ?? '';
  const rawStart = invite.start?.trim() ?? '';
  const rawEnd = invite.end?.trim() ?? '';
  const start = rawStart && isValidDraftStart(rawStart, allDay) ? rawStart : '';
  const end =
    rawEnd && isValidDraftStart(rawEnd, allDay) && (!start || validEventDuration(start, rawEnd, allDay) !== undefined)
      ? rawEnd
      : '';
  const timezone = allDay ? '' : (invite.timezone?.trim() ?? '');
  const location = invite.location?.trim() ?? '';
  const rawURL = invite.conference_url?.trim() ?? '';
  const conferenceURL = rawURL && rawURL.length <= 2048 ? (safeHttpURL(rawURL) ?? '') : '';
  const recurrence =
    invite.recurrence && isValidDraftRecurrence(invite.recurrence, start)
      ? invite.recurrence
      : undefined;
  return {
    ...(calendarID ? { calendar_id: calendarID } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    all_day: allDay,
    ...(timezone ? { timezone } : {}),
    ...(location ? { location } : {}),
    ...(conferenceURL ? { conference_url: conferenceURL } : {}),
    ...(recurrence ? { recurrence } : {}),
  };
}

export function draftBody(fields: ComposeFields) {
  return {
    account_id: fields.accountID,
    identity_id: fields.identityID,
    to: fields.to.map(toAddress),
    cc: fields.cc.map(toAddress),
    bcc: fields.bcc.map(toAddress),
    subject: fields.subject,
    body_html: fields.bodyHTML,
    quote_html: fields.quoteHTML,
    body_text: fields.bodyText,
    // Left out until the User picks, so a new draft starts in the account's default.
    ...(fields.plainText === null ? {} : { plain_text: fields.plainText }),
    // A forward's original file is copied onto the draft by its part.
    attachments: fields.attachments.map((file) => (file.id ? { id: file.id } : { source_part_id: file.sourcePartID })),
    // Read when the draft is created, so the server can thread the reply.
    ...(fields.source ? { source_message_id: fields.source.messageID, source_kind: fields.source.kind } : {}),
    // Tri-state API contract: explicit null clears an existing invite on PUT;
    // sending the invite object creates/updates it.
    calendar_invite: fields.calendarInvite ? cleanDraftCalendarInvite(fields.calendarInvite) : null,
    // Tri-state API contract: explicit null clears an existing follow-up on PUT;
    // sending the spec object sets/updates it.
    follow_up: fields.followUp ? { ...fields.followUp } : null,
  };
}

// getReplySeed asks the server what a reply, reply all or forward starts
// with: the account that received the message, the recipients, the subject
// and the cleaned quote.
export async function getReplySeed(
  messageID: string,
  kind: 'reply' | 'reply_all' | 'forward',
  timezone?: string,
): Promise<MailReplySeed> {
  const resolvedTimezone = timezone ?? resolveDateTimePrefs().timezone;
  return requireData(await apiClient.GET('/api/v1/mail/messages/{id}/reply-seed', {
    params: {
      path: { id: messageID },
      query: { kind, ...(resolvedTimezone ? { timezone: resolvedTimezone } : {}) },
    },
  }));
}

export async function getDraft(id: string): Promise<MailDraft> {
  return requireData(await apiClient.GET('/api/v1/mail/drafts/{id}', { params: { path: { id } } }));
}

// saveDraft creates the draft on its first save and overwrites it after that.
// The overwrite carries the version it last saw, so a stale window never
// replaces a newer save.
export async function saveDraft(ref: DraftRef | null, fields: ComposeFields): Promise<MailDraft> {
  if (!ref) {
    return requireData(await apiClient.POST('/api/v1/mail/drafts', { body: draftBody(fields) }));
  }
  return requireData(await apiClient.PUT('/api/v1/mail/drafts/{id}', {
    params: { path: { id: ref.id }, header: { 'If-Match': ref.etag } },
    body: draftBody(fields),
  }));
}

// deleteDraft carries the version it last saw, so discarding a stale copy
// never deletes a newer save from another window.
export async function deleteDraft(ref: DraftRef): Promise<void> {
  const result = await apiClient.DELETE('/api/v1/mail/drafts/{id}', {
    params: { path: { id: ref.id }, header: { 'If-Match': ref.etag } },
  });
  if (result.response.status === 404) return;
  checkResponse(result);
}

// Best-effort delete during pop-out window teardown (pagehide), where a normal
// fetch would be cancelled before reaching the server. Still carries If-Match
// so a newer edit from another device is never deleted.
export function deleteDraftKeepalive(ref: DraftRef): void {
  void fetch(`/api/v1/mail/drafts/${encodeURIComponent(ref.id)}`, {
    method: 'DELETE',
    headers: { 'If-Match': ref.etag },
    credentials: 'same-origin',
    keepalive: true,
  }).catch(() => undefined);
}

// sendDraft hands the saved draft to the Outbox. Pass deliverAt to schedule it
// for a future time instead of the Undo Send delay. The same key on a retried
// request returns the same Outbox entry, so a flaky network never sends twice.
export async function sendDraft(ref: DraftRef, idempotencyKey: string, deliverAt?: Date): Promise<MailOutboxEntry> {
  return requireData(await apiClient.POST('/api/v1/mail/drafts/{id}/send', {
    params: { path: { id: ref.id }, header: { 'If-Match': ref.etag, 'Idempotency-Key': idempotencyKey } },
    ...(deliverAt ? { body: { deliver_at: deliverAt.toISOString() } } : {}),
  }));
}

export async function getOutboxEntry(id: string): Promise<MailOutboxEntry> {
  return requireData(await apiClient.GET('/api/v1/mail/outbox/{id}', { params: { path: { id } } }));
}

export type UploadOutcome =
  | { kind: 'stored'; attachment: MailDraftAttachment }
  | { kind: 'error'; detail: string };

export type DriveAttachOutcome =
  | { kind: 'attached'; attachment: MailDraftAttachment }
  | { kind: 'too_large'; detail: string; shareLinkAvailable: boolean };

// attachFromDrive copies a visible Drive file into the draft on the server.
// An oversized file returns too_large so the composer can offer a Share Link.
export async function attachFromDrive(draftID: string, itemID: string): Promise<DriveAttachOutcome> {
  const result = await apiClient.POST('/api/v1/mail/drafts/{id}/attachments/from-drive', {
    params: { path: { id: draftID } },
    body: { item_id: itemID },
  });
  if (result.response.ok && result.data) {
    return { kind: 'attached', attachment: result.data };
  }
  const problem = result.error as (Problem & { share_link_available?: boolean }) | undefined;
  if (problem?.code === 'payload_too_large' || problem?.code === 'message_too_large') {
    return {
      kind: 'too_large',
      detail: problem.detail ?? 'This file is too large to attach.',
      shareLinkAvailable: problem.share_link_available ?? false,
    };
  }
  return { kind: 'attached', attachment: requireData(result) };
}

// uploadAttachment stores one file on a draft, reporting how much has gone.
// It returns a function that cancels the upload.
export function uploadAttachment(
  draftID: string, file: File, inline: boolean,
  onProgress: (loaded: number) => void, onOutcome: (outcome: UploadOutcome) => void,
): () => void {
  const params = new URLSearchParams({ name: file.name });
  if (inline) params.set('inline', 'true');
  const request = new XMLHttpRequest();
  request.upload.onprogress = (event) => onProgress(event.loaded);
  request.onload = () => {
    const response = request.response as (MailDraftAttachment & Problem) | null;
    if (request.status === 201 && response?.id) {
      onOutcome({ kind: 'stored', attachment: response });
    } else {
      onOutcome({ kind: 'error', detail: response?.detail ?? 'The file could not be attached. Try again.' });
    }
  };
  request.onerror = () => onOutcome({ kind: 'error', detail: 'Connection lost while attaching. Try again.' });
  request.open('POST', `/api/v1/mail/drafts/${encodeURIComponent(draftID)}/attachments?${params.toString()}`);
  request.responseType = 'json';
  request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
  request.send(file);
  return () => {
    request.onload = null;
    request.onerror = null;
    request.upload.onprogress = null;
    request.abort();
  };
}
