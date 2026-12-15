package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// ErrOutboxAlreadySent means the message is with the mail server or on its
// way there, so it can no longer be taken back, edited or discarded.
var ErrOutboxAlreadySent = errors.New("This message is already on its way, so it can't be taken back.")

// ErrOutboxCalendar refuses to turn a Calendar invitation, update,
// cancellation or reply back into a draft: Calendar wrote it, not the
// composer, and sending it from a draft would leave the event out of step.
var ErrOutboxCalendar = errors.New("This message was sent from Calendar, so it can't go back to a draft. Retry it or discard it.")

// ErrOutboxBusy means an attempt to send the message is still running, so
// Send now or Retry can't move it for a moment.
var ErrOutboxBusy = errors.New("Outpost is in the middle of an attempt to send this message. Try again in a moment.")

// defaultUndoSendSeconds matches the preference's default.
const (
	defaultUndoSendSeconds = 5
	maxUndoSendSeconds     = 30
)

// outboxDraft is what an Outbox entry keeps of the draft it was sent from,
// threading headers and version included, so Undo and Edit as draft bring all
// of it back.
type outboxDraft struct {
	MailDraftResource
	From          *MailAddress  `json:"from,omitempty"`
	ReplyTo       []MailAddress `json:"reply_to,omitempty"`
	InReplyTo     string        `json:"in_reply_to,omitempty"`
	References    []string      `json:"references,omitempty"`
	DraftVersion  int64         `json:"draft_version,omitempty"`
	SyncedVersion int64         `json:"synced_version,omitempty"`
}

// undoSendDelayTx reads the User's Undo Send delay (mail_undo_send_seconds)
// from the Workspace's preferences.
func undoSendDelayTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (time.Duration, error) {
	seconds := defaultUndoSendSeconds
	row, err := q.GetPreferences(ctx, workspaceID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		return 0, err
	default:
		var doc struct {
			UndoSendSeconds *int `json:"mail_undo_send_seconds"`
		}
		if json.Unmarshal([]byte(row.Document), &doc) == nil && doc.UndoSendSeconds != nil {
			seconds = min(max(*doc.UndoSendSeconds, 0), maxUndoSendSeconds)
		}
	}
	return time.Duration(seconds) * time.Second, nil
}

func sendJobDedupeKey(outboxID string) string { return KindSendMessage + ":" + outboxID }

