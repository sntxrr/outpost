import { newIdempotencyKey, type OutpostApiClient, type components } from '@outpost/api-client';

type Problem = components['schemas']['Problem'];
type SaveToDriveResult = components['schemas']['SaveToDriveResult'];
type MailDraftAttachment = components['schemas']['MailDraftAttachment'];

export function extractMailDriveProblemDetail(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const record = error as Partial<Problem> & { message?: unknown };
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.title === 'string' && record.title.trim()) {
      return record.title.trim();
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim();
    }
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

export async function saveMailPartToDrive(input: {
  readonly apiClient: OutpostApiClient;
  readonly messageId: string;
  readonly partId: string;
  readonly folderId?: string | null;
  readonly idempotencyKey?: string;
}): Promise<SaveToDriveResult> {
  const res = await input.apiClient.POST(
    '/api/v1/mail/messages/{id}/parts/{part_id}/save-to-drive',
    {
      params: {
        path: { id: input.messageId, part_id: input.partId },
        header: { 'Idempotency-Key': input.idempotencyKey ?? newIdempotencyKey() },
      },
      body: input.folderId ? { folder_id: input.folderId } : {},
    },
  );
  if (!res.response.ok || !res.data) {
    throw new Error(
      extractMailDriveProblemDetail(res.error, 'Could not save attachment to Drive.'),
    );
  }
  return res.data;
}

export async function saveAllMailAttachmentsToDrive(input: {
  readonly apiClient: OutpostApiClient;
  readonly messageId: string;
  readonly folderId?: string | null;
  readonly idempotencyKey?: string;
}): Promise<SaveToDriveResult> {
  const res = await input.apiClient.POST(
    '/api/v1/mail/messages/{id}/attachments/save-to-drive',
    {
      params: {
        path: { id: input.messageId },
        header: { 'Idempotency-Key': input.idempotencyKey ?? newIdempotencyKey() },
      },
      body: input.folderId ? { folder_id: input.folderId } : {},
    },
  );
  if (!res.response.ok || !res.data) {
    throw new Error(
      extractMailDriveProblemDetail(res.error, 'Could not save attachments to Drive.'),
    );
  }
  return res.data;
}

export type DriveAttachOutcome =
  | { readonly kind: 'attached'; readonly attachment: MailDraftAttachment }
  | {
      readonly kind: 'too_large';
      readonly detail: string;
      readonly shareLinkAvailable: boolean;
    };

export async function attachDriveFileToDraft(input: {
  readonly apiClient: OutpostApiClient;
  readonly draftId: string;
  readonly itemId: string;
}): Promise<DriveAttachOutcome> {
  const res = await input.apiClient.POST('/api/v1/mail/drafts/{id}/attachments/from-drive', {
    params: {
      path: { id: input.draftId },
    },
    body: {
      item_id: input.itemId,
    },
  });
  if (res.response.ok && res.data) {
    return { kind: 'attached', attachment: res.data };
  }
  const problem = res.error as (Problem & { share_link_available?: boolean }) | undefined;
  if (
    problem?.code === 'payload_too_large' ||
    problem?.code === 'message_too_large' ||
    res.response.status === 413
  ) {
    return {
      kind: 'too_large',
      detail: extractMailDriveProblemDetail(res.error, 'This file is too large to attach.'),
      shareLinkAvailable: Boolean(problem?.share_link_available),
    };
  }
  throw new Error(
    extractMailDriveProblemDetail(res.error, 'Could not attach file from Drive.'),
  );
}
