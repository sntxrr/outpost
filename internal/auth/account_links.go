package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type ResetKind string

type ResetSource string

const (
	ResetPassword               ResetKind   = "password"
	ResetTOTP                   ResetKind   = "totp"
	ResetSourceAdmin            ResetSource = "admin"
	ResetSourceSelf             ResetSource = "self"
	ResetEmailSourceAdmin                   = "admin_reset"
	ResetEmailSourceSelf                    = string(ResetSourceSelf)
	PasswordResetRequestMessage             = "If an active account with a local password matches that address, we sent a password reset link."
	inviteTTL                               = 72 * time.Hour
	inviteStoragePruneGrace                 = 7 * 24 * time.Hour
	resetTTL                                = time.Hour
)

// The audit codes for reset links, spelled out so the audit label test sees them.
var (
	auditResetIssuedAction = map[ResetKind]string{
		ResetPassword: "admin.password_reset_issued",
		ResetTOTP:     "admin.totp_reset_issued",
	}
	auditResetRedeemedAction = map[ResetKind]string{
		ResetPassword: "auth.password_reset",
		ResetTOTP:     "auth.totp_reset",
	}
)

type EmailDeliveryStatus string

const (
	EmailDeliveryQueued        EmailDeliveryStatus = "queued"
	EmailDeliverySkipped       EmailDeliveryStatus = "skipped"
	EmailDeliveryNotConfigured EmailDeliveryStatus = "not_configured"
)

type EmailDelivery struct {
	Status EmailDeliveryStatus `json:"status" enum:"queued,skipped,not_configured" doc:"Whether Outpost queued an email for this link."`
}

type InviteEmailRequest struct {
	InviteID       string
	WorkspaceID    string
	RecipientEmail string
	LinkURL        string
	ExpiresAt      time.Time
	Source         string
}

type ResetLinkEmailRequest struct {
	ResetLinkID    string
	Kind           ResetKind
	UserID         string
	WorkspaceID    string
	RecipientEmail string
	LinkURL        string
	ExpiresAt      time.Time
	Source         string
}

// InviteStorageView exposes non-secret pre-assigned storage metadata on an Invite.
type InviteStorageView = config.InviteStorageView

type Invite struct {
	ID        string            `json:"id"`
	Email     string            `json:"email"`
	Status    string            `json:"status" enum:"pending,expired,used,revoked"`
	Storage   InviteStorageView `json:"storage"`
	CreatedAt time.Time         `json:"created_at"`
	ExpiresAt time.Time         `json:"expires_at"`
	UsedAt    *time.Time        `json:"used_at"`
	RevokedAt *time.Time        `json:"revoked_at"`
}

type CreatedInvite struct {
	Invite
	URL           string        `json:"url"`
	EmailDelivery EmailDelivery `json:"email_delivery"`
}

type ResetLink struct {
	ID            string        `json:"id"`
	Kind          ResetKind     `json:"kind" enum:"password,totp"`
	URL           string        `json:"url"`
	ExpiresAt     time.Time     `json:"expires_at"`
	EmailDelivery EmailDelivery `json:"email_delivery"`
}

func (s *Service) resolveEmailDelivery(sendEmail *bool) (EmailDeliveryStatus, AccountEmailQueue) {
	if sendEmail != nil && !*sendEmail {
		return EmailDeliverySkipped, nil
	}
	queue := s.emailQueue()
	if queue == nil || !queue.SMTPConfigured() {
		return EmailDeliveryNotConfigured, nil
	}
	return EmailDeliveryQueued, queue
}

// PrepareCreateInviteStorage authorizes Admin + step-up, checks email validity
// and duplicate account conflicts, and runs local directory checks or the live
// 15s ADR-0021 S3 probe strictly outside WriteTx.
func (s *Service) PrepareCreateInviteStorage(ctx context.Context, p *authctx.Principal, email string, storage StorageAssignment) (PreparedStorageAssignment, error) {
	if storage.IsDefault() {
		return nil, nil
	}
	if err := s.AuthorizeMutation(ctx, s.store.Queries(), p, true, true); err != nil {
		return nil, err
	}
	normEmail, err := normalizeAndValidateEmail(email)
	if err != nil {
		return nil, err
	}
	if _, err := s.store.Queries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
		Email: normEmail, Username: normEmail,
	}); err == nil {
		return nil, ErrAlreadyExists
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if s.drive == nil {
		return nil, fmt.Errorf("%w: Workspace storage overrides require Drive", ErrValidation)
	}
	return s.drive.PrepareStorageAssignment(ctx, storage)
}

