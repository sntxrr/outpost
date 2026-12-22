import {
  requireData,
  type OutpostApiClient,
  type components,
} from '@outpost/api-client';

import type { AsyncImportJobSnapshot } from '../surfaces/AsyncImportSheet';

export type CalendarImportFile = components['schemas']['CalendarImportFile'];
export type CalendarImportPreview = components['schemas']['CalendarImportPreview'];
export type CalendarImportRequest = components['schemas']['CalendarImportRequest'];
export type CalendarImportAcceptedBody = components['schemas']['CalendarImportAcceptedBody'];
export type ContactImportSource = components['schemas']['ContactImportSource'];
export type ContactImportPreview = components['schemas']['ContactImportPreview'];
export type StartContactImportInputBody = components['schemas']['StartContactImportInputBody'];
export type ContactImportAcceptedBody = components['schemas']['ContactImportAcceptedBody'];
export type FeedTestOutputBody = components['schemas']['FeedTestOutputBody'];
export type CreateCalendarSubscriptionRequest =
  components['schemas']['CreateCalendarSubscriptionRequest'];
export type SyncJobOutputBody = components['schemas']['SyncJobOutputBody'];
export type JobResponseBody = components['schemas']['JobResponseBody'];

export type ImportDuplicatePolicy = 'skip' | 'update' | 'duplicate';
export type ImportFileKind = 'ics' | 'vcf';

export const MAX_ICS_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_VCF_IMPORT_BYTES = 25 * 1024 * 1024;

export function isWebcalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().toLowerCase();
  return trimmed.startsWith('webcal://') || trimmed.startsWith('webcals://');
}

export function isImportFileUri(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().toLowerCase();
  if (trimmed.startsWith('content://') || trimmed.startsWith('outpost-intake://')) {
    return true;
  }
  if (!trimmed.startsWith('file://')) {
    return false;
  }
  const withoutQuery = trimmed.split('?', 1)[0]?.split('#', 1)[0] ?? '';
  return (
    withoutQuery.endsWith('.ics') ||
    withoutQuery.endsWith('.ical') ||
    withoutQuery.endsWith('.ifb') ||
    withoutQuery.endsWith('.icalendar') ||
    withoutQuery.endsWith('.vcf') ||
    withoutQuery.endsWith('.vcard') ||
    withoutQuery.includes('/inbox/')
  );
}

export function classifyImportFilename(filename?: string | null): ImportFileKind | null {
  if (!filename) {
    return null;
  }
  const clean = filename.split('?', 1)[0]?.split('#', 1)[0]?.trim().toLowerCase() ?? '';
  if (
    clean.endsWith('.ics') ||
    clean.endsWith('.ical') ||
    clean.endsWith('.ifb') ||
    clean.endsWith('.icalendar')
  ) {
    return 'ics';
  }
  if (clean.endsWith('.vcf') || clean.endsWith('.vcard')) {
    return 'vcf';
  }
  return null;
}

export function classifyImportContent(content: string): ImportFileKind | null {
  const sample = content.replace(/^\uFEFF/, '').slice(0, 4096).toUpperCase();
  if (sample.includes('BEGIN:VCALENDAR')) {
    return 'ics';
  }
  if (sample.includes('BEGIN:VCARD')) {
    return 'vcf';
  }
  return null;
}

export function deriveCalendarFeedDefaultName(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const normalized = trimmed.replace(/^webcals?:\/\//i, 'https://');
    const parsed = new URL(normalized);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) {
      const decoded = decodeURIComponent(last).replace(/\.(ics|ical|icalendar)$/i, '');
      const prettified = decoded.replace(/[-_]+/g, ' ').trim();
      if (prettified && prettified.toLowerCase() !== 'calendar' && prettified.toLowerCase() !== 'feed') {
        return prettified.slice(0, 128);
      }
    }
    if (parsed.hostname) {
      return parsed.hostname.slice(0, 128);
    }
  } catch {
    // Fall through to generic default.
  }
  return 'Subscribed Calendar';
}

export async function previewCalendarIcsImport(
  apiClient: OutpostApiClient,
  body: CalendarImportFile,
  signal?: AbortSignal,
): Promise<CalendarImportPreview> {
  return requireData(
    await apiClient.POST('/api/v1/calendar/imports/preview', {
      body,
      ...(signal ? { signal } : {}),
    }),
  );
}

export async function commitCalendarIcsImport(
  apiClient: OutpostApiClient,
  body: CalendarImportRequest,
  idempotencyKey: string,
): Promise<CalendarImportAcceptedBody> {
  return requireData(
    await apiClient.POST('/api/v1/calendar/imports', {
      body,
      params: { header: { 'Idempotency-Key': idempotencyKey } },
    }),
  );
}

export async function previewContactsVcfImport(
  apiClient: OutpostApiClient,
  body: ContactImportSource,
  signal?: AbortSignal,
): Promise<ContactImportPreview> {
  return requireData(
    await apiClient.POST('/api/v1/contacts/import/preview', {
      body,
      ...(signal ? { signal } : {}),
    }),
  );
}

export async function commitContactsVcfImport(
  apiClient: OutpostApiClient,
  body: StartContactImportInputBody,
  idempotencyKey: string,
): Promise<ContactImportAcceptedBody> {
  return requireData(
    await apiClient.POST('/api/v1/contacts/import', {
      body,
      params: { header: { 'Idempotency-Key': idempotencyKey } },
    }),
  );
}

export async function testCalendarFeedUrl(
  apiClient: OutpostApiClient,
  url: string,
  signal?: AbortSignal,
): Promise<FeedTestOutputBody> {
  return requireData(
    await apiClient.POST('/api/v1/sync/connections/calendar-feed/test', {
      body: { url },
      ...(signal ? { signal } : {}),
    }),
  );
}

export async function subscribeCalendarFeed(
  apiClient: OutpostApiClient,
  body: CreateCalendarSubscriptionRequest,
  idempotencyKey: string,
): Promise<SyncJobOutputBody> {
  return requireData(
    await apiClient.POST('/api/v1/sync/connections/calendar-feed', {
      body,
      params: { header: { 'Idempotency-Key': idempotencyKey } },
    }),
  );
}

export async function fetchAsyncImportJob(
  apiClient: OutpostApiClient,
  jobId: string,
  signal?: AbortSignal,
): Promise<AsyncImportJobSnapshot> {
  const job = requireData(
    await apiClient.GET('/api/v1/jobs/{id}', {
      params: { path: { id: jobId } },
      ...(signal ? { signal } : {}),
    }),
  );
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    last_error: job.last_error ?? null,
  };
}
