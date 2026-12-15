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

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// ErrScheduleTimePassed rejects a scheduled delivery time that is not in the future.
var ErrScheduleTimePassed = errors.New("Pick a time in the future.")

// ErrOutboxNotScheduled means the entry is not currently waiting in Scheduled
// (for example, it was sent normally or already failed into the Outbox).
var ErrOutboxNotScheduled = errors.New("This message is no longer scheduled.")

// ScheduledListParams controls listing a Workspace's scheduled messages.
type ScheduledListParams struct {
	AccountID string
	Cursor    string
	Limit     int
}

// MailScheduledPage is one page of scheduled messages, soonest first, with the
// total count across the view.
type MailScheduledPage struct {
	pagination.Page[MailOutboxResource]
	TotalCount int64 `json:"total_count" doc:"Total scheduled messages waiting to send."`
}

// ListScheduled returns the Workspace's scheduled messages, ordered soonest to
// send first, with keyset pagination and a total count.
func (s *Service) ListScheduled(ctx context.Context, workspaceID string, params ScheduledListParams) (MailScheduledPage, error) {
	normLimit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return MailScheduledPage{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}
	accountID := strings.TrimSpace(params.AccountID)
	if accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
			return MailScheduledPage{}, err
		}
	}
	afterDeliverAt, afterID := "", ""
	if cur := strings.TrimSpace(params.Cursor); cur != "" {
		c, err := pagination.DecodeCursor(cur)
		if err != nil || !id.IsValid(id.PrefixMailOutbox, c.ID) {
			return MailScheduledPage{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMessage)
		}
		afterDeliverAt, afterID = c.Timestamp, c.ID
	}

	var out MailScheduledPage
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		total, err := q.CountMailScheduled(ctx, sqlcgen.CountMailScheduledParams{
			WorkspaceID: workspaceID,
			AccountID:   accountID,
		})
		if err != nil {
			return err
		}
		rows, err := q.ListMailScheduled(ctx, sqlcgen.ListMailScheduledParams{
			WorkspaceID:    workspaceID,
			AccountID:      accountID,
			AfterDeliverAt: afterDeliverAt,
			AfterID:        afterID,
			PageSize:       int64(normLimit + 1),
		})
		if err != nil {
			return err
		}
		items := make([]MailOutboxResource, len(rows))
		for i, r := range rows {
			items[i] = outboxFromRow(r)
			populateOutboxPreview(r, &items[i])
		}
		page, err := pagination.BuildPage(items, normLimit, func(it MailOutboxResource) pagination.Cursor {
			return pagination.Cursor{Timestamp: it.DeliverAt, ID: it.ID}
		})
		if err != nil {
			return err
		}
		out = MailScheduledPage{Page: page, TotalCount: total}
		return nil
	})
	return out, err
}

// RescheduleOutboxOptions carries optional Follow-up Reminder overrides when
// rescheduling a queued scheduled message.
type RescheduleOutboxOptions struct {
	FollowUp    *MailFollowUpSpec
	FollowUpSet bool
}

// RescheduleOutbox changes when a queued scheduled message will send. It
// updates both the Outbox row and its durable send job in one transaction; if
// the delivery job is already running, it rolls back with ErrOutboxBusy so the
// message is never lost or sent twice.
func (s *Service) RescheduleOutbox(ctx context.Context, workspaceID, userID, outboxID, ifMatch string, deliverAt time.Time) (MailOutboxResource, error) {
	return s.RescheduleOutboxWithOptions(ctx, workspaceID, userID, outboxID, ifMatch, deliverAt, RescheduleOutboxOptions{})
}

