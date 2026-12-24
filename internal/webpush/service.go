package webpush

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	EventTypeMail             = wire.EventTypeMail
	EventTypeMailFollowUp     = wire.EventTypeMailFollowUp
	EventTypeCalendarReminder = wire.EventTypeCalendarReminder
	EventTypeTaskReminder     = wire.EventTypeTaskReminder

	JobKindDeliverPush = "webpush.deliver"

	vapidSettingKey       = config.WebPushVAPIDKeySetting
	vapidRecordID         = "vapid"
	vapidCryptoPurpose    = "web_push_vapid_key"
	subKeysCryptoPurpose  = "web_push_subscription_keys"
	defaultVAPIDSubject   = "mailto:notifications@outpost.local"
	defaultPushTTLSeconds = 86400
	reminderPushTTLSecs   = 3600
	defaultMaxAttempts    = 5
	// MaxMailPushesPerBatch caps separate new-mail push notifications queued
	// from one sync run (matching the tab's 3-notification cap so an overnight
	// backlog never floods browsers with hundreds of notifications).
	MaxMailPushesPerBatch = 3
)

var (
	ErrDisabled       = errors.New("webpush: Web Push notifications are turned off by the Instance administrator")
	ErrNotFound       = errors.New("webpush: push subscription not found")
	ErrInvalidPayload = errors.New("webpush: invalid notification payload")
)

// Options configures a Web Push Service.
type Options struct {
	Store             *db.Store
	Crypto            *crypto.Service
	Jobs              *jobs.Manager
	Config            func() *config.Config
	Clock             clock.Clock
	Logger            *slog.Logger
	ProviderNetwork   outbound.Network
	OnWorkspaceChange func(wsync.Change)
}

// Payload is the strictly zero-content JSON message sent through the browser
// push service. It carries only an event type, a random per-notification
// reference (prf_...), and a random per-active-item collapse ID (op_...),
// never Outpost item IDs, senders, subjects, bodies, or event/task titles.
type Payload struct {
	Type       string `json:"type"`
	Reference  string `json:"reference"`
	CollapseID string `json:"collapse_id"`
}

// Validate checks that Payload carries only an allowed event type, a valid
// random prf_... reference (never a legacy item ID), and a valid op_...
// collapse ID.
func (p Payload) Validate() error {
	switch p.Type {
	case EventTypeMail, EventTypeMailFollowUp, EventTypeCalendarReminder, EventTypeTaskReminder:
	default:
		return ErrInvalidPayload
	}
	if err := wire.ValidateReference(p.Reference); err != nil {
		return ErrInvalidPayload
	}
	if err := wire.ValidateCollapseID(p.CollapseID); err != nil {
		return ErrInvalidPayload
	}
	return nil
}

// SubscribeInput holds a browser's PushSubscription registration data.
type SubscribeInput struct {
	UserID      string
	WorkspaceID string
	SessionID   string
	Endpoint    string
	P256DH      string
	Auth        string
	DeviceLabel string
	UserAgent   string
	Timezone    string
}

// Subscription is the public metadata for a stored browser push sign-up.
type Subscription struct {
	ID           string     `json:"id"`
	DeviceLabel  string     `json:"device_label"`
	EndpointHost string     `json:"endpoint_host"`
	EndpointHash string     `json:"endpoint_hash" doc:"SHA-256 hex digest of the push endpoint URL for matching this browser after session re-sign-in without exposing the endpoint token."`
	Current      bool       `json:"current"`
	CreatedAt    time.Time  `json:"created_at"`
	LastUsedAt   *time.Time `json:"last_used_at,omitempty"`
}

type storedVAPIDKey struct {
	PrivateKey string `json:"d"`
}

type storedSubscriptionKeys struct {
	P256DH string `json:"p256dh"`
	Auth   string `json:"auth"`
}

type deliverJobPayload struct {
	SubscriptionID string  `json:"subscription_id"`
	Payload        Payload `json:"payload"`
}

