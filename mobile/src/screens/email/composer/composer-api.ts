import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from '../../../core/http';
import {
  enqueueOfflineDraftChain,
  type MailDraftBodyPayload,
  type PendingChangesEngine,
  type WaitingMailReminderController,
} from '../../../queue';
import type { DurableMailStagingStore } from '../../../storage/durable-staging';
import { MAIL_QUERY_KEYS } from '../mail-queries';
import { reverseMapBodyHtmlForSave } from './attachment-manager';
import { assembleDraftBodyHtml } from './signature-manager';
import type {
  ComposerAttachmentItem,
  ComposerDraftState,
  ComposerPreferencesSnapshot,
  MailAccountResource,
  MailAddress,
  MailDraftAttachment,
  MailDraftBody,
  MailDraftResource,
  MailFollowUpSpec,
  MailIdentityResource,
  MailOutboxResource,
  MailSignatureResource,
  RecipientSuggestion,
} from './types';

export interface ComposerBootstrapData {
  readonly accounts: readonly MailAccountResource[];
  readonly identities: readonly MailIdentityResource[];
  readonly signatures: readonly MailSignatureResource[];
  readonly preferences: ComposerPreferencesSnapshot;
}

export async function fetchComposerBootstrapData(
  apiClient: OutpostApiClient,
): Promise<ComposerBootstrapData> {
  const [accRes, idRes, sigRes, prefRes] = await Promise.all([
    apiClient.GET('/api/v1/mail/accounts'),
    apiClient.GET('/api/v1/mail/identities'),
    apiClient.GET('/api/v1/mail/signatures'),
    apiClient.GET('/api/v1/me/preferences'),
  ]);

  const accounts = accRes.data?.items ?? [];
  const identities = idRes.data?.items ?? [];
  const signatures = sigRes.data?.items ?? [];
  const prefRaw = prefRes.data;
  const preferences: ComposerPreferencesSnapshot = prefRaw
    ? {
        mail_startup_account_id: prefRaw.mail_startup_account_id,
        mail_inline_image_size: prefRaw.mail_inline_image_size,
        mail_send_checks_enabled: prefRaw.mail_send_checks_enabled,
        mail_suggest_follow_up: prefRaw.mail_suggest_follow_up,
        mail_undo_send_seconds: prefRaw.mail_undo_send_seconds,
        calendar_timezone: prefRaw.calendar_timezone,
        calendar_time_format: prefRaw.calendar_time_format,
        calendar_week_start: prefRaw.calendar_week_start,
        date_format: prefRaw.date_format,
        calendar_default_id: prefRaw.calendar_default_id,
        mail_invite_calendar_id: prefRaw.mail_invite_calendar_id,
        etag: prefRaw.etag,
      }
    : {};

  return { accounts, identities, signatures, preferences };
}

export async function fetchDraftById(
  apiClient: OutpostApiClient,
  draftId: string,
): Promise<MailDraftResource | null> {
  const res = await apiClient.GET('/api/v1/mail/drafts/{id}', {
    params: { path: { id: draftId } },
  });
  return res.data ?? null;
}

export async function promoteMessageToDraft(
  apiClient: OutpostApiClient,
  messageId: string,
): Promise<MailDraftResource | null> {
  const res = await apiClient.POST('/api/v1/mail/messages/{id}/draft', {
    params: { path: { id: messageId } },
  });
  return res.data ?? null;
}

export async function fetchReplySeed(
  apiClient: OutpostApiClient,
  messageId: string,
  kind: 'reply' | 'reply_all' | 'forward',
  timezone?: string,
) {
  const res = await apiClient.GET('/api/v1/mail/messages/{id}/reply-seed', {
    params: {
      path: { id: messageId },
      query: {
        kind,
        ...(timezone ? { timezone } : {}),
      },
    },
  });
  return res.data ?? null;
}

export async function fetchRecipientSuggestions(
  apiClient: OutpostApiClient,
  query: string,
  limit = 8,
): Promise<RecipientSuggestion[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const res = await apiClient.GET('/api/v1/mail/recipient-suggestions', {
    params: { query: { q: trimmed, limit } },
  });
  return res.data?.items ?? [];
}

function toApiAddresses(
  chips: readonly { readonly email: string; readonly name?: string }[],
): MailAddress[] {
  return chips.map((c) => ({
    address: c.email.trim(),
    ...(c.name?.trim() ? { name: c.name.trim() } : {}),
  }));
}

