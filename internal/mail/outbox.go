package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var errCalendarInviteMissing = errors.New("mail send: missing canonical calendar invite")

// errNoSentFolder means the account has no folder with the Sent role, so the
// copy could not be saved. The message itself was sent.
var errNoSentFolder = errors.New("No Sent folder was found, so no copy of the message was saved.")

var errNoRecipients = errors.New("The message has no recipients.")

// errFoldersNotSynced means the account's folders are not known yet, so the
// Sent folder cannot be found until the first sync lists them.
var errFoldersNotSynced = errors.New("The account's folders have not been synced yet, so the Sent copy is waiting.")

// sendAttemptTimeout bounds one SMTP hand-off plus the Sent append.
const sendAttemptTimeout = 5 * time.Minute

func (s *Service) registerComposeJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindSendMessage, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runSendMessageJob)); err != nil {
		return err
	}
	if err := mgr.RegisterOnFailed(KindSendMessage, s.failOutboxOnJobFailureTx); err != nil {
		return err
	}
	if err := mgr.Register(KindSyncDraft, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runSyncDraftJob)); err != nil {
		return err
	}
	return mgr.Register(KindCleanupDraft, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runCleanupDraftJob))
}

// runSendMessageJob hands one Outbox entry to SMTP, then saves the exact
// bytes to Sent with \Seen unless the provider saves sent mail itself.
//
// smtp_accepted_at is written as soon as SMTP accepts, so a retry after that
// point (a failed append, a crash) never submits the message again.
func (s *Service) runSendMessageJob(ctx context.Context, rc jobs.RunContext) error {
	var payload sendMessagePayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.OutboxID == "" {
		return jobs.Permanent(errors.New("invalid mail send job payload"))
	}
	workspaceID := rc.Job.WorkspaceID
	finalAttempt := rc.Job.Attempts >= rc.Job.MaxAttempts

	row, err := s.store.Queries().GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: payload.OutboxID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // taken back before it left
	}
	if err != nil {
		return err
	}
	if row.Status == OutboxSent || row.Status == OutboxFailed || row.Status == OutboxPendingApproval {
		return nil
	}

	acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: workspaceID, ID: row.MailAccountID})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // the account was removed, and the entry with it
	}
	if err != nil {
		return err
	}
	if acct.UserStatus != "active" {
		s.failOutbox(ctx, row, ownerSuspendedError(row))
		return jobs.Permanent(errors.New("mail send: owner not active"))
	}
	if row.SmtpAcceptedAt == "" && acct.State == accountStatePaused {
		s.failOutbox(ctx, row, ErrMailAuthFailed.Error())
		return jobs.Permanent(ErrMailAuthFailed)
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	if row.Status == OutboxQueued && row.SmtpAcceptedAt == "" && row.DeliverAt > nowStr {
		// Never send early (for example after a backward clock jump): park the
		// job back at deliver_at and complete this attempt cleanly.
		deliverTime, parseErr := time.Parse(db.TimestampFormat, row.DeliverAt)
		if parseErr != nil {
			return fmt.Errorf("mail send: parse deliver_at %q: %w", row.DeliverAt, parseErr)
		}
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := rc.CompleteTx(ctx, q, nil); err != nil {
				return err
			}
			_, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
				WorkspaceID: workspaceID,
				Pool:        jobs.PoolIO,
				Kind:        KindSendMessage,
				DedupeKey:   sendJobDedupeKey(row.ID),
				Payload:     rc.Job.Payload,
				MaxAttempts: sendJobMaxAttempts,
				RunAt:       deliverTime,
			})
			return err
		}); err != nil {
			return err
		}
		return nil
	}

	// The SMTP submission is not cut short when the account is removed or
	// its User suspended mid-send: a session dropped during DATA may still
	// deliver, and a retry would then send the message twice.
	attemptCtx, cancel := context.WithTimeout(ctx, sendAttemptTimeout)
	defer cancel()

	cleanupAccts := map[string]bool{}
	if row.SmtpAcceptedAt == "" {
		wasScheduled := row.Scheduled
		sendAt := s.clock.Now().UTC()
		var ownerSuspended bool
		queuedRow := row
		row, err = s.updateOutbox(ctx, func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.MailOutbox, error) {
			freshAcct, aerr := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
				WorkspaceID: workspaceID, ID: row.MailAccountID,
			})
			if errors.Is(aerr, sql.ErrNoRows) {
				return sqlcgen.MailOutbox{}, sql.ErrNoRows
			}
			if aerr != nil {
				return sqlcgen.MailOutbox{}, aerr
			}
			if freshAcct.UserStatus != "active" {
				ownerSuspended = true
				return sqlcgen.MailOutbox{}, errors.New("mail send: owner not active")
			}
			marked, err := q.MarkMailOutboxSending(ctx, sqlcgen.MarkMailOutboxSendingParams{
				UpdatedAt: db.FormatTime(sendAt), WorkspaceID: workspaceID, ID: row.ID,
			})
			if err != nil {
				return sqlcgen.MailOutbox{}, err
			}
			if wasScheduled && len(marked.RawMessage) > 0 {
				updatedRaw := replaceMessageDate(marked.RawMessage, sendAt)
				if _, err := q.UpdateMailOutboxRawMessage(ctx, sqlcgen.UpdateMailOutboxRawMessageParams{
					RawMessage: updatedRaw, WorkspaceID: workspaceID, ID: marked.ID,
				}); err != nil {
					return sqlcgen.MailOutbox{}, err
				}
				marked.RawMessage = updatedRaw
			}
			return marked, nil
		})
		if ownerSuspended {
			// row is empty here: the transaction returned nothing.
			s.failOutbox(ctx, queuedRow, ownerSuspendedError(queuedRow))
			return jobs.Permanent(errors.New("mail send: owner not active"))
		}
		if errors.Is(err, sql.ErrNoRows) {
			return nil // finished, removed, or failed meanwhile
		}
		if err != nil {
			return err
		}
		if len(row.RawMessage) == 0 {
			assembledRaw, aerr := s.assembleDeferredOutboxRaw(attemptCtx, acct, row, sendAt)
			if aerr != nil {
				if errors.Is(aerr, ErrAccountNotFound) {
					return nil
				}
				if finalAttempt || !sendErrorIsTemporary(aerr) {
					s.failOutbox(ctx, row, aerr.Error())
					return jobs.Permanent(aerr)
				}
				s.retryOutbox(ctx, row, aerr.Error())
				return aerr
			}
			var updatedRows int64
			if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				var uerr error
				updatedRows, uerr = q.UpdateMailOutboxRawMessage(ctx, sqlcgen.UpdateMailOutboxRawMessageParams{
					RawMessage:  assembledRaw,
					WorkspaceID: workspaceID,
					ID:          row.ID,
				})
				return uerr
			}); err != nil {
				return err
			}
			if updatedRows == 0 {
				return nil // row was removed, cancelled, or already accepted meanwhile
			}
			row.RawMessage = assembledRaw
		}
		if err := s.submitOutbox(attemptCtx, acct, row); err != nil {
			if errors.Is(err, ErrAccountNotFound) {
				return nil
			}
			if finalAttempt || !sendErrorIsTemporary(err) {
				s.failOutbox(ctx, row, err.Error())
				return jobs.Permanent(err)
			}
			s.retryOutbox(ctx, row, err.Error())
			return err
		}
		acceptedAt := s.clock.Now().UTC()
		nowStr := db.FormatTime(acceptedAt)
		row, err = s.updateOutbox(ctx, func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.MailOutbox, error) {
			if err := q.MarkMailOutboxAccepted(ctx, sqlcgen.MarkMailOutboxAcceptedParams{
				SmtpAcceptedAt: nowStr, UpdatedAt: nowStr, WorkspaceID: workspaceID, ID: row.ID,
			}); err != nil {
				return sqlcgen.MailOutbox{}, err
			}
			if IsUnsubscribeOutboxKey(row.IdempotencyKey) {
				if unsubID, uerr := q.CompleteMailUnsubscribeByOutboxID(ctx, sqlcgen.CompleteMailUnsubscribeByOutboxIDParams{
					UnsubscribedAt: nowStr,
					UpdatedAt:      nowStr,
					WorkspaceID:    workspaceID,
					OutboxID:       row.ID,
				}); uerr == nil {
					if uch, cerr := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, unsubID, row.MailAccountID, wsync.OpUpsert); cerr != nil {
						return sqlcgen.MailOutbox{}, cerr
					} else {
						db.AfterCommit(ctx, func() { s.notifyChanges([]wsync.Change{uch}) })
					}
				} else if !errors.Is(uerr, sql.ErrNoRows) {
					return sqlcgen.MailOutbox{}, uerr
				}
			}
			latest, err := q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: row.ID})
			if err != nil {
				return sqlcgen.MailOutbox{}, err
			}
			if err := s.createFollowUpOnSMTPAcceptTx(ctx, q, latest, acceptedAt, nowStr); err != nil {
				return sqlcgen.MailOutbox{}, err
			}
			// Now that SMTP has accepted the message, queue removal of its
			// remote draft copy (kept intact until this moment for Undo Send).
			if latest.RemoteDraftAccountID != "" && (latest.RemoteDraftUid > 0 || latest.RemoteDraftMessageID != "") {
				if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, latest.RemoteDraftAccountID, latest.RemoteDraftFolder, latest.RemoteDraftUidvalidity, latest.RemoteDraftUid, latest.RemoteDraftMessageID); err != nil {
					return sqlcgen.MailOutbox{}, err
				}
				cleanupAccts[latest.RemoteDraftAccountID] = true
			}
			if latest.RemoteDraftPendingMessageID != "" {
				if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, latest.MailAccountID); err != nil {
					return sqlcgen.MailOutbox{}, err
				} else if ok {
					if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, latest.MailAccountID, df.ImapName, 0, 0, latest.RemoteDraftPendingMessageID); err != nil {
						return sqlcgen.MailOutbox{}, err
					}
					cleanupAccts[latest.MailAccountID] = true
				}
			}
			if latest.RemoteDraftAccountID != "" || latest.RemoteDraftPendingMessageID != "" {
				if err := q.ClearOutboxRemoteDraft(ctx, sqlcgen.ClearOutboxRemoteDraftParams{WorkspaceID: workspaceID, ID: latest.ID}); err != nil {
					return sqlcgen.MailOutbox{}, err
				}
			}
			for acctID := range cleanupAccts {
				if acctID != latest.MailAccountID {
					if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, acctID); err != nil {
						return sqlcgen.MailOutbox{}, err
					}
				}
			}
			return latest, nil
		})
		if err != nil {
			return err
		}
	} else {
		// Retry after SMTP already accepted: still try cleaning up any pending
		// remote draft delete for this account.
		cleanupAccts[row.MailAccountID] = true
	}

	var calErr error
	if row.CalendarEventState == CalendarEventStatePending {
		updatedRow, err := s.ensureOutboxCalendarEvent(attemptCtx, acct, row)
		if err != nil {
			if !finalAttempt && !calendarEventErrorIsPermanent(err) {
				return err // retry Calendar event creation only; SMTP is done
			}
			// Final attempt or permanent Calendar error: mark the Calendar
			// event skipped so the already-delivered email still saves its
			// Sent copy, cleans up remote drafts, and completes as sent.
			calErr = err
			if skippedRow, serr := s.markOutboxCalendarEventState(ctx, row, CalendarEventStateSkipped); serr == nil {
				row = skippedRow
			}
		} else {
			row = updatedRow
		}
	}

	copyState, copyErr := s.saveSentCopy(attemptCtx, acct, row)
	if copyErr != nil && copyState == SentCopyPending {
		if !finalAttempt {
			return copyErr // retry the append only; SMTP is done
		}
		copyState = SentCopyFailed
	}

	var failedCleanups []string
	for acctID := range cleanupAccts {
		if err := s.cleanupRemoteDraftsForAccount(attemptCtx, workspaceID, acctID, nil); err != nil {
			failedCleanups = append(failedCleanups, acctID)
		}
	}

	lastError := ""
	if copyErr != nil {
		lastError = copyErr.Error()
	} else if calErr != nil {
		lastError = calErr.Error()
	}
	_, err = s.updateOutbox(ctx, func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.MailOutbox, error) {
		if _, err := q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: row.ID}); err != nil {
			return sqlcgen.MailOutbox{}, err
		}
		if err := q.MarkMailOutboxSent(ctx, sqlcgen.MarkMailOutboxSentParams{
			SentCopyState: copyState, LastError: lastError,
			UpdatedAt: db.FormatTime(s.clock.Now().UTC()), WorkspaceID: workspaceID, ID: row.ID,
		}); err != nil {
			return sqlcgen.MailOutbox{}, err
		}
		for _, acctID := range failedCleanups {
			if _, gerr := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: acctID}); gerr == nil {
				if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, acctID); err != nil {
					return sqlcgen.MailOutbox{}, err
				}
			}
		}
		if copyState == SentCopyAppended {
			// Pull the Sent copy in now instead of at the next poll. If a sync
			// is already running it may have read Sent before APPEND, so mark
			// the account dirty to run a follow-up sync when it finishes.
			syncJob, err := s.enqueueSyncAccountTx(ctx, q, workspaceID, row.MailAccountID)
			if err != nil {
				return sqlcgen.MailOutbox{}, err
			}
			if syncJob.Status == jobs.StatusRunning {
				s.markSyncDirty(row.MailAccountID)
			}
		}
		return q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: row.ID})
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return err
}