// Service manages the Instance VAPID key, browser push subscriptions, and
// zero-content push delivery via durable background jobs.
type Service struct {
	store             *db.Store
	crypto            *crypto.Service
	jobs              *jobs.Manager
	cfgFn             func() *config.Config
	clock             clock.Clock
	logger            *slog.Logger
	providerNetwork   outbound.Network
	onWorkspaceChange func(wsync.Change)

	vapidMu sync.Mutex
	vapid   *VAPIDKeyPair
}

// NewService constructs a Web Push Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("webpush: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("webpush: crypto service is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		store:             opts.Store,
		crypto:            opts.Crypto,
		jobs:              opts.Jobs,
		cfgFn:             opts.Config,
		clock:             clk,
		logger:            logger,
		providerNetwork:   opts.ProviderNetwork,
		onWorkspaceChange: opts.OnWorkspaceChange,
	}, nil
}

// Enabled reports whether Web Push is currently enabled in Instance config.
func (s *Service) Enabled() bool {
	if s.cfgFn == nil {
		return true
	}
	cfg := s.cfgFn()
	return cfg == nil || cfg.WebPushEnabled
}

// CanEnqueue reports whether the Web Push service has a jobs manager wired for
// enqueueing delivery jobs.
func (s *Service) CanEnqueue() bool {
	return s.jobs != nil
}

// ListWorkspacesWithActiveSubscriptions returns all Workspace IDs that have at
// least one active browser Web Push subscription.
func (s *Service) ListWorkspacesWithActiveSubscriptions(ctx context.Context) ([]string, error) {
	return s.store.Queries().ListWorkspacesWithActivePushSubscriptions(ctx)
}

// ListActiveSubscriptionsTx returns all active browser push subscriptions for
// workspaceID inside an existing query handle or transaction.
func (s *Service) ListActiveSubscriptionsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]sqlcgen.PushSubscription, error) {
	if q == nil {
		q = s.store.Queries()
	}
	return q.ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
}

// FilterNewSubscriptionIDsTx returns the subset of subIDs that do not already
// have an active queued/running Web Push delivery job for dedupeKey.
func (s *Service) FilterNewSubscriptionIDsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	subIDs []string,
	dedupeKey string,
) ([]string, error) {
	if dedupeKey == "" || len(subIDs) == 0 {
		return subIDs, nil
	}
	eligible := make([]string, 0, len(subIDs))
	for _, subID := range subIDs {
		jobDedupe := "webpush:" + subID + ":" + dedupeKey
		_, derr := q.GetActiveJobByDedupeKey(ctx, sqlcgen.GetActiveJobByDedupeKeyParams{
			Column1:   workspaceID,
			DedupeKey: sql.NullString{String: jobDedupe, Valid: true},
		})
		if derr == nil {
			continue
		}
		if !errors.Is(derr, sql.ErrNoRows) {
			return nil, fmt.Errorf("webpush: check active deliver dedupe key: %w", derr)
		}
		eligible = append(eligible, subID)
	}
	return eligible, nil
}

// EnqueuePayloadForSubscriptionIDsTx enqueues zero-content Web Push delivery
// jobs for each subscription ID in subIDs inside an existing WriteTx.
func (s *Service) EnqueuePayloadForSubscriptionIDsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	subIDs []string,
	payload Payload,
	dedupeKey string,
) (int, error) {
	if !s.Enabled() || s.jobs == nil || len(subIDs) == 0 {
		return 0, nil
	}
	if err := payload.Validate(); err != nil {
		return 0, err
	}
	enqueued := 0
	for _, subID := range subIDs {
		raw, err := json.Marshal(deliverJobPayload{
			SubscriptionID: subID,
			Payload:        payload,
		})
		if err != nil {
			return enqueued, fmt.Errorf("webpush: marshal deliver job payload: %w", err)
		}
		var jobDedupe string
		if dedupeKey != "" {
			jobDedupe = "webpush:" + subID + ":" + dedupeKey
		}
		if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        JobKindDeliverPush,
			DedupeKey:   jobDedupe,
			Payload:     raw,
			MaxAttempts: defaultMaxAttempts,
		}); err != nil {
			return enqueued, fmt.Errorf("webpush: enqueue deliver job: %w", err)
		}
		enqueued++
	}
	return enqueued, nil
}