// outboxForActionTx loads an entry the User is about to act on.
func outboxForActionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID, outboxID string) (sqlcgen.MailOutbox, error) {
	if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	row, err := q.GetMailOutbox(ctx, sqlcgen.GetMailOutboxParams{WorkspaceID: workspaceID, ID: outboxID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrOutboxNotFound
	}
	return row, err
}

// SendOutboxNow sends a held message without waiting out the rest of the
// Undo delay, skips the wait before the next retry, or, for a message that
// failed, hands it to the mail server again (Retry). A failed message the
// mail server already took is not sent again: Retry finishes saving it. A
// message already sending or sent is returned as it is.
func (s *Service) SendOutboxNow(ctx context.Context, workspaceID, userID, outboxID string) (MailOutboxResource, error) {
	if !id.IsValid(id.PrefixMailOutbox, outboxID) {
		return MailOutboxResource{}, ErrOutboxNotFound
	}
	if s.jobs == nil {
		return MailOutboxResource{}, errors.New("mail: job manager unavailable")
	}
	var (
		out    MailOutboxResource
		change *wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := outboxForActionTx(ctx, q, workspaceID, userID, outboxID)
		if err != nil {
			return err
		}
		nowTime := s.clock.Now().UTC()
		now := db.FormatTime(nowTime)
		switch row.Status {
		case OutboxPendingApproval:
			return ErrOutboxPendingApproval
		case OutboxQueued:
			wasScheduled := row.Scheduled
			if updated, err := q.SendMailOutboxNow(ctx, sqlcgen.SendMailOutboxNowParams{Now: now, WorkspaceID: workspaceID, ID: row.ID}); err == nil {
				row = updated
				if wasScheduled && len(row.RawMessage) > 0 {
					updatedRaw := replaceMessageDate(row.RawMessage, nowTime)
					if _, err := q.UpdateMailOutboxRawMessage(ctx, sqlcgen.UpdateMailOutboxRawMessageParams{
						RawMessage: updatedRaw, WorkspaceID: workspaceID, ID: row.ID,
					}); err != nil {
						return err
					}
					row.RawMessage = updatedRaw
				}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		case OutboxFailed:
			// A failed entry the mail server already took is requeued too:
			// its job skips the send and finishes what was left.
			if row, err = q.RequeueFailedMailOutbox(ctx, sqlcgen.RequeueFailedMailOutboxParams{Now: now, WorkspaceID: workspaceID, ID: row.ID}); err != nil {
				return err
			}
			if IsUnsubscribeOutboxKey(row.IdempotencyKey) {
				if unsubID, uerr := q.RequeueMailUnsubscribeByOutboxID(ctx, sqlcgen.RequeueMailUnsubscribeByOutboxIDParams{
					UpdatedAt:   now,
					WorkspaceID: workspaceID,
					OutboxID:    row.ID,
				}); uerr == nil {
					if uch, cerr := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, unsubID, row.MailAccountID, wsync.OpUpsert); cerr != nil {
						return cerr
					} else {
						db.AfterCommit(ctx, func() { s.notifyChanges([]wsync.Change{uch}) })
					}
				} else if !errors.Is(uerr, sql.ErrNoRows) {
					return uerr
				}
			}
		default:
			out = outboxFromRow(row)
			return nil
		}
		payload, err := json.Marshal(sendMessagePayload{OutboxID: row.ID})
		if err != nil {
			return err
		}
		// A queued entry already has its job, which only moves forward; a
		// failed one gets a fresh job with a full set of retries.
		job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        KindSendMessage,
			DedupeKey:   sendJobDedupeKey(row.ID),
			Payload:     payload,
			MaxAttempts: sendJobMaxAttempts,
			RunAt:       nowTime,
		})
		if err != nil {
			return err
		}
		// A running job can't be moved: it is mid-attempt, or it just failed
		// the entry or set it to retry and is about to end or wait out its
		// backoff. Requeuing a failed entry then would leave it waiting on a
		// job about to end, and a queued one would keep its backoff, so this
		// rolls back and the User tries again in a moment.
		if job.Status == jobs.StatusRunning {
			return ErrOutboxBusy
		}
		if err := s.jobs.RunNowTx(ctx, q, workspaceID, sendJobDedupeKey(row.ID)); err != nil {
			return err
		}
		c, err := s.appendOutboxChangeTx(ctx, q, row)
		if err != nil {
			return err
		}
		change = &c
		out = outboxFromRow(row)
		return nil
	})
	if err != nil {
		return MailOutboxResource{}, err
	}
	if change != nil {
		s.notifyChanges([]wsync.Change{*change})
	}
	return out, nil
}

