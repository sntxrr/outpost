package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// accountStatePaused is the state of a Mail Account whose provider refused
// its sign-in. Nothing dials the account's servers in this state: sync, IDLE,
// draft upload, server search and the Outbox all stop until Reconnect saves
// credentials the server accepts.
const accountStatePaused = "reauthorization_required"

// errAccountPaused is returned to work that waited for the account's command
// connection while the account was paused. It matches ErrMailAuthFailed.
var errAccountPaused = fmt.Errorf("%w (sync is paused until the account is reconnected)", ErrMailAuthFailed)

// acquireDialSlot waits for the account's one command connection at normal
// priority, then checks the account still exists, its owner is active and it
// was not paused while this waited: the credentials the caller read before
// waiting may be the ones the server just refused, and a paused account never
// dials. Reconnect and the connection test use acquireCommandSlot, since they
// sign in with credentials not yet refused.
//
// Use the returned context for the connection: it ends when the account is
// removed or its owner suspended or deleted, which closes the connection
// mid-command. release frees the slot and ends that context.
func (s *Service) acquireDialSlot(ctx context.Context, workspaceID, accountID string) (context.Context, func(), error) {
	return s.acquireDialSlotWithPriority(ctx, workspaceID, accountID, commandSlotPriorityNormal)
}

// acquireLowPriorityDialSlot is acquireDialSlot for low-priority background
// work (such as full-history mail text archive backfill). It waits behind all
// normal-priority callers, cancels cleanly via the returned context when the
// account is removed or its owner is suspended or deleted, and returns a
// lowPriorityCommandSlot handle whose Release, ShouldYield, and YieldCh
// methods let the caller yield immediately between work slices whenever a
// normal-priority caller queues for the account.
func (s *Service) acquireLowPriorityDialSlot(ctx context.Context, workspaceID, accountID string) (context.Context, *lowPriorityCommandSlot, error) {
	opCtx, release, err := s.acquireDialSlotWithPriority(ctx, workspaceID, accountID, commandSlotPriorityLow)
	if err != nil {
		return nil, nil, err
	}
	return opCtx, &lowPriorityCommandSlot{
		slot:    s.commandSlotFor(accountID),
		release: release,
	}, nil
}

func (s *Service) acquireDialSlotWithPriority(ctx context.Context, workspaceID, accountID string, priority commandSlotPriority) (context.Context, func(), error) {
	// Track before the check, so removal that commits after the check still
	// cancels this connection.
	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, accountID)
	releaseSlot, err := s.acquireCommandSlotWithPriority(opCtx, accountID, priority)
	if err != nil {
		stopOp()
		if ctx.Err() == nil {
			return nil, nil, ErrAccountNotFound
		}
		return nil, nil, err
	}
	release := func() {
		releaseSlot()
		stopOp()
	}
	row, err := s.store.Queries().GetMailAccountForSync(opCtx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: workspaceID, ID: accountID})
	switch {
	case errors.Is(err, sql.ErrNoRows), err == nil && row.UserStatus != "active":
		release()
		return nil, nil, ErrAccountNotFound
	case err != nil && ctx.Err() == nil && opCtx.Err() != nil:
		release()
		return nil, nil, ErrAccountNotFound
	case err != nil:
		release()
		return nil, nil, err
	case row.State == accountStatePaused:
		release()
		return nil, nil, errAccountPaused
	}
	return opCtx, release, nil
}

// withAccountOp runs fn with a context that ends when the account is
// removed or its owner suspended or deleted. It fails with
// ErrAccountNotFound when the account is already gone, or goes while fn
// runs, so nothing signs in to the provider for an account removed meanwhile.
func (s *Service) withAccountOp(ctx context.Context, workspaceID, accountID string, fn func(context.Context) error) error {
	opCtx, stopOp := s.trackAccountOp(ctx, workspaceID, accountID)
	defer stopOp()
	if err := s.accountStillExists(opCtx, ctx, workspaceID, accountID); err != nil {
		return err
	}
	err := fn(opCtx)
	if err != nil && ctx.Err() == nil && opCtx.Err() != nil {
		return ErrAccountNotFound
	}
	return err
}

// withAccountCommandSlot is withAccountOp on the account's one command
// connection. The account is checked again once the slot is ours.
func (s *Service) withAccountCommandSlot(ctx context.Context, workspaceID, accountID string, fn func(context.Context) error) error {
	return s.withAccountOp(ctx, workspaceID, accountID, func(opCtx context.Context) error {
		return s.withCommandSlot(opCtx, accountID, func() error {
			if err := s.accountStillExists(opCtx, ctx, workspaceID, accountID); err != nil {
				return err
			}
			return fn(opCtx)
		})
	})
}

