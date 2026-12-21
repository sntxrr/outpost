package pushcoord

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const WebPushTransportName = "webpush"

type webPushTransport struct {
	svc *webpush.Service
}

// NewWebPushTransport wraps a *webpush.Service as a pluggable pushcoord.Transport.
func NewWebPushTransport(svc *webpush.Service) Transport {
	if svc == nil {
		return nil
	}
	return &webPushTransport{svc: svc}
}

func (w *webPushTransport) Name() string { return WebPushTransportName }

func (w *webPushTransport) Enabled() bool {
	return w.svc != nil && w.svc.Enabled() && w.svc.CanEnqueue()
}

func (w *webPushTransport) ListWorkspacesWithTargets(ctx context.Context) ([]string, error) {
	return w.svc.ListWorkspacesWithActiveSubscriptions(ctx)
}

func (w *webPushTransport) ListTargetsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]Target, error) {
	rows, err := w.svc.ListActiveSubscriptionsTx(ctx, q, workspaceID)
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

func (w *webPushTransport) FilterNewTargetsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets []Target, dedupeKey string) ([]Target, error) {
	if dedupeKey == "" || len(targets) == 0 {
		return targets, nil
	}
	ids := make([]string, len(targets))
	for i, tgt := range targets {
		ids[i] = tgt.ID
	}
	allowedIDs, err := w.svc.FilterNewSubscriptionIDsTx(ctx, q, workspaceID, ids, dedupeKey)
	if err != nil {
		return nil, err
	}
	if len(allowedIDs) == len(targets) {
		return targets, nil
	}
	allowed := make(map[string]struct{}, len(allowedIDs))
	for _, subID := range allowedIDs {
		allowed[subID] = struct{}{}
	}
	out := make([]Target, 0, len(allowedIDs))
	for _, tgt := range targets {
		if _, ok := allowed[tgt.ID]; ok {
			out = append(out, tgt)
		}
	}
	return out, nil
}

func (w *webPushTransport) EnqueueTx(ctx context.Context, q *sqlcgen.Queries, input EnqueueInput) (int, error) {
	return w.svc.EnqueuePayloadForSubscriptionIDsTx(ctx, q, input.WorkspaceID, input.TargetIDs, input.Ref.Payload(), input.DedupeKey)
}
