package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	netmail "net/mail"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// CredentialPurpose is the AEAD Associated Data purpose string binding
	// sealed Mail Account credentials to their record and purpose.
	CredentialPurpose = "mail_account_credentials"

	defaultAccountColor = "#3b82f6"
	protocolIMAP        = "imap"
	authKindPassword    = "password"
	statePending        = "pending"

	idempotencyTTL          = 24 * time.Hour
	retryResponsePurpose    = "idempotency_response"
	retryRequestHashPurpose = "idempotency_request_hash"
	sealedRequestHashPrefix = "sealed:"
)

var (
	colorHexPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

	// ErrAccountNotFound indicates no Mail Account with the given ID exists in the Workspace.
	ErrAccountNotFound = errors.New("Mail Account not found.")
	// ErrVersionConflict indicates a stale If-Match precondition on an update.
	ErrVersionConflict = errors.New("Mail Account was modified by another request. Reload and try again.")
	// ErrUnauthenticated indicates the User or Workspace is no longer active.
	ErrUnauthenticated = errors.New("authentication required")
	// ErrIdempotencyConflict indicates an Idempotency-Key was reused with a different request body.
	ErrIdempotencyConflict = errors.New("Idempotency-Key was already used with a different request body.")
	// ErrInvalidIdempotencyKey indicates a malformed or duplicate Idempotency-Key header.
	ErrInvalidIdempotencyKey = errors.New("supply one Idempotency-Key in UUID format")
	// ErrIdempotencyUnavailable indicates the saved idempotency response cannot be decrypted.
	ErrIdempotencyUnavailable = errors.New("The request completed, but its saved response could not be recovered.")
)

// VersionConflictError carries the current server ETag for RFC 9457 412 responses.
type VersionConflictError struct {
	CurrentETag string
	Resource    string
}

func (e *VersionConflictError) Error() string { return ErrVersionConflict.Error() }
func (e *VersionConflictError) Unwrap() error { return ErrVersionConflict }

// AccountCredentials is the decrypted secret payload sealed under the User's
// DEK in mail_accounts.credential_cipher. It never leaves the server.
// When SMTPPassword is empty, outgoing SMTP uses IMAPPassword (see EffectiveSMTPPassword).
type AccountCredentials struct {
	IMAPPassword string `json:"imap_password,omitempty"`
	SMTPPassword string `json:"smtp_password,omitempty"`
	// OAuth is the provider token of an account that signs in with OAuth
	// (auth_kind "oauth"); IMAP and SMTP then use it instead of a password.
	OAuth *OAuthToken `json:"oauth,omitempty"`
	// sealed is the stored cipher these were decrypted from. A refused
	// sign-in pauses the account only while it still holds this cipher.
	sealed string
	// The saved account these belong to, which an OAuth token refresh
	// writes back to. Empty for credentials not saved yet.
	workspaceID, userID, accountID string
}

// EffectiveSMTPPassword returns SMTPPassword when set, falling back to IMAPPassword.
func (c AccountCredentials) EffectiveSMTPPassword() string {
	if c.SMTPPassword != "" {
		return c.SMTPPassword
	}
	return c.IMAPPassword
}

// MailAccountResource is the public JSON representation of a connected Mail Account.
// Credentials are never included.
type MailAccountResource struct {
	ID                    string `json:"id"`
	Name                  string `json:"name"`
	Email                 string `json:"email"`
	Color                 string `json:"color" doc:"Display color as #rrggbb."`
	Provider              string `json:"provider" enum:"gmail,microsoft365,fastmail,icloud,generic,pop3" doc:"Provider preset identifier."`
	Protocol              string `json:"protocol" enum:"imap,pop3"`
	AuthKind              string `json:"auth_kind" enum:"password,oauth"`
	IMAPHost              string `json:"imap_host"`
	IMAPPort              int64  `json:"imap_port"`
	IMAPSecurity          string `json:"imap_security" enum:"tls,starttls,local_bridge"`
	IMAPUsername          string `json:"imap_username"`
	SMTPHost              string `json:"smtp_host,omitempty"`
	SMTPPort              int64  `json:"smtp_port,omitempty"`
	SMTPSecurity          string `json:"smtp_security,omitempty" enum:"tls,starttls,local_bridge"`
	SMTPUsername          string `json:"smtp_username,omitempty"`
	HasSMTP               bool   `json:"has_smtp" doc:"True when outgoing SMTP settings are configured."`
	SavesSentMail         bool   `json:"saves_sent_mail" doc:"True when the provider automatically saves sent mail so Outpost skips appending to Sent."`
	LocalCopyWindow       string `json:"local_copy_window" enum:"30d,90d,1y,all" doc:"How far back Outpost keeps full messages from this account: mail received in the last 30 days, 90 days, year, or all mail. Older messages download when opened."`
	SearchAllMail         bool   `json:"search_all_mail" doc:"True when Outpost indexes plain text for older IMAP messages so full-text and semantic search find them without keeping raw copies on disk."`
	IncludeInAllInboxes   bool   `json:"include_in_all_inboxes" doc:"True when this account's Inbox shows in the All Inboxes view. Other unified views always include every account."`
	PlainTextDefault      bool   `json:"plain_text_default" doc:"True when new messages from this account start in plain text."`
	SMTPMaxMessageBytes   int64  `json:"smtp_max_message_bytes" doc:"The largest message the account's SMTP server accepts, as it last reported it, or 0 when not known yet."`
	HasPinnedCert         bool   `json:"has_pinned_cert" doc:"True when a custom TLS certificate is pinned for this Mail Account."`
	TLSPinnedCertSHA256   string `json:"tls_pinned_cert_sha256,omitempty" doc:"Lowercase hex SHA-256 fingerprint of the pinned custom TLS certificate, if set."`
	TLSPinnedCertSubject  string `json:"tls_pinned_cert_subject,omitempty" doc:"Subject common name of the pinned custom TLS certificate, if set."`
	TLSPinnedCertNotAfter string `json:"tls_pinned_cert_not_after,omitempty" doc:"Expiration timestamp (UTC RFC 3339) of the pinned custom TLS certificate, if set."`
	State                 string `json:"state" enum:"pending,ready,error,reauthorization_required"`
	LastError             string `json:"last_error,omitempty" doc:"Most recent sync or sign-in error, if any."`
	LastSyncedAt          string `json:"last_synced_at,omitempty" doc:"Last successful sync timestamp (UTC RFC 3339), if synced."`
	CreatedAt             string `json:"created_at"`
	UpdatedAt             string `json:"updated_at"`
	ETag                  string `json:"etag"`

	// SearchArchive is read-only progress of full-history mail search indexing,
	// set for IMAP accounts only.
	SearchArchive *MailAccountSearchArchive `json:"search_archive,omitempty" readOnly:"true" doc:"Read-only full-history mail search archive progress, for IMAP accounts only."`
	// AuthFilter is the read-only learned inbound mail filter status for this
	// Mail Account.
	AuthFilter *MailAccountAuthFilter `json:"auth_filter,omitempty" readOnly:"true" doc:"Read-only learned inbound authentication filter status for this Mail Account."`
	// POP3 is set for a POP3 account only.
	POP3 *MailAccountPOP3 `json:"pop3,omitempty" doc:"Server retention, for a POP3 account only."`
}