// ensureOutboxCalendarEvent idempotently creates the local Calendar event for
// a Mail-composer invite after SMTP acceptance, running in its own transaction
// separate from smtp_accepted_at so Calendar failures can never roll back SMTP
// acceptance or cause duplicate email sends.
func (s *Service) ensureOutboxCalendarEvent(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.MailOutbox) (sqlcgen.MailOutbox, error) {
	if s.calendarInvites == nil {
		return row, errors.New("mail: calendar invite creator unavailable")
	}
	if strings.TrimSpace(row.CalendarEventIcal) == "" {
		return row, errCalendarInviteMissing
	}
	calendarID := ""
	if row.DraftJson != "" && row.DraftJson != "{}" {
		var saved outboxDraft
		if json.Unmarshal([]byte(row.DraftJson), &saved) == nil && saved.CalendarInvite != nil {
			calendarID = saved.CalendarInvite.CalendarID
		}
	}
	res, err := s.calendarInvites.CreateInviteEvent(ctx, CreateInviteEventInput{
		WorkspaceID:     row.WorkspaceID,
		UserID:          acct.UserID,
		CalendarID:      calendarID,
		RawICal:         row.CalendarEventIcal,
		MailAccountID:   row.MailAccountID,
		MessageIDHeader: row.MessageIDHeader,
		Subject:         row.Subject,
		Sender:          outboxSenderDisplay(row),
		SentAt:          row.SmtpAcceptedAt,
	})
	if err != nil {
		return row, err
	}
	nextState := CalendarEventStateCreated
	if res.Skipped {
		nextState = CalendarEventStateSkipped
	}
	return s.markOutboxCalendarEventState(ctx, row, nextState)
}