// Close zeroizes any cached VAPID private key material.
func (s *Service) Close() {
	s.vapidMu.Lock()
	defer s.vapidMu.Unlock()
	if s.vapid != nil {
		s.vapid.Zeroize()
		s.vapid = nil
	}
}

// EnsureVAPIDKey ensures the Instance's encrypted VAPID key pair exists in
// SQLite when Web Push is enabled. When Web Push is turned off, it does not
// create or read the key.
func (s *Service) EnsureVAPIDKey(ctx context.Context) error {
	if !s.Enabled() {
		return nil
	}
	_, err := s.loadOrCreateVAPIDKey(ctx)
	return err
}

// VAPIDPublicKey returns the base64url-encoded 65-byte uncompressed VAPID
// public key when Web Push is enabled, or ErrDisabled when turned off.
func (s *Service) VAPIDPublicKey(ctx context.Context) (string, error) {
	if !s.Enabled() {
		return "", ErrDisabled
	}
	kp, err := s.loadOrCreateVAPIDKey(ctx)
	if err != nil {
		return "", err
	}
	return kp.PublicKeyBase64, nil
}

func (s *Service) loadOrCreateVAPIDKey(ctx context.Context) (*VAPIDKeyPair, error) {
	s.vapidMu.Lock()
	defer s.vapidMu.Unlock()
	if s.vapid != nil {
		return s.vapid, nil
	}

	row, err := s.store.Queries().GetSetting(ctx, vapidSettingKey)
	if err == nil {
		kp, derr := s.decryptVAPIDKey(ctx, row.Value)
		if derr != nil {
			return nil, derr
		}
		s.vapid = kp
		return kp, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, fmt.Errorf("webpush: read VAPID key setting: %w", err)
	}

	generated, err := GenerateVAPIDKeyPair()
	if err != nil {
		return nil, err
	}
	rawJSON, err := json.Marshal(storedVAPIDKey{
		PrivateKey: base64.RawURLEncoding.EncodeToString(generated.PrivateKeyRaw),
	})
	if err != nil {
		generated.Zeroize()
		return nil, fmt.Errorf("webpush: marshal VAPID key: %w", err)
	}
	defer clear(rawJSON)

	cipherText, err := s.crypto.EncryptForInstance(ctx, vapidRecordID, vapidCryptoPurpose, rawJSON)
	if err != nil {
		generated.Zeroize()
		return nil, fmt.Errorf("webpush: encrypt VAPID key: %w", err)
	}

	var storedCipher string
	nowStr := db.FormatTime(s.clock.Now())
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		existing, gerr := q.GetSetting(ctx, vapidSettingKey)
		if gerr == nil {
			storedCipher = existing.Value
			return nil
		}
		if !errors.Is(gerr, sql.ErrNoRows) {
			return gerr
		}
		if uerr := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
			Key:       vapidSettingKey,
			Value:     cipherText,
			UpdatedAt: nowStr,
		}); uerr != nil {
			return uerr
		}
		storedCipher = cipherText
		return nil
	})
	if err != nil {
		generated.Zeroize()
		return nil, fmt.Errorf("webpush: persist VAPID key: %w", err)
	}

	if storedCipher != cipherText {
		generated.Zeroize()
		kp, derr := s.decryptVAPIDKey(ctx, storedCipher)
		if derr != nil {
			return nil, derr
		}
		s.vapid = kp
		return kp, nil
	}

	s.vapid = generated
	return generated, nil
}