// UndoSend takes back a message the mail server does not have yet, during
// its Undo delay, while it waits to retry, or after it failed, and turns it
// back into the draft it was sent from, under the same ID.
func (s *Service) UndoSend(ctx context.Context, workspaceID, userID, outboxID string) (MailDraftResource, error) {
	var out MailDraftResource
	changes, err := s.removeOutbox(ctx, workspaceID, userID, outboxID, false, func(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.MailOutbox) ([]wsync.Change, error) {
		if IsCalendarOutboxKey(row.IdempotencyKey) {
			return nil, ErrOutboxCalendar
		}
		if IsUnsubscribeOutboxKey(row.IdempotencyKey) {
			return nil, ErrOutboxUnsubscribe
		}
		var saved outboxDraft
		if err := json.Unmarshal([]byte(row.DraftJson), &saved); err != nil {
			return nil, err
		}
		refs := saved.References
		if refs == nil {
			refs = []string{}
		}
		refsJSON, err := json.Marshal(refs)
		if err != nil {
			return nil, err
		}
		now := db.FormatTime(s.clock.Now().UTC())
		draftID := row.DraftID
		if !id.IsValid(id.PrefixMailDraft, draftID) {
			// An Outbox entry created without a composer draft still restores
			// under a valid draft ID instead of "".
			var idErr error
			if draftID, idErr = id.New(id.PrefixMailDraft); idErr != nil {
				return nil, idErr
			}
			if saved.Subject == "" {
				saved.Subject = row.Subject
			}
			if len(saved.To) == 0 && len(saved.Cc) == 0 && len(saved.Bcc) == 0 {
				var rcpts []string
				if json.Unmarshal([]byte(row.RecipientsJson), &rcpts) == nil {
					for _, addr := range rcpts {
						if addr != "" {
							saved.To = append(saved.To, MailAddress{Address: addr})
						}
					}
				}
			}
		}
		bodyText, snippet := draftBodyText(saved.PlainText, saved.BodyHTML, saved.BodyText)
		restoredVersion := saved.DraftVersion + 1
		syncedVersion := saved.SyncedVersion
		needsSync := true
		if row.RemoteDraftAccountID == row.MailAccountID &&
			(row.RemoteDraftUid > 0 || row.RemoteDraftMessageID != "") &&
			saved.SyncedVersion >= saved.DraftVersion {
			// The remote copy already matches what was sent and was kept
			// intact during the Undo delay; no redundant re-append needed.
			syncedVersion = restoredVersion
			needsSync = false
		}
		threadID := saved.ThreadID
		if threadID != "" {
			var terr error
			if threadID, terr = resolveThreadAliasTx(ctx, q, workspaceID, threadID); terr != nil {
				return nil, terr
			}
		} else if saved.SourceMessageID != "" {
			if srcMsg, merr := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: workspaceID, ID: saved.SourceMessageID}); merr == nil && srcMsg.ThreadID != "" {
				var terr error
				if threadID, terr = resolveThreadAliasTx(ctx, q, workspaceID, srcMsg.ThreadID); terr != nil {
					return nil, terr
				}
			} else if merr != nil && !errors.Is(merr, sql.ErrNoRows) {
				return nil, merr
			}
		}
		if threadID == "" && (saved.InReplyTo != "" || len(refs) > 0) {
			var terr error
			if _, threadID, terr = resolveDraftThreadByHeadersTx(ctx, q, workspaceID, row.MailAccountID, "", saved.InReplyTo, refs); terr != nil {
				return nil, terr
			}
		}
		restoredFollowUpJSON := row.FollowUpJson
		if restoredFollowUpJSON == "" && saved.FollowUp != nil {
			restoredFollowUpJSON = encodeFollowUpSpec(saved.FollowUp)
		}
		fuChanges, err := s.cancelFollowUpByOutboxTx(ctx, q, workspaceID, row.ID, now)
		if err != nil {
			return nil, err
		}
		draft, err := q.RestoreMailDraft(ctx, sqlcgen.RestoreMailDraftParams{
			ID:                draftID,
			WorkspaceID:       workspaceID,
			MailAccountID:     row.MailAccountID,
			ToJson:            encodeAddressList(saved.To),
			CcJson:            encodeAddressList(saved.Cc),
			BccJson:           encodeAddressList(saved.Bcc),
			Subject:           saved.Subject,
			BodyHtml:          saved.BodyHTML,
			BodyText:          bodyText,
			Snippet:           snippet,
			InReplyTo:         saved.InReplyTo,
			ReferencesJson:    string(refsJSON),
			SourceMessageID:   saved.SourceMessageID,
			SourceKind:        saved.SourceKind,
			QuoteHtml:         cleanQuoteHTML(saved.QuoteHTML),
			SyncedVersion:     syncedVersion,
			RemoteAccountID:   row.RemoteDraftAccountID,
			RemoteFolderName:  row.RemoteDraftFolder,
			RemoteUidvalidity: row.RemoteDraftUidvalidity,
			RemoteUid:         row.RemoteDraftUid,
			RemoteMessageID:   row.RemoteDraftMessageID,
			// An append that may have landed while the message sat in the
			// Outbox: the next sync deletes it before appending a new copy.
			PendingSyncMessageID: row.RemoteDraftPendingMessageID,
			PlainText:            saved.PlainText,
			IdentityID:           saved.IdentityID,
			ThreadID:             threadID,
			CalendarInviteJson:   encodeCalendarInvite(saved.CalendarInvite),
			FollowUpJson:         restoredFollowUpJSON,
			Version:              restoredVersion,
			CreatedAt:            orNow(saved.CreatedAt, now),
			UpdatedAt:            now,
		})
		if err != nil {
			return nil, err
		}
		if needsSync {
			if err := s.enqueueDraftSyncTx(ctx, q, workspaceID, draft.ID); err != nil {
				return nil, err
			}
		}
		if err := syncThreadDraftBumpTx(ctx, q, workspaceID, draft.ThreadID); err != nil {
			return nil, err
		}
		if out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(draft)); err != nil {
			return nil, err
		}
		if row.Status == OutboxPendingApproval {
			auditMeta := map[string]any{
				"draft_id":        draft.ID,
				"mail_account_id": row.MailAccountID,
			}
			if saved.IdentityID != "" {
				auditMeta["identity_id"] = saved.IdentityID
			}
			if row.McpSourceKind != "" {
				auditMeta["mcp_source_kind"] = row.McpSourceKind
			}
			if row.McpSourceID != "" {
				auditMeta["mcp_source_id"] = row.McpSourceID
			}
			if err := insertMCPOutboxAuditTx(ctx, q, now, workspaceID, userID, AuditActionMCPOutboxEdited, row.ID, httpx.ClientInfoFromContext(ctx).IP, auditMeta); err != nil {
				return nil, err
			}
		}
		change, err := s.appendDraftChangeTx(ctx, q, workspaceID, draft.ID, draft.ThreadID, out.ETag, wsync.OpUpsert)
		if err != nil {
			return nil, err
		}
		return append([]wsync.Change{change}, fuChanges...), nil
	})
	if err != nil {
		return MailDraftResource{}, err
	}
	s.notifyChanges(changes)
	return out, nil
}