func (s *Service) CreateInviteTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, email string, sendEmail *bool, clientIP string) (CreatedInvite, error) {
	return s.CreateInviteWithStorageTx(ctx, q, p, email, sendEmail, nil, clientIP)
}

func (s *Service) CreateInviteWithStorageTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, email string, sendEmail *bool, prepared PreparedStorageAssignment, clientIP string) (CreatedInvite, error) {
	var out CreatedInvite
	email, err := normalizeAndValidateEmail(email)
	if err != nil {
		return out, err
	}
	identifier := sqlcgen.GetUserWithWorkspaceByIdentifierParams{Email: email, Username: email}
	if _, err := q.GetUserWithWorkspaceByIdentifier(ctx, identifier); !errors.Is(err, sql.ErrNoRows) {
		if err == nil {
			return out, ErrAlreadyExists
		}
		return out, err
	}
	inviteID, err := id.New(id.PrefixInvite)
	if err != nil {
		return out, err
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	storageBackend := "default"
	if prepared != nil && s.drive != nil {
		storageBackend = s.drive.PreparedStorageBackend(prepared)
		if storageBackend == "" {
			storageBackend = "default"
		}
	}
	now := s.clock.Now().UTC()
	expiresAt := now.Add(inviteTTL)
	row, err := q.InsertInvite(ctx, sqlcgen.InsertInviteParams{
		ID: inviteID, Email: email, TokenHash: hashOpaqueToken("invite", token),
		CreatedAt: db.FormatTime(now), ExpiresAt: db.FormatTime(expiresAt),
		StorageBackend: storageBackend,
	})
	if err != nil {
		return out, err
	}
	storageView := InviteStorageView{Backend: "default"}
	if prepared != nil {
		if s.drive == nil {
			return out, fmt.Errorf("%w: Workspace storage overrides require Drive", ErrValidation)
		}
		storageView, err = s.drive.PersistInviteStorageTx(ctx, q, row.ID, prepared)
		if err != nil {
			return out, err
		}
	}
	audit := inviteAudit(p, row.ID, "admin.invite_created", clientIP)
	if storageView.Backend != "default" {
		audit.Metadata = map[string]any{"storage_backend": storageView.Backend}
	}
	if err := insertAuditLog(ctx, q, db.FormatTime(now), audit); err != nil {
		return out, err
	}
	linkURL := s.accountLink(token, "invite")
	deliveryStatus, queue := s.resolveEmailDelivery(sendEmail)
	if deliveryStatus == EmailDeliveryQueued {
		if err := queue.EnqueueInviteEmailTx(ctx, q, InviteEmailRequest{
			InviteID:       row.ID,
			WorkspaceID:    p.WorkspaceID,
			RecipientEmail: row.Email,
			LinkURL:        linkURL,
			ExpiresAt:      expiresAt,
			Source:         "create",
		}); err != nil {
			return out, err
		}
	}
	return CreatedInvite{
		Invite:        inviteView(row, storageView, now),
		URL:           linkURL,
		EmailDelivery: EmailDelivery{Status: deliveryStatus},
	}, nil
}

// InviteHasCustomStorage reports whether inviteID was assigned local or S3 storage.
// When failClosedOnMissing is true (such as an Idempotency-Key replay after the
// original invite row was hard-deleted), a missing invite row returns true so
// step-up cannot be bypassed.
func (s *Service) InviteHasCustomStorage(ctx context.Context, q *sqlcgen.Queries, inviteID string, failClosedOnMissing bool) (bool, error) {
	if inviteID == "" {
		return failClosedOnMissing, nil
	}
	row, err := q.GetInviteByID(ctx, inviteID)
	if errors.Is(err, sql.ErrNoRows) {
		return failClosedOnMissing, nil
	}
	if err != nil {
		return false, err
	}
	if row.StorageBackend != "" && row.StorageBackend != "default" {
		return true, nil
	}
	if _, err := q.GetInviteStorageAssignment(ctx, inviteID); err == nil {
		return true, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	return false, nil
}

// PrepareRenewInviteStorage checks step-up and prepares any custom storage
// carried by inviteID strictly outside WriteTx. For expired invites, it re-runs
// full local directory checks or live ADR-0021 S3 verification and overlap checks.
func (s *Service) PrepareRenewInviteStorage(ctx context.Context, p *authctx.Principal, inviteID string) (PreparedStorageAssignment, error) {
	rq := s.store.Queries()
	if err := s.AuthorizeMutation(ctx, rq, p, true, false); err != nil {
		return nil, err
	}
	existing, err := rq.GetInviteByID(ctx, inviteID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	assign, assignErr := rq.GetInviteStorageAssignment(ctx, existing.ID)
	hasCustom := (existing.StorageBackend != "" && existing.StorageBackend != "default") || assignErr == nil
	if !hasCustom {
		if assignErr != nil && !errors.Is(assignErr, sql.ErrNoRows) {
			return nil, assignErr
		}
		return nil, nil
	}
	if err := s.AuthorizeMutation(ctx, rq, p, true, true); err != nil {
		return nil, err
	}
	now := s.clock.Now().UTC()
	existingView := inviteView(existing, InviteStorageView{Backend: "default"}, now)
	if existingView.Status != "pending" && existingView.Status != "expired" {
		return nil, ErrInviteNotRenewable
	}
	if _, err := rq.GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
		Email: existing.Email, Username: existing.Email,
	}); err == nil {
		return nil, ErrAlreadyExists
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if existingView.Status == "expired" {
		pending, err := rq.HasPendingInviteForEmail(ctx, sqlcgen.HasPendingInviteForEmailParams{
			Email:     existing.Email,
			ExpiresAt: db.FormatTime(now),
		})
		if err != nil {
			return nil, err
		}
		if pending > 0 {
			return nil, ErrInviteNotRenewable
		}
	}
	if errors.Is(assignErr, sql.ErrNoRows) {
		return nil, ErrInviteStoragePurged
	}
	if assignErr != nil {
		return nil, assignErr
	}
	if s.drive == nil {
		return nil, fmt.Errorf("%w: Workspace storage overrides require Drive", ErrValidation)
	}
	// Re-verify expired invites and any pending invite close enough to expiry
	// that it could cross the boundary before WriteTx runs.
	reverify := existingView.Status == "expired" || !now.Add(time.Minute).Before(existingView.ExpiresAt)
	return s.drive.PrepareInviteRenewalStorage(ctx, assign, reverify)
}

func (s *Service) RenewInviteTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, inviteID string, sendEmail *bool, clientIP string) (CreatedInvite, error) {
	return s.RenewInviteWithStorageTx(ctx, q, p, inviteID, sendEmail, nil, clientIP)
}

func (s *Service) RenewInviteWithStorageTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, inviteID string, sendEmail *bool, prepared PreparedStorageAssignment, clientIP string) (CreatedInvite, error) {
	var out CreatedInvite
	existing, err := q.GetInviteByID(ctx, inviteID)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	now := s.clock.Now().UTC()
	existingView := inviteView(existing, InviteStorageView{Backend: "default"}, now)
	if existingView.Status != "pending" && existingView.Status != "expired" {
		return out, ErrInviteNotRenewable
	}
	identifier := sqlcgen.GetUserWithWorkspaceByIdentifierParams{Email: existing.Email, Username: existing.Email}
	if _, err := q.GetUserWithWorkspaceByIdentifier(ctx, identifier); !errors.Is(err, sql.ErrNoRows) {
		if err == nil {
			return out, ErrAlreadyExists
		}
		return out, err
	}
	if existingView.Status == "pending" {
		n, err := q.RevokeInvite(ctx, sqlcgen.RevokeInviteParams{
			ID:        existing.ID,
			RevokedAt: nullStr(db.FormatTime(now)),
		})
		if err != nil {
			return out, err
		}
		if n == 0 {
			return out, ErrInviteNotRenewable
		}
	} else {
		pending, err := q.HasPendingInviteForEmail(ctx, sqlcgen.HasPendingInviteForEmailParams{
			Email:     existing.Email,
			ExpiresAt: db.FormatTime(now),
		})
		if err != nil {
			return out, err
		}
		if pending > 0 {
			return out, ErrInviteNotRenewable
		}
	}
	_, assignErr := q.GetInviteStorageAssignment(ctx, existing.ID)
	hasCustom := (existing.StorageBackend != "" && existing.StorageBackend != "default") || assignErr == nil
	if hasCustom {
		if errors.Is(assignErr, sql.ErrNoRows) {
			return out, ErrInviteStoragePurged
		}
		if assignErr != nil {
			return out, assignErr
		}
		if prepared == nil || s.drive == nil {
			return out, ErrInviteStoragePurged
		}
		if existingView.Status == "expired" && !s.drive.PreparedStorageVerified(prepared) {
			return out, ErrInviteNotRenewable
		}
	} else if assignErr != nil && !errors.Is(assignErr, sql.ErrNoRows) {
		return out, assignErr
	}
	newID, err := id.New(id.PrefixInvite)
	if err != nil {
		return out, err
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	storageBackend := "default"
	if hasCustom && prepared != nil && s.drive != nil {
		storageBackend = s.drive.PreparedStorageBackend(prepared)
		if storageBackend == "" {
			storageBackend = "default"
		}
	}
	expiresAt := now.Add(inviteTTL)
	row, err := q.InsertInvite(ctx, sqlcgen.InsertInviteParams{
		ID: newID, Email: existing.Email, TokenHash: hashOpaqueToken("invite", token),
		CreatedAt: db.FormatTime(now), ExpiresAt: db.FormatTime(expiresAt),
		StorageBackend: storageBackend,
	})
	if err != nil {
		return out, err
	}
	storageView := InviteStorageView{Backend: "default"}
	if hasCustom {
		storageView, err = s.drive.PersistInviteStorageTx(ctx, q, row.ID, prepared)
		if err != nil {
			return out, err
		}
		if err := q.DeleteInviteStorageAssignment(ctx, existing.ID); err != nil {
			return out, err
		}
	}
	audit := inviteAudit(p, row.ID, "admin.invite_renewed", clientIP)
	audit.Metadata = map[string]any{
		"replaced_invite_id": existing.ID,
		"previous_status":    existingView.Status,
	}
	if storageView.Backend != "default" {
		audit.Metadata["storage_backend"] = storageView.Backend
	}
	if err := insertAuditLog(ctx, q, db.FormatTime(now), audit); err != nil {
		return out, err
	}
	linkURL := s.accountLink(token, "invite")
	deliveryStatus, queue := s.resolveEmailDelivery(sendEmail)
	if deliveryStatus == EmailDeliveryQueued {
		if err := queue.EnqueueInviteEmailTx(ctx, q, InviteEmailRequest{
			InviteID:       row.ID,
			WorkspaceID:    p.WorkspaceID,
			RecipientEmail: row.Email,
			LinkURL:        linkURL,
			ExpiresAt:      expiresAt,
			Source:         "renew",
		}); err != nil {
			return out, err
		}
	}
	return CreatedInvite{
		Invite:        inviteView(row, storageView, now),
		URL:           linkURL,
		EmailDelivery: EmailDelivery{Status: deliveryStatus},
	}, nil
}

func (s *Service) ListInvites(ctx context.Context, cursor string, limit int) (pagination.Page[Invite], error) {
	var page pagination.Page[Invite]
	position, size, err := accountPage(cursor, limit, id.PrefixInvite)
	if err != nil {
		return page, err
	}
	rows, err := s.store.Queries().ListInvites(ctx, sqlcgen.ListInvitesParams{
		BeforeTime: position.Timestamp, BeforeID: position.ID, PageSize: int64(size + 1),
	})
	if err != nil {
		return page, err
	}
	now := s.clock.Now()
	return pageViews(rows, size, func(row sqlcgen.ListInvitesRow) pagination.Cursor {
		return pagination.Cursor{Timestamp: row.CreatedAt, ID: row.ID}
	}, func(row sqlcgen.ListInvitesRow) Invite {
		return inviteView(sqlcgen.Invite{
			ID:             row.ID,
			Email:          row.Email,
			TokenHash:      row.TokenHash,
			CreatedAt:      row.CreatedAt,
			ExpiresAt:      row.ExpiresAt,
			UsedAt:         row.UsedAt,
			RevokedAt:      row.RevokedAt,
			StorageBackend: row.StorageBackend,
		}, inviteStorageViewFromListRow(row), now)
	})
}

func (s *Service) RevokeInvite(ctx context.Context, p *authctx.Principal, inviteID, clientIP string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, false); err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now())
		n, err := q.RevokeInvite(ctx, sqlcgen.RevokeInviteParams{ID: inviteID, RevokedAt: nullStr(now)})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrNotFound
		}
		if err := q.DeleteInviteStorageAssignment(ctx, inviteID); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, inviteAudit(p, inviteID, "admin.invite_revoked", clientIP))
	})
}