func (s *Service) decryptVAPIDKey(ctx context.Context, encodedEnvelope string) (*VAPIDKeyPair, error) {
	plain, err := s.crypto.DecryptForInstance(ctx, vapidRecordID, vapidCryptoPurpose, encodedEnvelope)
	if err != nil {
		return nil, fmt.Errorf("webpush: decrypt VAPID key: %w", err)
	}
	defer clear(plain)

	var stored storedVAPIDKey
	if err := json.Unmarshal(plain, &stored); err != nil {
		return nil, fmt.Errorf("webpush: decode VAPID key: %w", err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(stored.PrivateKey)
	if err != nil {
		return nil, fmt.Errorf("webpush: decode VAPID key bytes: %w", err)
	}
	defer clear(raw)
	return ParseVAPIDKeyPair(raw)
}

// Subscribe validates and stores (or updates) a browser's Web Push sign-up for
// the authenticated User and Workspace.
func (s *Service) Subscribe(ctx context.Context, in SubscribeInput) (Subscription, error) {
	if !s.Enabled() {
		return Subscription{}, ErrDisabled
	}
	endpointURL, err := ValidateEndpoint(in.Endpoint)
	if err != nil {
		return Subscription{}, err
	}
	_, _, normP256DH, normAuth, err := ValidateSubscriptionKeys(in.P256DH, in.Auth)
	if err != nil {
		return Subscription{}, err
	}
	label := DeviceLabel(in.DeviceLabel, in.UserAgent)
	timezone := normalizeSubscriptionTimezone(in.Timezone)
	keysJSON, err := json.Marshal(storedSubscriptionKeys{
		P256DH: normP256DH,
		Auth:   normAuth,
	})
	if err != nil {
		return Subscription{}, fmt.Errorf("webpush: marshal subscription keys: %w", err)
	}
	defer clear(keysJSON)

	// Ensure VAPID key exists as part of signing up a browser.
	if err := s.EnsureVAPIDKey(ctx); err != nil {
		return Subscription{}, err
	}

	endpoint := endpointURL.String()
	nowStr := db.FormatTime(s.clock.Now())

	// Pre-encrypt outside WriteTx using the User's existing DEK so we never open
	// a nested WriteTx (which would deadlock SQLite's single writer connection)
	// or recreate a DEK that was shredded during account deletion.
	preID := ""
	if existing, gerr := s.store.Queries().GetPushSubscriptionByEndpoint(ctx, sqlcgen.GetPushSubscriptionByEndpointParams{
		WorkspaceID: in.WorkspaceID,
		Endpoint:    endpoint,
	}); gerr == nil {
		preID = existing.ID
	} else if !errors.Is(gerr, sql.ErrNoRows) {
		return Subscription{}, fmt.Errorf("webpush: lookup subscription: %w", gerr)
	} else {
		newID, ierr := id.New(id.PrefixPushSub)
		if ierr != nil {
			return Subscription{}, ierr
		}
		preID = newID
	}
	cipherText, cerr := s.crypto.EncryptWithExistingUserDEK(ctx, in.UserID, preID, subKeysCryptoPurpose, keysJSON)
	if cerr != nil {
		return Subscription{}, fmt.Errorf("webpush: encrypt subscription keys: %w", cerr)
	}

	var (
		saved  sqlcgen.PushSubscription
		change wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		existing, gerr := q.GetPushSubscriptionByEndpoint(ctx, sqlcgen.GetPushSubscriptionByEndpointParams{
			WorkspaceID: in.WorkspaceID,
			Endpoint:    endpoint,
		})
		if gerr == nil {
			ct := cipherText
			if existing.ID != preID {
				// Concurrent insert won with a different ID; re-seal with the
				// existing DEK (read-only lookup, never opens a WriteTx).
				var rerr error
				ct, rerr = s.crypto.EncryptWithExistingUserDEK(ctx, in.UserID, existing.ID, subKeysCryptoPurpose, keysJSON)
				if rerr != nil {
					return fmt.Errorf("webpush: encrypt subscription keys: %w", rerr)
				}
			}
			var uerr error
			saved, uerr = q.UpdatePushSubscription(ctx, sqlcgen.UpdatePushSubscriptionParams{
				SessionID:   in.SessionID,
				KeysCipher:  ct,
				DeviceLabel: label,
				Timezone:    timezone,
				WorkspaceID: in.WorkspaceID,
				ID:          existing.ID,
			})
			if uerr != nil {
				return uerr
			}
			var cerr error
			change, cerr = s.appendPushDeviceChangeTx(ctx, q, saved.WorkspaceID, saved.ID, wsync.OpUpsert)
			return cerr
		}
		if !errors.Is(gerr, sql.ErrNoRows) {
			return gerr
		}

		var ierr error
		saved, ierr = q.InsertPushSubscription(ctx, sqlcgen.InsertPushSubscriptionParams{
			ID:          preID,
			UserID:      in.UserID,
			WorkspaceID: in.WorkspaceID,
			SessionID:   in.SessionID,
			Endpoint:    endpoint,
			KeysCipher:  cipherText,
			DeviceLabel: label,
			Timezone:    timezone,
			CreatedAt:   nowStr,
		})
		if ierr != nil {
			return ierr
		}
		var cerr error
		change, cerr = s.appendPushDeviceChangeTx(ctx, q, saved.WorkspaceID, saved.ID, wsync.OpUpsert)
		return cerr
	})
	if err != nil {
		return Subscription{}, err
	}
	s.notifyWorkspaceChange(change)
	return subscriptionFromRow(saved, in.SessionID), nil
}

// ListSubscriptions returns all stored browser push sign-ups for workspaceID.
func (s *Service) ListSubscriptions(ctx context.Context, workspaceID, currentSessionID string) ([]Subscription, error) {
	rows, err := s.store.Queries().ListPushSubscriptionsByWorkspace(ctx, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("webpush: list subscriptions: %w", err)
	}
	out := make([]Subscription, 0, len(rows))
	for _, row := range rows {
		out = append(out, subscriptionFromRow(row, currentSessionID))
	}
	return out, nil
}

// DeleteSubscription removes a push subscription owned by workspaceID and userID.
func (s *Service) DeleteSubscription(ctx context.Context, workspaceID, userID, subID string) error {
	if !id.IsValid(id.PrefixPushSub, subID) {
		return ErrNotFound
	}
	var (
		deleted int64
		change  wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		deleted = 0
		var derr error
		deleted, derr = q.DeletePushSubscription(ctx, sqlcgen.DeletePushSubscriptionParams{
			WorkspaceID: workspaceID,
			UserID:      userID,
			ID:          subID,
		})
		if derr != nil || deleted == 0 {
			return derr
		}
		var cerr error
		change, cerr = s.appendPushDeviceChangeTx(ctx, q, workspaceID, subID, wsync.OpDelete)
		return cerr
	})
	if err != nil {
		return fmt.Errorf("webpush: delete subscription: %w", err)
	}
	if deleted == 0 {
		return ErrNotFound
	}
	s.notifyWorkspaceChange(change)
	return nil
}