// CreateAccountParams holds the validated fields for creating a Mail Account.
type CreateAccountParams struct {
	Name             string
	Email            string
	Color            string
	Provider         string
	IMAPHost         string
	IMAPPort         int
	IMAPSecurity     string
	IMAPUsername     string
	IMAPPassword     string
	SMTPHost         string
	SMTPPort         int
	SMTPSecurity     string
	SMTPUsername     string
	SMTPPassword     string
	SavesSentMail    *bool
	TLSPinnedCertPEM string
	// OAuthGrantID names a completed provider sign-in (Gmail or Microsoft
	// 365). The account then signs in with its token and takes no password.
	OAuthGrantID string
}

// UpdateAccountParams holds optional mutable fields for PATCH /api/v1/mail/accounts/{id}.
type UpdateAccountParams struct {
	Name             *string
	Color            *string
	SavesSentMail    *bool
	TLSPinnedCertPEM *string
	LocalCopyWindow  *string
	IncludeInAll     *bool
	PlainTextDefault *bool
	SearchAllMail    *bool
	IfMatch          string
}

// SealAccountCredentials encrypts creds under userID's existing DEK bound to
// (userID, accountID, CredentialPurpose).
func (s *Service) SealAccountCredentials(ctx context.Context, userID, accountID string, creds AccountCredentials) (string, error) {
	if s.crypto == nil {
		return "", errors.New("mail: crypto service unavailable")
	}
	raw, err := json.Marshal(creds)
	if err != nil {
		return "", err
	}
	defer clear(raw)
	return s.crypto.EncryptWithExistingUserDEK(ctx, userID, accountID, CredentialPurpose, raw)
}

// AccountCredentials loads and decrypts the sealed credentials for accountID in
// workspaceID. Used by sync and SMTP delivery workers in downstream tickets.
func (s *Service) AccountCredentials(ctx context.Context, workspaceID, userID, accountID string) (AccountCredentials, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return AccountCredentials{}, ErrAccountNotFound
	}
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return AccountCredentials{}, ErrAccountNotFound
	}
	if err != nil {
		return AccountCredentials{}, err
	}
	// A paused account dials nothing until Reconnect saves new credentials.
	if row.CredentialCipher == "" || row.State == accountStatePaused {
		return AccountCredentials{}, ErrMailAuthFailed
	}
	creds, err := s.openCredentials(ctx, userID, row.ID, row.CredentialCipher)
	if err != nil {
		return AccountCredentials{}, err
	}
	creds.workspaceID, creds.userID, creds.accountID = workspaceID, userID, row.ID
	return creds, nil
}

// openCredentials decrypts a stored credential cipher.
func (s *Service) openCredentials(ctx context.Context, userID, accountID, cipher string) (AccountCredentials, error) {
	raw, err := s.crypto.DecryptForUser(ctx, userID, accountID, CredentialPurpose, cipher)
	if err != nil {
		return AccountCredentials{}, err
	}
	defer clear(raw)
	var creds AccountCredentials
	if err := json.Unmarshal(raw, &creds); err != nil {
		return AccountCredentials{}, err
	}
	creds.sealed = cipher
	return creds, nil
}

// CreateAccount validates, encrypts credentials, persists a new Mail Account,
// and records a workspace_changes upsert in one SQLite transaction.
func (s *Service) CreateAccount(ctx context.Context, workspaceID, userID string, in CreateAccountParams) (MailAccountResource, error) {
	return s.createAccountWithIdempotency(ctx, workspaceID, userID, in, "", "", "")
}