export function buildMailDraftBody(draft: ComposerDraftState): MailDraftBody {
  const fullHtml = assembleDraftBodyHtml(draft.bodyHtml, draft.signatureHtml);
  const { canonicalHtml } = reverseMapBodyHtmlForSave(fullHtml, draft.previewMap);
  const regularAttachments = draft.attachments
    .filter((att) => !att.inline && !att.uploading && !att.error && !att.localStagedId)
    .map((att) =>
      att.sourcePartId ? { source_part_id: att.sourcePartId } : { id: att.id },
    );

  return {
    account_id: draft.accountId,
    ...(draft.identityId ? { identity_id: draft.identityId } : {}),
    to: toApiAddresses(draft.to),
    cc: toApiAddresses(draft.cc),
    bcc: toApiAddresses(draft.bcc),
    subject: draft.subject,
    plain_text: draft.plainText,
    ...(draft.plainText
      ? { body_text: draft.bodyText }
      : { body_html: canonicalHtml }),
    quote_html: draft.quoteHtml,
    ...(draft.sourceMessageId && draft.sourceKind
      ? {
          source_message_id: draft.sourceMessageId,
          source_kind: draft.sourceKind,
        }
      : {}),
    attachments: regularAttachments,
    calendar_invite: draft.calendarInvite ?? null,
    follow_up: draft.followUp ?? null,
  };
}

export function buildPendingMailDraftBodyPayload(draft: ComposerDraftState): MailDraftBodyPayload {
  const body = buildMailDraftBody(draft);
  return {
    account_id: body.account_id,
    ...(body.identity_id ? { identity_id: body.identity_id } : {}),
    ...(body.to ? { to: body.to } : {}),
    ...(body.cc ? { cc: body.cc } : {}),
    ...(body.bcc ? { bcc: body.bcc } : {}),
    ...(body.subject !== undefined ? { subject: body.subject } : {}),
    ...(body.body_html !== undefined ? { body_html: body.body_html } : {}),
    ...(body.body_text !== undefined ? { body_text: body.body_text } : {}),
    ...(body.plain_text !== undefined ? { plain_text: body.plain_text } : {}),
    ...(body.quote_html !== undefined ? { quote_html: body.quote_html } : {}),
    ...(body.source_message_id ? { source_message_id: body.source_message_id } : {}),
    ...(body.source_kind ? { source_kind: body.source_kind } : {}),
    ...(body.attachments ? { attachments: body.attachments } : {}),
    calendar_invite: (body.calendar_invite as Record<string, unknown> | null) ?? null,
    follow_up: (body.follow_up as Record<string, unknown> | null) ?? null,
  };
}

export async function saveDraftOnline(input: {
  readonly apiClient: OutpostApiClient;
  readonly draft: ComposerDraftState;
  readonly idempotencyKey?: string;
  readonly queryClient?: QueryClient;
}): Promise<MailDraftResource> {
  const body = buildMailDraftBody(input.draft);
  if (input.draft.serverDraftId) {
    const res = await input.apiClient.PUT('/api/v1/mail/drafts/{id}', {
      params: {
        path: { id: input.draft.serverDraftId },
        ...(input.draft.etag ? { header: { 'If-Match': input.draft.etag } } : {}),
      },
      body,
    });
    if (!res.data) {
      throw new Error('Failed to save draft.');
    }
    void input.queryClient?.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.draftsView });
    return res.data;
  }

  const key = input.idempotencyKey ?? newIdempotencyKey();
  const res = await input.apiClient.POST('/api/v1/mail/drafts', {
    params: {
      header: { 'Idempotency-Key': key },
    },
    body,
  });
  if (!res.data) {
    throw new Error('Failed to create draft.');
  }
  void input.queryClient?.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.draftsView });
  return res.data;
}

export async function deleteDraftOnline(input: {
  readonly apiClient: OutpostApiClient;
  readonly draftId: string;
  readonly queryClient?: QueryClient;
}): Promise<void> {
  await input.apiClient.DELETE('/api/v1/mail/drafts/{id}', {
    params: { path: { id: input.draftId } },
  });
  void input.queryClient?.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.draftsView });
}