// EnqueueNotification allocates one random push notification reference for
// target and queues one zero-content push delivery job per active browser
// subscription in workspaceID. Returns 0 without error when Web Push is turned
// off or when the Workspace has no active subscriptions.
func (s *Service) EnqueueNotification(ctx context.Context, workspaceID string, target NotificationTarget, dedupeKey string) (int, error) {
	if !s.Enabled() || s.jobs == nil {
		return 0, nil
	}
	if err := target.Validate(); err != nil {
		return 0, err
	}
	subs, err := s.store.Queries().ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("webpush: list active subscriptions: %w", err)
	}
	if len(subs) == 0 {
		return 0, nil
	}
	return s.enqueueTargetForSubscriptions(ctx, workspaceID, subs, target, dedupeKey)
}

// EnqueuePayload queues an already-allocated zero-content Payload to every
// active browser subscription in workspaceID.
func (s *Service) EnqueuePayload(ctx context.Context, workspaceID string, payload Payload, dedupeKey string) (int, error) {
	if !s.Enabled() || s.jobs == nil {
		return 0, nil
	}
	if err := payload.Validate(); err != nil {
		return 0, err
	}
	subs, err := s.store.Queries().ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("webpush: list active subscriptions: %w", err)
	}
	if len(subs) == 0 {
		return 0, nil
	}
	enqueued := 0
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if !s.Enabled() {
			return nil
		}
		var eerr error
		enqueued, eerr = s.enqueuePayloadForSubscriptionsTx(ctx, q, workspaceID, subs, payload, dedupeKey)
		return eerr
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

