package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// POP3 local Trash + Spam storage warning cap defaults. Outpost never
// auto-deletes POP3 mail and never blocks moving messages to Trash or Spam.
const (
	// DefaultPOP3TrashCapBytes is the default combined local Trash + Spam
	// storage warning threshold per POP3 Mail Account (500 MiB).
	DefaultPOP3TrashCapBytes int64 = 500 << 20

	// POP3TrashWarningPercent is the usage percentage at which clients show a
	// warning banner (75% = 375 MiB at the default 500 MiB cap).
	POP3TrashWarningPercent = 75

	POP3TrashUsageLevelNormal   = "normal"
	POP3TrashUsageLevelWarning  = "warning"
	POP3TrashUsageLevelExceeded = "exceeded"
)

// MailPOP3TrashUsage reports combined local Trash + Spam storage
// (SUM(size_bytes) across RoleTrash and RoleSpam) for a POP3 Mail Account
// against its 500 MiB warning threshold.
type MailPOP3TrashUsage struct {
	UsedBytes  int64  `json:"used_bytes" minimum:"0" doc:"Combined size in bytes of messages currently in local Trash and Spam folders for this POP3 Mail Account."`
	TrashBytes int64  `json:"trash_bytes" minimum:"0" doc:"Size in bytes of messages currently in the local Trash folder."`
	SpamBytes  int64  `json:"spam_bytes" minimum:"0" doc:"Size in bytes of messages currently in the local Spam folder."`
	CapBytes   int64  `json:"cap_bytes" minimum:"1" doc:"Combined Trash and Spam warning threshold in bytes (500 MiB default). Reaching or exceeding this cap never auto-deletes mail or blocks moves."`
	Level      string `json:"level" enum:"normal,warning,exceeded" doc:"normal below 75% of cap_bytes, warning from 75% to under 100% (375 MiB+), exceeded at 100% or above (500 MiB+)."`
}

// MailAccountPOP3 is a POP3 account's server retention: when Outpost deletes
// mail from the POP3 server once it has its own copy.
type MailAccountPOP3 struct {
	Retention          string              `json:"retention" enum:"keep,days,immediate" doc:"keep leaves mail on the server (the default); days deletes it retention_days after Outpost downloads it; immediate deletes it once it is saved in Outpost."`
	RetentionDays      int64               `json:"retention_days" minimum:"1" maximum:"3650" doc:"Days mail stays on the server when retention is days."`
	DeleteOnEmptyTrash bool                `json:"delete_on_empty_trash" doc:"True when deleting a message for good in Outpost (emptying Trash or Spam) also deletes it from the server. Off by default."`
	TrashUsage         *MailPOP3TrashUsage `json:"trash_usage,omitempty" readOnly:"true" doc:"Read-only combined local Trash and Spam storage usage against the 500 MiB warning cap."`
}

func pop3FromRow(r sqlcgen.MailAccount) *MailAccountPOP3 {
	if r.Protocol != protocolPOP3 {
		return nil
	}
	return &MailAccountPOP3{
		Retention:          r.Pop3Retention,
		RetentionDays:      r.Pop3RetentionDays,
		DeleteOnEmptyTrash: r.Pop3DeleteOnEmptyTrash,
	}
}

func pop3TrashUsageLevel(usedBytes, capBytes int64) string {
	if capBytes <= 0 {
		capBytes = DefaultPOP3TrashCapBytes
	}
	if usedBytes < 0 {
		usedBytes = 0
	}
	if usedBytes >= capBytes {
		return POP3TrashUsageLevelExceeded
	}
	warnBytes := (capBytes*POP3TrashWarningPercent + 99) / 100
	if usedBytes >= warnBytes {
		return POP3TrashUsageLevelWarning
	}
	return POP3TrashUsageLevelNormal
}

