package pushcoord

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
)

const MobilePushTransportName = "mobilepush"

type mobilePushTransport struct {
	svc *mobilepush.Service
}

// NewMobilePushTransport wraps a *mobilepush.Service as a pluggable
// pushcoord.Transport so Workspaces with active mobile devices receive mail,
// mail_followup, calendar_reminder, and task_reminder notifications even when
// browser Web Push is disabled.
func NewMobilePushTransport(svc *mobilepush.Service) Transport {
	if svc == nil {
		return nil
	}
	return &mobilePushTransport{svc: svc}
}

// NewMobilePushDismissalListener returns a pushcoord.DismissalListener that
// atomically enqueues Android NORMAL op="dismiss" (or coalesced op="sweep" for
// bursts >10) and rate-limited iOS ID-free op="sweep" jobs inside pushcoord's
// resolution WriteTx.
func NewMobilePushDismissalListener(svc *mobilepush.Service) DismissalListener {
	if svc == nil {
		return nil
	}
	return func(ctx context.Context, q *sqlcgen.Queries, ev DismissalEvent) error {
		_, err := svc.EnqueueDismissalsTx(ctx, q, ev.WorkspaceID, ev.CollapseIDs, ev.ResolvedAt)
		return err
	}
}

func (m *mobilePushTransport) Name() string { return MobilePushTransportName }

func (m *mobilePushTransport) Enabled() bool {
	return m.svc != nil && m.svc.CanDeliver()
}

func (m *mobilePushTransport) ListWorkspacesWithTargets(ctx context.Context) ([]string, error) {
	return m.svc.ListWorkspacesWithActiveDevices(ctx)
}

func (m *mobilePushTransport) ListTargetsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]Target, error) {
	rows, err := m.svc.ListActiveDevicesTx(ctx, q, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]Target, 0, len(rows))
	for _, row := range rows {
		out = append(out, Target{
			ID:        row.ID,
			UserID:    row.UserID,
			Timezone:  NormalizeTimezone(row.Timezone),
			CreatedAt: row.CreatedAt,
		})
	}
	return out, nil
}

func (m *mobilePushTransport) FilterNewTargetsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets []Target, dedupeKey string) ([]Target, error) {
	if dedupeKey == "" || len(targets) == 0 {
		return targets, nil
	}
	ids := make([]string, len(targets))
	for i, tgt := range targets {
		ids[i] = tgt.ID
	}
	allowedIDs, err := m.svc.FilterNewDeviceIDsTx(ctx, q, workspaceID, ids, dedupeKey)
	if err != nil {
		return nil, err
	}
	if len(allowedIDs) == len(targets) {
		return targets, nil
	}
	allowed := make(map[string]struct{}, len(allowedIDs))
	for _, devID := range allowedIDs {
		allowed[devID] = struct{}{}
	}
	out := make([]Target, 0, len(allowedIDs))
	for _, tgt := range targets {
		if _, ok := allowed[tgt.ID]; ok {
			out = append(out, tgt)
		}
	}
	return out, nil
}

func (m *mobilePushTransport) EnqueueTx(ctx context.Context, q *sqlcgen.Queries, input EnqueueInput) (int, error) {
	return m.svc.EnqueueNotificationForDeviceIDsTx(ctx, q, input.WorkspaceID, input.TargetIDs, input.Ref, input.DedupeKey)
}