// NotifyNewMail queues zero-content Web Push delivery jobs for newly arrived
// unread mail message IDs in workspaceID (ordered oldest-to-newest). Duplicate
// IDs within messageIDs are collapsed, and bursts larger than
// MaxMailPushesPerBatch keep only the newest MaxMailPushesPerBatch messages so
// reconnects after downtime never flood browsers. Returns 0 without error when
// Web Push is off, messageIDs is empty, or the Workspace has no active
// subscriptions.
func (s *Service) NotifyNewMail(ctx context.Context, workspaceID string, messageIDs []string) (int, error) {
	if !s.Enabled() || s.jobs == nil || len(messageIDs) == 0 {
		return 0, nil
	}
	unique := make([]string, 0, len(messageIDs))
	seen := make(map[string]struct{}, len(messageIDs))
	for _, msgID := range messageIDs {
		if _, dup := seen[msgID]; dup {
			continue
		}
		if err := (NotificationTarget{EventType: EventTypeMail, ResourceID: msgID}).Validate(); err != nil {
			return 0, err
		}
		seen[msgID] = struct{}{}
		unique = append(unique, msgID)
	}
	if len(unique) > MaxMailPushesPerBatch {
		unique = unique[len(unique)-MaxMailPushesPerBatch:]
	}
	subs, err := s.store.Queries().ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("webpush: list active subscriptions: %w", err)
	}
	if len(subs) == 0 {
		return 0, nil
	}
	total := 0
	for _, msgID := range unique {
		n, err := s.enqueueTargetForSubscriptions(ctx, workspaceID, subs, NotificationTarget{
			EventType:  EventTypeMail,
			ResourceID: msgID,
		}, "mail:"+msgID)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// NotifyMailFollowUp queues zero-content Web Push delivery jobs for one due
// Follow-up Reminder (mfu_...) in workspaceID. Deduplication includes remindAt
// so a rescheduled follow-up still notifies when its new wake time arrives.
// Returns 0 without error when Web Push is off or the Workspace has no active
// subscriptions.
func (s *Service) NotifyMailFollowUp(ctx context.Context, workspaceID, followUpID, remindAt string) (int, error) {
	if !s.Enabled() || s.jobs == nil {
		return 0, nil
	}
	target := NotificationTarget{
		EventType:  EventTypeMailFollowUp,
		ResourceID: followUpID,
	}
	if err := target.Validate(); err != nil {
		return 0, err
	}
	dedupeKey := "mail_followup:" + followUpID
	if trimmed := strings.TrimSpace(remindAt); trimmed != "" {
		dedupeKey += ":" + trimmed
	}
	return s.EnqueueNotification(ctx, workspaceID, target, dedupeKey)
}

func (s *Service) enqueueTargetForSubscriptions(
	ctx context.Context,
	workspaceID string,
	subs []sqlcgen.PushSubscription,
	target NotificationTarget,
	dedupeKey string,
) (int, error) {
	if len(subs) == 0 {
		return 0, nil
	}
	enqueued := 0
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if !s.Enabled() {
			return nil
		}
		subIDs := make([]string, len(subs))
		for i, sub := range subs {
			subIDs[i] = sub.ID
		}
		eligibleIDs, err := s.FilterNewSubscriptionIDsTx(ctx, q, workspaceID, subIDs, dedupeKey)
		if err != nil {
			return err
		}
		if len(eligibleIDs) == 0 {
			return nil
		}
		userID := subs[0].UserID
		for _, sub := range subs {
			if sub.ID == eligibleIDs[0] {
				userID = sub.UserID
				break
			}
		}
		ref, err := AllocateNotificationRefTx(ctx, q, s.clock.Now(), workspaceID, userID, target)
		if err != nil {
			return err
		}
		var eerr error
		enqueued, eerr = s.EnqueuePayloadForSubscriptionIDsTx(ctx, q, workspaceID, eligibleIDs, ref.Payload(), dedupeKey)
		return eerr
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

func (s *Service) enqueuePayloadForSubscriptionsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	subs []sqlcgen.PushSubscription,
	payload Payload,
	dedupeKey string,
) (int, error) {
	subIDs := make([]string, len(subs))
	for i, sub := range subs {
		subIDs[i] = sub.ID
	}
	return s.EnqueuePayloadForSubscriptionIDsTx(ctx, q, workspaceID, subIDs, payload, dedupeKey)
}

// RegisterJobs registers the Web Push delivery worker on mgr. Periodic
// Calendar and Task reminder polling is registered by internal/pushcoord.
func (s *Service) RegisterJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return errors.New("webpush: jobs manager is required")
	}
	s.jobs = mgr
	return mgr.Register(JobKindDeliverPush, jobs.PoolIO, s.runDeliverJob)
}