// accountStillExists reports ErrAccountNotFound when the account is gone or
// is being removed (opCtx was cancelled while ctx, the caller's, was not).
func (s *Service) accountStillExists(opCtx, ctx context.Context, workspaceID, accountID string) error {
	if opCtx.Err() != nil && ctx.Err() == nil {
		return ErrAccountNotFound
	}
	_, err := s.store.Queries().GetMailAccount(opCtx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return ErrAccountNotFound
	}
	return err
}

// ReconnectAccountParams are the new credentials for a Mail Account whose
// sign-in the provider refused.
type ReconnectAccountParams struct {
	IMAPPassword string
	// SMTPPassword is nil to keep the saved outgoing password, or to send
	// with the IMAP password when there is none.
	SMTPPassword *string
	IfMatch      string
}

// pauseAccountForSignIn pauses a Mail Account after its provider permanently
// refused the credentials sealed in sealed. It does nothing when the account
// already holds other credentials (a Reconnect got there first) or is
// already paused, so a burst of refused sign-ins pauses it once.
func (s *Service) pauseAccountForSignIn(ctx context.Context, workspaceID, accountID, sealed, detail string) {
	if sealed == "" {
		return
	}
	// The write must land even when the job or request that saw the refusal
	// is being cancelled.
	ctx = context.WithoutCancel(ctx)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		change wsync.Change
		paused bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.PauseMailAccountForSignIn(ctx, sqlcgen.PauseMailAccountForSignInParams{
			LastError:        detail,
			UpdatedAt:        nowStr,
			WorkspaceID:      workspaceID,
			ID:               accountID,
			CredentialCipher: sealed,
		})
		if err != nil || n == 0 {
			return err
		}
		row, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
		if err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   accountID,
			Op:           wsync.OpUpsert,
			ETag:         mailAccountETag(row.ID, row.Version),
		})
		paused = err == nil
		return err
	})
	if err != nil {
		s.logger.Error("mail: could not pause account after a refused sign-in", "account_id", accountID, "error", err)
		return
	}
	if !paused {
		return
	}
	s.logger.Info("mail: account paused after the server refused its sign-in", "account_id", accountID)
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	// The account's IDLE connection closes until the User reconnects it.
	s.idle.poke()
	if s.sse != nil {
		s.sse.PublishSyncStatus(workspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: accountID,
			State:        "auth_error",
			Detail:       detail,
		})
	}
}

// loginFailed handles a failed IMAP LOGIN with credentials sealed in sealed:
// a permanent refusal pauses the account and returns ErrMailAuthFailed;
// anything else returns a connection error worth retrying.
func (s *Service) loginFailed(ctx context.Context, workspaceID, accountID, sealed string, err error, localBridge bool) error {
	classified := classifyLoginError(err, localBridge)
	if errors.Is(classified, ErrMailAuthFailed) {
		s.pauseAccountForSignIn(ctx, workspaceID, accountID, sealed, ErrMailAuthFailed.Error())
	}
	return classified
}