func (s *Service) RegisterUser(ctx context.Context, input NewAccount, inviteToken, clientIP string) (User, error) {
	var user User
	cfg := s.cfgFn()
	if !s.IsInitialized(ctx) || !cfg.BuiltInLoginEnabled() || (inviteToken == "" && cfg.AuthRegistrationMode != "open") {
		return user, ErrRegistrationClosed
	}
	var tokenHash string
	var preInvite sqlcgen.Invite
	var hasPreInvite bool
	if inviteToken != "" {
		tokenHash = hashOpaqueToken("invite", inviteToken)
		var err error
		preInvite, err = s.store.Queries().GetUsableInviteByTokenHash(ctx, sqlcgen.GetUsableInviteByTokenHashParams{
			TokenHash: tokenHash, ExpiresAt: db.FormatTime(s.clock.Now()),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return user, ErrInvalidAccountLink
		}
		if err != nil {
			return user, err
		}
		hasPreInvite = true
	} else if input.Email == "" {
		return user, fmt.Errorf("%w: email is required", ErrValidation)
	}
	prepared, err := s.prepareAccount(input)
	if err != nil {
		return user, err
	}
	var preparedStorage PreparedStorageAssignment
	if hasPreInvite {
		if prepared.email != "" && prepared.email != preInvite.Email {
			return user, ErrInvalidAccountLink
		}
		checkUsername := prepared.username
		if checkUsername == "" {
			checkUsername, err = normalizeAndValidateUsername(deriveUsernameFromEmail(preInvite.Email))
			if err != nil {
				return user, err
			}
		}
		if _, lookupErr := s.store.Queries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
			Email: preInvite.Email, Username: checkUsername,
		}); lookupErr == nil {
			return user, ErrAlreadyExists
		} else if !errors.Is(lookupErr, sql.ErrNoRows) {
			return user, lookupErr
		}
		assign, assignErr := s.store.Queries().GetInviteStorageAssignment(ctx, preInvite.ID)
		if errors.Is(assignErr, sql.ErrNoRows) {
			if preInvite.StorageBackend != "" && preInvite.StorageBackend != "default" {
				s.logger.ErrorContext(ctx, "invite redemption storage assignment missing", "invite_id", preInvite.ID, "backend", preInvite.StorageBackend)
				return user, ErrInviteStorageUnavailable
			}
		} else if assignErr != nil {
			return user, assignErr
		} else {
			if s.drive == nil {
				s.logger.ErrorContext(ctx, "invite redemption requires Drive for custom storage", "invite_id", preInvite.ID, "backend", assign.Backend)
				return user, ErrInviteStorageUnavailable
			}
			preparedStorage, err = s.drive.PrepareInviteRedemptionStorage(ctx, assign)
			if err != nil {
				s.logger.ErrorContext(ctx, "invite redemption storage verification failed", "invite_id", preInvite.ID, "backend", assign.Backend, "error", err)
				return user, ErrInviteStorageUnavailable
			}
		}
	}
	wsID, err := newInternalID("wsp")
	if err != nil {
		return user, err
	}
	runRegister := func() error {
		var postCommit func()
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			initialized, err := q.HasBootstrapRecord(ctx)
			if err != nil {
				return err
			}
			loginMode, err := s.liveAuthSetting(ctx, q, "auth.login_mode")
			if err != nil {
				return err
			}
			if initialized == 0 || loginMode == "oidc_only" {
				return ErrRegistrationClosed
			}
			now := db.FormatTime(s.clock.Now())
			action := "auth.user_registered"
			if tokenHash != "" {
				invite, err := q.ConsumeInvite(ctx, sqlcgen.ConsumeInviteParams{
					UsedAt: nullStr(now), TokenHash: tokenHash, Now: now,
				})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrInvalidAccountLink
				}
				if err != nil {
					return err
				}
				if prepared.email != "" && prepared.email != invite.Email {
					return ErrInvalidAccountLink
				}
				if invite.StorageBackend != "" && invite.StorageBackend != "default" && preparedStorage == nil {
					s.logger.ErrorContext(ctx, "invite redemption storage was not prepared", "invite_id", invite.ID, "backend", invite.StorageBackend)
					return ErrInviteStorageUnavailable
				}
				if err := q.DeleteInviteStorageAssignment(ctx, invite.ID); err != nil {
					return err
				}
				prepared.email = invite.Email
				action = "auth.invite_accepted"
			} else {
				registration, err := s.liveAuthSetting(ctx, q, "auth.registration_mode")
				if err != nil {
					return err
				}
				if registration != "open" {
					return ErrRegistrationClosed
				}
			}
			user, postCommit, err = s.insertAccountWithStorage(ctx, q, wsID, prepared, preparedStorage, now)
			if err != nil {
				var spErr *storageProvisionError
				if errors.As(err, &spErr) {
					s.logger.ErrorContext(ctx, "invite redemption storage provisioning failed", "invite_id", preInvite.ID, "error", spErr.err)
					return ErrInviteStorageUnavailable
				}
				return err
			}
			return insertAuditLog(ctx, q, now, userAudit(user.ID, user, action, clientIP))
		}); err != nil {
			return err
		}
		if postCommit != nil {
			postCommit()
		}
		return nil
	}
	if preparedStorage != nil {
		err = s.drive.WithStorageProvisioningLock(wsID, runRegister)
	} else {
		err = runRegister()
	}
	return user, err
}