func (s *Service) createAccountWithIdempotency(
	ctx context.Context,
	workspaceID, userID string,
	in CreateAccountParams,
	method, path, rawIdempotencyKey string,
) (MailAccountResource, error) {
	idemKey, validKey := parseIdempotencyKey(rawIdempotencyKey)
	if !validKey {
		return MailAccountResource{}, ErrInvalidIdempotencyKey
	}

	normalized, pinnedSHA, err := normalizeCreateAccount(in)
	if err != nil {
		return MailAccountResource{}, err
	}

	// A provider sign-in is checked against the account's servers before
	// anything is saved. A grant already used falls through, so a retry
	// with the same Idempotency-Key gets the account it created.
	var oauthToken *OAuthToken
	if normalized.OAuthGrantID != "" {
		token, _, err := s.claimOAuthGrant(ctx, s.store.Queries(), workspaceID, userID, normalized.OAuthGrantID, normalized.Provider)
		switch {
		case err == nil:
			if err := s.checkOAuthSignIn(ctx, workspaceID, "", sqlcgen.MailAccount{
				ImapHost: normalized.IMAPHost, ImapPort: int64(normalized.IMAPPort), ImapSecurity: normalized.IMAPSecurity,
				ImapUsername: normalized.IMAPUsername, SmtpHost: normalized.SMTPHost, SmtpPort: int64(normalized.SMTPPort),
				SmtpSecurity: normalized.SMTPSecurity, SmtpUsername: normalized.SMTPUsername, TlsPinnedCertPem: normalized.TLSPinnedCertPEM,
			}, token); err != nil {
				return MailAccountResource{}, err
			}
			oauthToken = &token
		case errors.Is(err, ErrOAuthGrantExpired) && idemKey != "":
		default:
			return MailAccountResource{}, err
		}
	}

	var requestHash string
	if idemKey != "" {
		digest, err := hashCreateRequest(normalized)
		if err != nil {
			return MailAccountResource{}, err
		}
		requestHash = digest
	}

	var (
		resource MailAccountResource
		change   wsync.Change
		recorded bool
	)

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}

		now := s.clock.Now().UTC()
		nowStr := db.FormatTime(now)
		cacheKey := sqlcgen.GetIdempotencyKeyParams{
			WorkspaceID: workspaceID,
			Method:      method,
			Path:        path,
			Key:         idemKey,
		}

		if idemKey != "" {
			existing, err := q.GetIdempotencyKey(ctx, cacheKey)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if err == nil && existing.ExpiresAt > nowStr {
				storedHash := existing.RequestHash
				if envelope, sealed := strings.CutPrefix(storedHash, sealedRequestHashPrefix); sealed {
					plain, derr := s.crypto.DecryptForUser(ctx, userID, retryRecordID(cacheKey), retryRequestHashPurpose, envelope)
					if derr != nil {
						return ErrIdempotencyUnavailable
					}
					storedHash = string(plain)
					clear(plain)
				}
				if storedHash != requestHash {
					return ErrIdempotencyConflict
				}
				if len(existing.ResponseBody) == 0 {
					return ErrIdempotencyUnavailable
				}
				plainResp, derr := s.crypto.DecryptForUser(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, string(existing.ResponseBody))
				if derr != nil {
					return ErrIdempotencyUnavailable
				}
				defer clear(plainResp)
				return json.Unmarshal(plainResp, &resource)
			}
			if err == nil {
				if err := q.DeleteExpiredIdempotencyKey(ctx, sqlcgen.DeleteExpiredIdempotencyKeyParams{
					WorkspaceID: workspaceID, Method: method, Path: path, Key: idemKey, ExpiresAt: nowStr,
				}); err != nil {
					return err
				}
			}
		}

		accountID, err := id.New(id.PrefixMailAccount)
		if err != nil {
			return err
		}
		creds := AccountCredentials{
			IMAPPassword: normalized.IMAPPassword,
			SMTPPassword: normalized.SMTPPassword,
		}
		authKind := authKindPassword
		var oauthApp sql.NullString
		if normalized.OAuthGrantID != "" {
			if oauthToken == nil {
				return ErrOAuthGrantExpired
			}
			// The grant is used up here, so one sign-in makes one account.
			grant, err := s.providerOAuth.ConsumeGrantTx(ctx, q, provideroauth.PurposeMail, workspaceID, normalized.OAuthGrantID)
			if errors.Is(err, provideroauth.ErrGrantExpired) {
				return ErrOAuthGrantExpired
			}
			if err != nil {
				return err
			}
			creds = AccountCredentials{OAuth: oauthToken}
			authKind = authKindOAuth
			oauthApp = sql.NullString{String: grant.ApplicationID, Valid: true}
		}
		cipher, err := s.SealAccountCredentials(ctx, userID, accountID, creds)
		if err != nil {
			return err
		}

		savesSent := false
		if normalized.SavesSentMail != nil {
			savesSent = *normalized.SavesSentMail
		}
		row, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID:                  accountID,
			WorkspaceID:         workspaceID,
			Name:                normalized.Name,
			Email:               normalized.Email,
			Color:               normalized.Color,
			Provider:            normalized.Provider,
			Protocol:            presetProtocol(normalized.Provider),
			AuthKind:            authKind,
			ImapHost:            normalized.IMAPHost,
			ImapPort:            int64(normalized.IMAPPort),
			ImapSecurity:        normalized.IMAPSecurity,
			ImapUsername:        normalized.IMAPUsername,
			SmtpHost:            normalized.SMTPHost,
			SmtpPort:            int64(normalized.SMTPPort),
			SmtpSecurity:        normalized.SMTPSecurity,
			SmtpUsername:        normalized.SMTPUsername,
			SavesSentMail:       savesSent,
			TlsPinnedCertPem:    normalized.TLSPinnedCertPEM,
			TlsPinnedCertSha256: pinnedSHA,
			CredentialCipher:    cipher,
			State:               statePending,
			LastError:           "",
			LastSyncedAt:        "",
			CreatedAt:           nowStr,
			UpdatedAt:           nowStr,
		})
		if err != nil {
			return err
		}
		if isLocalAccount(row.Protocol) {
			if err := s.ensureLocalFoldersTx(ctx, q, workspaceID, row.ID); err != nil {
				return err
			}
		}
		if oauthApp.Valid {
			if err := q.SetMailAccountOAuthApplication(ctx, sqlcgen.SetMailAccountOAuthApplicationParams{
				OauthApplicationID: oauthApp, WorkspaceID: workspaceID, ID: accountID,
			}); err != nil {
				return err
			}
		}
		resource = accountFromRow(row)
		if resource.POP3 != nil {
			resource.POP3.TrashUsage = newPOP3TrashUsage(0, 0, 0)
		}

		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   row.ID,
			Op:           wsync.OpUpsert,
			ETag:         resource.ETag,
		})
		if err != nil {
			return err
		}
		change = ch
		recorded = true

		if idemKey != "" {
			respBytes, err := json.Marshal(resource)
			if err != nil {
				return err
			}
			sealedBody, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, retryRecordID(cacheKey), retryResponsePurpose, respBytes)
			if err != nil {
				return err
			}
			// Seal the request digest because the request body contains credentials.
			sealedHash, err := s.crypto.EncryptWithExistingUserDEK(ctx, userID, retryRecordID(cacheKey), retryRequestHashPurpose, []byte(requestHash))
			if err != nil {
				return err
			}
			if err := q.InsertIdempotencyKey(ctx, sqlcgen.InsertIdempotencyKeyParams{
				WorkspaceID:         workspaceID,
				Method:              method,
				Path:                path,
				Key:                 idemKey,
				RequestHash:         sealedRequestHashPrefix + sealedHash,
				ResponseStatus:      201,
				ResponseHeadersJson: "{}",
				ResponseBody:        []byte(sealedBody),
				CreatedAt:           nowStr,
				ExpiresAt:           db.FormatTime(now.Add(idempotencyTTL)),
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	if recorded && s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	return resource, nil
}

// ListAccounts returns a keyset-paginated list of Mail Accounts for workspaceID
// in their saved display order (sort_position ASC, id ASC).
func (s *Service) ListAccounts(ctx context.Context, workspaceID, after string, limit int) (pagination.Page[MailAccountResource], error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var (
		afterID           string
		afterSortPosition int64
	)
	if after != "" {
		pos, idVal, err := decodeMailAccountCursor(after)
		if err != nil {
			return pagination.Page[MailAccountResource]{}, err
		}
		afterSortPosition = pos
		afterID = idVal
	}

	rows, err := s.store.Queries().ListMailAccounts(ctx, sqlcgen.ListMailAccountsParams{
		WorkspaceID:       workspaceID,
		AfterID:           afterID,
		AfterSortPosition: afterSortPosition,
		PageSize:          int64(limit + 1),
	})
	if err != nil {
		return pagination.Page[MailAccountResource]{}, err
	}

	page, err := pagination.BuildPage(rows, limit, func(r sqlcgen.MailAccount) pagination.Cursor {
		return encodeMailAccountCursor(r.SortPosition, r.ID)
	})
	if err != nil {
		return pagination.Page[MailAccountResource]{}, err
	}
	archiveStates, err := s.store.Queries().ListMailSearchArchiveStatesForWorkspace(ctx, workspaceID)
	if err != nil {
		return pagination.Page[MailAccountResource]{}, err
	}
	archiveByAcct := make(map[string]sqlcgen.MailSearchArchiveState, len(archiveStates))
	for _, st := range archiveStates {
		archiveByAcct[st.MailAccountID] = st
	}
	authFilters, err := s.store.Queries().ListMailAccountAuthFiltersForWorkspace(ctx, workspaceID)
	if err != nil {
		return pagination.Page[MailAccountResource]{}, err
	}
	authFilterByAcct := make(map[string]sqlcgen.MailAccountAuthFilter, len(authFilters))
	for _, af := range authFilters {
		authFilterByAcct[af.MailAccountID] = af
	}
	pop3UsageByAcct, err := pop3TrashUsageByAccountTx(ctx, s.store.Queries(), workspaceID)
	if err != nil {
		return pagination.Page[MailAccountResource]{}, err
	}

	items := make([]MailAccountResource, 0, len(page.Items))
	for _, r := range page.Items {
		res := accountFromRow(r)
		if st, ok := archiveByAcct[r.ID]; ok {
			res.SearchArchive = searchArchiveFromState(r.Protocol, &st)
		}
		if af, ok := authFilterByAcct[r.ID]; ok {
			res.AuthFilter = authFilterResourceFromRow(&af)
		} else {
			res.AuthFilter = &MailAccountAuthFilter{Status: AuthFilterStatusNone}
		}
		applyPOP3TrashUsage(&res, pop3UsageByAcct)
		items = append(items, res)
	}
	return pagination.Page[MailAccountResource]{
		Items:      items,
		NextCursor: page.NextCursor,
		HasMore:    page.HasMore,
	}, nil
}

func encodeMailAccountCursor(sortPosition int64, accountID string) pagination.Cursor {
	return pagination.Cursor{
		Timestamp: "pos:" + strconv.FormatInt(sortPosition, 10),
		ID:        accountID,
	}
}

func decodeMailAccountCursor(raw string) (int64, string, error) {
	cursor, err := pagination.DecodeCursor(raw)
	if err != nil || !id.IsValid(id.PrefixMailAccount, cursor.ID) {
		return 0, "", fmt.Errorf("%w: invalid pagination cursor", ErrInvalidAccount)
	}
	posText, ok := strings.CutPrefix(cursor.Timestamp, "pos:")
	if !ok {
		return 0, "", fmt.Errorf("%w: invalid pagination cursor", ErrInvalidAccount)
	}
	pos, err := strconv.ParseInt(posText, 10, 64)
	if err != nil || pos < 0 {
		return 0, "", fmt.Errorf("%w: invalid pagination cursor", ErrInvalidAccount)
	}
	return pos, cursor.ID, nil
}

// ReorderAccounts persists a new display order for every Mail Account in
// workspaceID in one atomic transaction. accountIDs must contain every Mail
// Account belonging to workspaceID exactly once; unknown or cross-Workspace
// IDs return ErrAccountNotFound without mutating any Workspace.
func (s *Service) ReorderAccounts(ctx context.Context, workspaceID, userID string, accountIDs []string) ([]MailAccountResource, error) {
	if len(accountIDs) == 0 {
		return nil, fmt.Errorf("%w: provide at least one Mail Account ID", ErrInvalidAccount)
	}
	seen := make(map[string]struct{}, len(accountIDs))
	for _, aid := range accountIDs {
		if _, dup := seen[aid]; dup {
			return nil, fmt.Errorf("%w: account_ids must not contain duplicates", ErrInvalidAccount)
		}
		seen[aid] = struct{}{}
	}

	var (
		resources []MailAccountResource
		changes   []wsync.Change
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existingRows, err := q.ListAllMailAccounts(ctx, workspaceID)
		if err != nil {
			return err
		}
		existingByID := make(map[string]sqlcgen.MailAccount, len(existingRows))
		for _, row := range existingRows {
			existingByID[row.ID] = row
		}
		for _, aid := range accountIDs {
			if _, ok := existingByID[aid]; !ok {
				return ErrAccountNotFound
			}
		}
		if len(accountIDs) != len(existingRows) {
			return fmt.Errorf("%w: account_ids must include every Mail Account in the Workspace", ErrInvalidAccount)
		}

		archiveStates, err := q.ListMailSearchArchiveStatesForWorkspace(ctx, workspaceID)
		if err != nil {
			return err
		}
		archiveByAcct := make(map[string]sqlcgen.MailSearchArchiveState, len(archiveStates))
		for _, st := range archiveStates {
			archiveByAcct[st.MailAccountID] = st
		}
		authFilters, err := q.ListMailAccountAuthFiltersForWorkspace(ctx, workspaceID)
		if err != nil {
			return err
		}
		authFilterByAcct := make(map[string]sqlcgen.MailAccountAuthFilter, len(authFilters))
		for _, af := range authFilters {
			authFilterByAcct[af.MailAccountID] = af
		}
		pop3UsageByAcct, err := pop3TrashUsageByAccountTx(ctx, q, workspaceID)
		if err != nil {
			return err
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		resources = make([]MailAccountResource, 0, len(accountIDs))
		for pos, aid := range accountIDs {
			cur := existingByID[aid]
			if cur.SortPosition == int64(pos) {
				res := accountFromRow(cur)
				if st, ok := archiveByAcct[cur.ID]; ok {
					res.SearchArchive = searchArchiveFromState(cur.Protocol, &st)
				}
				if af, ok := authFilterByAcct[cur.ID]; ok {
					res.AuthFilter = authFilterResourceFromRow(&af)
				} else {
					res.AuthFilter = &MailAccountAuthFilter{Status: AuthFilterStatusNone}
				}
				applyPOP3TrashUsage(&res, pop3UsageByAcct)
				resources = append(resources, res)
				continue
			}
			updated, err := q.UpdateMailAccountSortPosition(ctx, sqlcgen.UpdateMailAccountSortPositionParams{
				SortPosition: int64(pos),
				UpdatedAt:    nowStr,
				WorkspaceID:  workspaceID,
				ID:           aid,
			})
			if err != nil {
				return err
			}
			res := accountFromRow(updated)
			if st, ok := archiveByAcct[updated.ID]; ok {
				res.SearchArchive = searchArchiveFromState(updated.Protocol, &st)
			}
			if af, ok := authFilterByAcct[updated.ID]; ok {
				res.AuthFilter = authFilterResourceFromRow(&af)
			} else {
				res.AuthFilter = &MailAccountAuthFilter{Status: AuthFilterStatusNone}
			}
			applyPOP3TrashUsage(&res, pop3UsageByAcct)
			resources = append(resources, res)
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "mail",
				ResourceType: "mail_account",
				ResourceID:   updated.ID,
				Op:           wsync.OpUpsert,
				ETag:         res.ETag,
			})
			if err != nil {
				return err
			}
			changes = append(changes, ch)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if s.syncSvc != nil {
		for _, ch := range changes {
			s.syncSvc.NotifyChange(ch)
		}
	}
	return resources, nil
}

// GetAccount loads one Mail Account belonging to workspaceID.
func (s *Service) GetAccount(ctx context.Context, workspaceID, accountID string) (MailAccountResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	row, err := s.store.Queries().GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID,
		ID:          accountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	if err != nil {
		return MailAccountResource{}, err
	}
	res := accountFromRow(row)
	if row.Protocol == protocolIMAP {
		st, err := s.store.Queries().GetMailSearchArchiveState(ctx, sqlcgen.GetMailSearchArchiveStateParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		})
		if err == nil {
			res.SearchArchive = searchArchiveFromState(row.Protocol, &st)
		} else if !errors.Is(err, sql.ErrNoRows) {
			return MailAccountResource{}, err
		}
	}
	af, err := s.store.Queries().GetMailAccountAuthFilter(ctx, sqlcgen.GetMailAccountAuthFilterParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err == nil {
		res.AuthFilter = authFilterResourceFromRow(&af)
	} else if errors.Is(err, sql.ErrNoRows) {
		res.AuthFilter = &MailAccountAuthFilter{Status: AuthFilterStatusNone}
	} else {
		return MailAccountResource{}, err
	}
	if err := attachPOP3TrashUsageTx(ctx, s.store.Queries(), workspaceID, &res); err != nil {
		return MailAccountResource{}, err
	}
	return res, nil
}

// UpdateAccount renames a Mail Account and/or changes its settings.
// If in.IfMatch is provided and does not match the current ETag, it returns
// *VersionConflictError.
func (s *Service) UpdateAccount(ctx context.Context, workspaceID, userID, accountID string, in UpdateAccountParams) (MailAccountResource, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return MailAccountResource{}, ErrAccountNotFound
	}
	if in.Name == nil && in.Color == nil && in.SavesSentMail == nil && in.TLSPinnedCertPEM == nil && in.LocalCopyWindow == nil && in.IncludeInAll == nil && in.PlainTextDefault == nil && in.SearchAllMail == nil {
		return MailAccountResource{}, fmt.Errorf("%w: provide at least one field to update", ErrInvalidAccount)
	}
	if in.Name != nil {
		trimmed := strings.TrimSpace(*in.Name)
		if trimmed == "" || len(trimmed) > 128 {
			return MailAccountResource{}, fmt.Errorf("%w: account name must be 1 to 128 characters", ErrInvalidAccount)
		}
		in.Name = &trimmed
	}
	if in.LocalCopyWindow != nil && !validLocalCopyWindow(*in.LocalCopyWindow) {
		return MailAccountResource{}, fmt.Errorf("%w: local_copy_window must be 30d, 90d, 1y or all", ErrInvalidAccount)
	}
	if in.Color != nil {
		c := strings.ToLower(strings.TrimSpace(*in.Color))
		if !colorHexPattern.MatchString(c) {
			return MailAccountResource{}, fmt.Errorf("%w: color must be a #rrggbb hex value", ErrInvalidAccount)
		}
		in.Color = &c
	}
	var (
		updatePinnedCert bool
		nextPinnedPEM    string
		nextPinnedSHA    string
	)
	if in.TLSPinnedCertPEM != nil {
		updatePinnedCert = true
		trimmedPEM := strings.TrimSpace(*in.TLSPinnedCertPEM)
		if trimmedPEM != "" {
			parsed, err := ParsePinnedCertPEM(trimmedPEM)
			if err != nil {
				return MailAccountResource{}, err
			}
			nextPinnedPEM = parsed.PEM
			nextPinnedSHA = parsed.SHA256
		}
	}

	var (
		resource              MailAccountResource
		change                wsync.Change
		cancelArchiveBackfill bool
	)
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cancelArchiveBackfill = false
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		if in.SearchAllMail != nil && existing.Protocol != protocolIMAP {
			return fmt.Errorf("%w: search_all_mail is only supported for IMAP accounts", ErrInvalidAccount)
		}
		currentETag := mailAccountETag(existing.ID, existing.Version)
		if in.IfMatch != "" && !etagMatches(in.IfMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}

		name := existing.Name
		if in.Name != nil {
			name = *in.Name
		}
		color := existing.Color
		if in.Color != nil {
			color = *in.Color
		}
		savesSent := existing.SavesSentMail
		if in.SavesSentMail != nil {
			savesSent = *in.SavesSentMail
		}
		window := existing.LocalCopyWindow
		if in.LocalCopyWindow != nil {
			window = *in.LocalCopyWindow
		}
		includeInAll := existing.IncludeInAllInboxes
		if in.IncludeInAll != nil {
			includeInAll = *in.IncludeInAll
		}
		plainTextDefault := existing.PlainTextDefault
		if in.PlainTextDefault != nil {
			plainTextDefault = *in.PlainTextDefault
		}
		prevSearchAllMail := existing.SearchAllMail != 0
		nextSearchAllMail := prevSearchAllMail
		nextSearchAllMailGen := existing.SearchAllMailGeneration
		if in.SearchAllMail != nil && *in.SearchAllMail != prevSearchAllMail {
			nextSearchAllMail = *in.SearchAllMail
			nextSearchAllMailGen++
		}
		pinnedPEM := existing.TlsPinnedCertPem
		pinnedSHA := existing.TlsPinnedCertSha256
		if updatePinnedCert {
			if nextPinnedPEM != "" && existing.ImapSecurity == SecurityLocalBridge {
				return fmt.Errorf("%w: a pinned custom certificate requires TLS or STARTTLS security, not Local bridge", ErrInvalidAccount)
			}
			pinnedPEM = nextPinnedPEM
			pinnedSHA = nextPinnedSHA
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		updated, err := q.UpdateMailAccount(ctx, sqlcgen.UpdateMailAccountParams{
			Name:                    name,
			Color:                   color,
			SavesSentMail:           savesSent,
			TlsPinnedCertPem:        pinnedPEM,
			TlsPinnedCertSha256:     pinnedSHA,
			LocalCopyWindow:         window,
			IncludeInAllInboxes:     includeInAll,
			PlainTextDefault:        plainTextDefault,
			SearchAllMail:           boolToInt64(nextSearchAllMail),
			SearchAllMailGeneration: nextSearchAllMailGen,
			UpdatedAt:               nowStr,
			WorkspaceID:             workspaceID,
			ID:                      accountID,
		})
		if err != nil {
			return err
		}
		resource = accountFromRow(updated)
		if updated.Protocol == protocolIMAP {
			archiveState, shouldCancel, err := s.transitionSearchAllMailTx(
				ctx, q, workspaceID, accountID,
				prevSearchAllMail, nextSearchAllMail,
				nextSearchAllMailGen, nowStr,
			)
			if err != nil {
				return err
			}
			resource.SearchArchive = searchArchiveFromState(updated.Protocol, archiveState)
			cancelArchiveBackfill = shouldCancel
		}
		if af, ferr := q.GetMailAccountAuthFilter(ctx, sqlcgen.GetMailAccountAuthFilterParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		}); ferr == nil {
			resource.AuthFilter = authFilterResourceFromRow(&af)
		} else if errors.Is(ferr, sql.ErrNoRows) {
			resource.AuthFilter = &MailAccountAuthFilter{Status: AuthFilterStatusNone}
		} else {
			return ferr
		}
		if err := attachPOP3TrashUsageTx(ctx, q, workspaceID, &resource); err != nil {
			return err
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   updated.ID,
			Op:           wsync.OpUpsert,
			ETag:         resource.ETag,
		})
		if err != nil {
			return err
		}
		change = ch
		if window != existing.LocalCopyWindow && s.jobs != nil && existing.Protocol == protocolIMAP {
			// A wider window downloads the newly covered bodies now rather
			// than at the next poll.
			if _, err := s.enqueueSyncAccountTx(ctx, q, workspaceID, accountID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return MailAccountResource{}, err
	}
	if cancelArchiveBackfill {
		s.cancelSearchArchiveBackfill(accountID)
	}
	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}
	// A new pinned certificate reconnects the account's IDLE connection.
	s.idle.poke()
	return resource, nil
}