// ReconnectAccount checks new credentials against the account's IMAP server,
// and its SMTP server when it has one, before saving them. Then it resumes
// the account: state pending, a sync queued, and IDLE started again.
func (s *Service) ReconnectAccount(ctx context.Context, workspaceID, userID, accountID string, in ReconnectAccountParams) (MailAccountResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	if in.IMAPPassword == "" {
		return MailAccountResource{}, fmt.Errorf("%w: enter the password", ErrInvalidAccount)
	}
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
	if errors.Is(err, sql.ErrNoRows) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	if err != nil {
		return MailAccountResource{}, err
	}
	currentETag := mailAccountETag(row.ID, row.Version)
	if in.IfMatch != "" && !etagMatches(in.IfMatch, currentETag) {
		return MailAccountResource{}, &VersionConflictError{CurrentETag: currentETag}
	}
	if (row.Protocol != protocolIMAP && row.Protocol != protocolPOP3) || row.AuthKind != "password" {
		return MailAccountResource{}, fmt.Errorf("%w: only IMAP and POP3 accounts that sign in with a password can be reconnected here", ErrInvalidAccount)
	}

	next := AccountCredentials{IMAPPassword: in.IMAPPassword}
	switch {
	case in.SMTPPassword != nil:
		next.SMTPPassword = *in.SMTPPassword
	case row.CredentialCipher != "":
		// Keep a separate outgoing password. Credentials that can no longer
		// be decrypted have none to keep, and SMTP then uses the new one.
		if saved, err := s.openCredentials(ctx, userID, row.ID, row.CredentialCipher); err == nil {
			next.SMTPPassword = saved.SMTPPassword
		}
	}

	// Signs in on the account's one command connection, so the check never
	// opens a third connection beside IDLE and a running sync. Removing the
	// account meanwhile cancels the checks and keeps them from signing in.
	err = s.withAccountCommandSlot(ctx, workspaceID, accountID, func(ctx context.Context) error {
		_, err := s.testSavedIncomingConnection(ctx, IMAPConnectConfig{
			WorkspaceID:   workspaceID,
			AccountID:     accountID,
			Host:          row.ImapHost,
			Port:          int(row.ImapPort),
			Security:      row.ImapSecurity,
			Username:      row.ImapUsername,
			Password:      next.IMAPPassword,
			PinnedCertPEM: row.TlsPinnedCertPem,
		}, false)
		return err
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	if strings.TrimSpace(row.SmtpHost) != "" {
		username := row.SmtpUsername
		if username == "" {
			username = row.ImapUsername
		}
		err := s.withAccountOp(ctx, workspaceID, accountID, func(ctx context.Context) error {
			_, err := s.TestSMTPConnection(ctx, SMTPConnectConfig{
				Host:          row.SmtpHost,
				Port:          int(row.SmtpPort),
				Security:      row.SmtpSecurity,
				Username:      username,
				Password:      next.EffectiveSMTPPassword(),
				PinnedCertPEM: row.TlsPinnedCertPem,
			})
			return err
		})
		if err != nil {
			return MailAccountResource{}, err
		}
	}

	cipher, err := s.SealAccountCredentials(ctx, userID, accountID, next)
	if err != nil {
		return MailAccountResource{}, err
	}
	return s.saveReconnectedCredentials(ctx, workspaceID, userID, row, cipher, nil)
}

// saveReconnectedCredentials saves credentials the account's servers just
// accepted, if the account still holds the ones row was read with, and
// resumes it: state pending, a sync and held draft uploads queued, and IDLE
// started again. also, when set, runs in the same transaction.
func (s *Service) saveReconnectedCredentials(ctx context.Context, workspaceID, userID string, row sqlcgen.MailAccount, cipher string, also func(context.Context, *sqlcgen.Queries) error) (MailAccountResource, error) {
	accountID := row.ID
	var (
		resource MailAccountResource
		change   wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		updated, err := q.SaveReconnectedMailCredentials(ctx, sqlcgen.SaveReconnectedMailCredentialsParams{
			CredentialCipher: cipher,
			UpdatedAt:        db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:      workspaceID,
			ID:               accountID,
			PreviousCipher:   row.CredentialCipher,
			PreviousVersion:  row.Version,
		})
		if errors.Is(err, sql.ErrNoRows) {
			// Another Reconnect saved credentials, or the account was
			// edited or removed, while this one was checking.
			current, getErr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID})
			if errors.Is(getErr, sql.ErrNoRows) {
				return ErrAccountNotFound
			}
			if getErr != nil {
				return getErr
			}
			return &VersionConflictError{CurrentETag: mailAccountETag(current.ID, current.Version)}
		}
		if err != nil {
			return err
		}
		if also != nil {
			if err := also(ctx, q); err != nil {
				return err
			}
		}
		resource = accountFromRow(updated)
		if err := attachPOP3TrashUsageTx(ctx, q, workspaceID, &resource); err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   accountID,
			Op:           wsync.OpUpsert,
			ETag:         resource.ETag,
		})
		if err != nil {
			return err
		}
		if s.jobs != nil {
			if _, err := s.enqueueSyncAccountTx(ctx, q, workspaceID, accountID); err != nil {
				return err
			}
			if err := s.resumeDraftUploadsTx(ctx, q, workspaceID, accountID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	s.logger.Info("mail: account reconnected", "account_id", accountID)
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	// New credentials restart the account's IDLE connection.
	s.idle.poke()
	if s.sse != nil {
		s.sse.PublishSyncStatus(workspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: accountID,
			State:        "syncing",
		})
	}
	return resource, nil
}

// resumeDraftUploadsTx queues the draft work a pause stopped: saves that never
// reached the provider's Drafts folder, and old copies still to delete there.
// Their jobs ended for good when they met the paused account.
func (s *Service) resumeDraftUploadsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error {
	draftIDs, err := q.ListMailDraftsAwaitingUpload(ctx, sqlcgen.ListMailDraftsAwaitingUploadParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return err
	}
	for _, draftID := range draftIDs {
		if err := s.enqueueDraftSyncTx(ctx, q, workspaceID, draftID); err != nil {
			return err
		}
	}
	deletes, err := q.ListMailDraftRemoteDeletesForAccount(ctx, sqlcgen.ListMailDraftRemoteDeletesForAccountParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return err
	}
	if len(deletes) > 0 {
		return s.enqueueDraftCleanupTx(ctx, q, workspaceID, accountID)
	}
	return nil
}