func (s *Service) markOutboxCalendarEventState(ctx context.Context, row sqlcgen.MailOutbox, nextState string) (sqlcgen.MailOutbox, error) {
	updated, err := s.updateOutbox(ctx, func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.MailOutbox, error) {
		if err := q.SetMailOutboxCalendarEventState(ctx, sqlcgen.SetMailOutboxCalendarEventStateParams{
			CalendarEventState: nextState,
			UpdatedAt:          db.FormatTime(s.clock.Now().UTC()),
			WorkspaceID:        row.WorkspaceID,
			ID:                 row.ID,
		}); err != nil {
			return sqlcgen.MailOutbox{}, err
		}
		return q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: row.WorkspaceID, ID: row.ID})
	})
	if errors.Is(err, sql.ErrNoRows) {
		return row, nil
	}
	return updated, err
}

func calendarEventErrorIsPermanent(err error) bool {
	if errors.Is(err, errCalendarInviteMissing) {
		return true
	}
	var prob *httpx.Problem
	if errors.As(err, &prob) && prob.Status >= 400 && prob.Status < 500 {
		return true
	}
	return false
}

func outboxSenderDisplay(row sqlcgen.MailOutbox) string {
	if len(row.RawMessage) > 0 {
		if mr, err := gomail.CreateReader(bytes.NewReader(row.RawMessage)); err == nil {
			defer func() { _ = mr.Close() }()
			if addrs, err := mr.Header.AddressList("From"); err == nil && len(addrs) > 0 && addrs[0] != nil {
				if name := strings.TrimSpace(addrs[0].Name); name != "" {
					return name
				}
				if addr := strings.TrimSpace(addrs[0].Address); addr != "" {
					return addr
				}
			}
		}
	}
	return strings.TrimSpace(row.EnvelopeFrom)
}

