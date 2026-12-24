package app

import (
	"context"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// authorizeMutation delegates mutation authorization to the active auth service
// once published on the Instance, failing closed when auth is not yet wired.
func (i *Instance) authorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	svc := i.Auth()
	if svc == nil {
		return authctx.ErrUnauthenticated
	}
	return svc.AuthorizeMutation(ctx, q, p, admin, stepUp)
}

// startCoreServices constructs the mailer, settings, auth, and provider OAuth
// services and returns them to Start without assigning Instance fields early.
func (i *Instance) startCoreServices(
	store *db.Store,
	cryptoSvc *crypto.Service,
	driveSvc *drive.Service,
	syncSvc *wsync.Service,
	sseHub *sse.Hub,
	adminStream *adminstream.Hub,
) (*mailer.Sender, *settings.Service, *auth.Service, *provideroauth.Service, error) {
	mailerSvc := mailer.New(mailer.Options{
		Config:          i.Config,
		Store:           store,
		Crypto:          cryptoSvc,
		Clock:           i.clock,
		Logger:          logging.WithSubsystem(i.logger, "mailer"),
		ProviderNetwork: i.opts.ProviderNetwork,
	})
	settingsSvc, err := settings.NewService(settings.Options{
		Store:                     store,
		Crypto:                    cryptoSvc,
		Drive:                     driveSvc,
		Clock:                     i.clock,
		Config:                    i.Config,
		ApplyConfig:               i.applyConfig,
		ApplyAIEmbeddingsConfig:   i.applyConfigWithEmbeddings,
		Embeddings:                i.Embeddings,
		ProviderNetwork:           i.opts.ProviderNetwork,
		Logger:                    logging.WithSubsystem(i.logger, "settings"),
		AuthorizeMutation:         i.authorizeMutation,
		OnWorkspaceChange:         syncSvc.NotifyChange,
		OnMCPPolicyChanged:        func() { i.MCP().NotifyAllToolsChanged() },
		OnMCPDisabled:             func() { i.MCP().DisconnectAll() },
		OnMCPAccessTokensDisabled: func() { i.MCP().DisconnectAccessTokens() },
		ValidateMobilePushEnable: func(vctx context.Context, q *sqlcgen.Queries) error {
			svc := i.MobilePush()
			if svc == nil {
				return settings.ErrMobilePushEnrollmentRequired
			}
			err := svc.CheckCanEnableTx(vctx, q)
			switch {
			case errors.Is(err, mobilepush.ErrInstanceRevoked):
				return settings.ErrMobilePushRevoked
			case errors.Is(err, mobilepush.ErrEnrollmentRequired):
				return settings.ErrMobilePushEnrollmentRequired
			default:
				return err
			}
		},
		OnMobilePushEnabledChanged: func(cbCtx context.Context) {
			if svc := i.MobilePush(); svc != nil {
				svc.PublishStatusUpdate(cbCtx)
			}
		},
		Mailer: mailerSvc,
	})
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("app: init settings service: %w", err)
	}
	driveSvc.SetNoteAutoUpdateLinks(func(ctx context.Context, workspaceID string) (bool, error) {
		prefs, err := settingsSvc.Preferences(ctx, workspaceID)
		if err != nil {
			return false, err
		}
		return prefs.NotesAutoUpdateLinks, nil
	})
	authSvc, err := auth.NewService(auth.Options{
		Store:          store,
		Crypto:         cryptoSvc,
		Drive:          newWorkspaceStorageBridge(driveSvc, settingsSvc),
		Provisioners:   startingCollections(i.clock),
		Clock:          i.clock,
		Config:         i.Config,
		ReloadConfig:   i.ReloadConfig,
		ApplyConfig:    i.applyConfig,
		SettingsLock:    settingsSvc,
		OIDCHTTPClient:  i.oidcHTTPClient,
		ProviderNetwork: i.opts.ProviderNetwork,
		Logger:          logging.WithSubsystem(i.logger, "auth"),
		Argon2Params: auth.Argon2Params{
			Memory:      i.argon2.Memory,
			Iterations:  i.argon2.Iterations,
			Parallelism: i.argon2.Parallelism,
			SaltLength:  i.argon2.SaltLength,
			KeyLength:   i.argon2.KeyLength,
		},
		RateLimit: i.opts.LoginRateLimit,
		OnSessionRevoked: func(tokenID string, reason auth.OAuthTeardownReason) {
			sseHub.DisconnectToken(tokenID, string(reason))
			adminStream.DisconnectToken(tokenID, string(reason))
			i.MCP().DisconnectOAuthFamily(tokenID)
		},
		OnWorkspaceRevoked: func(workspaceID string) {
			sseHub.DisconnectWorkspace(workspaceID)
			adminStream.DisconnectWorkspace(workspaceID)
			i.MCP().DisconnectWorkspace(workspaceID)
			if svc := i.Mail(); svc != nil {
				svc.RevokeWorkspace(workspaceID)
			}
		},
		OnAdminRevoked:         adminStream.DisconnectWorkspace,
		OnWorkspaceChange:      syncSvc.NotifyChange,
		OnMCPToolsChanged:      func(credID string) { i.MCP().NotifyCredentialToolsChanged(credID) },
		OnMCPCredentialRevoked: func(credID string) { i.MCP().DisconnectCredential(credID) },
		OnMCPWorkspaceDisabled: func(workspaceID string) { i.MCP().DisconnectWorkspace(workspaceID) },
		OAuthPushRelay:         i.opts.OAuthPushRelay,
	})
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("app: init auth service: %w", err)
	}
	providerOAuthSvc, err := provideroauth.NewService(provideroauth.Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             i.clock,
		Config:            i.Config,
		Logger:            logging.WithSubsystem(i.logger, "provideroauth"),
		ProviderNetwork:   i.opts.ProviderNetwork,
		AuthorizeMutation: i.authorizeMutation,
	})
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("app: init provider oauth service: %w", err)
	}
	return mailerSvc, settingsSvc, authSvc, providerOAuthSvc, nil
}

