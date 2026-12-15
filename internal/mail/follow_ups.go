package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail/threading"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindWakeFollowUp transitions a pending Follow-up Reminder to due at its
	// scheduled remind_at time.
	KindWakeFollowUp = "mail.wake_follow_up"

	followUpWakeMaxAttempts = 20

	FollowUpStatusPending   = "pending"
	FollowUpStatusDue       = "due"
	FollowUpStatusDone      = "done"
	FollowUpStatusCancelled = "cancelled"

	FollowUpPreset2Days = "2d"
	FollowUpPreset3Days = "3d"
	FollowUpPreset1Week = "1w"
)

var (
	// ErrFollowUpNotFound indicates no Follow-up Reminder with the given ID exists in the Workspace.
	ErrFollowUpNotFound = errors.New("Follow-up reminder not found.")
	// ErrFollowUpInvalid indicates malformed follow-up parameters.
	ErrFollowUpInvalid = errors.New("Invalid follow-up reminder.")
	// ErrFollowUpTimePassed rejects a reminder time that is not in the future.
	ErrFollowUpTimePassed = errors.New("Pick a follow-up time in the future.")
	// ErrFollowUpTimeBeforeDeliverAt rejects a fixed follow-up time that is not after a Scheduled Send's deliver_at.
	ErrFollowUpTimeBeforeDeliverAt = errors.New("Pick a follow-up time after the scheduled send time.")
	// ErrFollowUpNotSentMessage rejects retroactive follow-ups on drafts, trashed/spam, or non-sent messages.
	ErrFollowUpNotSentMessage = errors.New("Follow-up reminders can only be set on sent messages.")
	// ErrFollowUpNotActive rejects state transitions on already completed or cancelled follow-ups.
	ErrFollowUpNotActive = errors.New("This follow-up reminder is no longer active.")
)

// MailFollowUpSpec configures an opt-in Follow-up Reminder on a draft or
// send/schedule request. Set either Preset (relative to send / deliver_at)
// or RemindAt (fixed RFC 3339 time), never both.
type MailFollowUpSpec struct {
	Preset   string     `json:"preset,omitempty" enum:"2d,3d,1w" doc:"Relative follow-up offset (2d, 3d, 1w), computed from actual send time or Scheduled Send deliver_at. Mutually exclusive with remind_at."`
	RemindAt *time.Time `json:"remind_at,omitempty" doc:"Fixed RFC 3339 follow-up reminder time. Must be after send time (or after deliver_at on Scheduled Send). Mutually exclusive with preset."`
}

// OptionalMailFollowUpSpec distinguishes an omitted follow_up field on draft
// update or send (Set == false: preserve existing value) from an explicit null
// (Set == true, Value == nil: clear) or a follow-up spec object (Set == true,
// Value != nil: set/replace).
type OptionalMailFollowUpSpec struct {
	Set   bool
	Value *MailFollowUpSpec
}

func (o *OptionalMailFollowUpSpec) UnmarshalJSON(data []byte) error {
	o.Set = true
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		o.Value = nil
		return nil
	}
	var spec MailFollowUpSpec
	if err := json.Unmarshal(data, &spec); err != nil {
		return err
	}
	o.Value = &spec
	return nil
}

func (OptionalMailFollowUpSpec) Schema(r huma.Registry) *huma.Schema {
	ref := r.Schema(reflect.TypeFor[MailFollowUpSpec](), true, "")
	return &huma.Schema{
		OneOf: []*huma.Schema{
			ref,
			{Type: "null"},
		},
		Description: "Optional Follow-up Reminder to arm when this message is sent. Omit to keep the existing follow-up on update/send; send null to clear it.",
	}
}

// MailActiveFollowUp summarizes an active (pending or due) Follow-up Reminder
// attached to a conversation or sent message detail view.
type MailActiveFollowUp struct {
	ID            string `json:"id" doc:"Follow-up Reminder identifier (mfu_...)."`
	ThreadID      string `json:"thread_id,omitempty" doc:"Conversation identifier (thr_...), empty while a brand-new IMAP Sent copy has not synced yet."`
	SentMessageID string `json:"sent_message_id,omitempty" doc:"Sent message identifier (msg_...), empty until the Sent copy is stored."`
	RemindAt      string `json:"remind_at" doc:"RFC 3339 UTC timestamp when the reminder becomes due."`
	Status        string `json:"status" enum:"pending,due" doc:"Active status: pending (waiting) or due."`
}

// MailFollowUpResource is one Follow-up Reminder returned by /api/v1/mail/follow-ups.
type MailFollowUpResource struct {
	ID              string        `json:"id" doc:"Follow-up Reminder identifier (mfu_...)."`
	AccountID       string        `json:"account_id" doc:"Mail Account identifier (mac_...)."`
	ThreadID        string        `json:"thread_id,omitempty" doc:"Conversation identifier (thr_...), empty until the Sent copy syncs for brand-new IMAP sends."`
	SentMessageID   string        `json:"sent_message_id,omitempty" doc:"Sent message identifier (msg_...), empty until the Sent copy is stored."`
	MessageIDHeader string        `json:"message_id_header,omitempty" doc:"Normalized RFC 5322 Message-ID of the sent email."`
	OutboxID        string        `json:"outbox_id,omitempty" doc:"Outbox identifier (obx_...) when armed from Compose."`
	RemindAt        string        `json:"remind_at" doc:"RFC 3339 UTC timestamp when the reminder becomes due."`
	Status          string        `json:"status" enum:"pending,due,done,cancelled" doc:"Reminder status: pending, due, done, or cancelled."`
	NotifiedAt      string        `json:"notified_at,omitempty" doc:"RFC 3339 UTC timestamp when a notification was sent, if any."`
	Subject         string        `json:"subject,omitempty" doc:"Subject of the tracked sent email."`
	Snippet         string        `json:"snippet,omitempty" doc:"Short plain-text preview of the tracked sent email."`
	To              []MailAddress `json:"to" nullable:"false" doc:"Primary recipients of the tracked sent email."`
	SentAt          string        `json:"sent_at,omitempty" doc:"When the tracked email was sent."`
	CreatedAt       string        `json:"created_at"`
	UpdatedAt       string        `json:"updated_at"`
}

// MailFollowUpCounts totals active Due and Waiting Follow-up Reminders.
// Aliased to sse.MailFollowUpCounts so HTTP and SSE share one OpenAPI schema.
type MailFollowUpCounts = sse.MailFollowUpCounts

// MailFollowUpListResponse groups active Follow-up Reminders into Due and Waiting.
type MailFollowUpListResponse struct {
	Due          []MailFollowUpResource `json:"due" nullable:"false" doc:"Due Follow-up Reminders, oldest due first."`
	Waiting      []MailFollowUpResource `json:"waiting" nullable:"false" doc:"Pending Follow-up Reminders waiting for a reply, soonest first."`
	DueCount     int64                  `json:"due_count" doc:"Total Due Follow-up Reminders in scope."`
	WaitingCount int64                  `json:"waiting_count" doc:"Total Waiting Follow-up Reminders in scope."`
}

// CreateFollowUpParams names a sent message and when to follow up if no reply arrives.
type CreateFollowUpParams struct {
	MessageID string
	RemindAt  time.Time
}

// wakeFollowUpPayload identifies one Follow-up Reminder and the exact remind_at
// it was scheduled for. A job whose remind_at no longer matches (rescheduled,
// done, cancelled, or account removed) completes quietly as a no-op.
type wakeFollowUpPayload struct {
	FollowUpID string `json:"follow_up_id"`
	AccountID  string `json:"account_id"`
	RemindAt   string `json:"remind_at"`
}

