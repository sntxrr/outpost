package mail

import (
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

const (
	// KindUnsubscribePost executes an RFC 8058 one-click HTTPS POST after the
	// 5-second server-side Undo hold on the interactive I/O worker pool.
	KindUnsubscribePost = "mail.unsubscribe_post"

	// UnsubscribeOutboxKeyPrefix starts the idempotency key of Outbox entries
	// queued by mailto: unsubscribe fallback.
	UnsubscribeOutboxKeyPrefix = "unsub:"

	unsubscribeHoldDelay       = 5 * time.Second
	unsubscribePostMaxAttempts = 1

	UnsubscribeModeNone          = "none"
	UnsubscribeModeOneClickPost  = "one_click_post"
	UnsubscribeModeMailto        = "mailto"
	UnsubscribeModeExternalHTTPS = "external_https"

	UnsubscribeMethodOneClickPost = "one_click_post"
	UnsubscribeMethodMailto       = "mailto"
	UnsubscribeMethodManualWeb    = "manual_web"

	UnsubscribeStatusPending   = "pending"
	UnsubscribeStatusCompleted = "completed"
	UnsubscribeStatusFailed    = "failed"
)

var (
	// ErrUnsubscribeNotFound indicates no mail_unsubscribes record with the
	// given ID or list_key exists in the Workspace.
	ErrUnsubscribeNotFound = errors.New("Unsubscribe record not found.")
	// ErrUnsubscribeNotAvailable indicates the message is not eligible for
	// unsubscribe (for example in Spam/Trash/Drafts/Sent, unverified sender,
	// or missing a valid List-Unsubscribe header for the requested method).
	ErrUnsubscribeNotAvailable = errors.New("Unsubscribe is not available for this message.")
	// ErrUnsubscribeAlreadySent indicates a pending unsubscribe has already
	// started or completed and can no longer be undone.
	ErrUnsubscribeAlreadySent = errors.New("This unsubscribe request is already on its way, so it can't be undone.")
	// ErrInvalidUnsubscribe indicates invalid parameters on an unsubscribe request.
	ErrInvalidUnsubscribe = errors.New("Invalid unsubscribe request.")
	// ErrOutboxUnsubscribe refuses to restore an unsubscribe email as a composer draft.
	ErrOutboxUnsubscribe = errors.New("This message is an unsubscribe request, so it can't go back to a draft. Discard it instead.")
)

// IsUnsubscribeOutboxKey reports whether an Outbox entry was queued for a
// mailto: unsubscribe request.
func IsUnsubscribeOutboxKey(key string) bool {
	return strings.HasPrefix(key, UnsubscribeOutboxKeyPrefix)
}

// MailMessageUnsubscribe is the server-evaluated unsubscribe capability and
// current status attached to GET /api/v1/mail/messages/{id}.
type MailMessageUnsubscribe struct {
	Mode                   string `json:"mode" enum:"none,one_click_post,mailto,external_https" doc:"Best eligible unsubscribe mode for this message."`
	ListKey                string `json:"list_key,omitempty" doc:"Canonical per-Mail Account list identity key."`
	DisplayLabel           string `json:"display_label,omitempty" doc:"Human-readable mailing-list or sender label."`
	Target                 string `json:"target,omitempty" doc:"Safe display target: hostname for HTTPS modes or sanitized recipient address for mailto."`
	ExternalURL            string `json:"external_url,omitempty" doc:"Validated https:// URL exposed only for external_https mode or manual fallback after a failed one_click_post."`
	CanFallbackMailto      bool   `json:"can_fallback_mailto,omitempty" doc:"True when a validated mailto: target exists and SMTP is configured on the account for manual fallback."`
	FallbackMailtoTarget   string `json:"fallback_mailto_target,omitempty" doc:"Sanitized mailto: recipient available for manual fallback when CanFallbackMailto is true."`
	UnsubscribeID          string `json:"unsubscribe_id,omitempty" doc:"Stored mail_unsubscribes identifier (mun_...) when a record exists for this account and list_key."`
	Status                 string `json:"status,omitempty" enum:",pending,completed,failed" doc:"Current unsubscribe record status for this account and list_key."`
	Method                 string `json:"method,omitempty" enum:",one_click_post,mailto,manual_web" doc:"Method of the stored unsubscribe record, if any."`
	UnsubscribedAt         string `json:"unsubscribed_at,omitempty" doc:"Timestamp when the unsubscribe completed or was recorded (RFC 3339)."`
	PreviouslyUnsubscribed bool   `json:"previously_unsubscribed" doc:"True when a completed unsubscribe record exists for (mail_account_id, list_key) and this message arrived after unsubscribed_at."`
	OutboxID               string `json:"outbox_id,omitempty" doc:"Outbox identifier (obx_...) for a mailto: unsubscribe."`
	LastError              string `json:"last_error,omitempty" doc:"Generic failure summary when status is failed."`
}

// MailUnsubscribeResource represents one per-Mail Account unsubscribe record
// (mun_...) returned by /api/v1/mail/messages/{id}/unsubscribe and
// /api/v1/mail/unsubscribes.
type MailUnsubscribeResource struct {
	ID             string `json:"id" doc:"Unsubscribe record identifier (mun_...)."`
	AccountID      string `json:"account_id" doc:"Mail Account identifier (mac_...)."`
	AccountName    string `json:"account_name,omitempty" doc:"Display name of the Mail Account."`
	AccountEmail   string `json:"account_email,omitempty" doc:"Email address of the Mail Account."`
	ListKey        string `json:"list_key" doc:"Canonical per-Mail Account list identity key."`
	DisplayLabel   string `json:"display_label" doc:"Human-readable mailing-list or sender label."`
	Method         string `json:"method" enum:"one_click_post,mailto,manual_web" doc:"Unsubscribe method used."`
	Status         string `json:"status" enum:"pending,completed,failed" doc:"Current unsubscribe status."`
	Target         string `json:"target,omitempty" doc:"Safe display target (hostname or sanitized mailto: recipient) when executing from a message."`
	UnsubscribedAt string `json:"unsubscribed_at,omitempty" doc:"Timestamp when the unsubscribe completed (RFC 3339)."`
	HoldUntil      string `json:"hold_until,omitempty" doc:"When a pending Undo hold expires and execution begins (RFC 3339)."`
	OutboxID       string `json:"outbox_id,omitempty" doc:"Outbox identifier (obx_...) for a mailto: unsubscribe."`
	LastError      string `json:"last_error,omitempty" doc:"Generic failure summary when status is failed."`
	CreatedAt      string `json:"created_at"`
	UpdatedAt      string `json:"updated_at"`
}

// ListUnsubscribesParams filters and paginates GET /api/v1/mail/unsubscribes.
type ListUnsubscribesParams struct {
	AccountID string
	After     string
	Limit     int
}

type unsubscribePostJobPayload struct {
	UnsubscribeID string `json:"unsubscribe_id"`
	AccountID     string `json:"account_id"`
	MessageID     string `json:"message_id"`
}

type evaluatedMessageUnsubscribe struct {
	eligible     bool
	folderRole   string
	hasSMTP      bool
	isOneClick   bool
	parsed       ParsedListUnsubscribe
	listKey      string
	displayLabel string
	mode         string
	target       string
	externalURL  string
}

func unsubscribePostDedupeKey(unsubscribeID string) string {
	return KindUnsubscribePost + ":" + unsubscribeID
}

func (s *Service) registerUnsubscribeJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindUnsubscribePost, jobs.PoolIO, s.endsQuietlyOnRemoval(s.runUnsubscribePostJob)); err != nil {
		return err
	}
	return mgr.RegisterOnFailed(KindUnsubscribePost, s.onUnsubscribePostFailedTx)
}