// DiscardOutbox drops a message the mail server does not have yet, or a
// failed entry for one it already took. No draft is kept, and any remote
// copy of the draft is queued for removal.
func (s *Service) DiscardOutbox(ctx context.Context, workspaceID, userID, outboxID string) error {
	changes, err := s.removeOutbox(ctx, workspaceID, userID, outboxID, true, func(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.MailOutbox) ([]wsync.Change, error) {
		if row.RemoteDraftAccountID != "" && (row.RemoteDraftUid > 0 || row.RemoteDraftMessageID != "") {
			if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, row.RemoteDraftAccountID, row.RemoteDraftFolder, row.RemoteDraftUidvalidity, row.RemoteDraftUid, row.RemoteDraftMessageID); err != nil {
				return nil, err
			}
			if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, row.RemoteDraftAccountID); err != nil {
				return nil, err
			}
		}
		if row.RemoteDraftPendingMessageID != "" {
			if df, ok, err := findDraftsFolderForAccount(ctx, q, workspaceID, row.MailAccountID); err != nil {
				return nil, err
			} else if ok {
				if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, row.MailAccountID, df.ImapName, 0, 0, row.RemoteDraftPendingMessageID); err != nil {
					return nil, err
				}
				if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, row.MailAccountID); err != nil {
					return nil, err
				}
			}
		}
		if row.Status == OutboxPendingApproval {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			auditMeta := map[string]any{
				"mail_account_id": row.MailAccountID,
			}
			if row.McpSourceKind != "" {
				auditMeta["mcp_source_kind"] = row.McpSourceKind
			}
			if row.McpSourceID != "" {
				auditMeta["mcp_source_id"] = row.McpSourceID
			}
			if err := insertMCPOutboxAuditTx(ctx, q, nowStr, workspaceID, userID, AuditActionMCPOutboxDiscarded, row.ID, httpx.ClientInfoFromContext(ctx).IP, auditMeta); err != nil {
				return nil, err
			}
		}
		var extraChanges []wsync.Change
		if fuChanges, ferr := s.cancelFollowUpByOutboxTx(ctx, q, workspaceID, row.ID, db.FormatTime(s.clock.Now().UTC())); ferr != nil {
			return nil, ferr
		} else if len(fuChanges) > 0 {
			extraChanges = append(extraChanges, fuChanges...)
		}
		if IsUnsubscribeOutboxKey(row.IdempotencyKey) {
			if unsubID, uerr := q.DeletePendingMailUnsubscribeByOutboxID(ctx, sqlcgen.DeletePendingMailUnsubscribeByOutboxIDParams{
				WorkspaceID: workspaceID,
				OutboxID:    row.ID,
			}); uerr == nil {
				uch, cerr := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, unsubID, row.MailAccountID, wsync.OpDelete)
				if cerr != nil {
					return nil, cerr
				}
				extraChanges = append(extraChanges, uch)
			} else if !errors.Is(uerr, sql.ErrNoRows) {
				return nil, uerr
			}
		}
		return extraChanges, nil
	})
	if err != nil {
		return err
	}
	s.notifyChanges(changes)
	return nil
}