func normalizeFollowUpSpec(spec *MailFollowUpSpec, baseErr error) (*MailFollowUpSpec, error) {
	if spec == nil {
		return nil, nil
	}
	preset := strings.TrimSpace(spec.Preset)
	hasPreset := preset != ""
	hasRemindAt := spec.RemindAt != nil && !spec.RemindAt.IsZero()
	if hasPreset == hasRemindAt {
		return nil, fmt.Errorf("%w: follow_up must set either preset or remind_at, not both", baseErr)
	}
	if hasPreset {
		switch preset {
		case FollowUpPreset2Days, FollowUpPreset3Days, FollowUpPreset1Week:
		default:
			return nil, fmt.Errorf("%w: unsupported follow_up preset %q", baseErr, preset)
		}
		return &MailFollowUpSpec{Preset: preset}, nil
	}
	t := spec.RemindAt.UTC()
	return &MailFollowUpSpec{RemindAt: &t}, nil
}

func encodeFollowUpSpec(spec *MailFollowUpSpec) string {
	if spec == nil {
		return ""
	}
	b, err := json.Marshal(spec)
	if err != nil {
		return ""
	}
	return string(b)
}

func decodeFollowUpSpec(raw string) *MailFollowUpSpec {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var spec MailFollowUpSpec
	if err := json.Unmarshal([]byte(raw), &spec); err != nil {
		return nil
	}
	norm, err := normalizeFollowUpSpec(&spec, ErrFollowUpInvalid)
	if err != nil {
		return nil
	}
	return norm
}

func validateFollowUpForDelivery(spec *MailFollowUpSpec, deliverAt, now time.Time, scheduled bool) error {
	if spec == nil {
		return nil
	}
	if spec.RemindAt == nil {
		return nil
	}
	target := spec.RemindAt.UTC()
	if scheduled {
		if !target.After(deliverAt.UTC()) {
			return ErrFollowUpTimeBeforeDeliverAt
		}
		return nil
	}
	if !target.After(now.UTC()) {
		return ErrFollowUpTimePassed
	}
	return nil
}

func computeFollowUpRemindAt(spec MailFollowUpSpec, baseTime time.Time) (time.Time, error) {
	if spec.RemindAt != nil && !spec.RemindAt.IsZero() {
		return spec.RemindAt.UTC(), nil
	}
	base := baseTime.UTC()
	switch spec.Preset {
	case FollowUpPreset2Days:
		return base.Add(48 * time.Hour), nil
	case FollowUpPreset3Days:
		return base.Add(72 * time.Hour), nil
	case FollowUpPreset1Week:
		return base.Add(7 * 24 * time.Hour), nil
	default:
		return time.Time{}, fmt.Errorf("%w: unsupported follow_up preset %q", ErrFollowUpInvalid, spec.Preset)
	}
}

func followUpWakeJobKey(followUpID, remindAt string) string {
	return KindWakeFollowUp + ":" + followUpID + ":" + remindAt
}

func formatFollowUpTimeRFC3339(ts string) string {
	if ts == "" {
		return ""
	}
	if t, err := time.Parse(db.TimestampFormat, ts); err == nil {
		return t.UTC().Format(time.RFC3339)
	}
	return ts
}

func truncateDBTimestampToSecond(ts string) string {
	if len(ts) >= 19 {
		return ts[:19] + ".000000Z"
	}
	return ts
}

func activeFollowUpFromRow(row sqlcgen.MailFollowUp) *MailActiveFollowUp {
	return &MailActiveFollowUp{
		ID:            row.ID,
		ThreadID:      row.ThreadID,
		SentMessageID: row.SentMessageID,
		RemindAt:      formatFollowUpTimeRFC3339(row.RemindAt),
		Status:        row.Status,
	}
}

func (s *Service) registerFollowUpJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindWakeFollowUp, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runWakeFollowUpJob))
}

func (s *Service) scheduleFollowUpWakeTx(ctx context.Context, q *sqlcgen.Queries, fu sqlcgen.MailFollowUp) error {
	if s.jobs == nil {
		return nil
	}
	runAt, err := time.Parse(db.TimestampFormat, fu.RemindAt)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(wakeFollowUpPayload{
		FollowUpID: fu.ID,
		AccountID:  fu.MailAccountID,
		RemindAt:   fu.RemindAt,
	})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: fu.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindWakeFollowUp,
		DedupeKey:   followUpWakeJobKey(fu.ID, fu.RemindAt),
		Payload:     raw,
		MaxAttempts: followUpWakeMaxAttempts,
		RunAt:       runAt,
	})
	return err
}

func (s *Service) cancelFollowUpWakeTx(ctx context.Context, q *sqlcgen.Queries, fu sqlcgen.MailFollowUp) error {
	if s.jobs == nil {
		return nil
	}
	return s.jobs.CancelQueuedTx(ctx, q, fu.WorkspaceID, followUpWakeJobKey(fu.ID, fu.RemindAt))
}

func (s *Service) appendFollowUpChangeTx(ctx context.Context, q *sqlcgen.Queries, fu sqlcgen.MailFollowUp, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  fu.WorkspaceID,
		Pillar:       "mail",
		ResourceType: "mail_follow_up",
		ResourceID:   fu.ID,
		ParentID:     fu.MailAccountID,
		Op:           op,
	})
}

func (s *Service) publishFollowUpCounts(ctx context.Context, workspaceID, accountID string) {
	if s.sse == nil || workspaceID == "" {
		return
	}
	readCtx := ctx
	if readCtx == nil || readCtx.Err() != nil {
		readCtx = context.Background()
	}
	row, err := s.store.Queries().CountActiveMailFollowUps(readCtx, sqlcgen.CountActiveMailFollowUpsParams{
		WorkspaceID: workspaceID,
		AccountID:   "",
	})
	if err != nil {
		return
	}
	s.sse.PublishMailCountsUpdated(workspaceID, sse.MailCountsUpdatedEvent{
		AccountID: accountID,
		Folders:   []sse.MailFolderCounts{},
		FollowUps: &sse.MailFollowUpCounts{
			DueCount:     row.DueCount,
			WaitingCount: row.WaitingCount,
		},
	})
}

// runWakeFollowUpJob transitions one pending Follow-up Reminder to due when
// remind_at arrives, emits additive mail.counts_updated.follow_ups and
// item.changed (mail_follow_up) without bumping mail_accounts.version, and
// invokes the optional OnFollowUpDue callback post-commit.
func (s *Service) runWakeFollowUpJob(ctx context.Context, rc jobs.RunContext) error {
	var p wakeFollowUpPayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil || p.FollowUpID == "" || p.RemindAt == "" {
		return jobs.Permanent(errors.New("invalid wake follow-up payload"))
	}
	ws := rc.Job.WorkspaceID

	s.mu.Lock()
	hook := s.beforeWakeFollowUp
	s.mu.Unlock()
	if hook != nil {
		if err := hook(ctx, ws, p.FollowUpID, p.AccountID); err != nil {
			return err
		}
	}

	var (
		transitioned bool
		change       wsync.Change
		dueEv        FollowUpDueEvent
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		transitioned = false
		fu, err := q.GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{WorkspaceID: ws, ID: p.FollowUpID})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (fu.Status != FollowUpStatusPending || fu.RemindAt != p.RemindAt)) {
			// Completed, cancelled, already due, rescheduled, or account removed.
			return rc.CompleteTx(ctx, q, nil)
		}
		if err != nil {
			return err
		}
		acct, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: ws, ID: fu.MailAccountID})
		if errors.Is(err, sql.ErrNoRows) {
			return rc.CompleteTx(ctx, q, nil)
		}
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		if fu.RemindAt > nowStr {
			// Backward clock jump: park the job back at remind_at without firing early.
			if err := rc.CompleteTx(ctx, q, nil); err != nil {
				return err
			}
			return s.scheduleFollowUpWakeTx(ctx, q, fu)
		}
		if acct.UserStatus != "active" {
			// Suspended User: do not fire while no one can sign in; retry later.
			if err := rc.CompleteTx(ctx, q, nil); err != nil {
				return err
			}
			if s.jobs != nil {
				raw, merr := json.Marshal(p)
				if merr != nil {
					return merr
				}
				_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
					WorkspaceID: ws,
					Pool:        jobs.PoolIO,
					Kind:        KindWakeFollowUp,
					DedupeKey:   followUpWakeJobKey(fu.ID, fu.RemindAt),
					Payload:     raw,
					MaxAttempts: followUpWakeMaxAttempts,
					RunAt:       now.Add(wakeRetryDelay),
				})
				return err
			}
			return nil
		}
		updated, err := q.MarkMailFollowUpDue(ctx, sqlcgen.MarkMailFollowUpDueParams{
			UpdatedAt:   nowStr,
			WorkspaceID: ws,
			ID:          fu.ID,
			RemindAt:    p.RemindAt,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return rc.CompleteTx(ctx, q, nil)
		}
		if err != nil {
			return err
		}
		ch, err := s.appendFollowUpChangeTx(ctx, q, updated, wsync.OpUpsert)
		if err != nil {
			return err
		}
		if err := rc.CompleteTx(ctx, q, nil); err != nil {
			return err
		}
		transitioned = true
		change = ch
		dueEv = FollowUpDueEvent{
			WorkspaceID:   ws,
			UserID:        acct.UserID,
			AccountID:     updated.MailAccountID,
			FollowUpID:    updated.ID,
			ThreadID:      updated.ThreadID,
			SentMessageID: updated.SentMessageID,
			RemindAt:      formatFollowUpTimeRFC3339(updated.RemindAt),
		}
		return nil
	})
	if err != nil {
		return err
	}
	if transitioned {
		s.notifyChanges([]wsync.Change{change})
		s.publishFollowUpCounts(ctx, ws, dueEv.AccountID)
		s.emitFollowUpDue(ctx, dueEv)
	}
	return nil
}

