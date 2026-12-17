package settings

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type GeneralSettingsPatch struct {
	StorageLocalRoot       *string `json:"storage_local_root,omitempty" maxLength:"4096"`
	InstanceName           *string `json:"instance_name,omitempty" minLength:"1" maxLength:"128"`
	SharesEnabled          *bool   `json:"shares_enabled,omitempty"`
	SharesMaxLifetimeHours *int    `json:"shares_max_lifetime_hours,omitempty" minimum:"0" doc:"Maximum Share Link lifetime in hours from creation or edit. Zero disables the cap."`
	MailRemoteImageProxy    *bool   `json:"mail_remote_image_proxy,omitempty" doc:"Load the remote images of HTML mail through the Instance's image proxy. When false, images a User chooses to load come straight from the sender's servers, with no referrer."`
	MailDKIMDNSVerification *bool   `json:"mail_dkim_dns_verification,omitempty" doc:"Verify DKIM signatures directly via DNS when a Mail Account's receiving server does not write a recognized Authentication-Results header, and use those checks to learn the account's inbound mail filter."`
	WebPushEnabled          *bool   `json:"web_push_enabled,omitempty" doc:"Send desktop notifications through browser push services when no Outpost tab is open."`
	RegistrationMode       *string `json:"registration_mode,omitempty" enum:"invite_only,open"`
	SessionIdleDays        *int    `json:"session_idle_days,omitempty" minimum:"1"`
	SessionMaxDays         *int    `json:"session_max_days,omitempty" minimum:"1"`
	RefreshIdleDays        *int    `json:"refresh_idle_days,omitempty" minimum:"1"`
	RefreshMaxDays         *int    `json:"refresh_max_days,omitempty" minimum:"1"`
}

type GeneralSetting struct {
	Key             string        `json:"key"`
	Value           any           `json:"value"`
	Source          config.Source `json:"source"`
	Locked          bool          `json:"locked"`
	ManagedByConfig bool          `json:"managed_by_config"`
	RestartRequired bool          `json:"restart_required"`
}

func GeneralSettings(cfg *config.Config) []GeneralSetting {
	keys := []string{
		"instance.name", "shares.enabled", config.SharesMaxLifetimeHoursKey, config.MailRemoteImageProxyKey, config.MailDKIMDNSVerificationKey, config.WebPushEnabledKey, "server.public_url", "auth.login_mode", "auth.registration_mode",
		"auth.session_idle_days", "auth.session_max_days", "auth.refresh_idle_days", "auth.refresh_max_days", "api.docs_enabled", "storage.local_root",
	}
	settings := make([]GeneralSetting, 0, len(keys))
	for _, key := range keys {
		if setting, ok := cfg.Setting(key); ok {
			settings = append(settings, GeneralSetting{
				Key: key, Value: setting.Value, Source: setting.Source, Locked: setting.Locked || key == "auth.login_mode",
				ManagedByConfig: setting.Source == config.SourceEnv || setting.Source == config.SourceTOML,
				RestartRequired: setting.RestartRequired,
			})
		}
	}
	return settings
}

