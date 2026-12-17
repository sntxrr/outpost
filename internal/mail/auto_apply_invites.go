package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

const (
	// KindAutoApplyCalendarInvite inspects a newly arrived, sender-verified
	// email that may carry an iMIP update, cancellation, or reply and applies
	// it to an already-saved local Calendar event when enabled.
	KindAutoApplyCalendarInvite = "mail.auto_apply_calendar_invite"

	autoApplyInviteMaxAttempts = 5
)

// CalendarInvitationAutoApplier applies a verified email invitation update,
// cancellation, or reply to an already-saved local Calendar event. Wired by
// internal/app onto calendar.Service so Mail and Calendar keep clean boundaries.
type CalendarInvitationAutoApplier interface {
	AutoApplyEmailInvitation(ctx context.Context, workspaceID string, msg calendar.EmailInvitationMessage, inv calendar.Invitation) (bool, error)
}

type autoApplyCalendarInvitePayload struct {
	MessageID string `json:"message_id"`
}

type autoApplyCalendarPrefs struct {
	CalendarAutoApplyTrustedMailUpdates bool `json:"calendar_auto_apply_trusted_mail_updates"`
}

func isAutoApplyEligibleFolderRole(role string) bool {
	switch role {
	case RoleSpam, RoleTrash, RoleDrafts, RoleSent:
		return false
	default:
		return true
	}
}

func (s *Service) calendarAutoApplyEnabledTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (bool, error) {
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var prefs autoApplyCalendarPrefs
	if err := json.Unmarshal([]byte(row.Document), &prefs); err != nil {
		s.logger.WarnContext(ctx, "mail: malformed preferences document while checking calendar auto-apply", "workspace_id", workspaceID, "error", err)
		return false, nil
	}
	return prefs.CalendarAutoApplyTrustedMailUpdates, nil
}

func (s *Service) registerAutoApplyInviteJobs(mgr *jobs.Manager) error {
	return mgr.Register(KindAutoApplyCalendarInvite, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runAutoApplyCalendarInviteJob))
}

func (s *Service) enqueueAutoApplyCalendarInviteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, msgID string) error {
	if s.jobs == nil || msgID == "" {
		return nil
	}
	payload, err := json.Marshal(autoApplyCalendarInvitePayload{MessageID: msgID})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindAutoApplyCalendarInvite,
		DedupeKey:   KindAutoApplyCalendarInvite + ":" + msgID,
		Payload:     payload,
		MaxAttempts: autoApplyInviteMaxAttempts,
		RunAt:       s.clock.Now().UTC(),
	})
	return err
}

func (s *Service) runAutoApplyCalendarInviteJob(ctx context.Context, rc jobs.RunContext) error {
	var payload autoApplyCalendarInvitePayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.MessageID == "" || rc.Job.WorkspaceID == "" {
		return jobs.Permanent(errors.New("mail: invalid auto-apply calendar invite payload"))
	}
	if s.calendarAutoApply == nil {
		return nil
	}
	workspaceID := rc.Job.WorkspaceID
	q := s.store.Queries()

	enabled, err := s.calendarAutoApplyEnabledTx(ctx, q, workspaceID)
	if err != nil {
		return err
	}
	if !enabled {
		return nil
	}

	row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
		WorkspaceID: workspaceID,
		ID:          payload.MessageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.IsDraft != 0 || row.AuthSenderVerified != 1 || !mayHaveCalendarPart(row) {
		return nil
	}

	folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
		WorkspaceID: workspaceID,
		ID:          row.FolderID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !isAutoApplyEligibleFolderRole(folder.Role) {
		return nil
	}

	acct, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: workspaceID,
		ID:          row.MailAccountID,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && acct.UserStatus != "active") {
		return nil
	}
	if err != nil {
		return err
	}
	learnedAuthserv := s.loadAccountTrustedAuthservID(ctx, workspaceID, acct.ID)
	if AuthservMatcherForAccountWithLearned(acct.Provider, acct.ImapHost, learnedAuthserv).IsEmpty() && !s.dkimDNSVerificationEnabled() {
		return nil
	}

	msgInv, err := s.MessageInvitation(ctx, workspaceID, row.ID)
	if err != nil {
		switch {
		case errors.Is(err, ErrNoInvitation),
			errors.Is(err, ErrMessageNotFound),
			errors.Is(err, ErrAccountNotFound),
			errors.Is(err, ErrBlobNotFound),
			errors.Is(err, ErrBlobCorrupt):
			return nil
		default:
			return err
		}
	}

	inv, err := calendar.ParseInvitation(msgInv.Calendar)
	if err != nil {
		return nil
	}
	if inv.Method != calendar.MethodRequest && inv.Method != calendar.MethodCancel && inv.Method != calendar.MethodReply {
		return nil
	}

	_, err = s.calendarAutoApply.AutoApplyEmailInvitation(ctx, workspaceID, calendar.EmailInvitationMessage{
		AccountID:       msgInv.AccountID,
		AccountEmail:    msgInv.AccountEmail,
		AccountCanSend:  msgInv.AccountCanSend,
		From:            msgInv.From,
		MessageIDHeader: msgInv.MessageIDHeader,
		References:      msgInv.References,
	}, inv)
	return err
}