func (s *Service) liveAuthSetting(ctx context.Context, q *sqlcgen.Queries, key string) (string, error) {
	setting, _ := s.cfgFn().Setting(key)
	if !setting.Locked {
		row, err := q.GetSetting(ctx, key)
		if err == nil {
			return row.Value, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	return fmt.Sprint(setting.Value), nil
}

func (s *Service) CreateResetLink(ctx context.Context, p *authctx.Principal, userID string, kind ResetKind, sendEmail *bool, clientIP string) (ResetLink, error) {
	var out ResetLink
	if kind != ResetPassword && kind != ResetTOTP {
		return out, fmt.Errorf("%w: invalid reset kind", ErrValidation)
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	resetID, err := id.New(id.PrefixResetToken)
	if err != nil {
		return out, err
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		user, err := findAccount(ctx, q, userID)
		if err != nil {
			return err
		}
		if user.Status != "active" {
			return ErrUserSuspended
		}
		now := s.clock.Now().UTC()
		expiry := now.Add(resetTTL)
		if err := q.InsertResetLink(ctx, sqlcgen.InsertResetLinkParams{
			ID: resetID, UserID: userID, Kind: string(kind), Source: string(ResetSourceAdmin), TokenHash: hashOpaqueToken("reset:"+string(kind), token), ExpiresAt: db.FormatTime(expiry),
		}); err != nil {
			return err
		}
		linkURL := s.accountLink(token, "reset", string(kind))
		deliveryStatus, queue := s.resolveEmailDelivery(sendEmail)
		if deliveryStatus == EmailDeliveryQueued {
			if err := queue.EnqueueResetLinkEmailTx(ctx, q, ResetLinkEmailRequest{
				ResetLinkID:    resetID,
				Kind:           kind,
				UserID:         user.ID,
				WorkspaceID:    user.WorkspaceID,
				RecipientEmail: user.Email,
				LinkURL:        linkURL,
				ExpiresAt:      expiry,
				Source:         ResetEmailSourceAdmin,
			}); err != nil {
				return err
			}
		}
		out = ResetLink{
			ID:            resetID,
			Kind:          kind,
			URL:           linkURL,
			ExpiresAt:     expiry,
			EmailDelivery: EmailDelivery{Status: deliveryStatus},
		}
		return insertAuditLog(ctx, q, db.FormatTime(now), userAudit(p.UserID, user.toPublic(), auditResetIssuedAction[kind], clientIP))
	})
	return out, err
}

func (s *Service) RequestPasswordReset(ctx context.Context, rawEmail, clientIP string) error {
	cfg := s.cfgFn()
	queue := s.emailQueue()
	if !s.IsInitialized(ctx) || cfg == nil || !cfg.BuiltInLoginEnabled() || queue == nil || !queue.SMTPConfigured() {
		return ErrPasswordResetDisabled
	}
	email, err := normalizeAndValidateEmail(rawEmail)
	if err != nil {
		return err
	}
	if allowed, retryAfter := s.resetRequestLimiter.Allow(clientIP, email); !allowed {
		return &RateLimitedError{
			RetryAfter: retryAfter,
			Message:    "too many password reset requests; please try again later",
		}
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return err
	}
	resetID, err := id.New(id.PrefixResetToken)
	if err != nil {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		initialized, err := q.HasBootstrapRecord(ctx)
		if err != nil {
			return err
		}
		loginMode, err := s.liveAuthSetting(ctx, q, "auth.login_mode")
		if err != nil {
			return err
		}
		liveQueue := s.emailQueue()
		if initialized == 0 || loginMode == "oidc_only" || liveQueue == nil || !liveQueue.SMTPConfigured() {
			return ErrPasswordResetDisabled
		}
		row, err := q.GetUserWithWorkspaceByEmail(ctx, email)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if row.Status != "active" || !row.PasswordHash.Valid || row.PasswordHash.String == "" {
			return nil
		}
		now := s.clock.Now().UTC()
		expiry := now.Add(resetTTL)
		if err := q.InsertResetLink(ctx, sqlcgen.InsertResetLinkParams{
			ID:        resetID,
			UserID:    row.ID,
			Kind:      string(ResetPassword),
			Source:    string(ResetSourceSelf),
			TokenHash: hashOpaqueToken("reset:"+string(ResetPassword), token),
			ExpiresAt: db.FormatTime(expiry),
		}); err != nil {
			return err
		}
		linkURL := s.accountLink(token, "reset", string(ResetPassword))
		if err := liveQueue.EnqueueResetLinkEmailTx(ctx, q, ResetLinkEmailRequest{
			ResetLinkID:    resetID,
			Kind:           ResetPassword,
			UserID:         row.ID,
			WorkspaceID:    row.WorkspaceID,
			RecipientEmail: row.Email,
			LinkURL:        linkURL,
			ExpiresAt:      expiry,
			Source:         ResetEmailSourceSelf,
		}); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(now), auditEntry{
			WorkspaceID: row.WorkspaceID,
			ActorType:   "anonymous",
			ActorID:     "anonymous",
			Action:      "auth.password_reset_requested",
			TargetType:  "user",
			TargetID:    row.ID,
			ClientIP:    clientIP,
			Metadata:    map[string]any{"source": string(ResetSourceSelf)},
		})
	})
}