// workspaceStorageBridge adapts Drive and Settings to auth.WorkspaceStorageLifecycle
// so internal/auth stays decoupled from internal/drive and internal/settings.
type workspaceStorageBridge struct {
	drive    *drive.Service
	settings *settings.Service
}

func newWorkspaceStorageBridge(driveSvc *drive.Service, settingsSvc *settings.Service) auth.WorkspaceStorageLifecycle {
	if driveSvc == nil {
		return nil
	}
	return &workspaceStorageBridge{drive: driveSvc, settings: settingsSvc}
}

func (b *workspaceStorageBridge) AllocateSlug(ctx context.Context, q *sqlcgen.Queries, username string) (string, error) {
	return b.drive.AllocateSlug(ctx, q, username)
}

func (b *workspaceStorageBridge) ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, slug string) error {
	return b.drive.ProvisionNewTx(ctx, q, workspaceID, slug)
}

func (b *workspaceStorageBridge) pendingDefaults() (string, *config.S3Settings, error) {
	if b.settings == nil {
		return "", nil, nil
	}
	return b.settings.PendingStorageDefaults()
}

func (b *workspaceStorageBridge) PrepareStorageAssignment(ctx context.Context, assignment auth.StorageAssignment) (auth.PreparedStorageAssignment, error) {
	nextDefaultLocal, pendingS3, err := b.pendingDefaults()
	if err != nil {
		return nil, err
	}
	update := drive.WorkspaceStorageUpdate{
		Backend:   assignment.Backend,
		LocalRoot: assignment.LocalRoot,
	}
	if assignment.S3 != nil {
		update.S3 = &drive.WorkspaceS3Patch{
			Write:           assignment.S3.Write,
			Delete:          assignment.S3.Delete,
			Endpoint:        assignment.S3.Endpoint,
			Region:          assignment.S3.Region,
			Bucket:          assignment.S3.Bucket,
			Prefix:          assignment.S3.Prefix,
			PathStyle:       assignment.S3.PathStyle,
			AccessKeyID:     assignment.S3.AccessKeyID,
			SecretAccessKey: assignment.S3.SecretAccessKey,
		}
	}
	prepared, err := b.drive.PrepareNewWorkspaceStorage(ctx, update, nextDefaultLocal, pendingS3)
	if err != nil || prepared == nil {
		return nil, err
	}
	return prepared, nil
}