// createFollowUpOnSMTPAcceptTx creates the mail_follow_ups row and enqueues
// mail.wake_follow_up inside the SMTP-acceptance commit transaction.
func (s *Service) createFollowUpOnSMTPAcceptTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.MailOutbox, acceptedAt time.Time, nowStr string) error {
	spec := decodeFollowUpSpec(row.FollowUpJson)
	if spec == nil {
		return nil
	}
	if _, err := q.GetMailFollowUpByOutboxID(ctx, sqlcgen.GetMailFollowUpByOutboxIDParams{
		WorkspaceID: row.WorkspaceID,
		OutboxID:    row.ID,
	}); err == nil {
		return nil // already created for this Outbox entry
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	baseTime := acceptedAt.UTC()
	if row.DeliverAt != "" {
		if d, err := time.Parse(db.TimestampFormat, row.DeliverAt); err == nil {
			baseTime = d.UTC()
		}
	}
	remindAt, err := computeFollowUpRemindAt(*spec, baseTime)
	if err != nil {
		return err
	}

	// Resolve thread_id immediately when replying to an existing thread; leave
	// empty for brand-new IMAP sends until the Sent copy syncs (or POP3 local
	// Sent save links it right after).
	threadID := ""
	if row.DraftJson != "" && row.DraftJson != "{}" {
		var saved outboxDraft
		if json.Unmarshal([]byte(row.DraftJson), &saved) == nil {
			if saved.ThreadID != "" {
				if resolved, err := resolveThreadAliasTx(ctx, q, row.WorkspaceID, saved.ThreadID); err != nil {
					return err
				} else {
					threadID = resolved
				}
			} else if saved.SourceMessageID != "" {
				if srcMsg, merr := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
					WorkspaceID: row.WorkspaceID,
					ID:          saved.SourceMessageID,
				}); merr == nil && srcMsg.ThreadID != "" {
					if resolved, err := resolveThreadAliasTx(ctx, q, row.WorkspaceID, srcMsg.ThreadID); err != nil {
						return err
					} else {
						threadID = resolved
					}
				} else if merr != nil && !errors.Is(merr, sql.ErrNoRows) {
					return merr
				}
			}
			if threadID == "" && (saved.InReplyTo != "" || len(saved.References) > 0) {
				if _, resolved, err := resolveDraftThreadByHeadersTx(ctx, q, row.WorkspaceID, row.MailAccountID, "", saved.InReplyTo, saved.References); err != nil {
					return err
				} else {
					threadID = resolved
				}
			}
		}
	}

	var changes []wsync.Change
	if threadID != "" {
		// At most one active follow-up per resolved thread: supersede any prior active reminder.
		prev, err := q.GetActiveMailFollowUpByThread(ctx, sqlcgen.GetActiveMailFollowUpByThreadParams{
			WorkspaceID: row.WorkspaceID,
			ThreadID:    threadID,
		})
		if err == nil {
			if err := s.cancelFollowUpWakeTx(ctx, q, prev); err != nil {
				return err
			}
			cancelled, cerr := q.CancelMailFollowUp(ctx, sqlcgen.CancelMailFollowUpParams{
				UpdatedAt:   nowStr,
				WorkspaceID: row.WorkspaceID,
				ID:          prev.ID,
			})
			if cerr != nil && !errors.Is(cerr, sql.ErrNoRows) {
				return cerr
			}
			if cerr == nil {
				ch, aerr := s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
				if aerr != nil {
					return aerr
				}
				changes = append(changes, ch)
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}

	fuID, err := id.New(id.PrefixMailFollowUp)
	if err != nil {
		return err
	}
	fu, err := q.CreateMailFollowUp(ctx, sqlcgen.CreateMailFollowUpParams{
		ID:              fuID,
		WorkspaceID:     row.WorkspaceID,
		MailAccountID:   row.MailAccountID,
		ThreadID:        threadID,
		SentMessageID:   "",
		MessageIDHeader: threading.Normalize(row.MessageIDHeader),
		OutboxID:        row.ID,
		RemindAt:        db.FormatTime(remindAt),
		Status:          FollowUpStatusPending,
		NotifiedAt:      "",
		CreatedAt:       nowStr,
		UpdatedAt:       nowStr,
	})
	if err != nil {
		return err
	}
	if err := s.scheduleFollowUpWakeTx(ctx, q, fu); err != nil {
		return err
	}
	ch, err := s.appendFollowUpChangeTx(ctx, q, fu, wsync.OpUpsert)
	if err != nil {
		return err
	}
	changes = append(changes, ch)
	ws := row.WorkspaceID
	acctID := row.MailAccountID
	db.AfterCommit(ctx, func() {
		s.notifyChanges(changes)
		s.publishFollowUpCounts(ctx, ws, acctID)
	})
	return nil
}

// cancelFollowUpByOutboxTx cancels any active follow-up linked to outboxID
// (defensive cleanup on Undo Send or Discard Outbox).
func (s *Service) cancelFollowUpByOutboxTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, outboxID, nowStr string) ([]wsync.Change, error) {
	if outboxID == "" {
		return nil, nil
	}
	existing, err := q.GetMailFollowUpByOutboxID(ctx, sqlcgen.GetMailFollowUpByOutboxIDParams{
		WorkspaceID: workspaceID,
		OutboxID:    outboxID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if existing.Status != FollowUpStatusPending && existing.Status != FollowUpStatusDue {
		return nil, nil
	}
	if err := s.cancelFollowUpWakeTx(ctx, q, existing); err != nil {
		return nil, err
	}
	cancelled, err := q.CancelMailFollowUpByOutboxID(ctx, sqlcgen.CancelMailFollowUpByOutboxIDParams{
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		OutboxID:    outboxID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ch, err := s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
	if err != nil {
		return nil, err
	}
	acctID := cancelled.MailAccountID
	db.AfterCommit(ctx, func() {
		s.publishFollowUpCounts(ctx, workspaceID, acctID)
	})
	return []wsync.Change{ch}, nil
}

// linkSentFollowUpsTx links thread_id and sent_message_id onto any active
// (pending/due) Follow-up Reminders whose message_id_header matches newly
// stored Sent messages (IMAP Sent sync or POP3 local Sent save).
func (s *Service) linkSentFollowUpsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, storedMessageIDs []string, nowStr string) error {
	if len(storedMessageIDs) == 0 {
		return nil
	}
	byNormMsgID := map[string]sqlcgen.ListMailMessagesForFollowUpRow{}
	var normIDs []string
	for _, chunk := range chunks(storedMessageIDs) {
		rows, err := q.ListMailMessagesForFollowUp(ctx, sqlcgen.ListMailMessagesForFollowUpParams{
			WorkspaceID: workspaceID,
			Ids:         chunk,
		})
		if err != nil {
			return err
		}
		for _, m := range rows {
			norm := threading.Normalize(m.MessageIDHeader)
			if norm == "" {
				continue
			}
			if _, seen := byNormMsgID[norm]; !seen {
				byNormMsgID[norm] = m
				normIDs = append(normIDs, norm)
			}
		}
	}
	if len(normIDs) == 0 {
		return nil
	}

	var (
		changes       []wsync.Change
		countsChanged bool
	)
	for _, chunk := range chunks(normIDs) {
		fus, err := q.ListActiveMailFollowUpsByAccountMessageIDs(ctx, sqlcgen.ListActiveMailFollowUpsByAccountMessageIDsParams{
			WorkspaceID:      workspaceID,
			MailAccountID:    accountID,
			MessageIDHeaders: chunk,
		})
		if err != nil {
			return err
		}
		for _, fu := range fus {
			msg, ok := byNormMsgID[fu.MessageIDHeader]
			if !ok {
				continue
			}
			targetThreadID := msg.ThreadID
			if targetThreadID != "" {
				resolved, rerr := resolveThreadAliasTx(ctx, q, workspaceID, targetThreadID)
				if rerr != nil {
					return rerr
				}
				targetThreadID = resolved
			}
			if fu.ThreadID == targetThreadID && fu.SentMessageID == msg.ID {
				continue
			}
			if targetThreadID != "" && targetThreadID != fu.ThreadID {
				other, oerr := q.GetActiveMailFollowUpByThread(ctx, sqlcgen.GetActiveMailFollowUpByThreadParams{
					WorkspaceID: workspaceID,
					ThreadID:    targetThreadID,
				})
				if oerr == nil && other.ID != fu.ID {
					// Keep the newer follow-up; cancel the older one so the partial
					// unique index on active (workspace_id, thread_id) never conflicts.
					otherIsNewer := other.CreatedAt > fu.CreatedAt || (other.CreatedAt == fu.CreatedAt && other.ID > fu.ID)
					if otherIsNewer {
						if err := s.cancelFollowUpWakeTx(ctx, q, fu); err != nil {
							return err
						}
						cancelled, cerr := q.CancelMailFollowUp(ctx, sqlcgen.CancelMailFollowUpParams{
							UpdatedAt:   nowStr,
							WorkspaceID: workspaceID,
							ID:          fu.ID,
						})
						if cerr != nil && !errors.Is(cerr, sql.ErrNoRows) {
							return cerr
						}
						if cerr == nil {
							ch, aerr := s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
							if aerr != nil {
								return aerr
							}
							changes = append(changes, ch)
							countsChanged = true
						}
						continue
					}
					if err := s.cancelFollowUpWakeTx(ctx, q, other); err != nil {
						return err
					}
					cancelled, cerr := q.CancelMailFollowUp(ctx, sqlcgen.CancelMailFollowUpParams{
						UpdatedAt:   nowStr,
						WorkspaceID: workspaceID,
						ID:          other.ID,
					})
					if cerr != nil && !errors.Is(cerr, sql.ErrNoRows) {
						return cerr
					}
					if cerr == nil {
						ch, aerr := s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
						if aerr != nil {
							return aerr
						}
						changes = append(changes, ch)
						countsChanged = true
					}
				} else if oerr != nil && !errors.Is(oerr, sql.ErrNoRows) {
					return oerr
				}
			}
			updated, err := q.LinkMailFollowUpSentCopy(ctx, sqlcgen.LinkMailFollowUpSentCopyParams{
				ThreadID:      targetThreadID,
				SentMessageID: msg.ID,
				UpdatedAt:     nowStr,
				WorkspaceID:   workspaceID,
				ID:            fu.ID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			ch, err := s.appendFollowUpChangeTx(ctx, q, updated, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
	}
	if len(changes) > 0 || countsChanged {
		db.AfterCommit(ctx, func() {
			s.notifyChanges(changes)
			if countsChanged {
				s.publishFollowUpCounts(ctx, workspaceID, accountID)
			}
		})
	}
	return nil
}

// repointFollowUpsTx moves Follow-up Reminders when JWZ threading merges
// oldThreadID into newThreadID. If both threads hold an active follow-up, the
// target thread's active reminder stays and the absorbed thread's active
// reminder is cleanly cancelled so the partial unique index stays satisfied.
func (s *Service) repointFollowUpsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, oldThreadID, newThreadID, nowStr string) error {
	if oldThreadID == "" || newThreadID == "" || oldThreadID == newThreadID {
		return nil
	}
	var (
		changes       []wsync.Change
		countsChanged bool
		repointAcctID string
		oldActive     *sqlcgen.MailFollowUp
	)
	if oldFU, err := q.GetActiveMailFollowUpByThread(ctx, sqlcgen.GetActiveMailFollowUpByThreadParams{
		WorkspaceID: workspaceID,
		ThreadID:    oldThreadID,
	}); err == nil {
		oldActive = &oldFU
		repointAcctID = oldFU.MailAccountID
		if newFU, nerr := q.GetActiveMailFollowUpByThread(ctx, sqlcgen.GetActiveMailFollowUpByThreadParams{
			WorkspaceID: workspaceID,
			ThreadID:    newThreadID,
		}); nerr == nil && newFU.ID != oldFU.ID {
			if err := s.cancelFollowUpWakeTx(ctx, q, oldFU); err != nil {
				return err
			}
			cancelled, cerr := q.CancelMailFollowUp(ctx, sqlcgen.CancelMailFollowUpParams{
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          oldFU.ID,
			})
			if cerr != nil && !errors.Is(cerr, sql.ErrNoRows) {
				return cerr
			}
			if cerr == nil {
				ch, aerr := s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
				if aerr != nil {
					return aerr
				}
				changes = append(changes, ch)
				countsChanged = true
			}
			oldActive = nil
		} else if nerr != nil && !errors.Is(nerr, sql.ErrNoRows) {
			return nerr
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	if err := q.RepointMailFollowUpThreads(ctx, sqlcgen.RepointMailFollowUpThreadsParams{
		NewThreadID: newThreadID,
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		OldThreadID: oldThreadID,
	}); err != nil {
		return err
	}
	if oldActive != nil {
		oldActive.ThreadID = newThreadID
		ch, err := s.appendFollowUpChangeTx(ctx, q, *oldActive, wsync.OpUpsert)
		if err != nil {
			return err
		}
		changes = append(changes, ch)
	}
	if len(changes) > 0 || countsChanged {
		db.AfterCommit(ctx, func() {
			s.notifyChanges(changes)
			if countsChanged {
				s.publishFollowUpCounts(ctx, workspaceID, repointAcctID)
			}
		})
	}
	return nil
}

// cancelFollowUpsOnIncomingMessagesTx cancels active (pending/due) follow-ups
// when a real non-self reply arrives after the sent message, matching either
// resolved thread_id or (before IMAP Sent copy syncs) In-Reply-To / References
// against message_id_header. Ignores drafts, Sent, Spam, Trash, Snoozed, own
// Mail Account / Sending Identity addresses, and RFC 3834 auto_replied /
// auto_generated messages.
func (s *Service) cancelFollowUpsOnIncomingMessagesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, folderRole string, storedMessageIDs []string, nowStr string) error {
	switch folderRole {
	case RoleSent, RoleDrafts, RoleTrash, RoleSpam, RoleSnoozed:
		return nil
	}
	if len(storedMessageIDs) == 0 {
		return nil
	}

	type candidateMsg struct {
		row        sqlcgen.ListMailMessagesForFollowUpRow
		normMsgID  string
		headerRefs map[string]bool
	}
	var rawCandidates []sqlcgen.ListMailMessagesForFollowUpRow
	for _, chunk := range chunks(storedMessageIDs) {
		rows, err := q.ListMailMessagesForFollowUp(ctx, sqlcgen.ListMailMessagesForFollowUpParams{
			WorkspaceID: workspaceID,
			Ids:         chunk,
		})
		if err != nil {
			return err
		}
		for _, m := range rows {
			if m.IsDraft != 0 {
				continue
			}
			if m.AutoSubmittedKind == AutoSubmittedReplied || m.AutoSubmittedKind == AutoSubmittedGenerated {
				continue
			}
			rawCandidates = append(rawCandidates, m)
		}
	}
	if len(rawCandidates) == 0 {
		return nil
	}

	ownAddrs, err := workspaceOwnAddressesTx(ctx, q, workspaceID)
	if err != nil {
		return err
	}
	var (
		candidates  []candidateMsg
		threadIDSet = map[string]bool{}
		refIDSet    = map[string]bool{}
	)
	for _, m := range rawCandidates {
		if isOwnSender(m.FromAddress, ownAddrs) {
			continue
		}
		refs := map[string]bool{}
		if norm := threading.Normalize(m.InReplyTo); norm != "" {
			refs[norm] = true
			refIDSet[norm] = true
		}
		for _, r := range decodeStringSlice(m.ReferencesJson) {
			if norm := threading.Normalize(r); norm != "" {
				refs[norm] = true
				refIDSet[norm] = true
			}
		}
		if m.ThreadID != "" {
			threadIDSet[m.ThreadID] = true
		}
		if m.ThreadID == "" && len(refs) == 0 {
			continue
		}
		candidates = append(candidates, candidateMsg{
			row:        m,
			normMsgID:  threading.Normalize(m.MessageIDHeader),
			headerRefs: refs,
		})
	}
	if len(candidates) == 0 {
		return nil
	}

	matchedByID := map[string]sqlcgen.MailFollowUp{}
	threadIDs := sortedKeys(threadIDSet)
	for _, chunk := range chunks(threadIDs) {
		rows, err := q.ListActiveMailFollowUpsByThreads(ctx, sqlcgen.ListActiveMailFollowUpsByThreadsParams{
			WorkspaceID: workspaceID,
			ThreadIds:   chunk,
		})
		if err != nil {
			return err
		}
		for _, fu := range rows {
			matchedByID[fu.ID] = fu
		}
	}
	refIDs := sortedKeys(refIDSet)
	for _, chunk := range chunks(refIDs) {
		rows, err := q.ListActiveMailFollowUpsByMessageIDHeaders(ctx, sqlcgen.ListActiveMailFollowUpsByMessageIDHeadersParams{
			WorkspaceID:      workspaceID,
			MessageIDHeaders: chunk,
		})
		if err != nil {
			return err
		}
		for _, fu := range rows {
			matchedByID[fu.ID] = fu
		}
	}
	if len(matchedByID) == 0 {
		return nil
	}

	var toCancel []sqlcgen.MailFollowUp
	for _, fu := range matchedByID {
		floor := truncateDBTimestampToSecond(fu.CreatedAt)
		for _, c := range candidates {
			// Never cancel a follow-up with the sent message itself.
			if fu.SentMessageID != "" && c.row.ID == fu.SentMessageID {
				continue
			}
			if fu.MessageIDHeader != "" && c.normMsgID != "" && c.normMsgID == fu.MessageIDHeader {
				continue
			}
			headerMatch := fu.MessageIDHeader != "" && c.headerRefs[fu.MessageIDHeader]
			threadMatch := fu.ThreadID != "" && c.row.ThreadID == fu.ThreadID
			if !headerMatch && !threadMatch {
				continue
			}
			// Require the reply to arrive after the sent message (truncated to
			// whole seconds to match IMAP INTERNALDATE precision). When the
			// Sent copy has not synced yet (thread_id == ""), a direct
			// In-Reply-To/References match against the freshly minted
			// Message-ID is causally after the send even across server clock skew.
			if c.row.ReceivedAt >= floor || (headerMatch && fu.ThreadID == "") {
				toCancel = append(toCancel, fu)
				break
			}
		}
	}
	if len(toCancel) == 0 {
		return nil
	}
	return s.cancelFollowUpRowsTx(ctx, q, workspaceID, accountID, toCancel, nowStr)
}

// cancelFollowUpsForTrashedOrDeletedTx cancels active follow-ups whose tracked
// sent message was moved to Trash or deleted, or whose tracked thread was
// explicitly trashed as a conversation (when sent_message_id is not yet linked)
// or has zero live messages remaining outside Trash/Spam/Drafts.
// Trashing a single unrelated inbound message in a thread while the tracked
// sent message stays intact does NOT cancel the reminder.
func (s *Service) cancelFollowUpsForTrashedOrDeletedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, messageIDs, explicitConversationIDs, affectedThreadIDs []string, nowStr string) error {
	if len(messageIDs) == 0 && len(explicitConversationIDs) == 0 && len(affectedThreadIDs) == 0 {
		return nil
	}
	matchedByID := map[string]sqlcgen.MailFollowUp{}
	for _, chunk := range chunks(uniqueStrings(messageIDs)) {
		rows, err := q.ListActiveMailFollowUpsBySentMessages(ctx, sqlcgen.ListActiveMailFollowUpsBySentMessagesParams{
			WorkspaceID:    workspaceID,
			SentMessageIds: chunk,
		})
		if err != nil {
			return err
		}
		for _, fu := range rows {
			matchedByID[fu.ID] = fu
		}
	}

	explicitSet := stringSet(explicitConversationIDs)
	candidateThreads := uniqueStrings(append(slices.Clone(explicitConversationIDs), affectedThreadIDs...))
	for _, chunk := range chunks(candidateThreads) {
		rows, err := q.ListActiveMailFollowUpsByThreads(ctx, sqlcgen.ListActiveMailFollowUpsByThreadsParams{
			WorkspaceID: workspaceID,
			ThreadIds:   chunk,
		})
		if err != nil {
			return err
		}
		for _, fu := range rows {
			if _, already := matchedByID[fu.ID]; already {
				continue
			}
			// If the user explicitly trashed/deleted this conversation and the
			// follow-up has not yet linked a Sent message ID, cancel it.
			if fu.SentMessageID == "" && explicitSet[fu.ThreadID] {
				matchedByID[fu.ID] = fu
				continue
			}
			// Otherwise cancel by thread only when the entire thread has no
			// remaining live messages outside Trash/Spam/Drafts.
			liveCount, err := q.CountLiveThreadMessages(ctx, sqlcgen.CountLiveThreadMessagesParams{
				WorkspaceID: workspaceID,
				ThreadID:    fu.ThreadID,
			})
			if err != nil {
				return err
			}
			if liveCount == 0 {
				matchedByID[fu.ID] = fu
			}
		}
	}
	if len(matchedByID) == 0 {
		return nil
	}
	list := make([]sqlcgen.MailFollowUp, 0, len(matchedByID))
	for _, fu := range matchedByID {
		list = append(list, fu)
	}
	slices.SortFunc(list, func(a, b sqlcgen.MailFollowUp) int {
		return strings.Compare(a.ID, b.ID)
	})
	return s.cancelFollowUpRowsTx(ctx, q, workspaceID, "", list, nowStr)
}

// reconcileAccountFollowUpsAfterSync runs once all folders of an IMAP account
// have synced. If a tracked sent_message_id vanished on the server or moved
// into Trash/Spam, it relinks to any remaining live non-Trash/non-Spam copy
// (e.g., an external IMAP move from Sent to Archive) or cancels the reminder
// if no live copy remains.
func (s *Service) reconcileAccountFollowUpsAfterSync(ctx context.Context, workspaceID, accountID string) error {
	active, err := s.store.Queries().ListActiveMailFollowUpsForWorkspace(ctx, sqlcgen.ListActiveMailFollowUpsForWorkspaceParams{
		WorkspaceID: workspaceID,
		AccountID:   accountID,
	})
	if err != nil || len(active) == 0 {
		return err
	}
	var linked []sqlcgen.MailFollowUp
	for _, fu := range active {
		if fu.SentMessageID != "" {
			linked = append(linked, fu)
		}
	}
	if len(linked) == 0 {
		return nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var (
			toCancel []sqlcgen.MailFollowUp
			changes  []wsync.Change
		)
		for _, fu := range linked {
			stillLive := false
			if m, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
				WorkspaceID: workspaceID,
				ID:          fu.SentMessageID,
			}); err == nil {
				if f, ferr := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
					WorkspaceID: workspaceID,
					ID:          m.FolderID,
				}); ferr == nil && m.IsDraft == 0 && f.Role != RoleTrash && f.Role != RoleSpam && f.Role != RoleDrafts {
					stillLive = true
				} else if ferr != nil && !errors.Is(ferr, sql.ErrNoRows) {
					return ferr
				}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if stillLive {
				continue
			}
			// Sent copy vanished or landed in Trash: check if another live copy exists
			// (for instance, an external client moved Sent -> Archive).
			if fu.MessageIDHeader != "" {
				live, lerr := q.FindLiveCopyByMessageIDHeader(ctx, sqlcgen.FindLiveCopyByMessageIDHeaderParams{
					WorkspaceID:     workspaceID,
					MailAccountID:   accountID,
					MessageIDHeader: fu.MessageIDHeader,
				})
				if lerr == nil && live.ID != "" {
					targetThreadID := fu.ThreadID
					if live.ThreadID != "" {
						if resolved, rerr := resolveThreadAliasTx(ctx, q, workspaceID, live.ThreadID); rerr != nil {
							return rerr
						} else {
							targetThreadID = resolved
						}
					}
					if updated, uerr := q.LinkMailFollowUpSentCopy(ctx, sqlcgen.LinkMailFollowUpSentCopyParams{
						ThreadID:      targetThreadID,
						SentMessageID: live.ID,
						UpdatedAt:     nowStr,
						WorkspaceID:   workspaceID,
						ID:            fu.ID,
					}); uerr == nil {
						ch, cerr := s.appendFollowUpChangeTx(ctx, q, updated, wsync.OpUpsert)
						if cerr != nil {
							return cerr
						}
						changes = append(changes, ch)
					} else if !errors.Is(uerr, sql.ErrNoRows) {
						return uerr
					}
					continue
				} else if lerr != nil && !errors.Is(lerr, sql.ErrNoRows) {
					return lerr
				}
			}
			toCancel = append(toCancel, fu)
		}
		if len(changes) > 0 {
			db.AfterCommit(ctx, func() { s.notifyChanges(changes) })
		}
		if len(toCancel) > 0 {
			return s.cancelFollowUpRowsTx(ctx, q, workspaceID, accountID, toCancel, nowStr)
		}
		return nil
	})
}

func (s *Service) cancelFollowUpRowsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string, rows []sqlcgen.MailFollowUp, nowStr string) error {
	var changes []wsync.Change
	acctSet := map[string]bool{}
	if accountID != "" {
		acctSet[accountID] = true
	}
	for _, fu := range rows {
		if err := s.cancelFollowUpWakeTx(ctx, q, fu); err != nil {
			return err
		}
		cancelled, err := q.CancelMailFollowUp(ctx, sqlcgen.CancelMailFollowUpParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          fu.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		ch, err := s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
		if err != nil {
			return err
		}
		changes = append(changes, ch)
		if cancelled.MailAccountID != "" {
			acctSet[cancelled.MailAccountID] = true
		}
	}
	if len(changes) > 0 {
		acctIDs := sortedKeys(acctSet)
		db.AfterCommit(ctx, func() {
			s.notifyChanges(changes)
			if len(acctIDs) == 0 {
				s.publishFollowUpCounts(ctx, workspaceID, "")
				return
			}
			for _, aid := range acctIDs {
				s.publishFollowUpCounts(ctx, workspaceID, aid)
			}
		})
	}
	return nil
}

func (s *Service) activeFollowUpForThreadTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, threadID string) (*MailActiveFollowUp, error) {
	if threadID == "" {
		return nil, nil
	}
	fu, err := q.GetActiveMailFollowUpByThread(ctx, sqlcgen.GetActiveMailFollowUpByThreadParams{
		WorkspaceID: workspaceID,
		ThreadID:    threadID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return activeFollowUpFromRow(fu), nil
}

func (s *Service) activeFollowUpForMessageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg sqlcgen.MailMessage) (*MailActiveFollowUp, error) {
	if msg.ID != "" {
		fu, err := q.GetActiveMailFollowUpBySentMessage(ctx, sqlcgen.GetActiveMailFollowUpBySentMessageParams{
			WorkspaceID:   workspaceID,
			SentMessageID: msg.ID,
		})
		if err == nil {
			return activeFollowUpFromRow(fu), nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	if msg.ThreadID != "" {
		return s.activeFollowUpForThreadTx(ctx, q, workspaceID, msg.ThreadID)
	}
	return nil, nil
}

// enrichFollowUpResourcesTx builds public MailFollowUpResource items populated
// with lightweight display metadata from their sent message (or Outbox entry
// when a brand-new IMAP Sent copy has not synced yet).
func enrichFollowUpResourcesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, rows []sqlcgen.MailFollowUp) ([]MailFollowUpResource, error) {
	if len(rows) == 0 {
		return []MailFollowUpResource{}, nil
	}
	var msgIDs, outboxIDs, threadIDs []string
	for _, r := range rows {
		if r.SentMessageID != "" {
			msgIDs = append(msgIDs, r.SentMessageID)
		}
		if r.OutboxID != "" {
			outboxIDs = append(outboxIDs, r.OutboxID)
		}
		if r.ThreadID != "" {
			threadIDs = append(threadIDs, r.ThreadID)
		}
	}
	msgByID := map[string]sqlcgen.ListMailMessagesForFollowUpRow{}
	for _, chunk := range chunks(uniqueStrings(msgIDs)) {
		mrows, err := q.ListMailMessagesForFollowUp(ctx, sqlcgen.ListMailMessagesForFollowUpParams{
			WorkspaceID: workspaceID,
			Ids:         chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, m := range mrows {
			msgByID[m.ID] = m
		}
	}
	outboxByID := map[string]sqlcgen.ListMailOutboxForFollowUpRow{}
	for _, chunk := range chunks(uniqueStrings(outboxIDs)) {
		orows, err := q.ListMailOutboxForFollowUp(ctx, sqlcgen.ListMailOutboxForFollowUpParams{
			WorkspaceID: workspaceID,
			Ids:         chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, o := range orows {
			outboxByID[o.ID] = o
		}
	}
	threadFallback := map[string]sqlcgen.ListThreadFallbackMessagesForFollowUpRow{}
	var needFallbackThreads []string
	for _, r := range rows {
		if _, ok := msgByID[r.SentMessageID]; !ok && r.ThreadID != "" {
			needFallbackThreads = append(needFallbackThreads, r.ThreadID)
		}
	}
	for _, chunk := range chunks(uniqueStrings(needFallbackThreads)) {
		trows, err := q.ListThreadFallbackMessagesForFollowUp(ctx, sqlcgen.ListThreadFallbackMessagesForFollowUpParams{
			WorkspaceID: workspaceID,
			ThreadIds:   chunk,
		})
		if err != nil {
			return nil, err
		}
		for _, tm := range trows {
			if _, exists := threadFallback[tm.ThreadID]; !exists {
				threadFallback[tm.ThreadID] = tm
			}
		}
	}

	out := make([]MailFollowUpResource, len(rows))
	for i, r := range rows {
		res := MailFollowUpResource{
			ID:              r.ID,
			AccountID:       r.MailAccountID,
			ThreadID:        r.ThreadID,
			SentMessageID:   r.SentMessageID,
			MessageIDHeader: r.MessageIDHeader,
			OutboxID:        r.OutboxID,
			RemindAt:        formatFollowUpTimeRFC3339(r.RemindAt),
			Status:          r.Status,
			NotifiedAt:      formatFollowUpTimeRFC3339(r.NotifiedAt),
			To:              []MailAddress{},
			CreatedAt:       formatFollowUpTimeRFC3339(r.CreatedAt),
			UpdatedAt:       formatFollowUpTimeRFC3339(r.UpdatedAt),
		}
		if m, ok := msgByID[r.SentMessageID]; ok {
			res.Subject = m.Subject
			res.Snippet = m.Snippet
			res.To = decodeAddressList(m.ToJson)
			if m.SentAt != "" {
				res.SentAt = m.SentAt
			} else {
				res.SentAt = formatFollowUpTimeRFC3339(m.ReceivedAt)
			}
		} else if o, ok := outboxByID[r.OutboxID]; ok {
			res.Subject = o.Subject
			if o.SmtpAcceptedAt != "" {
				res.SentAt = formatFollowUpTimeRFC3339(o.SmtpAcceptedAt)
			} else {
				res.SentAt = formatFollowUpTimeRFC3339(o.CreatedAt)
			}
			if o.DraftJson != "" && o.DraftJson != "{}" {
				var saved outboxDraft
				if json.Unmarshal([]byte(o.DraftJson), &saved) == nil {
					_, res.Snippet = draftBodyText(saved.PlainText, saved.BodyHTML, saved.BodyText)
					if len(saved.To) > 0 {
						res.To = saved.To
					}
				}
			}
			if len(res.To) == 0 {
				var rcpts []string
				if json.Unmarshal([]byte(o.RecipientsJson), &rcpts) == nil {
					for _, addr := range rcpts {
						if addr != "" {
							res.To = append(res.To, MailAddress{Address: addr})
						}
					}
				}
			}
		} else if tm, ok := threadFallback[r.ThreadID]; ok {
			res.Subject = tm.Subject
			res.Snippet = tm.Snippet
			res.To = decodeAddressList(tm.ToJson)
			if tm.SentAt != "" {
				res.SentAt = tm.SentAt
			} else {
				res.SentAt = formatFollowUpTimeRFC3339(tm.ReceivedAt)
			}
		}
		out[i] = res
	}
	return out, nil
}

// ListFollowUps returns grouped Due and Waiting Follow-up Reminders plus counts.
func (s *Service) ListFollowUps(ctx context.Context, workspaceID, accountID string) (MailFollowUpListResponse, error) {
	accountID = strings.TrimSpace(accountID)
	if accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
			return MailFollowUpListResponse{}, err
		}
	}
	out := MailFollowUpListResponse{
		Due:     []MailFollowUpResource{},
		Waiting: []MailFollowUpResource{},
	}
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListActiveMailFollowUpsForWorkspace(ctx, sqlcgen.ListActiveMailFollowUpsForWorkspaceParams{
			WorkspaceID: workspaceID,
			AccountID:   accountID,
		})
		if err != nil {
			return err
		}
		enriched, err := enrichFollowUpResourcesTx(ctx, q, workspaceID, rows)
		if err != nil {
			return err
		}
		for _, item := range enriched {
			switch item.Status {
			case FollowUpStatusDue:
				out.Due = append(out.Due, item)
			case FollowUpStatusPending:
				out.Waiting = append(out.Waiting, item)
			}
		}
		out.DueCount = int64(len(out.Due))
		out.WaitingCount = int64(len(out.Waiting))
		return nil
	})
	if err != nil {
		return MailFollowUpListResponse{}, err
	}
	return out, nil
}

// FollowUpCounts totals active Due and Waiting Follow-up Reminders in the Workspace
// (or scoped to one Mail Account when accountID is non-empty).
func (s *Service) FollowUpCounts(ctx context.Context, workspaceID, accountID string) (MailFollowUpCounts, error) {
	accountID = strings.TrimSpace(accountID)
	if accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
			return MailFollowUpCounts{}, err
		}
	}
	row, err := s.store.Queries().CountActiveMailFollowUps(ctx, sqlcgen.CountActiveMailFollowUpsParams{
		WorkspaceID: workspaceID,
		AccountID:   accountID,
	})
	if err != nil {
		return MailFollowUpCounts{}, err
	}
	return MailFollowUpCounts{
		DueCount:     row.DueCount,
		WaitingCount: row.WaitingCount,
	}, nil
}

// GetFollowUp returns one Follow-up Reminder by ID within workspaceID.
func (s *Service) GetFollowUp(ctx context.Context, workspaceID, followUpID string) (MailFollowUpResource, error) {
	if !id.IsValid(id.PrefixMailFollowUp, followUpID) {
		return MailFollowUpResource{}, ErrFollowUpNotFound
	}
	var out MailFollowUpResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{
			WorkspaceID: workspaceID,
			ID:          followUpID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFollowUpNotFound
		}
		if err != nil {
			return err
		}
		enriched, err := enrichFollowUpResourcesTx(ctx, q, workspaceID, []sqlcgen.MailFollowUp{row})
		if err != nil {
			return err
		}
		out = enriched[0]
		return nil
	})
	if err != nil {
		return MailFollowUpResource{}, err
	}
	return out, nil
}