func (s *Service) submitOutbox(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.MailOutbox) error {
	cfg, err := s.SMTPConfigForAccount(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return err
	}
	var rcpts []string
	if err := json.Unmarshal([]byte(row.RecipientsJson), &rcpts); err != nil || len(rcpts) == 0 {
		return errNoRecipients
	}
	maxSize, err := s.submitSMTPSized(ctx, cfg, row.EnvelopeFrom, rcpts, row.RawMessage)
	s.recordSMTPMaxMessageBytes(ctx, acct.WorkspaceID, acct.ID, maxSize)
	if isPermanentSignInRejection(err) {
		// One Reconnect fixes both passwords, so a refused outgoing sign-in
		// pauses the whole account rather than failing every send.
		s.pauseAccountForSignIn(ctx, acct.WorkspaceID, acct.ID, cfg.sealedCipher(), ErrSMTPAuthFailed.Error())
	}
	return err
}

// sendErrorIsTemporary reports whether another attempt could succeed: a 4xx
// reply or a connection problem, but not a 5xx refusal, a refused sign-in or
// missing settings.
func sendErrorIsTemporary(err error) bool {
	var rejected *SMTPRejectedError
	switch {
	case errors.As(err, &rejected):
		return rejected.Temporary()
	case errors.Is(err, ErrSMTPAuthFailed), errors.Is(err, ErrSMTPNotConfigured),
		errors.Is(err, ErrMailDestinationBlocked), errors.Is(err, ErrAccountNotFound),
		errors.Is(err, ErrMailAuthFailed), errors.Is(err, ErrInvalidAccount), errors.Is(err, errNoRecipients),
		errors.Is(err, ErrSMTPOutcomeUnknown), errors.Is(err, ErrMessageTooLarge), errors.Is(err, ErrInvalidCompose):
		return false
	}
	return true
}

