package httpapi

import (
	"context"
	"net/http"
	"strconv"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

type preferencesOutput struct {
	ETag      string `header:"ETag"`
	LatestSeq string `header:"X-Outpost-Latest-Seq" doc:"Latest workspace_changes sequence number visible in this preferences snapshot."`
	Body      settings.Preferences
}

type patchPreferencesInput struct {
	IfMatch string `header:"If-Match" required:"false"`
	Body    settings.PreferencePatch
}

type replaceShortcutsInput struct {
	IfMatch string `header:"If-Match" required:"false"`
	Body    struct {
		Shortcuts map[string]string `json:"shortcuts"`
	}
}

type capabilityOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Limits struct {
			MaxSimpleUploadBytes  int `json:"max_simple_upload_bytes"`
			TUSChunkBytes         int `json:"tus_chunk_bytes"`
			ShareMaxLifetimeHours int `json:"share_max_lifetime_hours" doc:"Maximum Share Link lifetime from creation or edit, or zero if uncapped."`
		} `json:"limits"`
		Features struct {
			AppPasswords          bool `json:"app_passwords"`
			Calendar              bool `json:"calendar"`
			Contacts              bool `json:"contacts"`
			Drive                 bool `json:"drive"`
			DriveWrite            bool `json:"drive_write"`
			DAV                   bool `json:"dav"`
			Uploads               bool `json:"uploads"`
			Previews              bool `json:"previews"`
			ShareLinks            bool `json:"share_links"`
			SoftQuota             bool `json:"soft_quota"`
			CalendarSubscriptions bool `json:"calendar_subscriptions"`
			Mail                  bool `json:"mail" doc:"True when Email, including Email search, is available."`
			WebPush               bool `json:"web_push" doc:"True when background desktop notifications (Web Push) are enabled on this Instance."`
		} `json:"features"`
		Drive struct {
			Backend      string                         `json:"backend" enum:"local,s3"`
			CanDelete    bool                           `json:"can_delete"`
			ReadOnly     bool                           `json:"read_only"`
			PreviewTools *drive.PreviewToolCapabilities `json:"preview_tools,omitempty"`
		} `json:"drive"`
		Capabilities []string `json:"capabilities" nullable:"false" doc:"Named Instance and Workspace capabilities available to this signed-in User."`
	}
}