func newPOP3TrashUsage(trashBytes, spamBytes, usedBytes int64) *MailPOP3TrashUsage {
	if trashBytes < 0 {
		trashBytes = 0
	}
	if spamBytes < 0 {
		spamBytes = 0
	}
	if usedBytes < 0 {
		usedBytes = 0
	}
	return &MailPOP3TrashUsage{
		UsedBytes:  usedBytes,
		TrashBytes: trashBytes,
		SpamBytes:  spamBytes,
		CapBytes:   DefaultPOP3TrashCapBytes,
		Level:      pop3TrashUsageLevel(usedBytes, DefaultPOP3TrashCapBytes),
	}
}

func pop3TrashUsageByAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (map[string]*MailPOP3TrashUsage, error) {
	rows, err := q.ListPOP3TrashSpamUsageForWorkspace(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]*MailPOP3TrashUsage, len(rows))
	for _, r := range rows {
		out[r.MailAccountID] = newPOP3TrashUsage(r.TrashBytes, r.SpamBytes, r.UsedBytes)
	}
	return out, nil
}

func pop3TrashUsageForAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (*MailPOP3TrashUsage, error) {
	row, err := q.GetPOP3TrashSpamUsageForAccount(ctx, sqlcgen.GetPOP3TrashSpamUsageForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return newPOP3TrashUsage(row.TrashBytes, row.SpamBytes, row.UsedBytes), nil
}

func attachPOP3TrashUsageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, res *MailAccountResource) error {
	if res == nil || res.POP3 == nil {
		return nil
	}
	usage, err := pop3TrashUsageForAccountTx(ctx, q, workspaceID, res.ID)
	if err != nil {
		return err
	}
	if usage == nil {
		usage = newPOP3TrashUsage(0, 0, 0)
	}
	res.POP3.TrashUsage = usage
	return nil
}

func applyPOP3TrashUsage(res *MailAccountResource, byAcct map[string]*MailPOP3TrashUsage) {
	if res == nil || res.POP3 == nil {
		return
	}
	if usage, ok := byAcct[res.ID]; ok && usage != nil {
		copyUsage := *usage
		res.POP3.TrashUsage = &copyUsage
		return
	}
	res.POP3.TrashUsage = newPOP3TrashUsage(0, 0, 0)
}

// UpdatePOP3RetentionParams is the body of PATCH .../accounts/{id}/pop3.
type UpdatePOP3RetentionParams struct {
	Retention          string
	RetentionDays      int64
	DeleteOnEmptyTrash bool
	IfMatch            string
}

// UpdatePOP3Retention saves a POP3 account's server retention.
func (s *Service) UpdatePOP3Retention(ctx context.Context, workspaceID, userID, accountID string, in UpdatePOP3RetentionParams) (MailAccountResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	switch in.Retention {
	case "keep", "days", "immediate":
	default:
		return MailAccountResource{}, fmt.Errorf("%w: retention must be keep, days or immediate", ErrInvalidAccount)
	}
	if in.RetentionDays < 1 || in.RetentionDays > 3650 {
		return MailAccountResource{}, fmt.Errorf("%w: retention_days must be 1 to 3650", ErrInvalidAccount)
	}
	var (
		resource MailAccountResource
		change   wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		if existing.Protocol != protocolPOP3 {
			return fmt.Errorf("%w: server retention applies only to POP3 accounts", ErrInvalidAccount)
		}
		currentETag := mailAccountETag(existing.ID, existing.Version)
		if in.IfMatch != "" && !etagMatches(in.IfMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}
		updated, err := q.UpdateMailAccountPOP3Retention(ctx, sqlcgen.UpdateMailAccountPOP3RetentionParams{
			Pop3Retention:          in.Retention,
			Pop3RetentionDays:      in.RetentionDays,
			Pop3DeleteOnEmptyTrash: in.DeleteOnEmptyTrash,
			UpdatedAt:              db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:            workspaceID,
			ID:                     accountID,
		})
		if err != nil {
			return err
		}
		resource = accountFromRow(updated)
		if err := attachPOP3TrashUsageTx(ctx, q, workspaceID, &resource); err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   updated.ID,
			Op:           wsync.OpUpsert,
			ETag:         resource.ETag,
		})
		return err
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	return resource, nil
}