func unsubscribeFromRow(r sqlcgen.MailUnsubscribe, acctName, acctEmail, target, holdUntil string) MailUnsubscribeResource {
	return MailUnsubscribeResource{
		ID:             r.ID,
		AccountID:      r.MailAccountID,
		AccountName:    acctName,
		AccountEmail:   acctEmail,
		ListKey:        r.ListKey,
		DisplayLabel:   r.DisplayLabel,
		Method:         r.Method,
		Status:         r.Status,
		Target:         target,
		UnsubscribedAt: r.UnsubscribedAt,
		HoldUntil:      holdUntil,
		OutboxID:       r.OutboxID,
		LastError:      r.LastError,
		CreatedAt:      r.CreatedAt,
		UpdatedAt:      r.UpdatedAt,
	}
}

func unsubscribeFromListRow(r sqlcgen.ListMailUnsubscribesRow) MailUnsubscribeResource {
	return MailUnsubscribeResource{
		ID:             r.ID,
		AccountID:      r.MailAccountID,
		AccountName:    r.AccountName,
		AccountEmail:   r.AccountEmail,
		ListKey:        r.ListKey,
		DisplayLabel:   r.DisplayLabel,
		Method:         r.Method,
		Status:         r.Status,
		UnsubscribedAt: r.UnsubscribedAt,
		OutboxID:       r.OutboxID,
		LastError:      r.LastError,
		CreatedAt:      r.CreatedAt,
		UpdatedAt:      r.UpdatedAt,
	}
}

// backfillMessageListAndAuthHeaders streams at most 64 KiB of the cached raw
// RFC 5322 header prefix when a message lacks list_key (pre-upgrade row) or
// lacks both list_id and list_unsubscribe, persisting the parsed list, DKIM,
// list_key, auto_submitted_kind, and auth columns back to SQLite.
func (s *Service) backfillMessageListAndAuthHeaders(ctx context.Context, workspaceID string, row sqlcgen.MailMessage) sqlcgen.MailMessage {
	if row.RawBlobSha256 == "" {
		return row
	}
	needsListKey := row.ListKey == ""
	needsListHeaders := row.ListID == "" && row.ListUnsubscribe == ""
	if !needsListKey && !needsListHeaders {
		return row
	}
	if s.hasNoListHeaders(row.RawBlobSha256) {
		return row
	}
	bs, err := s.BlobStore()
	if err != nil {
		return row
	}
	rc, err := bs.Open(workspaceID, row.RawBlobSha256)
	if err != nil {
		return row
	}
	headerBytes := readRawHeaderBlock(rc, maxHeaderPrefixBytes)
	_ = rc.Close()
	if len(headerBytes) == 0 {
		return row
	}

	lh := ExtractListHeaders(headerBytes)
	var auth TrustedAuthResult
	if acct, aerr := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          row.MailAccountID,
	}); aerr == nil {
		learned := s.loadAccountTrustedAuthservID(ctx, workspaceID, row.MailAccountID)
		auth = ParseTrustedAuthResults(headerBytes, AuthservMatcherForAccountWithLearned(acct.Provider, acct.ImapHost, learned))
	}
	listKey := DeriveListKey(lh.ListID, lh.ListUnsubscribe, row.FromAddress)
	autoKind := normalizeAutoSubmittedKind(lh.AutoSubmittedKind)

	if lh.ListID != "" || lh.ListUnsubscribe != "" || lh.ListUnsubscribePost != "" || listKey != "" || autoKind != AutoSubmittedNone || auth.ListUnsubscribeDKIMOK || auth.SenderVerified {
		_ = s.store.WriteQueries().BackfillMailMessageListHeaders(ctx, sqlcgen.BackfillMailMessageListHeadersParams{
			ListID:                lh.ListID,
			ListUnsubscribe:       lh.ListUnsubscribe,
			ListUnsubscribePost:   lh.ListUnsubscribePost,
			ListUnsubscribeDkimOk: boolToInt64(auth.ListUnsubscribeDKIMOK),
			ListKey:               listKey,
			AutoSubmittedKind:     autoKind,
			AuthDmarcPass:         boolToInt64(auth.DMARCPass),
			AuthBimiSelector:      auth.BIMISelector,
			AuthSenderVerified:    boolToInt64(auth.SenderVerified),
			WorkspaceID:           workspaceID,
			ID:                    row.ID,
		})
		if lh.ListID != "" || lh.ListUnsubscribe != "" || autoKind != AutoSubmittedNone {
			nowStr := db.FormatTime(s.clock.Now().UTC())
			var viewChanges []wsync.Change
			var viewTouched bool
			if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				viewChanges = viewChanges[:0]
				viewTouched = false
				updated, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: workspaceID, ID: row.ID})
				if err != nil || updated.IsDraft != 0 {
					return nil
				}
				folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{WorkspaceID: workspaceID, ID: updated.FolderID})
				if err != nil || isRuleViewExcludedFolderRole(folder.Role) {
					return nil
				}
				changedViews, err := s.classifyAndSyncMessageViewsTx(ctx, q, workspaceID, updated, folder.Role, nowStr)
				if err != nil {
					return err
				}
				for _, vid := range changedViews {
					viewTouched = true
					vch, verr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  workspaceID,
						Pillar:       "mail",
						ResourceType: "mail_view",
						ResourceID:   vid,
						Op:           wsync.OpUpsert,
					})
					if verr != nil {
						return verr
					}
					viewChanges = append(viewChanges, vch)
				}
				return nil
			}); err != nil {
				if s.logger != nil {
					s.logger.WarnContext(ctx, "mail views reclassify after list-header backfill failed", "error", err)
				}
			} else if viewTouched {
				if s.syncSvc != nil {
					for _, vch := range viewChanges {
						s.syncSvc.NotifyChange(vch)
					}
				}
				s.publishViewCounts(ctx, workspaceID, row.MailAccountID)
			}
		}
	}
	if lh.ListID == "" && lh.ListUnsubscribe == "" {
		s.rememberNoListHeaders(row.RawBlobSha256)
	}

	// Mirror SQLite BackfillMailMessageListHeaders update onto the in-memory row.
	if row.ListID == "" {
		row.ListID = lh.ListID
	}
	if row.ListUnsubscribe == "" || needsListKey {
		row.ListUnsubscribe = lh.ListUnsubscribe
	}
	if row.ListUnsubscribePost == "" || needsListKey {
		row.ListUnsubscribePost = lh.ListUnsubscribePost
	}
	if needsListKey {
		row.ListUnsubscribeDkimOk = boolToInt64(auth.ListUnsubscribeDKIMOK)
	}
	if row.AutoSubmittedKind == "" || row.AutoSubmittedKind == AutoSubmittedNone || needsListKey {
		row.AutoSubmittedKind = autoKind
	}
	if needsListKey {
		if row.AuthDmarcPass == 0 {
			row.AuthDmarcPass = boolToInt64(auth.DMARCPass)
		}
		if row.AuthBimiSelector == "" {
			row.AuthBimiSelector = auth.BIMISelector
		}
		if row.AuthSenderVerified == 0 {
			row.AuthSenderVerified = boolToInt64(auth.SenderVerified)
		}
		if row.ListKey == "" {
			row.ListKey = listKey
		}
	}
	return row
}

