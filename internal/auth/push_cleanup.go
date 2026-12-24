package auth

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type deletedPushDevice struct {
	id          string
	workspaceID string
}

func appendPushDeviceDeleteChangesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	deleted []deletedPushDevice,
	out *[]wsync.Change,
) error {
	for _, row := range deleted {
		ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
			WorkspaceID:  row.workspaceID,
			Pillar:       wsync.PillarSettings,
			ResourceType: wsync.ResourcePushDevice,
			ResourceID:   row.id,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		if out != nil {
			*out = append(*out, ch)
		}
	}
	return nil
}

func deletePushSubscriptionsForSessionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, sessionID string,
	out *[]wsync.Change,
) error {
	if sessionID == "" {
		return nil
	}
	rows, err := q.DeletePushSubscriptionsBySession(ctx, sqlcgen.DeletePushSubscriptionsBySessionParams{
		UserID:    userID,
		SessionID: sessionID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteOtherPushSubscriptionsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, keepSessionID string,
	out *[]wsync.Change,
) error {
	if keepSessionID == "" {
		return nil
	}
	rows, err := q.DeleteOtherPushSubscriptionsForUser(ctx, sqlcgen.DeleteOtherPushSubscriptionsForUserParams{
		UserID:    userID,
		SessionID: keepSessionID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deletePushSubscriptionsForUserTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeletePushSubscriptionsForUser(ctx, userID)
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteMobilePushDevicesForOAuthFamilyTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	familyID string,
	out *[]wsync.Change,
) error {
	if familyID == "" {
		return nil
	}
	rows, err := q.DeleteMobilePushDevicesByOAuthFamily(ctx, familyID)
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteMobilePushDevicesForUserAPIOAuthFamilyTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, familyID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeleteMobilePushDevicesByUserAPIOAuthFamily(ctx, sqlcgen.DeleteMobilePushDevicesByUserAPIOAuthFamilyParams{
		ID:     familyID,
		UserID: userID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteMobilePushDevicesForUserMobileOAuthFamilyTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, familyID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeleteMobilePushDevicesByUserMobileOAuthFamily(ctx, sqlcgen.DeleteMobilePushDevicesByUserMobileOAuthFamilyParams{
		ID:     familyID,
		UserID: userID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteMobilePushDevicesForSessionOAuthFamiliesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, sessionID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeleteMobilePushDevicesBySessionOAuthFamilies(ctx, sqlcgen.DeleteMobilePushDevicesBySessionOAuthFamiliesParams{
		SessionID: nullStr(sessionID),
		UserID:    userID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteOtherMobilePushDevicesForUserTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, keepSessionID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeleteOtherMobilePushDevicesForUser(ctx, sqlcgen.DeleteOtherMobilePushDevicesForUserParams{
		UserID:    userID,
		SessionID: keepSessionID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteOtherMobilePushDevicesExceptFamilyTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID, keepFamilyID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeleteOtherMobilePushDevicesExceptFamily(ctx, sqlcgen.DeleteOtherMobilePushDevicesExceptFamilyParams{
		UserID:       userID,
		KeepFamilyID: keepFamilyID,
	})
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func deleteAllAPIMobilePushDevicesForUserTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	userID string,
	out *[]wsync.Change,
) error {
	rows, err := q.DeleteAllAPIMobilePushDevicesForUser(ctx, userID)
	if err != nil {
		return err
	}
	deleted := make([]deletedPushDevice, len(rows))
	for i, r := range rows {
		deleted[i] = deletedPushDevice{id: r.ID, workspaceID: r.WorkspaceID}
	}
	return appendPushDeviceDeleteChangesTx(ctx, q, clk, deleted, out)
}

func (s *Service) notifyWorkspaceChanges(changes []wsync.Change) {
	if s == nil || s.onWorkspaceChange == nil {
		return
	}
	for _, ch := range changes {
		s.onWorkspaceChange(ch)
	}
}