func (s *Service) RedeemResetLink(ctx context.Context, kind ResetKind, token, password, clientIP string) error {
	if allowed, retryAfter := s.resetRedeemLimiter.Allow(clientIP); !allowed {
		return &RateLimitedError{
			RetryAfter: retryAfter,
			Message:    "too many reset attempts; please try again later",
		}
	}
	if kind != ResetPassword && kind != ResetTOTP {
		return ErrInvalidAccountLink
	}
	hash := hashOpaqueToken("reset:"+string(kind), token)
	var passwordHash, workspaceID string
	if kind == ResetPassword {
		available, err := s.store.Queries().HasUsableResetLink(ctx, sqlcgen.HasUsableResetLinkParams{
			Kind: string(kind), TokenHash: hash, ExpiresAt: db.FormatTime(s.clock.Now()),
		})
		if err != nil {
			return err
		}
		if available == 0 {
			return ErrInvalidAccountLink
		}
		if err := ValidatePassword(password); err != nil {
			return err
		}
		passwordHash, err = HashPassword(password, s.argon2)
		if err != nil {
			return err
		}
	}
	var revokedAPI []RevokedOAuthFamily
	var revokedMCP []string
	var pushChanges []wsync.Change
	reason := OAuthTeardownReasonPasswordReset
	if kind == ResetTOTP {
		reason = OAuthTeardownReasonTOTPReset
	}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		now := db.FormatTime(s.clock.Now())
		link, err := q.ConsumeResetLink(ctx, sqlcgen.ConsumeResetLinkParams{TokenHash: hash, Kind: string(kind), ExpiresAt: now})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrInvalidAccountLink
		}
		if err != nil {
			return err
		}
		user, err := findAccount(ctx, q, link.UserID)
		if err != nil {
			return err
		}
		if user.Status != "active" {
			return ErrInvalidAccountLink
		}
		workspaceID = user.WorkspaceID
		revokedAPI, revokedMCP, err = applyAccountRecovery(ctx, q, user, kind, passwordHash, now, oauthTeardownParams{
			WorkspaceID: user.WorkspaceID,
			ActorType:   "user",
			ActorID:     user.ID,
			Reason:      reason,
			ClientIP:    clientIP,
			NowStr:      now,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, userAudit(user.ID, user.toPublic(), auditResetRedeemedAction[kind], clientIP))
	})
	if err == nil {
		s.finishOAuthFamilyTeardown(revokedAPI)
		for _, fam := range revokedMCP {
			s.disconnectCredential(fam, reason)
		}
		s.disconnectWorkspace(workspaceID)
		s.notifyWorkspaceChanges(pushChanges)
	}
	return err
}