func accountFromRow(r sqlcgen.MailAccount) MailAccountResource {
	res := MailAccountResource{
		ID:                  r.ID,
		Name:                r.Name,
		Email:               r.Email,
		Color:               r.Color,
		Provider:            r.Provider,
		Protocol:            r.Protocol,
		AuthKind:            r.AuthKind,
		IMAPHost:            r.ImapHost,
		IMAPPort:            r.ImapPort,
		IMAPSecurity:        r.ImapSecurity,
		IMAPUsername:        r.ImapUsername,
		SMTPHost:            r.SmtpHost,
		SMTPPort:            r.SmtpPort,
		SMTPSecurity:        r.SmtpSecurity,
		SMTPUsername:        r.SmtpUsername,
		HasSMTP:             r.SmtpHost != "",
		SavesSentMail:       r.SavesSentMail,
		LocalCopyWindow:     r.LocalCopyWindow,
		SearchAllMail:       r.SearchAllMail != 0,
		IncludeInAllInboxes: r.IncludeInAllInboxes,
		PlainTextDefault:    r.PlainTextDefault,
		SMTPMaxMessageBytes: r.SmtpMaxMessageBytes,
		HasPinnedCert:       r.TlsPinnedCertPem != "",
		TLSPinnedCertSHA256: r.TlsPinnedCertSha256,
		State:               r.State,
		LastError:           r.LastError,
		LastSyncedAt:        r.LastSyncedAt,
		CreatedAt:           r.CreatedAt,
		UpdatedAt:           r.UpdatedAt,
		ETag:                mailAccountETag(r.ID, r.Version),
		SearchArchive:       searchArchiveFromState(r.Protocol, nil),
	}
	res.POP3 = pop3FromRow(r)
	if r.TlsPinnedCertPem != "" {
		if parsed, err := ParsePinnedCertPEM(r.TlsPinnedCertPem); err == nil {
			if res.TLSPinnedCertSHA256 == "" {
				res.TLSPinnedCertSHA256 = parsed.SHA256
			}
			res.TLSPinnedCertSubject = parsed.Subject
			res.TLSPinnedCertNotAfter = db.FormatTime(parsed.NotAfter)
		}
	}
	return res
}