// removeOutbox deletes an entry the mail server does not have and cancels
// its queued job, and runs then in the same transaction. The delete is conditional,
// so it and the send job's own status change never both win: either the
// entry goes and the job finds nothing to send, or the job marked it sending
// first and this returns ErrOutboxAlreadySent.
func (s *Service) removeOutbox(
	ctx context.Context, workspaceID, userID, outboxID string, discard bool,
	then func(context.Context, *sqlcgen.Queries, sqlcgen.MailOutbox) ([]wsync.Change, error),
) ([]wsync.Change, error) {
	if !id.IsValid(id.PrefixMailOutbox, outboxID) {
		return nil, ErrOutboxNotFound
	}
	if s.jobs == nil {
		return nil, errors.New("mail: job manager unavailable")
	}
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		current, err := outboxForActionTx(ctx, q, workspaceID, userID, outboxID)
		if err != nil {
			return err
		}
		// then runs first, so a draft Undo brings back exists before the
		// entry goes and the draft's stored files are kept. If the delete
		// below loses to the send job, the whole transaction rolls back.
		var more []wsync.Change
		if then != nil {
			if more, err = then(ctx, q, current); err != nil {
				return err
			}
		}
		var row sqlcgen.MailOutbox
		if discard {
			row, err = q.DeleteDiscardableMailOutbox(ctx, sqlcgen.DeleteDiscardableMailOutboxParams{WorkspaceID: workspaceID, ID: outboxID})
		} else {
			row, err = q.DeleteUnsentMailOutbox(ctx, sqlcgen.DeleteUnsentMailOutboxParams{WorkspaceID: workspaceID, ID: outboxID})
		}
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOutboxAlreadySent
		}
		if err != nil {
			return err
		}
		if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, sendJobDedupeKey(row.ID)); err != nil {
			return err
		}
		change, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID: workspaceID, Pillar: "mail", ResourceType: "mail_outbox", ResourceID: row.ID, Op: wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		changes = append([]wsync.Change{change}, more...)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return changes, nil
}

func orNow(value, now string) string {
	if value == "" {
		return now
	}
	return value
}