func applyAccountRecovery(ctx context.Context, q *sqlcgen.Queries, user userRecord, kind ResetKind, passwordHash, now string, teardown oauthTeardownParams) ([]RevokedOAuthFamily, []string, error) {
	switch kind {
	case ResetPassword:
		if err := q.UpdateUserPasswordHash(ctx, sqlcgen.UpdateUserPasswordHashParams{
			ID: user.ID, PasswordHash: nullStr(passwordHash), UpdatedAt: now,
		}); err != nil {
			return nil, nil, err
		}
	case ResetTOTP:
		if err := q.DisableUserTOTP(ctx, sqlcgen.DisableUserTOTPParams{ID: user.ID, UpdatedAt: now}); err != nil {
			return nil, nil, err
		}
		if err := q.DeleteUserRecoveryCodes(ctx, user.ID); err != nil {
			return nil, nil, err
		}
	default:
		return nil, nil, ErrInvalidAccountLink
	}
	return revokeAccountCredentials(ctx, q, user.ID, user.WorkspaceID, now, teardown)
}

// Put the token in the fragment so copying or opening a link does not put
// the credential in the request URL, proxy logs, or referrers.
func (s *Service) accountLink(token string, path ...string) string {
	link := s.cfgFn().ParsedPublicURL().JoinPath(path...)
	link.RawQuery, link.RawFragment = "", ""
	link.ForceQuery = false
	link.User = nil
	link.Fragment = "token=" + token
	return link.String()
}