func mailAccountETag(accountID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, accountID, version)
}

func etagMatches(header, current string) bool {
	if strings.TrimSpace(header) == "*" {
		return true
	}
	for _, part := range strings.Split(header, ",") {
		tag := strings.TrimSpace(part)
		tag = strings.TrimPrefix(tag, "W/")
		if tag == current {
			return true
		}
	}
	return false
}

func ensureActiveWorkspaceTx(ctx context.Context, q *sqlcgen.Queries, userID, workspaceID string) error {
	row, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (row.Status != "active" || row.WorkspaceID != workspaceID)) {
		return ErrUnauthenticated
	}
	return err
}

func normalizeCreateAccount(in CreateAccountParams) (CreateAccountParams, string, error) {
	out := in
	out.Name = strings.TrimSpace(in.Name)
	if out.Name == "" || len(out.Name) > 128 {
		return out, "", fmt.Errorf("%w: account name must be 1 to 128 characters", ErrInvalidAccount)
	}

	out.Email = strings.TrimSpace(in.Email)
	if out.Email == "" || len(out.Email) > 320 {
		return out, "", fmt.Errorf("%w: enter a valid email address", ErrInvalidAccount)
	}
	parsedAddr, err := netmail.ParseAddress(out.Email)
	if err != nil || parsedAddr.Address != out.Email || !strings.Contains(parsedAddr.Address, "@") {
		return out, "", fmt.Errorf("%w: enter a valid email address", ErrInvalidAccount)
	}

	out.Color = strings.ToLower(strings.TrimSpace(in.Color))
	if out.Color == "" {
		out.Color = defaultAccountColor
	} else if !colorHexPattern.MatchString(out.Color) {
		return out, "", fmt.Errorf("%w: color must be a #rrggbb hex value", ErrInvalidAccount)
	}

	out.Provider = strings.ToLower(strings.TrimSpace(in.Provider))
	if out.Provider == "" {
		out.Provider = ProviderGeneric
	}
	preset, ok := LookupProviderPreset(out.Provider)
	if !ok {
		return out, "", fmt.Errorf("%w: choose Gmail, Microsoft 365, Fastmail, iCloud, or Generic IMAP/SMTP", ErrInvalidAccount)
	}
	if !preset.Enabled {
		reason := preset.DisabledReason
		if reason == "" {
			reason = preset.Name + " is not enabled yet."
		}
		return out, "", fmt.Errorf("%w: %s", ErrInvalidAccount, reason)
	}
	if out.SavesSentMail == nil {
		savesSent := preset.SavesSentMail
		out.SavesSentMail = &savesSent
	}

	imapHost, imapPort, err := validateEndpoint(in.IMAPHost, in.IMAPPort, in.IMAPSecurity)
	if err != nil {
		return out, "", err
	}
	out.IMAPHost = imapHost
	out.IMAPPort = imapPort

	out.IMAPUsername = strings.TrimSpace(in.IMAPUsername)
	out.OAuthGrantID = strings.TrimSpace(in.OAuthGrantID)
	if out.OAuthGrantID != "" {
		// A provider sign-in replaces the password; the username is the
		// address the User signed in as.
		if _, ok := oauthMailScopes[out.Provider]; !ok {
			return out, "", fmt.Errorf("%w: only Gmail and Microsoft 365 accounts sign in with OAuth", ErrInvalidAccount)
		}
		if in.IMAPPassword != "" || in.SMTPPassword != "" {
			return out, "", fmt.Errorf("%w: an account that signs in with %s takes no password", ErrInvalidAccount, preset.Name)
		}
		if out.IMAPUsername == "" {
			out.IMAPUsername = out.Email
		}
	}
	if out.IMAPUsername == "" || len(out.IMAPUsername) > 320 {
		return out, "", fmt.Errorf("%w: enter the IMAP username", ErrInvalidAccount)
	}
	if out.OAuthGrantID == "" && (in.IMAPPassword == "" || len(in.IMAPPassword) > 1024) {
		return out, "", fmt.Errorf("%w: enter the IMAP password or app password", ErrInvalidAccount)
	}

	smtpHostRaw := strings.TrimSpace(in.SMTPHost)
	if smtpHostRaw == "" {
		if in.SMTPPort != 0 || in.SMTPSecurity != "" || strings.TrimSpace(in.SMTPUsername) != "" || in.SMTPPassword != "" {
			return out, "", fmt.Errorf("%w: enter an SMTP host or leave all outgoing SMTP settings blank", ErrInvalidAccount)
		}
		out.SMTPHost = ""
		out.SMTPPort = 0
		out.SMTPSecurity = ""
		out.SMTPUsername = ""
		out.SMTPPassword = ""
	} else {
		smtpHost, smtpPort, err := validateEndpoint(smtpHostRaw, in.SMTPPort, in.SMTPSecurity)
		if err != nil {
			return out, "", err
		}
		out.SMTPHost = smtpHost
		out.SMTPPort = smtpPort
		out.SMTPUsername = strings.TrimSpace(in.SMTPUsername)
		if out.SMTPUsername == "" {
			out.SMTPUsername = out.IMAPUsername
		}
		if len(out.SMTPUsername) > 320 {
			return out, "", fmt.Errorf("%w: SMTP username is too long", ErrInvalidAccount)
		}
		if len(in.SMTPPassword) > 1024 {
			return out, "", fmt.Errorf("%w: SMTP password is too long", ErrInvalidAccount)
		}
	}

	if out.OAuthGrantID != "" && (out.IMAPSecurity == SecurityLocalBridge || out.SMTPSecurity == SecurityLocalBridge) {
		// An access token opens the whole mailbox, so it only travels over TLS.
		return out, "", fmt.Errorf("%w: an account that signs in with %s needs TLS or STARTTLS, not Local bridge", ErrInvalidAccount, preset.Name)
	}

	var pinnedSHA string
	out.TLSPinnedCertPEM = strings.TrimSpace(in.TLSPinnedCertPEM)
	if out.TLSPinnedCertPEM != "" {
		if out.IMAPSecurity == SecurityLocalBridge {
			return out, "", fmt.Errorf("%w: a pinned custom certificate requires TLS or STARTTLS security, not Local bridge", ErrInvalidAccount)
		}
		parsed, err := ParsePinnedCertPEM(out.TLSPinnedCertPEM)
		if err != nil {
			return out, "", err
		}
		out.TLSPinnedCertPEM = parsed.PEM
		pinnedSHA = parsed.SHA256
	}

	return out, pinnedSHA, nil
}

