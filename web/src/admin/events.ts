import type { components } from '../api/schema';
import {
  createEventStreamConnector,
  startEventStream,
  type ConnectionStatus,
  type EventStreamConnect,
  type EventStreamListener,
} from '../realtime/events';

export type AdminLogEntry = components['schemas']['LogEntry'];

export interface AdminAIIndexSummary {
  id: number;
  model: string;
  dimensions: number;
  status: string;
  chunk_count: number;
  item_count: number;
  approx_vector_bytes: number;
}

export interface AdminAIBackfillStatus {
  job_id?: string;
  status: string;
  index_id?: number;
  current_kind?: string;
  completed_kinds?: string[] | null;
  processed: number;
  embedded: number;
  skipped: number;
  failed: number;
  total_eligible?: number;
}

export interface AdminAIDownloadStatus {
  job_id?: string;
  model_id: string;
  stage: string;
  bytes_downloaded: number;
  total_bytes: number;
  error?: string;
}

/**
 * Payload emitted on the `ai.status` Admin SSE event (`/api/v1/admin/events`).
 * Mirrors `internal/adminstream.AIStatusEvent` (documented on the stream
 * without expanding the v1.0.0 `AdminEventEnvelope` `oneOf`, matching `backup.updated`).
 */
export interface AdminAIStatusEvent {
  reason: string;
  mode?: string;
  state?: string;
  model?: string;
  error?: string;
  error_code?: string;
  active_index?: AdminAIIndexSummary;
  building_index?: AdminAIIndexSummary;
  backfill?: AdminAIBackfillStatus;
  download?: AdminAIDownloadStatus;
  updated_at: string;
}

export type AdminEventStreamListener = EventStreamListener;

export const ADMIN_AI_STATUS_EVENT = 'ai.status' as const;

export const connectAdminEvents: EventStreamConnect = createEventStreamConnector({
  url: '/api/v1/admin/events',
  unavailableMessage: 'Admin event stream unavailable',
  sendLastEventID: false,
});

/**
 * Opens the dedicated Admin-only SSE stream (/api/v1/admin/events) with
 * exponential backoff reconnection. Shared by System (readings, overview),
 * Logs, Backups, Jobs, and AI screens.
 *
 * A terminal auth response (401/403) or `auth.expired` closes only this Admin
 * stream without ending the Workspace session.
 */
export function startAdminEventStream(
  listener: AdminEventStreamListener,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  return startEventStream(connect, listener);
}

/** Parses one `ai.status` SSE data frame into a typed payload, or null if malformed. */
export function parseAdminAIStatusEvent(raw: string): AdminAIStatusEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.reason !== 'string' || typeof record.updated_at !== 'string') return null;
    return parsed as AdminAIStatusEvent;
  } catch {
    return null;
  }
}

export interface AdminAIStatusSubscription {
  onStatus: (payload: AdminAIStatusEvent) => void;
  onStreamStatus?: (status: ConnectionStatus) => void;
  onReconnected?: () => void;
  onEnded?: () => void;
}

/**
 * Subscribes to `ai.status` events on the dedicated Admin SSE stream
 * (`/api/v1/admin/events`), filtering out unrelated Admin events and parsing
 * each frame safely.
 */
export function subscribeAdminAIStatus(
  handlers: AdminAIStatusSubscription,
  connect: EventStreamConnect = connectAdminEvents,
): () => void {
  return startAdminEventStream({
    status(streamStatus) {
      handlers.onStreamStatus?.(streamStatus);
    },
    opened(reconnected) {
      if (reconnected) {
        handlers.onReconnected?.();
      }
    },
    event(ev) {
      if (ev.event !== ADMIN_AI_STATUS_EVENT) return;
      const payload = parseAdminAIStatusEvent(ev.data);
      if (payload) {
        handlers.onStatus(payload);
      }
    },
    ended() {
      handlers.onEnded?.();
    },
  }, connect);
}