// recheckUnverifiedMessageAuth re-evaluates sender authentication on open for a
// message currently stored with auth_sender_verified = 0 and a cached raw blob.
// This covers existing messages after an account learns its inbound mail filter
// (Part B) as well as direct DKIM verification (Part A), while caching still-
// unverified results in memory per (account, blob, learned filter, DNS setting)
// so repeat opens avoid disk I/O and DNS lookups.
func (s *Service) recheckUnverifiedMessageAuth(ctx context.Context, workspaceID string, row sqlcgen.MailMessage) sqlcgen.MailMessage {
	if row.IsDraft != 0 || row.AuthSenderVerified != 0 || row.RawBlobSha256 == "" {
		return row
	}
	learned := s.loadAccountTrustedAuthservID(ctx, workspaceID, row.MailAccountID)
	dkimOn := s.dkimDNSVerificationEnabled()
	cacheKey := unverifiedAuthCacheKey{
		accountID:       row.MailAccountID,
		sha256:          row.RawBlobSha256,
		learnedAuthserv: learned,
		dkimEnabled:     dkimOn,
	}
	if s.hasUnverifiedAuthChecked(cacheKey) {
		return row
	}

	acct, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          row.MailAccountID,
	})
	if err != nil {
		return row
	}
	folderRole := ""
	if f, ferr := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
		WorkspaceID: workspaceID,
		ID:          row.FolderID,
	}); ferr == nil {
		folderRole = f.Role
	}

	bs, err := s.BlobStore()
	if err != nil {
		return row
	}
	raw, err := bs.Get(workspaceID, row.RawBlobSha256)
	if err != nil || len(raw) == 0 {
		return row
	}

	auth, obs := s.evaluateMessageAuthHybrid(
		ctx,
		acct.Provider,
		acct.ImapHost,
		learned,
		folderRole,
		row.RawBlobSha256,
		raw,
		true,
	)
	if obs != nil {
		newTrusted, promoted, _ := s.recordAuthFilterObservations(ctx, workspaceID, row.MailAccountID, []authFilterObservation{*obs})
		if promoted && newTrusted != "" {
			reAuth := ParseTrustedAuthResults(raw, AuthservMatcherForAccountWithLearned(acct.Provider, acct.ImapHost, newTrusted))
			auth = mergeTrustedAuthResults(auth, reAuth)
		}
	}

	if auth.SenderVerified || auth.DMARCPass || auth.ListUnsubscribeDKIMOK || auth.BIMISelector != "" {
		_ = s.store.WriteQueries().UpdateMailMessageAuthResults(ctx, sqlcgen.UpdateMailMessageAuthResultsParams{
			AuthDmarcPass:         boolToInt64(auth.DMARCPass),
			AuthBimiSelector:      auth.BIMISelector,
			AuthSenderVerified:    boolToInt64(auth.SenderVerified),
			ListUnsubscribeDkimOk: boolToInt64(auth.ListUnsubscribeDKIMOK),
			WorkspaceID:           workspaceID,
			ID:                    row.ID,
		})
		if row.AuthDmarcPass == 0 {
			row.AuthDmarcPass = boolToInt64(auth.DMARCPass)
		}
		if row.AuthBimiSelector == "" {
			row.AuthBimiSelector = auth.BIMISelector
		}
		if row.AuthSenderVerified == 0 {
			row.AuthSenderVerified = boolToInt64(auth.SenderVerified)
		}
		if row.ListUnsubscribeDkimOk == 0 {
			row.ListUnsubscribeDkimOk = boolToInt64(auth.ListUnsubscribeDKIMOK)
		}
		return row
	}

	s.rememberUnverifiedAuthChecked(cacheKey)
	return row
}

func evaluateMessageUnsubscribeCore(row sqlcgen.MailMessage, folderRole string, hasSMTP bool) evaluatedMessageUnsubscribe {
	res := evaluatedMessageUnsubscribe{
		folderRole: folderRole,
		hasSMTP:    hasSMTP,
		mode:       UnsubscribeModeNone,
	}
	if row.IsDraft != 0 || !isAutoApplyEligibleFolderRole(folderRole) {
		return res
	}
	if row.AuthSenderVerified == 0 {
		return res
	}
	res.eligible = true
	res.parsed = ParseListUnsubscribeValue(row.ListUnsubscribe)
	res.listKey = row.ListKey
	if res.listKey == "" {
		res.listKey = DeriveListKey(row.ListID, row.ListUnsubscribe, row.FromAddress)
	}
	res.isOneClick = res.parsed.HTTPSURL != "" &&
		ParseListUnsubscribePostValue(row.ListUnsubscribePost) == ListUnsubscribePostOneClick &&
		row.ListUnsubscribeDkimOk == 1

	switch {
	case res.isOneClick:
		res.mode = UnsubscribeModeOneClickPost
		res.target = res.parsed.HTTPSHost
	case res.parsed.Mailto != nil && hasSMTP:
		res.mode = UnsubscribeModeMailto
		res.target = res.parsed.Mailto.To
	case res.parsed.HTTPSURL != "":
		res.mode = UnsubscribeModeExternalHTTPS
		res.target = res.parsed.HTTPSHost
		res.externalURL = res.parsed.HTTPSURL
	default:
		res.mode = UnsubscribeModeNone
	}

	res.displayLabel = ExtractListDisplayLabel(row.ListID, row.FromName, row.FromAddress, res.target)
	return res
}