// assembleDeferredOutboxRaw builds the finalized RFC 5322 message for an Outbox
// row whose raw_message was deferred at SendDraftAt time because of resized
// inline images. All image decoding, 2x HiDPI downscaling, and MIME assembly
// run outside any SQLite write transaction.
func (s *Service) assembleDeferredOutboxRaw(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.MailOutbox, sendAt time.Time) ([]byte, error) {
	if row.DraftJson == "" || row.DraftJson == "{}" {
		return nil, fmt.Errorf("%w: draft data is missing", ErrInvalidCompose)
	}
	var saved outboxDraft
	if err := json.Unmarshal([]byte(row.DraftJson), &saved); err != nil {
		return nil, fmt.Errorf("%w: invalid draft data", ErrInvalidCompose)
	}

	var (
		from    MailAddress
		replyTo []MailAddress
	)
	if saved.From != nil && strings.TrimSpace(saved.From.Address) != "" {
		from = *saved.From
		replyTo = saved.ReplyTo
	} else {
		identity, err := sendingIdentityTx(ctx, s.store.Queries(), row.WorkspaceID, acct.ID, saved.IdentityID)
		if err != nil {
			return nil, err
		}
		user, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, acct.UserID)
		if err != nil {
			return nil, err
		}
		from, replyTo = senderFor(identity, user.DisplayName)
	}

	var files, inline []OutgoingPart
	if row.DraftID != "" {
		var err error
		files, inline, err = outgoingPartsTx(ctx, s.store.Queries(), row.WorkspaceID, row.DraftID)
		if err != nil {
			return nil, err
		}
	}

	combinedHTML := saved.BodyHTML + saved.QuoteHTML
	if !saved.PlainText && len(inline) > 0 {
		allowed := make(map[string]bool, len(inline))
		for _, p := range inline {
			if p.Source != "" {
				allowed[p.Source] = true
			}
		}
		targets := inlineImageWidthTargets(combinedHTML, allowed)
		for i := range inline {
			targetW := targets[inline[i].Source]
			data, outType, outName, derr := downscaleInlineImage(
				ctx, inline[i].Data, inline[i].ContentType, inline[i].Filename, inline[i].Animated, targetW,
			)
			if derr != nil {
				return nil, derr
			}
			inline[i].Data, inline[i].ContentType, inline[i].Filename = data, outType, outName
		}
	}

	var (
		calendarIMIP   []byte
		calendarMethod string
	)
	if row.CalendarEventState == CalendarEventStatePending && strings.TrimSpace(row.CalendarEventIcal) != "" {
		imip, err := calendar.BuildRequest(row.CalendarEventIcal)
		if err != nil {
			return nil, fmt.Errorf("%w: %s", ErrInvalidCompose, err.Error())
		}
		calendarIMIP = imip
		calendarMethod = "REQUEST"
	}

	plainTextBody := saved.BodyText
	if saved.PlainText && strings.TrimSpace(saved.QuoteHTML) != "" {
		_, quote := composeBody(saved.QuoteHTML)
		plainTextBody = saved.BodyText + "\n\n" + quote
	}

	built, err := BuildMessage(OutgoingMessage{
		From:           from,
		ReplyTo:        replyTo,
		To:             saved.To,
		Cc:             saved.Cc,
		Bcc:            saved.Bcc,
		Subject:        saved.Subject,
		HTML:           combinedHTML,
		PlainText:      saved.PlainText,
		Text:           plainTextBody,
		Attachments:    files,
		Inline:         inline,
		Date:           sendAt,
		MessageID:      row.MessageIDHeader,
		InReplyTo:      saved.InReplyTo,
		References:     saved.References,
		Calendar:       calendarIMIP,
		CalendarMethod: calendarMethod,
	})
	if err != nil {
		return nil, err
	}
	if int64(len(built.Raw)) > s.messageLimit(acct.SmtpMaxMessageBytes) {
		return nil, ErrMessageTooLarge
	}
	return built.Raw, nil
}