func (s *Service) UpdateGeneralSettings(ctx context.Context, p *authctx.Principal, patch GeneralSettingsPatch, clientIP string) ([]GeneralSetting, error) {
	if s.applyConfig == nil {
		return nil, errors.New("settings: runtime configuration updates are unavailable")
	}
	changes := make(map[string]string, 10)
	if patch.StorageLocalRoot != nil {
		changes["storage.local_root"] = *patch.StorageLocalRoot
	}
	if patch.InstanceName != nil {
		name := strings.TrimSpace(*patch.InstanceName)
		if name == "" || len(name) > 128 {
			return nil, fmt.Errorf("%w: instance name must be between 1 and 128 bytes", ErrValidation)
		}
		changes["instance.name"] = name
	}
	if patch.SharesEnabled != nil {
		changes["shares.enabled"] = strconv.FormatBool(*patch.SharesEnabled)
	}
	if patch.SharesMaxLifetimeHours != nil {
		changes[config.SharesMaxLifetimeHoursKey] = strconv.Itoa(*patch.SharesMaxLifetimeHours)
	}
	if patch.MailRemoteImageProxy != nil {
		changes[config.MailRemoteImageProxyKey] = strconv.FormatBool(*patch.MailRemoteImageProxy)
	}
	if patch.MailDKIMDNSVerification != nil {
		changes[config.MailDKIMDNSVerificationKey] = strconv.FormatBool(*patch.MailDKIMDNSVerification)
	}
	if patch.WebPushEnabled != nil {
		changes[config.WebPushEnabledKey] = strconv.FormatBool(*patch.WebPushEnabled)
	}
	if patch.RegistrationMode != nil {
		changes["auth.registration_mode"] = *patch.RegistrationMode
	}
	if patch.SessionIdleDays != nil {
		changes["auth.session_idle_days"] = strconv.Itoa(*patch.SessionIdleDays)
	}
	if patch.SessionMaxDays != nil {
		changes["auth.session_max_days"] = strconv.Itoa(*patch.SessionMaxDays)
	}
	if patch.RefreshIdleDays != nil {
		changes["auth.refresh_idle_days"] = strconv.Itoa(*patch.RefreshIdleDays)
	}
	if patch.RefreshMaxDays != nil {
		changes["auth.refresh_max_days"] = strconv.Itoa(*patch.RefreshMaxDays)
	}

	s.settingsMu.Lock()
	defer s.settingsMu.Unlock()
	var resolved *config.Config
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		previous := s.cfgFn()
		var err error
		resolved, err = previous.WithOperationalSettings(changes)
		if errors.Is(err, config.ErrSettingLocked) {
			return err
		}
		if err != nil {
			return fmt.Errorf("%w: %v", ErrValidation, err)
		}
		if s.drive != nil && patch.StorageLocalRoot != nil && resolved.LocalStorageRoot() != previous.LocalStorageRoot() {
			if err := s.drive.ValidateRoot(ctx, q, resolved.LocalStorageRoot()); err != nil {
				return fmt.Errorf("%w: %v", ErrValidation, err)
			}
		}
		if len(changes) == 0 {
			return nil
		}
		now := db.FormatTime(s.clock.Now())
		for key, value := range changes {
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: key, Value: value, UpdatedAt: now}); err != nil {
				return err
			}
		}
		if patch.SharesEnabled != nil && resolved.SharesEnabled != previous.SharesEnabled {
			action := "admin.sharing_paused"
			if resolved.SharesEnabled {
				action = "admin.sharing_resumed"
			}
			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
				Action: action, TargetType: "instance", ClientIP: clientIP,
				Metadata: map[string]any{"shares_enabled": resolved.SharesEnabled},
			}); err != nil {
				return err
			}
		}
		if patch.SharesMaxLifetimeHours != nil && resolved.SharesMaxLifetimeHours != previous.SharesMaxLifetimeHours {
			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
				Action: "admin.share_expiry_policy_updated", TargetType: "instance", ClientIP: clientIP,
				Metadata: map[string]any{"max_lifetime_hours": resolved.SharesMaxLifetimeHours},
			}); err != nil {
				return err
			}
		}
		if patch.WebPushEnabled != nil && resolved.WebPushEnabled != previous.WebPushEnabled {
			action := "admin.web_push_disabled"
			if resolved.WebPushEnabled {
				action = "admin.web_push_enabled"
			}
			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
				Action: action, TargetType: "instance", ClientIP: clientIP,
				Metadata: map[string]any{"web_push_enabled": resolved.WebPushEnabled},
			}); err != nil {
				return err
			}
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
			Action: "admin.general_settings_updated", TargetType: "instance", ClientIP: clientIP,
		})
	})
	if err != nil {
		return nil, err
	}
	s.applyConfig(resolved)
	return GeneralSettings(resolved), nil
}