func messageArrivedAfterUnsubscribe(receivedAt, unsubscribedAt string) bool {
	if receivedAt == "" || unsubscribedAt == "" {
		return false
	}
	rt, rerr := time.Parse(time.RFC3339Nano, receivedAt)
	ut, uerr := time.Parse(time.RFC3339Nano, unsubscribedAt)
	if rerr == nil && uerr == nil {
		return rt.After(ut)
	}
	return receivedAt > unsubscribedAt
}

func (s *Service) evaluateMessageUnsubscribe(ctx context.Context, workspaceID string, row sqlcgen.MailMessage) (MailMessageUnsubscribe, error) {
	if row.IsDraft != 0 || row.AuthSenderVerified == 0 {
		return MailMessageUnsubscribe{Mode: UnsubscribeModeNone}, nil
	}
	q := s.store.Queries()
	folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
		WorkspaceID: workspaceID,
		ID:          row.FolderID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return MailMessageUnsubscribe{Mode: UnsubscribeModeNone}, nil
	}
	if err != nil {
		return MailMessageUnsubscribe{}, err
	}
	if !isAutoApplyEligibleFolderRole(folder.Role) {
		return MailMessageUnsubscribe{Mode: UnsubscribeModeNone}, nil
	}
	acct, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          row.MailAccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return MailMessageUnsubscribe{Mode: UnsubscribeModeNone}, nil
	}
	if err != nil {
		return MailMessageUnsubscribe{}, err
	}

	ev := evaluateMessageUnsubscribeCore(row, folder.Role, strings.TrimSpace(acct.SmtpHost) != "")
	out := MailMessageUnsubscribe{
		Mode:         ev.mode,
		ListKey:      ev.listKey,
		DisplayLabel: ev.displayLabel,
		Target:       ev.target,
		ExternalURL:  ev.externalURL,
	}
	if ev.mode == UnsubscribeModeOneClickPost && ev.parsed.Mailto != nil && ev.hasSMTP {
		out.CanFallbackMailto = true
		out.FallbackMailtoTarget = ev.parsed.Mailto.To
	}

	if ev.listKey != "" {
		rec, err := q.GetMailUnsubscribeByListKey(ctx, sqlcgen.GetMailUnsubscribeByListKeyParams{
			WorkspaceID:   workspaceID,
			MailAccountID: row.MailAccountID,
			ListKey:       ev.listKey,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return MailMessageUnsubscribe{}, err
		}
		if err == nil {
			out.UnsubscribeID = rec.ID
			out.Status = rec.Status
			out.Method = rec.Method
			out.UnsubscribedAt = rec.UnsubscribedAt
			out.OutboxID = rec.OutboxID
			out.LastError = rec.LastError
			if rec.Status == UnsubscribeStatusCompleted && messageArrivedAfterUnsubscribe(row.ReceivedAt, rec.UnsubscribedAt) {
				out.PreviouslyUnsubscribed = true
			}
			// Expose validated https:// URL for manual fallback only when one_click_post failed.
			if ev.mode == UnsubscribeModeOneClickPost && rec.Status == UnsubscribeStatusFailed && ev.parsed.HTTPSURL != "" {
				out.ExternalURL = ev.parsed.HTTPSURL
			}
		}
	}
	return out, nil
}

// UnsubscribeMessage executes an unsubscribe action for messageID:
//   - methodOverride == "" uses the message's best server-evaluated mode (one_click_post or mailto).
//   - methodOverride == "one_click_post" executes RFC 8058 one-click POST (5s Undo hold).
//   - methodOverride == "mailto" queues a plain-text Outbox send (no signature, max(undo_send_seconds, 5s) hold).
//   - methodOverride == "manual_web" records a completed manual_web unsubscribe.
func (s *Service) UnsubscribeMessage(ctx context.Context, workspaceID, userID, messageID, methodOverride string) (MailUnsubscribeResource, error) {
	res, _, err := s.unsubscribeMessage(ctx, workspaceID, userID, messageID, methodOverride)
	return res, err
}