// saveSentCopy appends the message to the Sent folder with \Seen. It returns
// SentCopyPending with an error when another attempt could still succeed.
func (s *Service) saveSentCopy(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow, row sqlcgen.MailOutbox) (string, error) {
	if isLocalAccount(acct.Protocol) {
		return s.saveLocalSentCopy(ctx, acct, row)
	}
	if acct.SavesSentMail {
		return SentCopySkipped, nil
	}
	folders, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID: acct.WorkspaceID, MailAccountID: acct.ID,
	})
	if err != nil {
		return SentCopyPending, err
	}
	sentName := ""
	for _, f := range folders {
		if f.Role == "sent" && f.Selectable {
			sentName = f.ImapName
			break
		}
	}
	if sentName == "" {
		if len(folders) == 0 {
			// A new account whose first sync has not listed its folders yet:
			// try the copy again once it has.
			return SentCopyPending, errFoldersNotSynced
		}
		return SentCopyFailed, errNoSentFolder
	}
	if len(row.RawMessage) == 0 {
		return SentCopyFailed, errors.New("mail send: the message bytes are gone")
	}
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return SentCopyPending, err
	}
	// The Sent copy uses the account's one command connection.
	ctx, releaseSlot, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return SentCopyPending, err
	}
	defer releaseSlot()
	client, conn, err := s.DialIMAP(ctx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	if err != nil {
		return SentCopyPending, err
	}
	defer func() { _ = client.Close() }()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	defer stopWatch()

	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		return SentCopyPending, s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
	}
	// An earlier attempt may have appended before it failed: look first.
	if _, err := client.Select(sentName, &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		return SentCopyPending, fmt.Errorf("select %s: %w", sentName, err)
	}
	found, err := client.UIDSearch(&imap.SearchCriteria{
		Header: []imap.SearchCriteriaHeaderField{{Key: "Message-ID", Value: "<" + row.MessageIDHeader + ">"}},
	}, nil).Wait()
	if err != nil {
		return SentCopyPending, fmt.Errorf("search %s: %w", sentName, err)
	}
	if len(found.AllUIDs()) > 0 {
		logoutAndCloseIMAP(client, conn, 5*time.Second)
		return SentCopyAppended, nil
	}
	when, _ := time.Parse(db.TimestampFormat, row.SmtpAcceptedAt)
	cmd := client.Append(sentName, int64(len(row.RawMessage)), &imap.AppendOptions{
		Flags: []imap.Flag{imap.FlagSeen},
		Time:  when,
	})
	if _, err := bytes.NewReader(row.RawMessage).WriteTo(cmd); err != nil {
		_ = cmd.Close()
		return SentCopyPending, err
	}
	if err := cmd.Close(); err != nil {
		return SentCopyPending, err
	}
	if _, err := cmd.Wait(); err != nil {
		return SentCopyPending, fmt.Errorf("append to %s: %w", sentName, err)
	}
	logoutAndCloseIMAP(client, conn, 5*time.Second)
	return SentCopyAppended, nil
}

