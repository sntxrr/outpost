import { apiClient } from '../../api/client';
import { APIError, checkResponse, requireData } from '../../api/result';
import type { components } from '../../api/schema';
import type { MailDraft } from '../compose/drafts';
import { reopenDraft, type ReplyOrigin } from '../compose/store';
import {
  isPendingApproval,
  outboxKey,
  useOutbox,
  type OutboxAttachment,
  type OutboxEntry,
} from './outbox-query';

export { isPendingApproval, outboxKey, useOutbox, type OutboxAttachment, type OutboxEntry };

type MailAddress = components['schemas']['MailAddress'];

// approveOutbox approves a pending_approval entry over its exact previewed
// version (etag), refreshing Date and queuing SMTP delivery with the User's
// normal Undo Send delay.
export async function approveOutbox(id: string, etag: string): Promise<OutboxEntry> {
  return requireData(
    await apiClient.POST('/api/v1/mail/outbox/{id}/approve', {
      params: { path: { id }, header: { 'If-Match': etag } },
      body: { etag },
    }),
  );
}

// undoSend takes a message back before the mail server has it and returns
// the draft it was sent from. A 409 means it is already on its way.
export async function undoSend(id: string): Promise<MailDraft> {
  return requireData(await apiClient.POST('/api/v1/mail/outbox/{id}/undo', { params: { path: { id } } }));
}

// sendNow skips the rest of the Undo delay or the wait before the next retry.
export async function sendNow(id: string): Promise<OutboxEntry> {
  return requireData(await apiClient.POST('/api/v1/mail/outbox/{id}/send-now', { params: { path: { id } } }));
}

// retrySend hands a failed message to the mail server again.
export const retrySend = sendNow;

// discardOutboxEntry drops a message the mail server does not have. One that
// is already gone counts as discarded.
export async function discardOutboxEntry(id: string): Promise<void> {
  const result = await apiClient.DELETE('/api/v1/mail/outbox/{id}', { params: { path: { id } } });
  if (result.response.status === 404) return;
  checkResponse(result);
}

// undoAndReopen pulls a message back out of the Outbox and opens it in the
// composer as the draft it was sent from, keeping a reply inline if its
// conversation is still open.
export async function undoAndReopen(id: string, origin?: ReplyOrigin) {
  const draft = await undoSend(id);
  await reopenDraft(draft, origin);
}

/** Always includes the raw email address so display names cannot spoof recipients or senders. */
export function formatOutboxAddress(addr?: MailAddress | null): string {
  if (!addr) return '';
  const address = addr.address?.trim() ?? '';
  const name = addr.name?.trim() ?? '';
  if (!address) return name;
  return name ? `${name} <${address}>` : address;
}

export function formatOutboxAddressList(addrs?: readonly MailAddress[] | null): string {
  if (!addrs || addrs.length === 0) return '';
  return addrs.map(formatOutboxAddress).filter(Boolean).join(', ');
}

export interface OutboxSourceAttribution {
  text: string;
  revoked: boolean;
}

export function formatOutboxSource(
  entry: Pick<OutboxEntry, 'mcp_source_label' | 'mcp_source_kind' | 'mcp_source_revoked'>,
): OutboxSourceAttribution | null {
  const label = entry.mcp_source_label?.trim()
    || (entry.mcp_source_kind === 'token'
      ? 'MCP Access Token'
      : entry.mcp_source_kind === 'connection'
        ? 'AI assistant'
        : '');
  if (!label) return null;
  return {
    text: `Queued by ${label}`,
    revoked: Boolean(entry.mcp_source_revoked),
  };
}

export interface FirstTimeRecipientSummary {
  hasWarning: boolean;
  addresses: string[];
}

export function getFirstTimeRecipients(
  entry: Pick<OutboxEntry, 'first_time_recipients' | 'has_first_time_recipients'>,
): FirstTimeRecipientSummary {
  const seen = new Set<string>();
  const addresses: string[] = [];
  for (const raw of entry.first_time_recipients ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    addresses.push(trimmed);
  }
  return {
    hasWarning: Boolean(entry.has_first_time_recipients) || addresses.length > 0,
    addresses,
  };
}

/**
 * Returns a safe plain-text body preview without executing or injecting HTML.
 * Never squashes HTML tags into `textContent` (which drops paragraph breaks and
 * link destinations); falls back to the server-generated snippet instead.
 */
export function formatOutboxBodyPreview(
  entry: Pick<OutboxEntry, 'body_text' | 'body_html' | 'snippet'>,
): { text: string; htmlOnlyFallback: boolean } {
  if (entry.body_text && entry.body_text.trim() !== '') {
    return { text: entry.body_text, htmlOnlyFallback: false };
  }
  if (entry.snippet && entry.snippet.trim() !== '') {
    return { text: entry.snippet, htmlOnlyFallback: Boolean(entry.body_html?.trim()) };
  }
  return { text: '', htmlOnlyFallback: Boolean(entry.body_html?.trim()) };
}

export function formatOutboxBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function describeOutboxError(error: unknown): { message: string; stale: boolean } {
  if (error instanceof APIError) {
    if (error.status === 412 || error.code === 'version_conflict') {
      return {
        message: 'This message changed before you approved it. The preview has been refreshed—review it and try again.',
        stale: true,
      };
    }
    if (error.status === 428 || error.code === 'if_match_required') {
      return {
        message: 'This message version could not be verified. The Outbox has been refreshed—try again.',
        stale: true,
      };
    }
    if (error.code === 'outbox_not_pending_approval') {
      return {
        message: 'This message is no longer waiting for approval. The Outbox has been refreshed.',
        stale: true,
      };
    }
    if (error.code === 'already_sent') {
      return { message: 'This message was already sent.', stale: true };
    }
    if (error.code === 'outbox_busy') {
      return { message: 'This message is already being sent.', stale: true };
    }
    if (error.status === 404 || error.code === 'not_found') {
      return {
        message: 'This Outbox entry no longer exists. The Outbox has been refreshed.',
        stale: true,
      };
    }
    return { message: error.message, stale: false };
  }
  if (error instanceof Error && error.message) {
    return { message: error.message, stale: false };
  }
  return { message: 'Something went wrong. Try again.', stale: false };
}