// CreateFollowUp retroactively arms (or updates) a Follow-up Reminder on an
// already-sent message while leaving the message completely untouched in Sent.
func (s *Service) CreateFollowUp(ctx context.Context, workspaceID, userID string, p CreateFollowUpParams) (MailFollowUpResource, error) {
	if !id.IsValid(id.PrefixMessage, p.MessageID) {
		return MailFollowUpResource{}, ErrMessageNotFound
	}
	now := s.clock.Now().UTC()
	if p.RemindAt.IsZero() || !p.RemindAt.After(now) {
		return MailFollowUpResource{}, ErrFollowUpTimePassed
	}
	remindStr := db.FormatTime(p.RemindAt.UTC())
	nowStr := db.FormatTime(now)

	var (
		out    MailFollowUpResource
		change wsync.Change
		acctID string
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		msg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          p.MessageID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}
		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          msg.FolderID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}
		if msg.IsDraft != 0 || folder.Role == RoleDrafts || folder.Role == RoleTrash || folder.Role == RoleSpam {
			return ErrFollowUpNotSentMessage
		}
		isSent := folder.Role == RoleSent
		if !isSent {
			ownAddrs, err := workspaceOwnAddressesTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			isSent = isOwnSender(msg.FromAddress, ownAddrs)
		}
		if !isSent {
			return ErrFollowUpNotSentMessage
		}

		threadID := msg.ThreadID
		if threadID != "" {
			resolved, rerr := resolveThreadAliasTx(ctx, q, workspaceID, threadID)
			if rerr != nil {
				return rerr
			}
			threadID = resolved
		}
		normMsgID := threading.Normalize(msg.MessageIDHeader)

		var saved sqlcgen.MailFollowUp
		var existing *sqlcgen.MailFollowUp
		if threadID != "" {
			if row, err := q.GetActiveMailFollowUpByThread(ctx, sqlcgen.GetActiveMailFollowUpByThreadParams{
				WorkspaceID: workspaceID,
				ThreadID:    threadID,
			}); err == nil {
				existing = &row
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		if existing == nil {
			if row, err := q.GetActiveMailFollowUpBySentMessage(ctx, sqlcgen.GetActiveMailFollowUpBySentMessageParams{
				WorkspaceID:   workspaceID,
				SentMessageID: msg.ID,
			}); err == nil {
				existing = &row
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}

		if existing != nil {
			if err := s.cancelFollowUpWakeTx(ctx, q, *existing); err != nil {
				return err
			}
			saved, err = q.UpdateActiveMailFollowUpRetroactive(ctx, sqlcgen.UpdateActiveMailFollowUpRetroactiveParams{
				MailAccountID:   msg.MailAccountID,
				ThreadID:        threadID,
				SentMessageID:   msg.ID,
				MessageIDHeader: normMsgID,
				RemindAt:        remindStr,
				UpdatedAt:       nowStr,
				WorkspaceID:     workspaceID,
				ID:              existing.ID,
			})
			if err != nil {
				return err
			}
		} else {
			fuID, err := id.New(id.PrefixMailFollowUp)
			if err != nil {
				return err
			}
			saved, err = q.CreateMailFollowUp(ctx, sqlcgen.CreateMailFollowUpParams{
				ID:              fuID,
				WorkspaceID:     workspaceID,
				MailAccountID:   msg.MailAccountID,
				ThreadID:        threadID,
				SentMessageID:   msg.ID,
				MessageIDHeader: normMsgID,
				OutboxID:        "",
				RemindAt:        remindStr,
				Status:          FollowUpStatusPending,
				NotifiedAt:      "",
				CreatedAt:       nowStr,
				UpdatedAt:       nowStr,
			})
			if err != nil {
				return err
			}
		}
		if err := s.scheduleFollowUpWakeTx(ctx, q, saved); err != nil {
			return err
		}
		change, err = s.appendFollowUpChangeTx(ctx, q, saved, wsync.OpUpsert)
		if err != nil {
			return err
		}
		acctID = saved.MailAccountID
		enriched, err := enrichFollowUpResourcesTx(ctx, q, workspaceID, []sqlcgen.MailFollowUp{saved})
		if err != nil {
			return err
		}
		out = enriched[0]
		return nil
	})
	if err != nil {
		return MailFollowUpResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	s.publishFollowUpCounts(ctx, workspaceID, acctID)
	return out, nil
}

// RescheduleFollowUp moves an active (pending or due) Follow-up Reminder to a
// new future remind_at time, returning it to pending and re-queueing mail.wake_follow_up.
func (s *Service) RescheduleFollowUp(ctx context.Context, workspaceID, userID, followUpID string, remindAt time.Time) (MailFollowUpResource, error) {
	if !id.IsValid(id.PrefixMailFollowUp, followUpID) {
		return MailFollowUpResource{}, ErrFollowUpNotFound
	}
	now := s.clock.Now().UTC()
	if remindAt.IsZero() || !remindAt.After(now) {
		return MailFollowUpResource{}, ErrFollowUpTimePassed
	}
	remindStr := db.FormatTime(remindAt.UTC())
	nowStr := db.FormatTime(now)

	var (
		out    MailFollowUpResource
		change wsync.Change
		acctID string
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{
			WorkspaceID: workspaceID,
			ID:          followUpID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFollowUpNotFound
		}
		if err != nil {
			return err
		}
		if existing.Status != FollowUpStatusPending && existing.Status != FollowUpStatusDue {
			return ErrFollowUpNotActive
		}
		if err := s.cancelFollowUpWakeTx(ctx, q, existing); err != nil {
			return err
		}
		updated, err := q.RescheduleMailFollowUp(ctx, sqlcgen.RescheduleMailFollowUpParams{
			RemindAt:    remindStr,
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          existing.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFollowUpNotActive
		}
		if err != nil {
			return err
		}
		if err := s.scheduleFollowUpWakeTx(ctx, q, updated); err != nil {
			return err
		}
		change, err = s.appendFollowUpChangeTx(ctx, q, updated, wsync.OpUpsert)
		if err != nil {
			return err
		}
		acctID = updated.MailAccountID
		enriched, err := enrichFollowUpResourcesTx(ctx, q, workspaceID, []sqlcgen.MailFollowUp{updated})
		if err != nil {
			return err
		}
		out = enriched[0]
		return nil
	})
	if err != nil {
		return MailFollowUpResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	s.publishFollowUpCounts(ctx, workspaceID, acctID)
	return out, nil
}

// CompleteFollowUp marks a pending or due Follow-up Reminder as done and cancels
// any queued wake job. Already-done reminders return idempotently.
func (s *Service) CompleteFollowUp(ctx context.Context, workspaceID, userID, followUpID string) (MailFollowUpResource, error) {
	if !id.IsValid(id.PrefixMailFollowUp, followUpID) {
		return MailFollowUpResource{}, ErrFollowUpNotFound
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		out     MailFollowUpResource
		change  wsync.Change
		changed bool
		acctID  string
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{
			WorkspaceID: workspaceID,
			ID:          followUpID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFollowUpNotFound
		}
		if err != nil {
			return err
		}
		if existing.Status == FollowUpStatusDone {
			enriched, err := enrichFollowUpResourcesTx(ctx, q, workspaceID, []sqlcgen.MailFollowUp{existing})
			if err != nil {
				return err
			}
			out = enriched[0]
			return nil
		}
		if existing.Status != FollowUpStatusPending && existing.Status != FollowUpStatusDue {
			return ErrFollowUpNotActive
		}
		if err := s.cancelFollowUpWakeTx(ctx, q, existing); err != nil {
			return err
		}
		updated, err := q.MarkMailFollowUpDone(ctx, sqlcgen.MarkMailFollowUpDoneParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          existing.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFollowUpNotActive
		}
		if err != nil {
			return err
		}
		change, err = s.appendFollowUpChangeTx(ctx, q, updated, wsync.OpUpsert)
		if err != nil {
			return err
		}
		changed = true
		acctID = updated.MailAccountID
		enriched, err := enrichFollowUpResourcesTx(ctx, q, workspaceID, []sqlcgen.MailFollowUp{updated})
		if err != nil {
			return err
		}
		out = enriched[0]
		return nil
	})
	if err != nil {
		return MailFollowUpResource{}, err
	}
	if changed {
		s.notifyChanges([]wsync.Change{change})
		s.publishFollowUpCounts(ctx, workspaceID, acctID)
	}
	return out, nil
}

// CancelFollowUp cancels an active (pending or due) Follow-up Reminder and
// removes its queued wake job. Already-cancelled reminders succeed idempotently.
func (s *Service) CancelFollowUp(ctx context.Context, workspaceID, userID, followUpID string) error {
	if !id.IsValid(id.PrefixMailFollowUp, followUpID) {
		return ErrFollowUpNotFound
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var (
		change  wsync.Change
		changed bool
		acctID  string
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMCPWriteTx(ctx, q); err != nil {
			return err
		}
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{
			WorkspaceID: workspaceID,
			ID:          followUpID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrFollowUpNotFound
		}
		if err != nil {
			return err
		}
		if existing.Status == FollowUpStatusCancelled {
			return nil
		}
		if existing.Status != FollowUpStatusPending && existing.Status != FollowUpStatusDue {
			return ErrFollowUpNotActive
		}
		if err := s.cancelFollowUpWakeTx(ctx, q, existing); err != nil {
			return err
		}
		cancelled, err := q.CancelMailFollowUp(ctx, sqlcgen.CancelMailFollowUpParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          existing.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		change, err = s.appendFollowUpChangeTx(ctx, q, cancelled, wsync.OpUpsert)
		if err != nil {
			return err
		}
		changed = true
		acctID = cancelled.MailAccountID
		return nil
	})
	if err != nil {
		return err
	}
	if changed {
		s.notifyChanges([]wsync.Change{change})
		s.publishFollowUpCounts(ctx, workspaceID, acctID)
	}
	return nil
}