// updateOutbox runs fn in a write transaction, records the entry's change
// for other tabs and devices, and returns the row fn returned.
func (s *Service) updateOutbox(ctx context.Context, fn func(context.Context, *sqlcgen.Queries) (sqlcgen.MailOutbox, error)) (sqlcgen.MailOutbox, error) {
	var (
		row    sqlcgen.MailOutbox
		change wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = fn(ctx, q)
		if err != nil {
			return err
		}
		change, err = s.appendOutboxChangeTx(ctx, q, row)
		return err
	})
	if err != nil {
		return row, err
	}
	s.notifyChanges([]wsync.Change{change})
	return row, nil
}

func (s *Service) failOutbox(ctx context.Context, row sqlcgen.MailOutbox, detail string) {
	_, _ = s.updateOutbox(ctx, func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.MailOutbox, error) {
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if err := q.MarkMailOutboxFailed(ctx, sqlcgen.MarkMailOutboxFailedParams{
			LastError: detail, UpdatedAt: nowStr, WorkspaceID: row.WorkspaceID, ID: row.ID,
		}); err != nil {
			return sqlcgen.MailOutbox{}, err
		}
		if IsUnsubscribeOutboxKey(row.IdempotencyKey) {
			if unsubID, uerr := q.FailMailUnsubscribeByOutboxID(ctx, sqlcgen.FailMailUnsubscribeByOutboxIDParams{
				LastError:   detail,
				UpdatedAt:   nowStr,
				WorkspaceID: row.WorkspaceID,
				OutboxID:    row.ID,
			}); uerr == nil {
				uch, cerr := s.appendUnsubscribeChangeTx(ctx, q, row.WorkspaceID, unsubID, row.MailAccountID, wsync.OpUpsert)
				if cerr != nil {
					return sqlcgen.MailOutbox{}, cerr
				}
				db.AfterCommit(ctx, func() { s.notifyChanges([]wsync.Change{uch}) })
			} else if !errors.Is(uerr, sql.ErrNoRows) {
				return sqlcgen.MailOutbox{}, uerr
			}
		}
		return q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: row.WorkspaceID, ID: row.ID})
	})
}

func (s *Service) retryOutbox(ctx context.Context, row sqlcgen.MailOutbox, detail string) {
	_, _ = s.updateOutbox(ctx, func(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.MailOutbox, error) {
		if err := q.MarkMailOutboxRetry(ctx, sqlcgen.MarkMailOutboxRetryParams{
			LastError: detail, UpdatedAt: db.FormatTime(s.clock.Now().UTC()), WorkspaceID: row.WorkspaceID, ID: row.ID,
		}); err != nil {
			return sqlcgen.MailOutbox{}, err
		}
		return q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: row.WorkspaceID, ID: row.ID})
	})
}