// RescheduleOutboxWithOptions changes when a queued scheduled message will send
// and optionally updates or validates its armed Follow-up Reminder against the
// new deliver_at time.
func (s *Service) RescheduleOutboxWithOptions(ctx context.Context, workspaceID, userID, outboxID, ifMatch string, deliverAt time.Time, opts RescheduleOutboxOptions) (MailOutboxResource, error) {
	if !id.IsValid(id.PrefixMailOutbox, outboxID) {
		return MailOutboxResource{}, ErrOutboxNotFound
	}
	if s.jobs == nil {
		return MailOutboxResource{}, errors.New("mail: job manager unavailable")
	}
	var (
		overrideFollowUp *MailFollowUpSpec
		err              error
	)
	if opts.FollowUpSet || opts.FollowUp != nil {
		overrideFollowUp, err = normalizeFollowUpSpec(opts.FollowUp, ErrInvalidCompose)
		if err != nil {
			return MailOutboxResource{}, err
		}
	}
	nowTime := s.clock.Now().UTC()
	if deliverAt.IsZero() || !deliverAt.After(nowTime) {
		return MailOutboxResource{}, ErrScheduleTimePassed
	}
	target := deliverAt.UTC()
	targetStr := db.FormatTime(target)
	nowStr := db.FormatTime(nowTime)

	var (
		out    MailOutboxResource
		change wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := outboxForActionTx(ctx, q, workspaceID, userID, outboxID)
		if err != nil {
			return err
		}
		currentRes := outboxFromRow(row)
		if strings.TrimSpace(ifMatch) != "" && !etagMatches(ifMatch, currentRes.ETag) {
			return &VersionConflictError{CurrentETag: currentRes.ETag}
		}
		if row.Status == OutboxSending || row.Status == OutboxSent || row.SmtpAcceptedAt != "" {
			return ErrOutboxAlreadySent
		}
		if row.Status != OutboxQueued || !row.Scheduled || row.Attempts > 0 {
			return ErrOutboxNotScheduled
		}
		effectiveFollowUp := decodeFollowUpSpec(row.FollowUpJson)
		if opts.FollowUpSet || opts.FollowUp != nil {
			effectiveFollowUp = overrideFollowUp
		}
		if err := validateFollowUpForDelivery(effectiveFollowUp, target, nowTime, true); err != nil {
			return err
		}
		updated, err := q.RescheduleMailOutbox(ctx, sqlcgen.RescheduleMailOutboxParams{
			DeliverAt:    targetStr,
			FollowUpJson: encodeFollowUpSpec(effectiveFollowUp),
			UpdatedAt:    nowStr,
			WorkspaceID:  workspaceID,
			ID:           row.ID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrOutboxAlreadySent
		}
		if err != nil {
			return err
		}
		found, err := s.jobs.RescheduleQueuedTx(ctx, q, workspaceID, sendJobDedupeKey(row.ID), target)
		if errors.Is(err, jobs.ErrJobBusy) {
			return ErrOutboxBusy
		}
		if err != nil {
			return err
		}
		if !found {
			payload, err := json.Marshal(sendMessagePayload{OutboxID: row.ID})
			if err != nil {
				return err
			}
			job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
				WorkspaceID: workspaceID,
				Pool:        jobs.PoolIO,
				Kind:        KindSendMessage,
				DedupeKey:   sendJobDedupeKey(row.ID),
				Payload:     payload,
				MaxAttempts: sendJobMaxAttempts,
				RunAt:       target,
			})
			if err != nil {
				return err
			}
			if job.Status == jobs.StatusRunning {
				return ErrOutboxBusy
			}
		}
		change, err = s.appendOutboxChangeTx(ctx, q, updated)
		if err != nil {
			return err
		}
		out = outboxFromRow(updated)
		return nil
	})
	if err != nil {
		return MailOutboxResource{}, err
	}
	s.notifyChanges([]wsync.Change{change})
	return out, nil
}

// replaceMessageDate rewrites the top-level Date header of an RFC 5322 message
// built by BuildMessage so a scheduled message carries its actual send time.
func replaceMessageDate(raw []byte, at time.Time) []byte {
	sep := []byte("\r\n\r\n")
	idx := bytes.Index(raw, sep)
	if idx < 0 {
		return raw
	}
	headerBlock := raw[:idx]
	bodyAndSep := raw[idx:]
	newDateLine := []byte("Date: " + at.UTC().Format(time.RFC1123Z))

	lines := bytes.Split(headerBlock, []byte("\r\n"))
	replaced := false
	out := make([][]byte, 0, len(lines)+1)
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if !replaced && len(line) >= 5 && strings.EqualFold(string(line[:5]), "Date:") {
			out = append(out, newDateLine)
			replaced = true
			// Skip any folded continuation lines belonging to the old Date header.
			for i+1 < len(lines) && len(lines[i+1]) > 0 && (lines[i+1][0] == ' ' || lines[i+1][0] == '\t') {
				i++
			}
			continue
		}
		out = append(out, line)
	}
	if !replaced {
		out = append([][]byte{newDateLine}, out...)
	}
	var buf bytes.Buffer
	buf.Grow(len(raw) + 64)
	for i, l := range out {
		if i > 0 {
			buf.WriteString("\r\n")
		}
		buf.Write(l)
	}
	buf.Write(bodyAndSep)
	return buf.Bytes()
}