func registerPreferences(api huma.API, deps Dependencies) {
	const path = "/api/v1/me/preferences"
	huma.Register(api, accountOperation("getMyPreferences", http.MethodGet, path, "Get User preferences", "Preferences"), func(ctx context.Context, _ *struct{}) (*preferencesOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		prefs, err := svc.Preferences(ctx, p.WorkspaceID)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &preferencesOutput{
			ETag:      prefs.ETag,
			LatestSeq: strconv.FormatInt(prefs.LatestSeq, 10),
			Body:      prefs,
		}, nil
	})
	patchOp := accountOperation("patchMyPreferences", http.MethodPatch, path, "Patch User preferences", "Preferences")
	patchOp.Errors = []int{http.StatusNotFound, http.StatusPreconditionFailed, http.StatusUnprocessableEntity}
	huma.Register(api, patchOp, func(ctx context.Context, input *patchPreferencesInput) (*preferencesOutput, error) {
		return updatePreferences(ctx, deps, input.IfMatch, input.Body, nil)
	})
	shortcutsOp := accountOperation("replaceMyShortcuts", http.MethodPut, path+"/shortcuts", "Replace User shortcut overrides", "Preferences")
	shortcutsOp.Errors = []int{http.StatusPreconditionFailed, http.StatusPreconditionRequired}
	huma.Register(api, shortcutsOp, func(ctx context.Context, input *replaceShortcutsInput) (*preferencesOutput, error) {
		return updatePreferences(ctx, deps, input.IfMatch, settings.PreferencePatch{}, &input.Body.Shortcuts)
	})
	huma.Register(api, accountOperation("getMyCapabilities", http.MethodGet, "/api/v1/me/capabilities", "Get Workspace limits and feature flags", "Discovery"), func(ctx context.Context, _ *struct{}) (*capabilityOutput, error) {
		out := &capabilityOutput{CacheControl: "private, no-store"}
		out.Body.Limits.MaxSimpleUploadBytes = int(maxSimpleUploadBytes(deps))
		out.Body.Limits.TUSChunkBytes = int(tusChunkBytes(deps))
		out.Body.Features.AppPasswords = true
		out.Body.Features.Calendar = deps.Store != nil && deps.Store() != nil
		out.Body.Features.Contacts = out.Body.Features.Calendar
		out.Body.Features.CalendarSubscriptions = out.Body.Features.Calendar && deps.Jobs != nil && deps.Jobs() != nil
		out.Body.Features.Mail = deps.Mail != nil && deps.Mail() != nil
		out.Body.Drive.Backend = drive.StorageBackendLocal
		if deps.Drive != nil {
			if svc := deps.Drive(); svc != nil {
				principal, err := requirePrincipal(ctx)
				if err != nil {
					return nil, err
				}
				caps, err := svc.WorkspaceCapabilities(ctx, principal.WorkspaceID)
				if err != nil {
					return nil, mapDriveError(ctx, deps, err)
				}
				out.Body.Features.Drive = true
				out.Body.Features.Previews = true
				out.Body.Features.SoftQuota = true
				out.Body.Drive.Backend = caps.Backend
				out.Body.Drive.ReadOnly = caps.ReadOnly
				out.Body.Drive.CanDelete = caps.CanDelete
				previewTools := svc.PreviewToolCapabilities()
				out.Body.Drive.PreviewTools = &previewTools
				out.Body.Features.DriveWrite = !caps.ReadOnly
				out.Body.Features.Uploads = !caps.ReadOnly
			}
		}
		sharesEnabled := true
		webPushEnabled := true
		if deps.Config != nil {
			if cfg := deps.Config(); cfg != nil {
				sharesEnabled = cfg.SharesEnabled
				webPushEnabled = cfg.WebPushEnabled
				out.Body.Limits.ShareMaxLifetimeHours = cfg.SharesMaxLifetimeHours
			}
		}
		out.Body.Features.ShareLinks = out.Body.Features.Drive && deps.Shares != nil && deps.Shares() != nil && sharesEnabled
		out.Body.Features.WebPush = deps.WebPush != nil && deps.WebPush() != nil && webPushEnabled
		var featureCaps []string
		if out.Body.Features.AppPasswords {
			featureCaps = append(featureCaps, "app_passwords")
		}
		if out.Body.Features.Calendar {
			featureCaps = append(featureCaps, "calendar")
		}
		if out.Body.Features.CalendarSubscriptions {
			featureCaps = append(featureCaps, "calendar_subscriptions")
		}
		if out.Body.Features.Contacts {
			featureCaps = append(featureCaps, "contacts")
		}
		if out.Body.Features.DAV {
			featureCaps = append(featureCaps, "dav")
		}
		if out.Body.Features.Drive {
			featureCaps = append(featureCaps, "drive")
		}
		if out.Body.Features.DriveWrite {
			featureCaps = append(featureCaps, "drive_write")
		}
		if out.Body.Features.Mail {
			featureCaps = append(featureCaps, "mail")
		}
		if out.Body.Features.Previews {
			featureCaps = append(featureCaps, "previews")
		}
		if out.Body.Features.ShareLinks {
			featureCaps = append(featureCaps, "share_links")
		}
		if out.Body.Features.SoftQuota {
			featureCaps = append(featureCaps, "soft_quota")
		}
		if out.Body.Features.Uploads {
			featureCaps = append(featureCaps, "uploads")
		}
		if out.Body.Features.WebPush {
			featureCaps = append(featureCaps, "web_push")
		}
		out.Body.Capabilities = mergeNamedCapabilities(instanceCapabilities(), featureCaps...)
		return out, nil
	})
}

func updatePreferences(ctx context.Context, deps Dependencies, ifMatch string, patch settings.PreferencePatch, shortcuts *map[string]string) (*preferencesOutput, error) {
	svc, p, err := settingsService(ctx, deps)
	if err != nil {
		return nil, err
	}
	prefs, err := svc.UpdatePreferences(ctx, p, ifMatch, patch, shortcuts)
	if err != nil {
		return nil, mapSettingsError(ctx, deps.Logger, err)
	}
	return &preferencesOutput{
		ETag:      prefs.ETag,
		LatestSeq: strconv.FormatInt(prefs.LatestSeq, 10),
		Body:      prefs,
	}, nil
}