// validateEndpoint applies the shared mail server check and words its errors
// for a Mail Account.
func validateEndpoint(rawHost string, port int, security string) (string, int, error) {
	host, port, err := outbound.MailEndpoint(rawHost, port, security)
	switch {
	case err == nil:
		return host, port, nil
	case errors.Is(err, outbound.ErrEndpointHost):
		return "", 0, fmt.Errorf("%w: enter a valid server host name or IP address", ErrInvalidAccount)
	case errors.Is(err, outbound.ErrEndpointPort):
		return "", 0, fmt.Errorf("%w: port must be between 1 and 65535", ErrInvalidAccount)
	case errors.Is(err, outbound.ErrEndpointBlocked):
		return "", 0, ErrMailDestinationBlocked
	case errors.Is(err, outbound.ErrEndpointNotLoopback):
		return "", 0, fmt.Errorf("%w: Local bridge only allows loopback addresses (127.0.0.1, ::1, or localhost)", ErrMailDestinationBlocked)
	default:
		return "", 0, fmt.Errorf("%w: choose TLS, STARTTLS, or Local bridge", ErrInvalidAccount)
	}
}

func parseIdempotencyKey(raw string) (string, bool) {
	if raw == "" {
		return "", true
	}
	if len(raw) != 36 {
		return "", false
	}
	parsed, err := uuid.Parse(raw)
	if err != nil {
		return "", false
	}
	return parsed.String(), true
}

func retryRecordID(key sqlcgen.GetIdempotencyKeyParams) string {
	return strings.Join([]string{key.WorkspaceID, key.Method, key.Path, key.Key}, "\x00")
}

func hashCreateRequest(p CreateAccountParams) (string, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	defer clear(raw)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}