func (s *Service) unsubscribeMessage(ctx context.Context, workspaceID, userID, messageID, methodOverride string) (MailUnsubscribeResource, bool, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MailUnsubscribeResource{}, false, ErrMessageNotFound
	}
	methodOverride = strings.TrimSpace(methodOverride)
	switch methodOverride {
	case "", UnsubscribeMethodOneClickPost, UnsubscribeMethodMailto, UnsubscribeMethodManualWeb:
	default:
		return MailUnsubscribeResource{}, false, fmt.Errorf("%w: unsupported unsubscribe method %q", ErrInvalidUnsubscribe, methodOverride)
	}

	// Best-effort lazy 64 KiB header-prefix backfill before entering the write tx
	// so pre-upgrade cached messages work cleanly even without a prior GetMessage.
	preRow, err := s.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
		WorkspaceID: workspaceID,
		ID:          messageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return MailUnsubscribeResource{}, false, ErrMessageNotFound
	}
	if err != nil {
		return MailUnsubscribeResource{}, false, err
	}
	if preRow.RawBlobSha256 != "" && (preRow.ListKey == "" || (preRow.ListID == "" && preRow.ListUnsubscribe == "")) {
		_ = s.backfillMessageListAndAuthHeaders(ctx, workspaceID, preRow)
	}

	var (
		out     MailUnsubscribeResource
		created bool
		changes []wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		created = false
		user, err := q.GetUserWithWorkspaceByID(ctx, userID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != workspaceID)) {
			return ErrUnauthenticated
		}
		if err != nil {
			return err
		}

		row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          messageID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}

		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          row.FolderID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, row.MailAccountID)
		if err != nil {
			return err
		}

		hasSMTP := strings.TrimSpace(acct.SmtpHost) != ""
		ev := evaluateMessageUnsubscribeCore(row, folder.Role, hasSMTP)
		if !ev.eligible || ev.listKey == "" {
			return ErrUnsubscribeNotAvailable
		}

		chosen := methodOverride
		if chosen == "" {
			switch ev.mode {
			case UnsubscribeModeOneClickPost:
				chosen = UnsubscribeMethodOneClickPost
			case UnsubscribeModeMailto:
				chosen = UnsubscribeMethodMailto
			default:
				return ErrUnsubscribeNotAvailable
			}
		}

		switch chosen {
		case UnsubscribeMethodOneClickPost:
			if !ev.isOneClick {
				return ErrUnsubscribeNotAvailable
			}
			if s.jobs == nil {
				return errors.New("mail: job manager unavailable")
			}
		case UnsubscribeMethodMailto:
			if ev.parsed.Mailto == nil {
				return ErrUnsubscribeNotAvailable
			}
			if !hasSMTP {
				return ErrSMTPNotConfigured
			}
			if s.jobs == nil {
				return errors.New("mail: job manager unavailable")
			}
		case UnsubscribeMethodManualWeb:
			if ev.parsed.HTTPSURL == "" {
				return ErrUnsubscribeNotAvailable
			}
		}

		// If an existing record exists for (workspace, account, list_key), handle
		// idempotency or clean up any prior pending job or stale failed Outbox entry.
		existing, existErr := q.GetMailUnsubscribeByListKey(ctx, sqlcgen.GetMailUnsubscribeByListKeyParams{
			WorkspaceID:   workspaceID,
			MailAccountID: acct.ID,
			ListKey:       ev.listKey,
		})
		if existErr != nil && !errors.Is(existErr, sql.ErrNoRows) {
			return existErr
		}
		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)

		if existErr == nil {
			if existing.Status == UnsubscribeStatusPending {
				if existing.Method == chosen {
					target := ev.target
					if chosen == UnsubscribeMethodMailto && ev.parsed.Mailto != nil {
						target = ev.parsed.Mailto.To
					} else if chosen == UnsubscribeMethodOneClickPost || chosen == UnsubscribeMethodManualWeb {
						target = ev.parsed.HTTPSHost
					}
					out = unsubscribeFromRow(existing, acct.Name, acct.Email, target, "")
					return nil
				}
				// Switching method while another attempt is still pending: cancel old pending work.
				if err := s.cancelPendingUnsubscribeWorkTx(ctx, q, workspaceID, existing, nowStr, &changes); err != nil {
					return err
				}
			} else if existing.Status == UnsubscribeStatusFailed && existing.Method == UnsubscribeMethodMailto && existing.OutboxID != "" {
				// Clean up any stale failed Outbox entry so it cannot be resent
				// after being replaced by a newer unsubscribe attempt.
				if err := s.discardStaleUnsubscribeOutboxTx(ctx, q, workspaceID, existing.OutboxID, &changes); err != nil {
					return err
				}
			}
		}

		recID, err := id.New(id.PrefixMailUnsubscribe)
		if err != nil {
			return err
		}

		switch chosen {
		case UnsubscribeMethodManualWeb:
			rec, err := q.UpsertMailUnsubscribe(ctx, sqlcgen.UpsertMailUnsubscribeParams{
				ID:             recID,
				WorkspaceID:    workspaceID,
				MailAccountID:  acct.ID,
				ListKey:        ev.listKey,
				DisplayLabel:   ev.displayLabel,
				Method:         UnsubscribeMethodManualWeb,
				Status:         UnsubscribeStatusCompleted,
				UnsubscribedAt: nowStr,
				TargetUrl:      "",
				OutboxID:       "",
				JobID:          "",
				LastError:      "",
				CreatedAt:      nowStr,
				UpdatedAt:      nowStr,
			})
			if err != nil {
				return err
			}
			created = rec.ID == recID
			ch, err := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, rec.ID, acct.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, ev.parsed.HTTPSHost, "")
			return nil

		case UnsubscribeMethodOneClickPost:
			rec, err := q.UpsertMailUnsubscribe(ctx, sqlcgen.UpsertMailUnsubscribeParams{
				ID:             recID,
				WorkspaceID:    workspaceID,
				MailAccountID:  acct.ID,
				ListKey:        ev.listKey,
				DisplayLabel:   ev.displayLabel,
				Method:         UnsubscribeMethodOneClickPost,
				Status:         UnsubscribeStatusPending,
				UnsubscribedAt: "",
				TargetUrl:      ev.parsed.HTTPSURL,
				OutboxID:       "",
				JobID:          "",
				LastError:      "",
				CreatedAt:      nowStr,
				UpdatedAt:      nowStr,
			})
			if err != nil {
				return err
			}
			created = rec.ID == recID
			runAt := now.Add(unsubscribeHoldDelay)
			payloadBytes, err := json.Marshal(unsubscribePostJobPayload{
				UnsubscribeID: rec.ID,
				AccountID:     acct.ID,
				MessageID:     row.ID,
			})
			if err != nil {
				return fmt.Errorf("marshal mail.unsubscribe_post payload: %w", err)
			}
			job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
				WorkspaceID: workspaceID,
				Pool:        jobs.PoolIO,
				Kind:        KindUnsubscribePost,
				DedupeKey:   unsubscribePostDedupeKey(rec.ID),
				Payload:     payloadBytes,
				MaxAttempts: unsubscribePostMaxAttempts,
				RunAt:       runAt,
			})
			if err != nil {
				return err
			}
			if err := q.SetMailUnsubscribeJobID(ctx, sqlcgen.SetMailUnsubscribeJobIDParams{
				JobID:       job.ID,
				UpdatedAt:   nowStr,
				WorkspaceID: workspaceID,
				ID:          rec.ID,
			}); err != nil {
				return err
			}
			rec.JobID = job.ID
			ch, err := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, rec.ID, acct.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, ch)
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, ev.parsed.HTTPSHost, db.FormatTime(runAt))
			return nil

		case UnsubscribeMethodMailto:
			mt := ev.parsed.Mailto
			undoDelay, err := undoSendDelayTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			hold := max(undoDelay, unsubscribeHoldDelay)
			deliverAt := now.Add(hold)
			deliverAtStr := db.FormatTime(deliverAt)

			from := MailAddress{Name: user.DisplayName, Address: acct.Email}
			var replyTo []MailAddress
			if ident, ierr := sendingIdentityTx(ctx, q, workspaceID, acct.ID, ""); ierr == nil {
				from, replyTo = senderFor(ident, user.DisplayName)
			} else if !errors.Is(ierr, sql.ErrNoRows) {
				return ierr
			}

			subject := mt.Subject
			if subject == "" {
				subject = "Unsubscribe"
			}
			built, err := BuildMessage(OutgoingMessage{
				From:      from,
				ReplyTo:   replyTo,
				To:        []MailAddress{{Address: mt.To}},
				Subject:   subject,
				PlainText: true,
				Text:      mt.Body,
				Date:      deliverAt,
			})
			if err != nil {
				return err
			}

			outboxID, err := id.New(id.PrefixMailOutbox)
			if err != nil {
				return err
			}
			rcptJSON, err := json.Marshal(built.Recipients)
			if err != nil {
				return err
			}
			obxRow, err := q.CreateMailOutbox(ctx, sqlcgen.CreateMailOutboxParams{
				ID:                 outboxID,
				WorkspaceID:        workspaceID,
				MailAccountID:      acct.ID,
				IdempotencyKey:     UnsubscribeOutboxKeyPrefix + outboxID,
				MessageIDHeader:    built.MessageID,
				Subject:            cleanHeaderText(subject),
				EnvelopeFrom:       from.Address,
				RecipientsJson:     string(rcptJSON),
				RawMessage:         built.Raw,
				DraftJson:          "{}",
				DeliverAt:          deliverAtStr,
				CalendarEventState: CalendarEventStateNone,
				CalendarEventIcal:  "",
				CreatedAt:          nowStr,
				UpdatedAt:          nowStr,
			})
			if err != nil {
				return err
			}
			sendPayload, err := json.Marshal(sendMessagePayload{OutboxID: obxRow.ID})
			if err != nil {
				return err
			}
			job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
				WorkspaceID: workspaceID,
				Pool:        jobs.PoolIO,
				Kind:        KindSendMessage,
				DedupeKey:   sendJobDedupeKey(obxRow.ID),
				Payload:     sendPayload,
				MaxAttempts: sendJobMaxAttempts,
				RunAt:       deliverAt,
			})
			if err != nil {
				return err
			}

			rec, err := q.UpsertMailUnsubscribe(ctx, sqlcgen.UpsertMailUnsubscribeParams{
				ID:             recID,
				WorkspaceID:    workspaceID,
				MailAccountID:  acct.ID,
				ListKey:        ev.listKey,
				DisplayLabel:   ev.displayLabel,
				Method:         UnsubscribeMethodMailto,
				Status:         UnsubscribeStatusPending,
				UnsubscribedAt: "",
				TargetUrl:      "",
				OutboxID:       obxRow.ID,
				JobID:          job.ID,
				LastError:      "",
				CreatedAt:      nowStr,
				UpdatedAt:      nowStr,
			})
			if err != nil {
				return err
			}
			created = rec.ID == recID

			obxCh, err := s.appendOutboxChangeTx(ctx, q, obxRow)
			if err != nil {
				return err
			}
			unsubCh, err := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, rec.ID, acct.ID, wsync.OpUpsert)
			if err != nil {
				return err
			}
			changes = append(changes, obxCh, unsubCh)
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, mt.To, deliverAtStr)
			return nil
		}
		return ErrUnsubscribeNotAvailable
	})
	if err != nil {
		return MailUnsubscribeResource{}, false, err
	}
	s.notifyChanges(changes)
	return out, created, nil
}