func (s *Service) runDeliverJob(ctx context.Context, rc jobs.RunContext) error {
	if !s.Enabled() {
		return nil
	}
	var jobData deliverJobPayload
	if err := json.Unmarshal(rc.Job.Payload, &jobData); err != nil {
		return jobs.Permanent(fmt.Errorf("webpush: decode job payload: %w", err))
	}
	if err := jobData.Payload.Validate(); err != nil {
		return jobs.Permanent(err)
	}

	sub, err := s.store.Queries().GetActivePushSubscription(ctx, sqlcgen.GetActivePushSubscriptionParams{
		WorkspaceID: rc.Job.WorkspaceID,
		ID:          jobData.SubscriptionID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("webpush: load subscription: %w", err)
	}

	return s.deliverToSubscription(ctx, sub, jobData.Payload)
}

func (s *Service) deliverToSubscription(ctx context.Context, sub sqlcgen.PushSubscription, payload Payload) error {
	endpointURL, err := ValidateEndpoint(sub.Endpoint)
	if err != nil {
		// Stored endpoint violates allowlist; drop it without making any request.
		_ = s.deleteSubscriptionByID(ctx, sub.WorkspaceID, sub.ID)
		return nil
	}

	plainKeys, err := s.crypto.DecryptForUser(ctx, sub.UserID, sub.ID, subKeysCryptoPurpose, sub.KeysCipher)
	if err != nil {
		if errors.Is(err, crypto.ErrDEKNotFound) {
			_ = s.deleteSubscriptionByID(ctx, sub.WorkspaceID, sub.ID)
			return nil
		}
		return jobs.Permanent(fmt.Errorf("webpush: decrypt subscription keys: %w", err))
	}
	defer clear(plainKeys)

	var keys storedSubscriptionKeys
	if err := json.Unmarshal(plainKeys, &keys); err != nil {
		return jobs.Permanent(fmt.Errorf("webpush: decode subscription keys: %w", err))
	}
	uaPub, authSecret, _, _, err := ValidateSubscriptionKeys(keys.P256DH, keys.Auth)
	if err != nil {
		_ = s.deleteSubscriptionByID(ctx, sub.WorkspaceID, sub.ID)
		return nil
	}
	defer clear(authSecret)

	// Strictly serialize only the zero-content Payload struct.
	wirePayload, err := json.Marshal(payload)
	if err != nil {
		return jobs.Permanent(fmt.Errorf("webpush: marshal payload: %w", err))
	}
	ciphertext, err := EncryptPayload(uaPub, authSecret, wirePayload)
	if err != nil {
		return jobs.Permanent(err)
	}

	kp, err := s.loadOrCreateVAPIDKey(ctx)
	if err != nil {
		return err
	}
	authHeader, err := SignVAPIDHeader(kp, EndpointOrigin(endpointURL), s.vapidSubject(), s.clock.Now())
	if err != nil {
		return jobs.Permanent(err)
	}

	client := s.httpClient()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL.String(), bytes.NewReader(ciphertext))
	if err != nil {
		return jobs.Permanent(errors.New("webpush: failed to build push request"))
	}
	ttl := defaultPushTTLSeconds
	urgency := "normal"
	if payload.Type == EventTypeCalendarReminder || payload.Type == EventTypeTaskReminder {
		ttl = reminderPushTTLSecs
		urgency = "high"
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("TTL", fmt.Sprintf("%d", ttl))
	req.Header.Set("Urgency", urgency)
	req.Header.Set("Authorization", authHeader)

	resp, err := client.Do(req)
	if err != nil {
		// Never embed the full endpoint URL (capability token) in job errors.
		if errors.Is(err, outbound.ErrDestination) {
			return jobs.Permanent(fmt.Errorf("webpush: push service %s destination blocked", endpointURL.Hostname()))
		}
		return fmt.Errorf("webpush: push service %s unreachable", endpointURL.Hostname())
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		nowStr := db.FormatTime(s.clock.Now())
		_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return q.TouchPushSubscriptionLastUsed(ctx, sqlcgen.TouchPushSubscriptionLastUsedParams{
				LastUsedAt:  sql.NullString{String: nowStr, Valid: true},
				WorkspaceID: sub.WorkspaceID,
				ID:          sub.ID,
			})
		})
		return nil
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		if derr := s.deleteSubscriptionByID(ctx, sub.WorkspaceID, sub.ID); derr != nil {
			s.logger.WarnContext(ctx, "failed to remove expired push subscription", "subscription_id", sub.ID, "status", resp.StatusCode, "error", derr)
		} else {
			s.logger.InfoContext(ctx, "removed expired push subscription", "subscription_id", sub.ID, "status", resp.StatusCode)
		}
		return nil
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		return fmt.Errorf("webpush: push service %s answered HTTP %d", endpointURL.Hostname(), resp.StatusCode)
	default:
		return jobs.Permanent(fmt.Errorf("webpush: push service %s rejected push with HTTP %d", endpointURL.Hostname(), resp.StatusCode))
	}
}

