package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

type adminSettingsOutput struct {
	ETag string `header:"ETag"`
	Body struct {
		Settings             []settings.GeneralSetting `json:"settings"`
		ETag                 string                    `json:"etag"`
		HTTPSProxyDiagnostic *HTTPSProxyDiagnostic     `json:"https_proxy_diagnostic,omitempty" doc:"General Instance HTTPS and reverse-proxy trust diagnostic, independent of MCP settings."`
	}
}

type patchAdminSettingsInput struct {
	Body settings.GeneralSettingsPatch
}

type masterKeyBackupOutput struct {
	ETag string `header:"ETag"`
	Body struct {
		crypto.MasterKeyBackupNotice
		DownloadAvailable bool   `json:"download_available"`
		ETag              string `json:"etag"`
	}
}

func adminSettingsResponse(rows []settings.GeneralSetting, diag HTTPSProxyDiagnostic) *adminSettingsOutput {
	tag := resourceETag(rows)
	out := &adminSettingsOutput{ETag: tag}
	out.Body.Settings = rows
	out.Body.ETag = tag
	out.Body.HTTPSProxyDiagnostic = &diag
	return out
}

func masterKeyBackupResponse(notice crypto.MasterKeyBackupNotice, downloadAvailable bool) *masterKeyBackupOutput {
	out := &masterKeyBackupOutput{}
	out.Body.MasterKeyBackupNotice = notice
	out.Body.DownloadAvailable = downloadAvailable
	// The representation includes download availability for this request scheme.
	out.ETag = resourceETag(out.Body)
	out.Body.ETag = out.ETag
	return out
}

func registerAdminSettings(adminAPI, stepUpAPI huma.API, deps Dependencies) {
	const path = "/api/v1/admin/settings"
	huma.Register(adminAPI, accountOperation("getAdminSettings", http.MethodGet, path, "Get General Settings and config locks", adminTag), func(ctx context.Context, _ *struct{}) (*adminSettingsOutput, error) {
		cfg := deps.Config()
		return adminSettingsResponse(settings.GeneralSettings(cfg), BuildHTTPSProxyDiagnosticContext(ctx, cfg)), nil
	})

	patch := accountOperation("patchAdminSettings", http.MethodPatch, path, "Update General Settings", adminTag)
	patch.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity}
	huma.Register(stepUpAPI, patch, func(ctx context.Context, input *patchAdminSettingsInput) (*adminSettingsOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		rows, err := svc.UpdateGeneralSettings(ctx, p, input.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return adminSettingsResponse(rows, BuildHTTPSProxyDiagnosticContext(ctx, deps.Config())), nil
	})

	const noticePath = "/api/v1/admin/master-key/backup-notice"
	huma.Register(adminAPI, accountOperation("getMasterKeyBackupNotice", http.MethodGet, noticePath, "Get Master Key backup notice", adminTag), func(ctx context.Context, _ *struct{}) (*masterKeyBackupOutput, error) {
		svc, _, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		notice, err := svc.MasterKeyBackupNotice(ctx)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		downloadAvailable := notice.ShowWarning && httpx.IsSecureContext(ctx) && svc.GeneratedMasterKeyDownloadAvailable()
		return masterKeyBackupResponse(notice, downloadAvailable), nil
	})

	downloadPath := noticePath + "/download"
	check := accountOperation("checkMasterKeyDownload", http.MethodPost, downloadPath, "Check Master Key download authorization", adminTag)
	check.Security = sessionSecurity
	check.DefaultStatus = http.StatusNoContent
	check.Errors = []int{http.StatusForbidden, http.StatusNotFound}
	huma.Register(adminAPI, check, func(ctx context.Context, _ *struct{}) (*struct{}, error) {
		_, err := masterKeyDownload(ctx, deps, false)
		return nil, err
	})
	download := accountOperation("downloadMasterKey", http.MethodGet, downloadPath, "Download generated Master Key", adminTag)
	download.Errors = check.Errors
	download.Security = check.Security
	download.Responses = map[string]*huma.Response{
		"200": {
			Description: "Generated Master Key attachment",
			Content: map[string]*huma.MediaType{
				"application/octet-stream": {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
			},
		},
	}
	huma.Register(adminAPI, download, func(ctx context.Context, _ *struct{}) (*masterKeyDownloadOutput, error) {
		data, err := masterKeyDownload(ctx, deps, true)
		if err != nil {
			return nil, err
		}
		return &masterKeyDownloadOutput{
			Body: data, CacheControl: "no-store", ContentType: "application/octet-stream",
			ContentDisposition: `attachment; filename="master.key"`, ContentTypeOptions: "nosniff",
		}, nil
	})

	huma.Register(stepUpAPI, accountOperation("confirmMasterKeyBackup", http.MethodPost, noticePath+"/confirm", "Confirm Master Key backup and dismiss notice", adminTag), func(ctx context.Context, _ *struct{}) (*masterKeyBackupOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		notice, err := svc.ConfirmMasterKeyBackup(ctx, p, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return masterKeyBackupResponse(notice, false), nil
	})
}

type masterKeyDownloadOutput struct {
	Body               []byte
	CacheControl       string `header:"Cache-Control"`
	ContentType        string `header:"Content-Type"`
	ContentDisposition string `header:"Content-Disposition"`
	ContentTypeOptions string `header:"X-Content-Type-Options"`
}

func requireMasterKeyHTTPS(ctx context.Context) error {
	if !httpx.IsSecureContext(ctx) {
		return NewProblem(http.StatusForbidden, "https_required", "Master Key download requires HTTPS")
	}
	return nil
}

func masterKeyDownload(ctx context.Context, deps Dependencies, export bool) ([]byte, error) {
	if err := requireMasterKeyHTTPS(ctx); err != nil {
		return nil, err
	}
	svc, p, err := accountService(ctx, deps)
	if err != nil {
		return nil, err
	}
	data, err := svc.MasterKeyDownload(ctx, p, ClientInfoFromContext(ctx).IP, export)
	if err != nil {
		return nil, mapAuthError(ctx, deps.Logger, err)
	}
	return data, nil
}