// UndoMessageUnsubscribe cancels a pending one_click_post or mailto unsubscribe
// before it fires, deleting the mail_unsubscribes record and cancelling the
// queued background job / Outbox entry atomically.
func (s *Service) UndoMessageUnsubscribe(ctx context.Context, workspaceID, userID, messageID string) error {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return ErrMessageNotFound
	}
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		msg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          messageID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}
		listKey := msg.ListKey
		if listKey == "" {
			listKey = DeriveListKey(msg.ListID, msg.ListUnsubscribe, msg.FromAddress)
		}
		if listKey == "" {
			return ErrUnsubscribeNotFound
		}
		rec, err := q.GetMailUnsubscribeByListKey(ctx, sqlcgen.GetMailUnsubscribeByListKeyParams{
			WorkspaceID:   workspaceID,
			MailAccountID: msg.MailAccountID,
			ListKey:       listKey,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnsubscribeNotFound
		}
		if err != nil {
			return err
		}
		if rec.Status != UnsubscribeStatusPending {
			return ErrUnsubscribeAlreadySent
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if err := s.cancelPendingUnsubscribeWorkTx(ctx, q, workspaceID, rec, nowStr, &changes); err != nil {
			return err
		}
		if _, err := q.DeleteMailUnsubscribe(ctx, sqlcgen.DeleteMailUnsubscribeParams{
			WorkspaceID: workspaceID,
			ID:          rec.ID,
		}); err != nil {
			return err
		}
		ch, err := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, rec.ID, rec.MailAccountID, wsync.OpDelete)
		if err != nil {
			return err
		}
		changes = append(changes, ch)
		return nil
	})
	if err != nil {
		return err
	}
	s.notifyChanges(changes)
	return nil
}

// cancelPendingUnsubscribeWorkTx atomically cancels the queued job (and Outbox
// entry for mailto) of a pending unsubscribe. If the job has already started
// executing or SMTP sending, it returns ErrUnsubscribeAlreadySent.
func (s *Service) cancelPendingUnsubscribeWorkTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	rec sqlcgen.MailUnsubscribe,
	nowStr string,
	changes *[]wsync.Change,
) error {
	switch rec.Method {
	case UnsubscribeMethodOneClickPost:
		if rec.JobID == "" {
			return ErrUnsubscribeAlreadySent
		}
		n, err := q.CancelQueuedJobByID(ctx, sqlcgen.CancelQueuedJobByIDParams{
			UpdatedAt:   nowStr,
			ID:          rec.JobID,
			WorkspaceID: sql.NullString{String: workspaceID, Valid: true},
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrUnsubscribeAlreadySent
		}
		return nil

	case UnsubscribeMethodMailto:
		if rec.OutboxID == "" {
			return ErrUnsubscribeAlreadySent
		}
		obxRow, err := q.DeleteUnsentMailOutbox(ctx, sqlcgen.DeleteUnsentMailOutboxParams{
			WorkspaceID: workspaceID,
			ID:          rec.OutboxID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnsubscribeAlreadySent
		}
		if err != nil {
			return err
		}
		if s.jobs != nil {
			if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, sendJobDedupeKey(obxRow.ID)); err != nil {
				return err
			}
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_outbox",
			ResourceID:   obxRow.ID,
			ParentID:     obxRow.MailAccountID,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		*changes = append(*changes, ch)
		return nil

	default:
		return ErrUnsubscribeAlreadySent
	}
}

// ExecuteMessageUnsubscribeNow releases the Undo hold on a pending unsubscribe
// immediately (supporting the "Now" / "Send now" toast action).
func (s *Service) ExecuteMessageUnsubscribeNow(ctx context.Context, workspaceID, userID, messageID string) (MailUnsubscribeResource, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MailUnsubscribeResource{}, ErrMessageNotFound
	}
	if s.jobs == nil {
		return MailUnsubscribeResource{}, errors.New("mail: job manager unavailable")
	}

	var (
		out      MailUnsubscribeResource
		outboxID string
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		msg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          messageID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrMessageNotFound
		}
		if err != nil {
			return err
		}
		acct, err := requireAccountTx(ctx, q, workspaceID, msg.MailAccountID)
		if err != nil {
			return err
		}
		listKey := msg.ListKey
		if listKey == "" {
			listKey = DeriveListKey(msg.ListID, msg.ListUnsubscribe, msg.FromAddress)
		}
		if listKey == "" {
			return ErrUnsubscribeNotFound
		}
		rec, err := q.GetMailUnsubscribeByListKey(ctx, sqlcgen.GetMailUnsubscribeByListKeyParams{
			WorkspaceID:   workspaceID,
			MailAccountID: msg.MailAccountID,
			ListKey:       listKey,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnsubscribeNotFound
		}
		if err != nil {
			return err
		}
		if rec.Status != UnsubscribeStatusPending {
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, "", "")
			return nil
		}
		switch rec.Method {
		case UnsubscribeMethodOneClickPost:
			if err := s.jobs.RunNowTx(ctx, q, workspaceID, unsubscribePostDedupeKey(rec.ID)); err != nil {
				return err
			}
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, "", "")
			return nil
		case UnsubscribeMethodMailto:
			outboxID = rec.OutboxID
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, "", "")
			return nil
		default:
			out = unsubscribeFromRow(rec, acct.Name, acct.Email, "", "")
			return nil
		}
	})
	if err != nil {
		return MailUnsubscribeResource{}, err
	}
	if outboxID != "" {
		if _, err := s.SendOutboxNow(ctx, workspaceID, userID, outboxID); err != nil {
			return MailUnsubscribeResource{}, err
		}
	}
	return out, nil
}

