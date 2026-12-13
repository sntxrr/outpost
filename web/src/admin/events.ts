import type { components } from '../api/schema';
import {
  createEventStreamConnector,
  startEventStream,
  type ConnectionStatus,
  type EventStreamConnect,
  type EventStreamListener,
} from '../realtime/events';

export type AdminLogEntry = components['schemas']['LogEntry'];
export type AdminAIStatusEvent = components['schemas']['AdminAIStatusEvent'];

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