export async function uploadDraftAttachmentOnline(input: {
  readonly instanceUrl: string;
  readonly accessToken: string;
  readonly draftId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly inline: boolean;
  readonly fetchImpl?: typeof fetch;
}): Promise<MailDraftAttachment> {
  const origin = normalizeInstanceUrl(input.instanceUrl);
  const query = new URLSearchParams({
    name: input.filename,
    ...(input.inline ? { inline: 'true' } : {}),
  });
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const response = await fetchFn(
    `${origin}/api/v1/mail/drafts/${encodeURIComponent(input.draftId)}/attachments?${query.toString()}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Content-Type': input.contentType || 'application/octet-stream',
        [MOBILE_PROTOCOL_HEADER]: '1',
      },
      body: input.bytes as unknown as BodyInit,
    },
  );
  if (!response.ok) {
    throw new Error(`Attachment upload failed (${response.status})`);
  }
  return (await response.json()) as MailDraftAttachment;
}

export async function sendDraftOnline(input: {
  readonly apiClient: OutpostApiClient;
  readonly draftId: string;
  readonly etag?: string | null;
  readonly deliverAt?: string | null;
  readonly followUp?: MailFollowUpSpec | null;
  readonly idempotencyKey?: string;
  readonly queryClient?: QueryClient;
}): Promise<MailOutboxResource> {
  const body: { deliver_at?: string; follow_up?: MailFollowUpSpec | null } = {};
  if (input.deliverAt) {
    body.deliver_at = input.deliverAt;
  }
  if (input.followUp !== undefined) {
    body.follow_up = input.followUp;
  }

  const res = await input.apiClient.POST('/api/v1/mail/drafts/{id}/send', {
    params: {
      path: { id: input.draftId },
      header: {
        'Idempotency-Key': input.idempotencyKey ?? newIdempotencyKey(),
        ...(input.etag ? { 'If-Match': input.etag } : {}),
      },
    },
    body,
  });
  if (!res.data) {
    throw new Error('Failed to send message.');
  }
  void input.queryClient?.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
  return res.data;
}

export async function undoOutboxSendOnline(input: {
  readonly apiClient: OutpostApiClient;
  readonly outboxId: string;
  readonly queryClient?: QueryClient;
}): Promise<MailDraftResource> {
  const res = await input.apiClient.POST('/api/v1/mail/outbox/{id}/undo', {
    params: { path: { id: input.outboxId } },
  });
  if (!res.data) {
    throw new Error('Message can no longer be undone.');
  }
  void input.queryClient?.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
  return res.data;
}

export async function queueOfflineDraftOrSend(input: {
  readonly engine: PendingChangesEngine;
  readonly stagingStore: DurableMailStagingStore;
  readonly waitingMailReminder?: WaitingMailReminderController | null;
  readonly draft: ComposerDraftState;
  readonly send: boolean;
  readonly deliverAt?: string | null;
}): Promise<{
  readonly localDraftId: string;
  readonly sendRecordId: string | null;
  readonly hasCalendarInvite: boolean;
}> {
  const payload = buildPendingMailDraftBodyPayload(input.draft);
  const result = await enqueueOfflineDraftChain(input.engine, input.stagingStore, {
    localDraftId: input.draft.localDraftId,
    draft: payload,
    send: input.send,
    deliverAt: input.deliverAt ?? null,
    followUp: (input.draft.followUp as Record<string, unknown> | null) ?? null,
    followUpSet: input.draft.followUp !== null,
  });

  if (input.send && result.sendRecord && input.waitingMailReminder) {
    void input.waitingMailReminder.scheduleForQueuedEmail({
      pendingChangeId: result.sendRecord.id,
      localDraftId: result.localDraftId,
      itemKey: result.itemKey,
      isOffline: true,
    });
  }

  return {
    localDraftId: result.localDraftId,
    sendRecordId: result.sendRecord?.id ?? null,
    hasCalendarInvite: Boolean(input.draft.calendarInvite),
  };
}

export {
  attachDriveFileToDraft as attachDriveFileToDraftOnline,
  type DriveAttachOutcome,
} from '../mail-drive-api';

export function attachmentFromApi(att: MailDraftAttachment): ComposerAttachmentItem {
  return {
    id: att.id,
    filename: att.filename,
    contentType: att.content_type,
    sizeBytes: att.size_bytes,
    inline: att.inline,
    contentUrl: att.content_url,
    sourcePartId: att.source_part_id,
    width: att.width ?? null,
    height: att.height ?? null,
    animated: att.animated,
  };
}