// discardStaleUnsubscribeOutboxTx removes a failed/discardable mailto Outbox
// entry when its mail_unsubscribes record is replaced or deleted so it cannot
// be resent independently from the Outbox UI.
func (s *Service) discardStaleUnsubscribeOutboxTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, outboxID string,
	changes *[]wsync.Change,
) error {
	if outboxID == "" {
		return nil
	}
	obxRow, err := q.DeleteDiscardableMailOutbox(ctx, sqlcgen.DeleteDiscardableMailOutboxParams{
		WorkspaceID: workspaceID,
		ID:          outboxID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if s.jobs != nil {
		if err := s.jobs.CancelQueuedTx(ctx, q, workspaceID, sendJobDedupeKey(obxRow.ID)); err != nil {
			return err
		}
	}
	ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "mail",
		ResourceType: "mail_outbox",
		ResourceID:   obxRow.ID,
		ParentID:     obxRow.MailAccountID,
		Op:           wsync.OpDelete,
	})
	if err != nil {
		return err
	}
	*changes = append(*changes, ch)
	return nil
}

// RecordManualWebUnsubscribe records an opt-in manual_web unsubscribe for
// messageID via POST /api/v1/mail/unsubscribes. Returns (resource, created, err).
func (s *Service) RecordManualWebUnsubscribe(ctx context.Context, workspaceID, userID, messageID string) (MailUnsubscribeResource, bool, error) {
	return s.unsubscribeMessage(ctx, workspaceID, userID, messageID, UnsubscribeMethodManualWeb)
}

// ListUnsubscribes lists pending and completed per-Mail Account unsubscribe
// records in workspaceID, ordered newest-updated first.
func (s *Service) ListUnsubscribes(ctx context.Context, workspaceID string, params ListUnsubscribesParams) (pagination.Page[MailUnsubscribeResource], error) {
	limit := params.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	accountID := strings.TrimSpace(params.AccountID)
	if accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
			return pagination.Page[MailUnsubscribeResource]{}, err
		}
	}
	var afterUpdatedAt, afterID string
	if strings.TrimSpace(params.After) != "" {
		c, err := pagination.DecodeCursor(params.After)
		if err != nil || !id.IsValid(id.PrefixMailUnsubscribe, c.ID) || c.Timestamp == "" {
			return pagination.Page[MailUnsubscribeResource]{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidUnsubscribe)
		}
		afterUpdatedAt = c.Timestamp
		afterID = c.ID
	}
	rows, err := s.store.Queries().ListMailUnsubscribes(ctx, sqlcgen.ListMailUnsubscribesParams{
		WorkspaceID:    workspaceID,
		MailAccountID:  accountID,
		AfterUpdatedAt: afterUpdatedAt,
		AfterID:        afterID,
		PageSize:       int64(limit + 1),
	})
	if err != nil {
		return pagination.Page[MailUnsubscribeResource]{}, err
	}
	items := make([]MailUnsubscribeResource, 0, len(rows))
	for _, r := range rows {
		items = append(items, unsubscribeFromListRow(r))
	}
	return pagination.BuildPage(items, limit, func(u MailUnsubscribeResource) pagination.Cursor {
		return pagination.Cursor{Timestamp: u.UpdatedAt, ID: u.ID}
	})
}

// DeleteUnsubscribe clears a mail_unsubscribes record by ID (used by "I
// resubscribed" and User Settings -> Mail -> Senders & lists). If the record
// is still pending, any still-queued job or Outbox entry is also cancelled.
func (s *Service) DeleteUnsubscribe(ctx context.Context, workspaceID, userID, unsubscribeID string) error {
	if !id.IsValid(id.PrefixMailUnsubscribe, unsubscribeID) {
		return ErrUnsubscribeNotFound
	}
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changes = changes[:0]
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		rec, err := q.GetMailUnsubscribe(ctx, sqlcgen.GetMailUnsubscribeParams{
			WorkspaceID: workspaceID,
			ID:          unsubscribeID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrUnsubscribeNotFound
		}
		if err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		if rec.Status == UnsubscribeStatusPending {
			// Best-effort cancel any still-queued background work; if already
			// in flight, deleting the row still succeeds and completion updates
			// WHERE id = ? AND status = 'pending' (affecting 0 rows).
			if rec.Method == UnsubscribeMethodOneClickPost && rec.JobID != "" {
				_, _ = q.CancelQueuedJobByID(ctx, sqlcgen.CancelQueuedJobByIDParams{
					UpdatedAt:   nowStr,
					ID:          rec.JobID,
					WorkspaceID: sql.NullString{String: workspaceID, Valid: true},
				})
			} else if rec.Method == UnsubscribeMethodMailto && rec.OutboxID != "" {
				if obxRow, derr := q.DeleteUnsentMailOutbox(ctx, sqlcgen.DeleteUnsentMailOutboxParams{
					WorkspaceID: workspaceID,
					ID:          rec.OutboxID,
				}); derr == nil {
					if s.jobs != nil {
						_ = s.jobs.CancelQueuedTx(ctx, q, workspaceID, sendJobDedupeKey(obxRow.ID))
					}
					if ch, cerr := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
						WorkspaceID:  workspaceID,
						Pillar:       "mail",
						ResourceType: "mail_outbox",
						ResourceID:   obxRow.ID,
						ParentID:     obxRow.MailAccountID,
						Op:           wsync.OpDelete,
					}); cerr == nil {
						changes = append(changes, ch)
					}
				}
			}
		} else if rec.Status == UnsubscribeStatusFailed && rec.Method == UnsubscribeMethodMailto && rec.OutboxID != "" {
			if err := s.discardStaleUnsubscribeOutboxTx(ctx, q, workspaceID, rec.OutboxID, &changes); err != nil {
				return err
			}
		}
		n, err := q.DeleteMailUnsubscribe(ctx, sqlcgen.DeleteMailUnsubscribeParams{
			WorkspaceID: workspaceID,
			ID:          unsubscribeID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrUnsubscribeNotFound
		}
		ch, err := s.appendUnsubscribeChangeTx(ctx, q, workspaceID, rec.ID, rec.MailAccountID, wsync.OpDelete)
		if err != nil {
			return err
		}
		changes = append(changes, ch)
		return nil
	})
	if err != nil {
		return err
	}
	s.notifyChanges(changes)
	return nil
}

func (s *Service) appendUnsubscribeChangeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, unsubscribeID, accountID string,
	op wsync.Op,
) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "mail",
		ResourceType: "mail_unsubscribe",
		ResourceID:   unsubscribeID,
		ParentID:     accountID,
		Op:           op,
	})
}

func (s *Service) runUnsubscribePostJob(ctx context.Context, rc jobs.RunContext) error {
	var payload unsubscribePostJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
		return jobs.Permanent(errors.New("mail.unsubscribe_post: invalid payload"))
	}
	wsID := rc.Job.WorkspaceID
	if wsID == "" || !id.IsValid(id.PrefixMailUnsubscribe, payload.UnsubscribeID) ||
		!id.IsValid(id.PrefixMailAccount, payload.AccountID) || !id.IsValid(id.PrefixMessage, payload.MessageID) {
		return jobs.Permanent(errors.New("mail.unsubscribe_post: invalid job identifiers"))
	}

	q := s.store.Queries()
	rec, err := q.GetMailUnsubscribe(ctx, sqlcgen.GetMailUnsubscribeParams{
		WorkspaceID: wsID,
		ID:          payload.UnsubscribeID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // undone or removed before firing
	}
	if err != nil {
		return err
	}
	if rec.Status != UnsubscribeStatusPending || rec.Method != UnsubscribeMethodOneClickPost {
		return nil
	}
	if rec.JobID != "" && rec.JobID != rc.Job.ID {
		return nil // superseded by a newer attempt
	}

	acct, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: wsID,
		ID:          payload.AccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // account was removed
	}
	if err != nil {
		return err
	}
	if acct.UserStatus != "active" {
		return jobs.Permanent(errors.New("mail.unsubscribe_post: owner not active"))
	}

	// Use the validated one-click HTTPS URL snapshotted onto the Workspace-private
	// mail_unsubscribes row at enqueue time so deleting, trashing, or archiving
	// the message during the 5-second Undo hold does not silently cancel the
	// user's unsubscribe request. ValidateUnsubscribeHTTPSURL and outbound.Policy
	// still enforce https://-only, zero redirects, and dial-time SSRF validation.
	targetURL, _, err := ValidateUnsubscribeHTTPSURL(rec.TargetUrl)
	if err != nil {
		return jobs.Permanent(ErrUnsubscribeBlocked)
	}

	opCtx, stopOp := s.trackAccountOp(ctx, wsID, payload.AccountID)
	defer stopOp()

	s.mu.Lock()
	hook := s.beforeUnsubscribePost
	s.mu.Unlock()
	if hook != nil {
		if err := hook(opCtx, wsID, payload.UnsubscribeID, payload.AccountID); err != nil {
			return jobs.Permanent(err)
		}
	}

	if rc.CancelRequested() {
		return jobs.ErrJobCancelled
	}

	if err := s.executeOneClickUnsubscribePOST(opCtx, targetURL); err != nil {
		// Never auto-fall back to mailto:. Return permanent error so the
		// registered OnFailed hook marks the row failed and emits item.changed.
		return jobs.Permanent(err)
	}

	var change *wsync.Change
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		change = nil
		nowStr := db.FormatTime(s.clock.Now().UTC())
		n, err := q.CompleteMailUnsubscribe(ctx, sqlcgen.CompleteMailUnsubscribeParams{
			UnsubscribedAt: nowStr,
			UpdatedAt:      nowStr,
			WorkspaceID:    wsID,
			ID:             payload.UnsubscribeID,
		})
		if err != nil || n == 0 {
			return err
		}
		ch, err := s.appendUnsubscribeChangeTx(ctx, q, wsID, payload.UnsubscribeID, payload.AccountID, wsync.OpUpsert)
		if err != nil {
			return err
		}
		change = &ch
		return nil
	}); err != nil {
		return err
	}
	if change != nil {
		s.notifyChanges([]wsync.Change{*change})
	}
	return nil
}

// onUnsubscribePostFailedTx runs inside the same SQLite write transaction that
// marks a mail.unsubscribe_post job terminally failed (final/permanent error,
// panic, expired lease, or Admin cancel), marking the mail_unsubscribes row
// failed and emitting item.changed. Registering this hook also blocks raw Admin
// job retry (jobs.ErrJobNotRetryable).
func (s *Service) onUnsubscribePostFailedTx(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
	if job.WorkspaceID == "" || len(job.Payload) == 0 {
		return nil
	}
	var payload unsubscribePostJobPayload
	if err := json.Unmarshal(job.Payload, &payload); err != nil {
		return nil
	}
	if !id.IsValid(id.PrefixMailUnsubscribe, payload.UnsubscribeID) {
		return nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	affected, err := q.FailMailUnsubscribe(ctx, sqlcgen.FailMailUnsubscribeParams{
		LastError:   sanitizeUnsubscribeError(cause),
		UpdatedAt:   nowStr,
		WorkspaceID: job.WorkspaceID,
		ID:          payload.UnsubscribeID,
	})
	if err != nil || affected == 0 {
		return err
	}
	ch, err := s.appendUnsubscribeChangeTx(ctx, q, job.WorkspaceID, payload.UnsubscribeID, payload.AccountID, wsync.OpUpsert)
	if err != nil {
		return err
	}
	if s.syncSvc != nil {
		db.AfterCommit(ctx, func() { s.syncSvc.NotifyChange(ch) })
	}
	return nil
}

func sanitizeUnsubscribeError(cause error) string {
	switch {
	case cause == nil:
		return ErrUnsubscribeFailed.Error()
	case errors.Is(cause, ErrUnsubscribeRedirect):
		return ErrUnsubscribeRedirect.Error()
	case errors.Is(cause, ErrUnsubscribeBlocked):
		return ErrUnsubscribeBlocked.Error()
	case errors.Is(cause, ErrUnsubscribeTimeout):
		return ErrUnsubscribeTimeout.Error()
	case errors.Is(cause, ErrUnsubscribeHTTPStatus):
		return cause.Error()
	case errors.Is(cause, jobs.ErrLeaseExpired):
		return "unsubscribe job expired before finishing"
	default:
		return ErrUnsubscribeFailed.Error()
	}
}