// failOutboxOnJobFailureTx runs inside the same write transaction that marks a
// mail.send job failed (either after its final/permanent error or when its last
// lease expires). If the Outbox entry is still queued or sending, it marks it
// failed so the User can Retry, Edit as draft, or Discard instead of seeing
// "Sending…" forever.
func (s *Service) failOutboxOnJobFailureTx(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
	var payload sendMessagePayload
	if err := json.Unmarshal(job.Payload, &payload); err != nil || payload.OutboxID == "" {
		return nil
	}
	row, err := q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{
		WorkspaceID: job.WorkspaceID,
		ID:          payload.OutboxID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.Status != OutboxQueued && row.Status != OutboxSending {
		return nil
	}
	detail := outboxFailureDetail(row, cause)
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := q.MarkMailOutboxFailed(ctx, sqlcgen.MarkMailOutboxFailedParams{
		LastError:   detail,
		UpdatedAt:   nowStr,
		WorkspaceID: row.WorkspaceID,
		ID:          row.ID,
	}); err != nil {
		return err
	}
	if IsUnsubscribeOutboxKey(row.IdempotencyKey) {
		if unsubID, uerr := q.FailMailUnsubscribeByOutboxID(ctx, sqlcgen.FailMailUnsubscribeByOutboxIDParams{
			LastError:   detail,
			UpdatedAt:   nowStr,
			WorkspaceID: row.WorkspaceID,
			OutboxID:    row.ID,
		}); uerr == nil {
			if uch, cerr := s.appendUnsubscribeChangeTx(ctx, q, row.WorkspaceID, unsubID, row.MailAccountID, wsync.OpUpsert); cerr != nil {
				return cerr
			} else {
				db.AfterCommit(ctx, func() { s.notifyChanges([]wsync.Change{uch}) })
			}
		} else if !errors.Is(uerr, sql.ErrNoRows) {
			return uerr
		}
	}
	updated, err := q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{
		WorkspaceID: row.WorkspaceID,
		ID:          row.ID,
	})
	if err != nil {
		return err
	}
	change, err := s.appendOutboxChangeTx(ctx, q, updated)
	if err != nil {
		return err
	}
	db.AfterCommit(ctx, func() { s.notifyChanges([]wsync.Change{change}) })
	return nil
}

func outboxFailureDetail(row sqlcgen.MailOutbox, cause error) string {
	if errors.Is(cause, jobs.ErrLeaseExpired) {
		switch {
		case row.SmtpAcceptedAt != "":
			return "The mail server accepted this email, so it was sent, but Outpost stopped before finishing. Use Retry to finish saving it, or Discard to remove this entry."
		case row.Status == OutboxSending:
			return "Outpost stopped before sending finished, so this email may have been sent. Check your Sent folder before trying again."
		default:
			return "Outpost stopped before sending could start. Use Retry to try again."
		}
	}
	var base string
	switch {
	case row.SmtpAcceptedAt != "":
		base = "The mail server accepted this email, so it was sent, but Outpost could not finish saving it. Use Retry to finish saving it, or Discard to remove this entry."
	case row.Status == OutboxSending:
		base = "Sending did not finish cleanly, so this email may have been sent. Check your Sent folder before trying again."
	default:
		base = "Outpost could not start sending this email. Use Retry to try again."
	}
	detail := ""
	if cause != nil {
		detail = cause.Error()
	}
	if detail == "" {
		detail = row.LastError
	}
	if detail != "" {
		return fmt.Sprintf("%s (%s)", base, detail)
	}
	return base
}

// checkMCPSourceRevokedTx resolves live revocation status for snapshotted MCP
// credentials referenced by pending_approval Mail Outbox rows inside the
// caller's read or write transaction q. A credential is reported revoked when
// its backing mcp_connections or mcp_access_tokens row no longer exists.
func checkMCPSourceRevokedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, refs []MCPSourceRef) (map[MCPSourceRef]bool, error) {
	out := make(map[MCPSourceRef]bool, len(refs))
	for _, ref := range refs {
		switch ref.Kind {
		case MCPSourceKindConnection:
			_, err := q.GetMCPConnectionByWorkspaceAndID(ctx, sqlcgen.GetMCPConnectionByWorkspaceAndIDParams{
				WorkspaceID: workspaceID,
				ID:          ref.ID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				out[ref] = true
			} else if err != nil {
				return nil, err
			}
		case MCPSourceKindToken:
			_, err := q.GetMCPAccessTokenByWorkspaceAndID(ctx, sqlcgen.GetMCPAccessTokenByWorkspaceAndIDParams{
				WorkspaceID: workspaceID,
				ID:          ref.ID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				out[ref] = true
			} else if err != nil {
				return nil, err
			}
		default:
			out[ref] = true
		}
	}
	return out, nil
}