func (s *Service) deleteSubscriptionByID(ctx context.Context, workspaceID, subID string) error {
	var (
		changed bool
		change  wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		changed = false
		deleted, err := q.DeletePushSubscriptionByID(ctx, sqlcgen.DeletePushSubscriptionByIDParams{
			WorkspaceID: workspaceID,
			ID:          subID,
		})
		if err != nil || deleted == 0 {
			return err
		}
		change, err = s.appendPushDeviceChangeTx(ctx, q, workspaceID, subID, wsync.OpDelete)
		if err != nil {
			return err
		}
		changed = true
		return nil
	})
	if err != nil {
		return err
	}
	if changed {
		s.notifyWorkspaceChange(change)
	}
	return nil
}

func (s *Service) appendPushDeviceChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, resourceID string, op wsync.Op) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       wsync.PillarSettings,
		ResourceType: wsync.ResourcePushDevice,
		ResourceID:   resourceID,
		Op:           op,
	})
}

func (s *Service) notifyWorkspaceChange(ch wsync.Change) {
	if s == nil || s.onWorkspaceChange == nil {
		return
	}
	s.onWorkspaceChange(ch)
}

func (s *Service) httpClient() *http.Client {
	client := outbound.Policy{Network: s.providerNetwork}.Client()
	// Push services never redirect push POSTs; refusing redirects prevents
	// VAPID header leakage and redirect-based allowlist bypass.
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return outbound.ErrDestination
	}
	return client
}

func (s *Service) vapidSubject() string {
	if s.cfgFn != nil {
		if cfg := s.cfgFn(); cfg != nil {
			pub := strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
			if strings.HasPrefix(strings.ToLower(pub), "https://") {
				return pub
			}
		}
	}
	return defaultVAPIDSubject
}

func normalizeSubscriptionTimezone(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "Local" || len(trimmed) > 128 {
		return ""
	}
	if _, err := time.LoadLocation(trimmed); err != nil {
		return ""
	}
	return trimmed
}

func subscriptionFromRow(row sqlcgen.PushSubscription, currentSessionID string) Subscription {
	createdAt, _ := time.Parse(db.TimestampFormat, row.CreatedAt)
	var lastUsedAt *time.Time
	if row.LastUsedAt.Valid && row.LastUsedAt.String != "" {
		if t, err := time.Parse(db.TimestampFormat, row.LastUsedAt.String); err == nil {
			utc := t.UTC()
			lastUsedAt = &utc
		}
	}
	var host string
	if u, err := ValidateEndpoint(row.Endpoint); err == nil {
		host = u.Hostname()
	}
	sum := sha256.Sum256([]byte(row.Endpoint))
	return Subscription{
		ID:           row.ID,
		DeviceLabel:  row.DeviceLabel,
		EndpointHost: host,
		EndpointHash: hex.EncodeToString(sum[:]),
		Current:      currentSessionID != "" && row.SessionID == currentSessionID,
		CreatedAt:    createdAt.UTC(),
		LastUsedAt:   lastUsedAt,
	}
}