func (b *workspaceStorageBridge) PrepareInviteRenewalStorage(ctx context.Context, row sqlcgen.InviteStorageAssignment, reverify bool) (auth.PreparedStorageAssignment, error) {
	nextDefaultLocal, pendingS3, err := b.pendingDefaults()
	if err != nil {
		return nil, err
	}
	prepared, err := b.drive.PrepareInviteRenewalStorage(ctx, row, reverify, nextDefaultLocal, pendingS3)
	if err != nil || prepared == nil {
		return nil, err
	}
	return prepared, nil
}

func (b *workspaceStorageBridge) PrepareInviteRedemptionStorage(ctx context.Context, row sqlcgen.InviteStorageAssignment) (auth.PreparedStorageAssignment, error) {
	nextDefaultLocal, pendingS3, err := b.pendingDefaults()
	if err != nil {
		return nil, err
	}
	prepared, err := b.drive.PrepareInviteRedemptionStorage(ctx, row, nextDefaultLocal, pendingS3)
	if err != nil || prepared == nil {
		return nil, err
	}
	return prepared, nil
}

func (b *workspaceStorageBridge) PreparedStorageBackend(prepared auth.PreparedStorageAssignment) string {
	if p, ok := prepared.(*drive.PreparedWorkspaceStorage); ok {
		return p.Backend()
	}
	return "default"
}

func (b *workspaceStorageBridge) PreparedStorageVerified(prepared auth.PreparedStorageAssignment) bool {
	if p, ok := prepared.(*drive.PreparedWorkspaceStorage); ok {
		return p.Verified()
	}
	return false
}

func (b *workspaceStorageBridge) WithInviteStorageLock(fn func() error) error {
	run := func() error {
		return b.drive.WithGlobalStorageLock(fn)
	}
	if b.settings != nil {
		return b.settings.WithOperationalSettingsLock(run)
	}
	return run()
}

func (b *workspaceStorageBridge) PersistInviteStorageTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	inviteID string,
	prepared auth.PreparedStorageAssignment,
) (config.InviteStorageView, error) {
	var drivePrepared *drive.PreparedWorkspaceStorage
	if prepared != nil {
		p, ok := prepared.(*drive.PreparedWorkspaceStorage)
		if !ok {
			return config.InviteStorageView{}, fmt.Errorf("app: unexpected prepared storage assignment type %T", prepared)
		}
		drivePrepared = p
	}
	nextDefaultLocal, pendingS3, err := b.pendingDefaults()
	if err != nil {
		return config.InviteStorageView{}, err
	}
	return b.drive.PersistInviteStorageTx(ctx, q, inviteID, drivePrepared, nextDefaultLocal, pendingS3)
}

func (b *workspaceStorageBridge) WithStorageProvisioningLock(workspaceID string, fn func() error) error {
	run := func() error {
		return b.drive.WithStorageUpdateLock(workspaceID, fn)
	}
	if b.settings != nil {
		return b.settings.WithOperationalSettingsLock(run)
	}
	return run()
}

func (b *workspaceStorageBridge) ProvisionNewWithStorageTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	userID, workspaceID, slug string,
	prepared auth.PreparedStorageAssignment,
) (func(), error) {
	var drivePrepared *drive.PreparedWorkspaceStorage
	if prepared != nil {
		p, ok := prepared.(*drive.PreparedWorkspaceStorage)
		if !ok {
			return nil, fmt.Errorf("app: unexpected prepared storage assignment type %T", prepared)
		}
		drivePrepared = p
	}
	nextDefaultLocal, pendingS3, err := b.pendingDefaults()
	if err != nil {
		return nil, err
	}
	return b.drive.ProvisionNewWithStorageTx(ctx, q, userID, workspaceID, slug, drivePrepared, nextDefaultLocal, pendingS3)
}

func (b *workspaceStorageBridge) RequireIdleS3StorageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	return b.drive.RequireIdleS3StorageTx(ctx, q, workspaceID)
}

func (b *workspaceStorageBridge) DeleteWorkspaceSearchIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	return b.drive.DeleteWorkspaceSearchIndexTx(ctx, q, workspaceID)
}

func (b *workspaceStorageBridge) DeleteWorkspaceScratchpad(workspaceID string) error {
	return b.drive.DeleteWorkspaceScratchpad(workspaceID)
}