func inviteAudit(p *authctx.Principal, inviteID, action, clientIP string) auditEntry {
	return auditEntry{WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, TargetType: "invite", TargetID: inviteID, Action: action, ClientIP: clientIP}
}

func inviteStorageViewFromListRow(row sqlcgen.ListInvitesRow) InviteStorageView {
	switch row.AssignmentBackend {
	case "local":
		return InviteStorageView{
			Backend:   "local",
			LocalRoot: row.AssignmentLocalRoot,
		}
	case "s3":
		write, del := config.S3PermissionFlags(row.AssignmentS3Permissions)
		return InviteStorageView{
			Backend: "s3",
			S3: &config.WorkspaceS3View{
				Write:              write,
				Delete:             del,
				Endpoint:           row.AssignmentS3Endpoint,
				Region:             row.AssignmentS3Region,
				Bucket:             row.AssignmentS3Bucket,
				Prefix:             row.AssignmentS3Prefix,
				PathStyle:          row.AssignmentS3PathStyle != 0,
				AccessKeyIDSet:     row.AssignmentS3AkSet != 0,
				SecretAccessKeySet: row.AssignmentS3SkSet != 0,
			},
		}
	default:
		switch row.StorageBackend {
		case "local", "s3":
			return InviteStorageView{Backend: row.StorageBackend}
		default:
			return InviteStorageView{Backend: "default"}
		}
	}
}

func inviteView(row sqlcgen.Invite, storage InviteStorageView, now time.Time) Invite {
	created, _ := parseTimestamp(row.CreatedAt)
	expiry, _ := parseTimestamp(row.ExpiresAt)
	status := "pending"
	switch {
	case row.UsedAt.Valid:
		status = "used"
	case row.RevokedAt.Valid:
		status = "revoked"
	case !now.Before(expiry):
		status = "expired"
	}
	if storage.Backend == "" {
		storage.Backend = "default"
	}
	return Invite{ID: row.ID, Email: row.Email, Status: status, Storage: storage, CreatedAt: created, ExpiresAt: expiry,
		UsedAt: optionalTimestamp(row.UsedAt), RevokedAt: optionalTimestamp(row.RevokedAt)}
}
