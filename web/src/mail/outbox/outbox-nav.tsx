import { Send } from 'lucide-react';
import { useOutbox, type OutboxEntry } from './outbox-query';
import './outbox-nav.css';

export interface OutboxBadgeSummary {
  visible: boolean;
  failed: number;
  pendingApproval: number;
  count: number;
  ariaLabel: string;
}

export function summarizeOutboxBadge(entries: readonly Pick<OutboxEntry, 'status'>[]): OutboxBadgeSummary {
  if (entries.length === 0) {
    return { visible: false, failed: 0, pendingApproval: 0, count: 0, ariaLabel: '' };
  }
  const failed = entries.filter((entry) => entry.status === 'failed').length;
  const pendingApproval = entries.filter((entry) => entry.status === 'pending_approval').length;
  if (failed > 0) {
    return {
      visible: true,
      failed,
      pendingApproval,
      count: failed,
      ariaLabel: pendingApproval > 0
        ? `${failed} failed, ${pendingApproval} waiting for approval`
        : `${failed} failed`,
    };
  }
  if (pendingApproval > 0) {
    return {
      visible: true,
      failed: 0,
      pendingApproval,
      count: pendingApproval,
      ariaLabel: `${pendingApproval} waiting for approval`,
    };
  }
  return {
    visible: true,
    failed: 0,
    pendingApproval: 0,
    count: entries.length,
    ariaLabel: `${entries.length} waiting`,
  };
}

// The Outbox entry in the Mail sidebar. It shows only while a message is
// waiting to leave, highlights pending approvals in amber, and turns red
// when one of them failed.
export function OutboxNavItem({ userID, active, onSelect }: { userID: string; active: boolean; onSelect: () => void }) {
  const entries = useOutbox(userID).data ?? [];
  const summary = summarizeOutboxBadge(entries);
  if (!summary.visible) return null;
  return (
    <nav className="mail-nav-section outbox-nav-section" aria-label="Outbox">
      <ul className="mail-nav-list">
        <li>
          <button
            type="button"
            className="mail-nav-item outbox-nav-item"
            data-testid="mail-outbox-nav"
            data-failed={summary.failed > 0 ? '' : undefined}
            data-pending-approval={summary.pendingApproval > 0 ? '' : undefined}
            aria-current={active ? 'page' : undefined}
            onClick={onSelect}
          >
            <Send size={16} strokeWidth={1.5} aria-hidden="true" />
            <span className="mail-nav-label">Outbox</span>
            <span className="mail-nav-count" data-testid="mail-outbox-nav-count" aria-label={summary.ariaLabel}>
              {summary.count}
            </span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
