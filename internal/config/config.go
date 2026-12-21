package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/BurntSushi/toml"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

// Scope defines whether a configuration setting is boot-time infrastructure or
// live SQLite-backed operational (runtime) state.
type Scope string

const (
	ScopeInfra   Scope = "infra"
	ScopeRuntime Scope = "runtime"
)

const (
	StorageDefaultThresholdKey = "storage.default_threshold_bytes"
	MaxStorageThresholdBytes   = 1<<53 - 1 // Exact in the browser JSON client.

	SharesMaxLifetimeHoursKey  = "shares.max_lifetime_hours"
	MailRemoteImageProxyKey    = "mail.remote_image_proxy"
	MailDKIMDNSVerificationKey = "mail.dkim_dns_verification"
	WebPushEnabledKey          = "web_push.enabled"
	ExternalLookupsEnabledKey  = "external_lookups.enabled"
	// WebPushVAPIDKeySetting is the instance_settings key holding the Instance's
	// encrypted Web Push VAPID private key envelope.
	WebPushVAPIDKeySetting    = "internal.web_push.vapid_key"
	MaxShareLifetimeHours     = int((1<<63 - 1) / time.Hour)

	HTTPSEnforcementKey     = "security.https_enforcement"
	HTTPSEnforcementWarn    = "warn"
	HTTPSEnforcementEnforce = "enforce"
)

// Source records which layer supplied the effective value of a setting.
type Source string

const (
	SourceEnv     Source = "env"
	SourceTOML    Source = "toml"
	SourceDB      Source = "db"
	SourceDefault Source = "default"
)

// ValueType identifies the schema type of a configuration field.
type ValueType string

const (
	TypeString     ValueType = "string"
	TypeBool       ValueType = "bool"
	TypeInt        ValueType = "int"
	TypeInt64      ValueType = "int64"
	TypeInt64Map   ValueType = "int64_map"
	TypeStringList ValueType = "string_list"
	TypeStringMap  ValueType = "string_map"
)

// FieldSpec is the single-source-of-truth metadata declaration for every
// Outpost configuration setting.
type FieldSpec struct {
	Key             string
	EnvVar          string
	Type            ValueType
	Default         any
	Scope           Scope
	RestartRequired bool
	Sensitive       bool
	Description     string
}

// RedactedValue replaces non-empty sensitive setting values in redacted config dumps.
const RedactedValue = "[REDACTED]"

// ResolvedSetting records the effective value, origin layer, and whether an
// operational setting is locked ("Managed by config") against live UI edits.
type ResolvedSetting struct {
	Key             string
	EnvVar          string
	Type            ValueType
	Scope           Scope
	Source          Source
	Locked          bool
	RestartRequired bool
	Sensitive       bool
	Value           any
}

// Redacted returns a copy of s with a set Sensitive value replaced by
// RedactedValue, and reports whether it replaced anything. An empty value
// stays empty, so a dump still shows that the secret is unset. A password
// written into a URL in any other setting (https://user:password@host) is
// replaced the same way.
func (s ResolvedSetting) Redacted() (ResolvedSetting, bool) {
	if !s.Sensitive {
		str, ok := s.Value.(string)
		if !ok {
			return s, false
		}
		u, err := url.Parse(str)
		if err != nil || u.User == nil {
			return s, false
		}
		if _, hasPassword := u.User.Password(); !hasPassword {
			return s, false
		}
		u.User = url.UserPassword(u.User.Username(), RedactedValue)
		s.Value = u.String()
		return s, true
	}
	if isEmptyValue(s.Value) {
		return s, false
	}
	s.Value = RedactedValue
	return s, true
}

func isEmptyValue(v any) bool {
	switch val := v.(type) {
	case nil:
		return true
	case string:
		return val == ""
	case []string:
		return len(val) == 0
	case map[string]string:
		return len(val) == 0
	case map[string]int64:
		return len(val) == 0
	default:
		return false
	}
}

// Schema returns the canonical ordered list of all Outpost configuration fields.
func Schema() []FieldSpec {
	return append(append(append(append(append(append(append(append([]FieldSpec{
		{
			Key:             "server.listen_addr",
			EnvVar:          "OUTPOST_LISTEN_ADDR",
			Type:            TypeString,
			Default:         ":8080",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "TCP address the HTTP(S) server binds to (e.g. :8080 or 127.0.0.1:8080).",
		},
		{
			Key:             "data.dir",
			EnvVar:          "OUTPOST_DATA_DIR",
			Type:            TypeString,
			Default:         "./data",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Directory holding outpost.db, pre-migration backups, auto-generated Master Key, and default local storage.",
		},
		{
			Key:             "storage.local_root",
			EnvVar:          "OUTPOST_STORAGE_LOCAL_ROOT",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "Absolute path to the local Storage Backend. Empty uses storage under the data directory.",
		},
		{
			Key:         StorageDefaultThresholdKey,
			EnvVar:      "OUTPOST_STORAGE_DEFAULT_THRESHOLD_BYTES",
			Type:        TypeInt64,
			Default:     int64(0),
			Scope:       ScopeRuntime,
			Description: "Default per-User soft storage threshold in bytes. Zero means unlimited.",
		},
		{
			Key:         workspaceThresholdsKey,
			EnvVar:      "OUTPOST_STORAGE_WORKSPACE_THRESHOLD_BYTES",
			Type:        TypeInt64Map,
			Default:     map[string]int64{},
			Scope:       ScopeInfra,
			Description: "Managed soft storage thresholds by storage slug. Use a JSON object or a TOML table of bytes. Zero means unlimited.",
		},
		{
			Key:             "storage.workspace_local_roots",
			EnvVar:          "OUTPOST_WORKSPACE_LOCAL_ROOTS",
			Type:            TypeStringMap,
			Default:         map[string]string{},
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Managed Workspace roots by storage slug. Use a JSON object in the environment or a TOML table. An empty path locks a Workspace to the Instance default.",
		},
		{
			Key:             "drive.trash_retention_days",
			EnvVar:          "OUTPOST_DRIVE_TRASH_RETENTION_DAYS",
			Type:            TypeInt,
			Default:         30,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Days newly trashed Drive items remain recoverable.",
		},
		{
			Key:             "drive.archive_max_entries",
			EnvVar:          "OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES",
			Type:            TypeInt,
			Default:         10_000,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Maximum number of files and folders in a Drive ZIP download.",
		},
		{
			Key:             "drive.archive_max_bytes",
			EnvVar:          "OUTPOST_DRIVE_ARCHIVE_MAX_BYTES",
			Type:            TypeInt,
			Default:         5 * 1024 * 1024 * 1024,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Maximum total uncompressed file bytes in a Drive ZIP download.",
		},
		{
			Key:             "drive.max_simple_upload_bytes",
			EnvVar:          "OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES",
			Type:            TypeInt,
			Default:         25 * 1024 * 1024,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Maximum file size in bytes accepted by simple single-request Drive uploads before clients switch to tus resumable uploads.",
		},
		{
			Key:             "drive.tus_chunk_bytes",
			EnvVar:          "OUTPOST_DRIVE_TUS_CHUNK_BYTES",
			Type:            TypeInt,
			Default:         16 * 1024 * 1024,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Recommended chunk size in bytes advertised to clients for tus v1.0 resumable uploads.",
		},
		{
			Key:             "drive.preview_cache_bytes",
			EnvVar:          "OUTPOST_DRIVE_PREVIEW_CACHE_BYTES",
			Type:            TypeInt,
			Default:         2 * 1024 * 1024 * 1024,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Maximum disk usage in bytes for cached Drive previews.",
		},
		{
			Key:             "mail.cache_limit_bytes",
			EnvVar:          "OUTPOST_MAIL_CACHE_LIMIT_BYTES",
			Type:            TypeInt,
			Default:         1024 * 1024 * 1024,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Maximum disk usage in bytes for each Workspace's downloaded IMAP mail. The least recently opened messages are removed first and downloaded again when opened.",
		},
		{
			Key:             "drive.preview_workers",
			EnvVar:          "OUTPOST_DRIVE_PREVIEW_WORKERS",
			Type:            TypeInt,
			Default:         0,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Concurrent preview workers, from 1 to 8. Zero chooses up to two based on CPU availability.",
		},
		{
			Key:             "server.public_url",
			EnvVar:          "OUTPOST_PUBLIC_URL",
			Type:            TypeString,
			Default:         "http://localhost:8080",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Canonical public URL of the Instance used for links, OIDC callbacks, and cookie Secure/HSTS behavior. Must be https:// for any networked deployment; plain http:// is only supported for same-machine loopback access (localhost, *.localhost, 127.0.0.1, ::1).",
		},
		{
			Key:             "server.trusted_proxies",
			EnvVar:          "OUTPOST_TRUSTED_PROXIES",
			Type:            TypeStringList,
			Default:         []string{},
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Comma-separated IPs or CIDRs allowed to supply X-Forwarded-For, X-Forwarded-Proto, and X-Forwarded-Host.",
		},
		{
			Key:             "tls.cert_file",
			EnvVar:          "OUTPOST_TLS_CERT_FILE",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Optional path to PEM TLS certificate for direct HTTPS serving.",
		},
		{
			Key:             "tls.key_file",
			EnvVar:          "OUTPOST_TLS_KEY_FILE",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Optional path to PEM TLS private key for direct HTTPS serving.",
		},
		{
			Key:             "security.master_key",
			EnvVar:          "OUTPOST_MASTER_KEY",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Sensitive:       true,
			Description:     "Instance Master Key material (or key ring) used to wrap data encryption keys.",
		},
		{
			Key:             "security.master_key_file",
			EnvVar:          "OUTPOST_MASTER_KEY_FILE",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Path to a file containing the Instance Master Key.",
		},
		{
			Key:             HTTPSEnforcementKey,
			EnvVar:          "OUTPOST_HTTPS_ENFORCEMENT",
			Type:            TypeString,
			Default:         HTTPSEnforcementWarn,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Plain-HTTP enforcement policy: warn (default; logs a startup warning before the next release requires HTTPS) or enforce (refuses sign-in, authenticated requests, and Share Links over plain HTTP except same-machine loopback).",
		},
		{
			Key:             "log.level",
			EnvVar:          "OUTPOST_LOG_LEVEL",
			Type:            TypeString,
			Default:         "info",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Structured log level (debug, info, warn, error).",
		},
		{
			Key:             "log.format",
			EnvVar:          "OUTPOST_LOG_FORMAT",
			Type:            TypeString,
			Default:         "json",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Structured log output format (json or text).",
		},
		{
			Key:             "api.docs_enabled",
			EnvVar:          "OUTPOST_API_DOCS_ENABLED",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Expose /api/v1/openapi.json and /api/v1/docs in production (off by default).",
		},
		{
			Key:             "server.dev_mode",
			EnvVar:          "OUTPOST_DEV_MODE",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Enable local development ergonomics including /api/v1/openapi.json and /api/v1/docs.",
		},
		{
			Key:             "sync.change_log_retention_days",
			EnvVar:          "OUTPOST_SYNC_CHANGE_LOG_RETENTION_DAYS",
			Type:            TypeInt,
			Default:         30,
			Scope:           ScopeInfra,
			RestartRequired: false,
			Description:     "Number of days to retain workspace_changes delta-sync history before pruning.",
		},
		{
			Key:             "audit.retention_days",
			EnvVar:          "OUTPOST_AUDIT_RETENTION_DAYS",
			Type:            TypeInt,
			Default:         90,
			Scope:           ScopeInfra,
			RestartRequired: false,
			Description:     "Number of days to retain audit_logs records before daily pruning.",
		},
		{
			Key:             "instance.name",
			EnvVar:          "OUTPOST_INSTANCE_NAME",
			Type:            TypeString,
			Default:         "Outpost",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Human-readable display name of the Instance shown in metadata and UI.",
		},
		{
			Key:             "shares.enabled",
			EnvVar:          "OUTPOST_SHARES_ENABLED",
			Type:            TypeBool,
			Default:         true,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Allow creating and serving Share Links Instance-wide. Pausing blocks new links and serves unavailable responses on existing routes.",
		},
		{
			Key:             MailRemoteImageProxyKey,
			EnvVar:          "OUTPOST_MAIL_REMOTE_IMAGE_PROXY",
			Type:            TypeBool,
			Default:         true,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Load the remote images of HTML mail through the Instance's image proxy, so senders never see a reader's IP address or browser. When off, images a User chooses to load come straight from the sender's servers, with no referrer.",
		},
		{
			Key:             MailDKIMDNSVerificationKey,
			EnvVar:          "OUTPOST_MAIL_DKIM_DNS_VERIFICATION",
			Type:            TypeBool,
			Default:         true,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Verify DKIM signatures directly via DNS when a Mail Account's receiving server does not write a recognized Authentication-Results header, and use those checks to learn the account's inbound mail filter. Turn off on Instances that should not send outbound DNS lookups for message senders.",
		},
		{
			Key:             WebPushEnabledKey,
			EnvVar:          "OUTPOST_WEB_PUSH_ENABLED",
			Type:            TypeBool,
			Default:         true,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Send desktop notifications through browser push services when no Outpost tab is open. Turn off on Instances with no outbound internet or a policy against browser push services.",
		},
		{
			Key:             ExternalLookupsEnabledKey,
			EnvVar:          "OUTPOST_EXTERNAL_LOOKUPS_ENABLED",
			Type:            TypeBool,
			Default:         true,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Allow optional external lookups and handoffs across clients (such as opening Calendar event locations in Maps). Turn off to enforce an Instance-wide opt-out while keeping core Mail Accounts and Sync Connections working.",
		},
		{
			Key:         SharesMaxLifetimeHoursKey,
			EnvVar:      "OUTPOST_SHARES_MAX_LIFETIME_HOURS",
			Type:        TypeInt,
			Default:     0,
			Scope:       ScopeRuntime,
			Description: "Maximum lifetime in hours from Share Link creation or edit. Zero disables the cap.",
		},
		{
			Key:             "auth.login_mode",
			EnvVar:          "OUTPOST_AUTH_LOGIN_MODE",
			Type:            TypeString,
			Default:         "built_in",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Enabled login mode: built_in, hybrid, or oidc_only.",
		},
		{
			Key:             "auth.registration_mode",
			EnvVar:          "OUTPOST_AUTH_REGISTRATION_MODE",
			Type:            TypeString,
			Default:         "invite_only",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "User registration policy: invite_only (default) or open.",
		},
		{
			Key:             "auth.session_idle_days",
			EnvVar:          "OUTPOST_AUTH_SESSION_IDLE_DAYS",
			Type:            TypeInt,
			Default:         30,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Sliding web session idle timeout in days (default 30).",
		},
		{
			Key:             "auth.session_max_days",
			EnvVar:          "OUTPOST_AUTH_SESSION_MAX_DAYS",
			Type:            TypeInt,
			Default:         90,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Absolute maximum web session lifetime in days (default 90).",
		},
		{
			Key:         "auth.refresh_idle_days",
			EnvVar:      "OUTPOST_AUTH_REFRESH_IDLE_DAYS",
			Type:        TypeInt,
			Default:     30,
			Scope:       ScopeRuntime,
			Description: "Sliding OAuth refresh lifetime in days (default 30).",
		},
		{
			Key:         "auth.refresh_max_days",
			EnvVar:      "OUTPOST_AUTH_REFRESH_MAX_DAYS",
			Type:        TypeInt,
			Default:     90,
			Scope:       ScopeRuntime,
			Description: "Absolute OAuth refresh lifetime in days (default 90).",
		},
		{
			Key:             "bootstrap.admin_email",
			EnvVar:          "OUTPOST_BOOTSTRAP_ADMIN_EMAIL",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Optional headless first-run Admin email (requires bootstrap.admin_password; ignored once initialized).",
		},
		{
			Key:             "bootstrap.admin_username",
			EnvVar:          "OUTPOST_BOOTSTRAP_ADMIN_USERNAME",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Optional headless first-run Admin username (defaults to email local-part when omitted).",
		},
		{
			Key:             "bootstrap.admin_password",
			EnvVar:          "OUTPOST_BOOTSTRAP_ADMIN_PASSWORD",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Sensitive:       true,
			Description:     "Optional headless first-run Admin password (requires bootstrap.admin_email; ignored once initialized).",
		},
		{
			Key:             "bootstrap.admin_display_name",
			EnvVar:          "OUTPOST_BOOTSTRAP_ADMIN_DISPLAY_NAME",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Optional headless first-run Admin display name.",
		},
	}, oidcFields()...), s3Fields()...), smtpFields()...), backupFields()...), metricsFields()...), aiFields()...), mcpFields()...), mobilePushFields()...)
}

// Input supplies explicit configuration sources so resolution never reads
// process globals and tests run safely in parallel.
type Input struct {
	Env        map[string]string
	TOMLPath   string
	TOMLBytes  []byte
	DBSettings map[string]string
}

// Config is the validated, resolved configuration snapshot for an Instance.
type Config struct {
	ListenAddr                 string
	DataDir                    string
	StorageBackend             string
	StorageLocalRoot           string
	StorageS3                  S3Settings
	DriveTrashRetentionDays    int
	DriveArchiveMaxEntries     int
	DriveArchiveMaxBytes       int64
	DriveMaxSimpleUploadBytes  int64
	DriveTUSChunkBytes         int64
	DrivePreviewCacheBytes     int64
	DrivePreviewWorkers        int
	MailCacheLimitBytes        int64
	PublicURL                  string
	TrustedProxies             []string
	TLSCertFile                string
	TLSKeyFile                 string
	MasterKey                  string
	MasterKeyFile              string
	HTTPSEnforcement           string
	LogLevel                   string
	LogFormat                  string
	APIDocsEnabled             bool
	DevMode                    bool
	SyncChangeLogRetentionDays int
	AuditRetentionDays         int
	InstanceName               string
	SharesEnabled              bool
	MailRemoteImageProxy       bool
	MailDKIMDNSVerification    bool
	WebPushEnabled             bool
	ExternalLookupsEnabled     bool
	StorageThresholdBytes      int64
	workspaceThresholds        map[string]WorkspaceThreshold
	SharesMaxLifetimeHours     int
	AuthLoginMode              string
	OIDC                       OIDCSettings
	SMTP                       SMTPSettings
	Backup                     BackupSettings
	Metrics                    MetricsSettings
	AI                         AISettings
	MCP                        MCPSettings
	MobilePush                 MobilePushSettings
	AuthRegistrationMode       string
	AuthSessionIdleDays        int
	AuthSessionMaxDays         int
	OAuthRefreshIdleDays       int
	OAuthRefreshMaxDays        int
	BootstrapAdminEmail        string
	BootstrapAdminUsername     string
	BootstrapAdminPassword     string
	BootstrapAdminDisplayName  string

	parsedPublicURL      *url.URL
	oidcAwaitingTest     bool
	trustedProxyPrefixes []netip.Prefix
	resolved             map[string]ResolvedSetting
	order                []string
	workspaceLocalRoots  map[string]WorkspaceLocalRoot
	workspaceS3Overrides map[string]WorkspaceS3Override
}

// EnvMapFromOS snapshots the current process environment into a map.
// Callers in tests should construct a map directly instead of mutating process env.
func EnvMapFromOS() map[string]string {
	raw := os.Environ()
	m := make(map[string]string, len(raw))
	for _, entry := range raw {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			m[k] = v
		}
	}
	return m
}

// Resolve merges configuration layers with strict env > outpost.toml > SQLite > default precedence.
func Resolve(in Input) (*Config, error) {
	schema := Schema()
	specByKey := make(map[string]FieldSpec, len(schema))
	for _, s := range schema {
		specByKey[s.Key] = s
	}

	tomlValues, err := loadTOMLFlat(in.TOMLPath, in.TOMLBytes, specByKey)
	if err != nil {
		return nil, err
	}

	cfg := &Config{
		resolved: make(map[string]ResolvedSetting, len(schema)),
		order:    make([]string, 0, len(schema)),
	}

	for _, spec := range schema {
		var val any
		var src Source
		if spec.Key == "storage.workspace_local_roots" {
			cfg.workspaceLocalRoots, err = resolveWorkspaceLocalRoots(in.Env[spec.EnvVar], tomlValues[spec.Key])
			paths := make(map[string]string, len(cfg.workspaceLocalRoots))
			src = SourceDefault
			for slug, root := range cfg.workspaceLocalRoots {
				paths[slug] = root.Path
				if root.Source == SourceEnv || src == SourceDefault {
					src = root.Source
				}
			}
			val = paths
		} else if spec.Key == "storage.workspace_s3_overrides" {
			cfg.workspaceS3Overrides, err = resolveWorkspaceS3Overrides(in.Env[spec.EnvVar], tomlValues[spec.Key])
			summary := make(map[string]string, len(cfg.workspaceS3Overrides))
			src = SourceDefault
			for slug, rule := range cfg.workspaceS3Overrides {
				summary[slug] = rule.Bucket
				if rule.Source == SourceEnv || src == SourceDefault {
					src = rule.Source
				}
			}
			val = summary
		} else if spec.Key == workspaceThresholdsKey {
			cfg.workspaceThresholds, err = resolveWorkspaceThresholds(in.Env[spec.EnvVar], tomlValues[spec.Key])
			thresholds := make(map[string]int64, len(cfg.workspaceThresholds))
			src = SourceDefault
			for slug, threshold := range cfg.workspaceThresholds {
				thresholds[slug] = threshold.Bytes
				if threshold.Source == SourceEnv || src == SourceDefault {
					src = threshold.Source
				}
			}
			val = thresholds
		} else {
			val, src, err = resolveField(spec, in.Env, tomlValues, in.DBSettings)
		}
		if err != nil {
			return nil, fmt.Errorf("config %s (%s): %w", spec.Key, spec.EnvVar, err)
		}
		locked := spec.Scope == ScopeInfra || src == SourceEnv || src == SourceTOML
		cfg.resolved[spec.Key] = ResolvedSetting{
			Key:             spec.Key,
			EnvVar:          spec.EnvVar,
			Type:            spec.Type,
			Scope:           spec.Scope,
			Source:          src,
			Locked:          locked,
			RestartRequired: spec.RestartRequired,
			Sensitive:       spec.Sensitive,
			Value:           val,
		}
		cfg.order = append(cfg.order, spec.Key)
		assignField(cfg, spec.Key, val)
	}

	// Resolve cross-backend precedence per storage slug between workspace_local_roots and workspace_s3_overrides.
	for slug, localRule := range cfg.workspaceLocalRoots {
		s3Rule, clash := cfg.workspaceS3Overrides[slug]
		if !clash {
			continue
		}
		if localRule.Source == s3Rule.Source {
			return nil, fmt.Errorf("config storage: slug %q cannot declare both local and S3 overrides at the same layer (%s)", slug, localRule.Source)
		}
		if localRule.Source == SourceEnv {
			delete(cfg.workspaceS3Overrides, slug)
		} else {
			delete(cfg.workspaceLocalRoots, slug)
		}
	}

	// Only a provider Admin saved can wait for a test. One set wholly in env
	// or TOML ignores a record left from an earlier Admin-saved provider.
	cfg.oidcAwaitingTest = in.DBSettings[OIDCAwaitingTestKey] == "true" && cfg.oidcProviderSavedInAdmin()

	cfg.reconcileAIEmbeddings()

	if err := cfg.validate(); err != nil {
		return nil, err
	}
	return cfg, nil
}

func loadTOMLFlat(path string, inline []byte, known map[string]FieldSpec) (map[string]any, error) {
	var data []byte
	switch {
	case len(inline) > 0:
		data = inline
	case strings.TrimSpace(path) != "":
		var err error
		data, err = os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("read config file %q: %w", path, err)
		}
	default:
		return nil, nil
	}

	var raw map[string]any
	if _, err := toml.Decode(string(data), &raw); err != nil {
		return nil, fmt.Errorf("parse toml config: %w", err)
	}
	flat := make(map[string]any)
	flattenTOML("", raw, flat)
	for k := range flat {
		if _, ok := known[k]; !ok {
			return nil, fmt.Errorf("unknown config key %q in toml", k)
		}
	}
	return flat, nil
}

func flattenTOML(prefix string, m map[string]any, out map[string]any) {
	for k, v := range m {
		fullKey := k
		if prefix != "" {
			fullKey = prefix + "." + k
		}
		if sub, ok := v.(map[string]any); ok {
			if fullKey == "storage.workspace_local_roots" || fullKey == "storage.workspace_s3_overrides" || fullKey == workspaceThresholdsKey {
				out[fullKey] = sub
				continue
			}
			flattenTOML(fullKey, sub, out)
			continue
		}
		out[fullKey] = v
	}
}

func resolveField(spec FieldSpec, env map[string]string, tomlVals map[string]any, dbVals map[string]string) (any, Source, error) {
	// 1. Environment variable (highest priority)
	if env != nil {
		if raw, ok := env[spec.EnvVar]; ok && raw != "" {
			v, err := coerceString(spec.Type, raw)
			if err != nil {
				return nil, SourceEnv, err
			}
			return v, SourceEnv, nil
		}
	}

	// 2. outpost.toml
	if tomlVals != nil {
		if raw, ok := tomlVals[spec.Key]; ok {
			v, err := coerceTOML(spec.Type, raw)
			if err != nil {
				return nil, SourceTOML, err
			}
			return v, SourceTOML, nil
		}
	}

	// 3. SQLite (only for runtime/operational settings; infra keys are never read from DB)
	if spec.Scope == ScopeRuntime && dbVals != nil {
		if raw, ok := dbVals[spec.Key]; ok {
			v, err := coerceString(spec.Type, raw)
			if err != nil {
				return nil, SourceDB, err
			}
			return v, SourceDB, nil
		}
	}

	// 4. Schema default
	return cloneDefault(spec.Default), SourceDefault, nil
}

func cloneDefault(v any) any {
	switch val := v.(type) {
	case []string:
		cp := make([]string, len(val))
		copy(cp, val)
		return cp
	case map[string]string:
		return maps.Clone(val)
	case map[string]int64:
		return maps.Clone(val)
	default:
		return v
	}
}

func coerceString(typ ValueType, raw string) (any, error) {
	switch typ {
	case TypeString:
		return raw, nil
	case TypeBool:
		b, err := strconv.ParseBool(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("invalid bool %q", raw)
		}
		return b, nil
	case TypeInt:
		n, err := strconv.Atoi(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("invalid int %q", raw)
		}
		return n, nil
	case TypeInt64:
		n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid integer %q", raw)
		}
		return n, nil
	case TypeInt64Map:
		var values map[string]*int64
		if err := json.Unmarshal([]byte(raw), &values); err != nil || values == nil {
			return nil, errors.New("expected a JSON object of integers")
		}
		out := make(map[string]int64, len(values))
		for slug, value := range values {
			if value == nil {
				return nil, fmt.Errorf("expected an integer for storage slug %q", slug)
			}
			out[slug] = *value
		}
		return out, nil
	case TypeStringList:
		parts := strings.Split(raw, ",")
		out := make([]string, 0, len(parts))
		for _, p := range parts {
			p = strings.TrimSpace(p)
			if p != "" {
				out = append(out, p)
			}
		}
		return out, nil
	case TypeStringMap:
		var values map[string]any
		if err := json.Unmarshal([]byte(raw), &values); err != nil || values == nil {
			return nil, errors.New("expected a JSON object of strings")
		}
		return coerceTOML(typ, values)
	default:
		return nil, fmt.Errorf("unsupported config type %q", typ)
	}
}

func coerceTOML(typ ValueType, raw any) (any, error) {
	switch typ {
	case TypeString:
		s, ok := raw.(string)
		if !ok {
			return nil, fmt.Errorf("expected string, got %T", raw)
		}
		return s, nil
	case TypeBool:
		b, ok := raw.(bool)
		if !ok {
			return nil, fmt.Errorf("expected bool, got %T", raw)
		}
		return b, nil
	case TypeInt:
		switch n := raw.(type) {
		case int64:
			return int(n), nil
		case int:
			return n, nil
		default:
			return nil, fmt.Errorf("expected integer, got %T", raw)
		}
	case TypeInt64:
		n, ok := raw.(int64)
		if !ok {
			return nil, fmt.Errorf("expected integer, got %T", raw)
		}
		return n, nil
	case TypeInt64Map:
		entries, ok := raw.(map[string]any)
		if !ok {
			return nil, errors.New("expected a table of integers")
		}
		out := make(map[string]int64, len(entries))
		for slug, entry := range entries {
			value, ok := entry.(int64)
			if !ok {
				return nil, fmt.Errorf("expected an integer for storage slug %q", slug)
			}
			out[slug] = value
		}
		return out, nil
	case TypeStringList:
		switch arr := raw.(type) {
		case []any:
			out := make([]string, 0, len(arr))
			for _, item := range arr {
				s, ok := item.(string)
				if !ok {
					return nil, fmt.Errorf("expected string element in list, got %T", item)
				}
				s = strings.TrimSpace(s)
				if s != "" {
					out = append(out, s)
				}
			}
			return out, nil
		case []string:
			out := make([]string, 0, len(arr))
			for _, s := range arr {
				s = strings.TrimSpace(s)
				if s != "" {
					out = append(out, s)
				}
			}
			return out, nil
		default:
			return nil, fmt.Errorf("expected string list, got %T", raw)
		}
	case TypeStringMap:
		entries, ok := raw.(map[string]any)
		if !ok {
			return nil, errors.New("expected a table of strings")
		}
		out := make(map[string]string, len(entries))
		for key, value := range entries {
			path, ok := value.(string)
			if !ok {
				return nil, fmt.Errorf("expected a directory path for storage slug %q", key)
			}
			out[key] = path
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unsupported config type %q", typ)
	}
}

func assignField(cfg *Config, key string, val any) {
	switch key {
	case "server.listen_addr":
		cfg.ListenAddr = val.(string)
	case "data.dir":
		cfg.DataDir = val.(string)
	case "storage.backend":
		cfg.StorageBackend = strings.ToLower(strings.TrimSpace(val.(string)))
	case "storage.local_root":
		cfg.StorageLocalRoot = val.(string)
	case "storage.workspace_local_roots", "storage.workspace_s3_overrides", workspaceThresholdsKey:
		// Resolved per storage slug, including TOML entries without an env override.
	case "drive.trash_retention_days":
		cfg.DriveTrashRetentionDays = val.(int)
	case "drive.archive_max_entries":
		cfg.DriveArchiveMaxEntries = val.(int)
	case "drive.archive_max_bytes":
		cfg.DriveArchiveMaxBytes = int64(val.(int))
	case "drive.max_simple_upload_bytes":
		cfg.DriveMaxSimpleUploadBytes = int64(val.(int))
	case "drive.tus_chunk_bytes":
		cfg.DriveTUSChunkBytes = int64(val.(int))
	case "drive.preview_cache_bytes":
		cfg.DrivePreviewCacheBytes = int64(val.(int))
	case "drive.preview_workers":
		cfg.DrivePreviewWorkers = val.(int)
	case "mail.cache_limit_bytes":
		cfg.MailCacheLimitBytes = int64(val.(int))
	case "server.public_url":
		cfg.PublicURL = strings.TrimRight(strings.TrimSpace(val.(string)), "/")
	case "server.trusted_proxies":
		cfg.TrustedProxies = val.([]string)
	case "tls.cert_file":
		cfg.TLSCertFile = val.(string)
	case "tls.key_file":
		cfg.TLSKeyFile = val.(string)
	case "security.master_key":
		cfg.MasterKey = val.(string)
	case "security.master_key_file":
		cfg.MasterKeyFile = val.(string)
	case HTTPSEnforcementKey:
		cfg.HTTPSEnforcement = strings.ToLower(strings.TrimSpace(val.(string)))
	case "log.level":
		cfg.LogLevel = strings.ToLower(strings.TrimSpace(val.(string)))
	case "log.format":
		cfg.LogFormat = strings.ToLower(strings.TrimSpace(val.(string)))
	case "api.docs_enabled":
		cfg.APIDocsEnabled = val.(bool)
	case "server.dev_mode":
		cfg.DevMode = val.(bool)
	case "sync.change_log_retention_days":
		cfg.SyncChangeLogRetentionDays = val.(int)
	case "audit.retention_days":
		cfg.AuditRetentionDays = val.(int)
	case "instance.name":
		cfg.InstanceName = val.(string)
	case "shares.enabled":
		cfg.SharesEnabled = val.(bool)
	case MailRemoteImageProxyKey:
		cfg.MailRemoteImageProxy = val.(bool)
	case MailDKIMDNSVerificationKey:
		cfg.MailDKIMDNSVerification = val.(bool)
	case WebPushEnabledKey:
		cfg.WebPushEnabled = val.(bool)
	case ExternalLookupsEnabledKey:
		cfg.ExternalLookupsEnabled = val.(bool)
	case StorageDefaultThresholdKey:
		cfg.StorageThresholdBytes = val.(int64)
	case SharesMaxLifetimeHoursKey:
		cfg.SharesMaxLifetimeHours = val.(int)
	case "auth.login_mode":
		cfg.AuthLoginMode = strings.ToLower(strings.TrimSpace(val.(string)))
	case "auth.registration_mode":
		cfg.AuthRegistrationMode = strings.ToLower(strings.TrimSpace(val.(string)))
	case "auth.session_idle_days":
		cfg.AuthSessionIdleDays = val.(int)
	case "auth.session_max_days":
		cfg.AuthSessionMaxDays = val.(int)
	case "auth.refresh_idle_days":
		cfg.OAuthRefreshIdleDays = val.(int)
	case "auth.refresh_max_days":
		cfg.OAuthRefreshMaxDays = val.(int)
	case "bootstrap.admin_email":
		cfg.BootstrapAdminEmail = strings.TrimSpace(val.(string))
	case "bootstrap.admin_username":
		cfg.BootstrapAdminUsername = strings.TrimSpace(val.(string))
	case "bootstrap.admin_password":
		cfg.BootstrapAdminPassword = val.(string)
	case "bootstrap.admin_display_name":
		cfg.BootstrapAdminDisplayName = strings.TrimSpace(val.(string))
	default:
		if !cfg.StorageS3.assign(key, val) && !cfg.SMTP.assign(key, val) && !cfg.Backup.assign(key, val) && !cfg.Metrics.assign(key, val) && !cfg.AI.assign(key, val) && !cfg.MCP.assign(key, val) && !cfg.MobilePush.assign(key, val) {
			cfg.OIDC.assign(key, val)
		}
	}
}

// LocalStorageRoot returns the effective local Storage Backend directory.
func (c *Config) LocalStorageRoot() string {
	if c.StorageLocalRoot != "" {
		return c.StorageLocalRoot
	}
	return filepath.Join(c.DataDir, "storage")
}

func (c *Config) validate() error {
	if c.StorageThresholdBytes < 0 || c.StorageThresholdBytes > MaxStorageThresholdBytes {
		return fmt.Errorf("config %s must be between 0 and %d", StorageDefaultThresholdKey, MaxStorageThresholdBytes)
	}
	if c.SharesMaxLifetimeHours < 0 || c.SharesMaxLifetimeHours > MaxShareLifetimeHours {
		return fmt.Errorf("config %s must be between 0 and %d", SharesMaxLifetimeHoursKey, MaxShareLifetimeHours)
	}
	if c.DriveTrashRetentionDays < 1 || c.DriveTrashRetentionDays > 36500 {
		return errors.New("drive.trash_retention_days must be between 1 and 36500")
	}
	if c.DriveArchiveMaxEntries < 1 || c.DriveArchiveMaxEntries > 100_000 {
		return errors.New("drive.archive_max_entries must be between 1 and 100000")
	}
	if c.DriveArchiveMaxBytes < 1 {
		return errors.New("drive.archive_max_bytes must be positive")
	}
	if c.DriveMaxSimpleUploadBytes < 1 || c.DriveMaxSimpleUploadBytes > 100*1024*1024 {
		return errors.New("drive.max_simple_upload_bytes must be between 1 and 104857600")
	}
	if c.DriveTUSChunkBytes < 1 || c.DriveTUSChunkBytes > 64*1024*1024 {
		return errors.New("drive.tus_chunk_bytes must be between 1 and 67108864")
	}
	if c.DrivePreviewCacheBytes < 1 {
		return errors.New("drive.preview_cache_bytes must be positive")
	}
	if c.MailCacheLimitBytes < 1 {
		return errors.New("mail.cache_limit_bytes must be positive")
	}
	if c.DrivePreviewWorkers < 0 || c.DrivePreviewWorkers > 8 {
		return errors.New("drive.preview_workers must be between 0 and 8")
	}
	if c.StorageLocalRoot != "" && (!filepath.IsAbs(c.StorageLocalRoot) || strings.ContainsRune(c.StorageLocalRoot, 0)) {
		return errors.New("storage.local_root must be an absolute directory path")
	}
	if strings.TrimSpace(c.ListenAddr) == "" {
		return fmt.Errorf("config server.listen_addr must not be empty")
	}
	if strings.TrimSpace(c.DataDir) == "" {
		return fmt.Errorf("config data.dir must not be empty")
	}

	u, err := url.Parse(c.PublicURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return fmt.Errorf("config server.public_url (OUTPOST_PUBLIC_URL) %q must be a valid http:// or https:// URL with a host", c.PublicURL)
	}
	c.parsedPublicURL = u

	switch c.HTTPSEnforcement {
	case HTTPSEnforcementWarn, HTTPSEnforcementEnforce:
	default:
		return fmt.Errorf("config %s (OUTPOST_HTTPS_ENFORCEMENT) %q must be %q or %q", HTTPSEnforcementKey, c.HTTPSEnforcement, HTTPSEnforcementWarn, HTTPSEnforcementEnforce)
	}

	prefixes := make([]netip.Prefix, 0, len(c.TrustedProxies))
	for _, entry := range c.TrustedProxies {
		if strings.Contains(entry, "/") {
			pfx, err := netip.ParsePrefix(entry)
			if err != nil {
				return fmt.Errorf("config server.trusted_proxies invalid CIDR %q: %w", entry, err)
			}
			prefixes = append(prefixes, pfx.Masked())
		} else {
			addr, err := netip.ParseAddr(entry)
			if err != nil {
				return fmt.Errorf("config server.trusted_proxies invalid IP %q: %w", entry, err)
			}
			addr = addr.Unmap()
			prefixes = append(prefixes, netip.PrefixFrom(addr, addr.BitLen()))
		}
	}
	c.trustedProxyPrefixes = prefixes

	if (c.TLSCertFile == "") != (c.TLSKeyFile == "") {
		return fmt.Errorf("config tls.cert_file and tls.key_file must either both be set or both be empty")
	}

	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		return fmt.Errorf("config log.level %q must be one of debug, info, warn, error", c.LogLevel)
	}
	switch c.LogFormat {
	case "json", "text":
	default:
		return fmt.Errorf("config log.format %q must be json or text", c.LogFormat)
	}

	if c.SyncChangeLogRetentionDays <= 0 {
		return fmt.Errorf("config sync.change_log_retention_days must be > 0")
	}
	if c.AuditRetentionDays <= 0 {
		return fmt.Errorf("config audit.retention_days must be > 0")
	}
	switch c.AuthLoginMode {
	case "built_in", "hybrid", "oidc_only":
	default:
		return fmt.Errorf("config auth.login_mode %q must be one of built_in, hybrid, oidc_only", c.AuthLoginMode)
	}
	switch c.AuthRegistrationMode {
	case "invite_only", "open":
	default:
		return fmt.Errorf("config auth.registration_mode %q must be invite_only or open", c.AuthRegistrationMode)
	}
	if c.AuthSessionIdleDays <= 0 {
		return fmt.Errorf("config auth.session_idle_days must be > 0")
	}
	if c.AuthSessionMaxDays <= 0 {
		return fmt.Errorf("config auth.session_max_days must be > 0")
	}
	const maxSessionDays = int((1<<63 - 1) / (24 * time.Hour))
	if c.AuthSessionMaxDays > maxSessionDays {
		return fmt.Errorf("config auth.session_max_days must be <= %d", maxSessionDays)
	}
	if c.AuthSessionMaxDays < c.AuthSessionIdleDays {
		return fmt.Errorf("config auth.session_max_days (%d) must be >= auth.session_idle_days (%d)", c.AuthSessionMaxDays, c.AuthSessionIdleDays)
	}
	if c.OAuthRefreshIdleDays <= 0 || c.OAuthRefreshMaxDays < c.OAuthRefreshIdleDays || c.OAuthRefreshMaxDays > maxSessionDays {
		return fmt.Errorf("config OAuth refresh lifetimes must satisfy 1 <= auth.refresh_idle_days <= auth.refresh_max_days <= %d", maxSessionDays)
	}
	if (c.BootstrapAdminEmail == "") != (c.BootstrapAdminPassword == "") {
		return fmt.Errorf("config bootstrap.admin_email and bootstrap.admin_password must either both be set or both be empty")
	}
	if err := c.validateStorage(); err != nil {
		return err
	}
	pwSetting, _ := c.Setting(SMTPPasswordKey)
	if err := c.SMTP.validate(pwSetting.Source == SourceDB); err != nil {
		return err
	}
	if err := c.Backup.validate(); err != nil {
		return err
	}
	if err := c.Metrics.validate(); err != nil {
		return err
	}
	aiAPIKeySetting, _ := c.Setting(AIEmbeddingsAPIKeyKey)
	if err := c.AI.validate(c.DataDir, aiAPIKeySetting.Source == SourceDB); err != nil {
		return err
	}
	if err := c.MCP.validate(); err != nil {
		return err
	}
	if err := c.MobilePush.validate(); err != nil {
		return err
	}
	return c.OIDC.validate()
}

// EnabledLoginModes returns the client-visible login modes advertised by GET /api/v1/meta.
func (c *Config) EnabledLoginModes() []string {
	modes := []string{}
	if c.BuiltInLoginEnabled() {
		modes = append(modes, "built_in")
	}
	if c.OIDCEnabled() {
		modes = append(modes, "oidc")
	}
	return modes
}

// BuiltInLoginEnabled reports whether password login is enabled for this Instance.
func (c *Config) BuiltInLoginEnabled() bool {
	return c.AuthLoginMode != "oidc_only"
}

// ParsedPublicURL returns a copy of the parsed canonical OUTPOST_PUBLIC_URL.
func (c *Config) ParsedPublicURL() *url.URL {
	if c == nil {
		return nil
	}
	if c.parsedPublicURL != nil {
		cp := *c.parsedPublicURL
		return &cp
	}
	raw := strings.TrimRight(strings.TrimSpace(c.PublicURL), "/")
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil
	}
	return u
}

// IsHTTPS reports whether OUTPOST_PUBLIC_URL uses https://.
func (c *Config) IsHTTPS() bool {
	u := c.ParsedPublicURL()
	return u != nil && strings.EqualFold(u.Scheme, "https")
}

// IsLoopbackHTTP reports whether OUTPOST_PUBLIC_URL uses http:// with a
// loopback host (localhost, *.localhost, 127.0.0.0/8, or ::1).
func (c *Config) IsLoopbackHTTP() bool {
	u := c.ParsedPublicURL()
	return u != nil && strings.EqualFold(u.Scheme, "http") && httpx.IsLoopbackHost(u.Hostname())
}

// IsNonLoopbackHTTP reports whether OUTPOST_PUBLIC_URL uses http:// on a
// non-loopback host, which triggers the startup warning in warn mode or the
// limited start state under OUTPOST_HTTPS_ENFORCEMENT=enforce.
func (c *Config) IsNonLoopbackHTTP() bool {
	u := c.ParsedPublicURL()
	if u == nil || !strings.EqualFold(u.Scheme, "http") {
		return false
	}
	return !httpx.IsLoopbackHost(u.Hostname())
}

// HTTPSEnforced reports whether OUTPOST_HTTPS_ENFORCEMENT is set to "enforce".
func (c *Config) HTTPSEnforced() bool {
	return c != nil && c.HTTPSEnforcement == HTTPSEnforcementEnforce
}

// InLimitedHTTPState reports whether the Instance is configured with a
// non-loopback plain http:// OUTPOST_PUBLIC_URL while OUTPOST_HTTPS_ENFORCEMENT=enforce.
func (c *Config) InLimitedHTTPState() bool {
	return c.HTTPSEnforced() && c.IsNonLoopbackHTTP()
}

// DocsEnabled reports whether /api/v1/openapi.json and /api/v1/docs should be served.
func (c *Config) DocsEnabled() bool {
	return c.DevMode || c.APIDocsEnabled
}

// TrustedProxyPrefixes returns the pre-parsed trusted proxy CIDRs.
func (c *Config) TrustedProxyPrefixes() []netip.Prefix {
	cp := make([]netip.Prefix, len(c.trustedProxyPrefixes))
	copy(cp, c.trustedProxyPrefixes)
	return cp
}

var ErrSettingLocked = errors.New("setting is managed by config")

// WithOperationalSettings validates a DB-backed patch against the active
// configuration snapshot. Infrastructure and config-file overrides stay fixed
// until the caller reloads configuration or restarts.
func (c *Config) WithOperationalSettings(changes map[string]string) (*Config, error) {
	next := *c
	next.resolved = maps.Clone(c.resolved)
	for _, spec := range Schema() {
		raw, changed := changes[spec.Key]
		if !changed {
			continue
		}
		setting := next.resolved[spec.Key]
		if setting.Locked {
			return nil, fmt.Errorf("%w: %s", ErrSettingLocked, spec.Key)
		}
		value, err := coerceString(spec.Type, raw)
		if err != nil {
			return nil, err
		}
		setting.Source = SourceDB
		setting.Value = value
		next.resolved[spec.Key] = setting
		assignField(&next, spec.Key, value)
	}
	urlSetting := next.resolved[AIEmbeddingsURLKey]
	aiAPIKeySetting := next.resolved[AIEmbeddingsAPIKeyKey]
	if aiAPIKeySetting.Source == SourceDB && next.AI.Embeddings.APIKey != "" &&
		(urlSetting.Source == SourceEnv || urlSetting.Source == SourceTOML) {
		return nil, fmt.Errorf("config %s cannot be stored in database while %s is managed by %s", AIEmbeddingsAPIKeyKey, AIEmbeddingsURLKey, urlSetting.Source)
	}
	if err := next.validate(); err != nil {
		return nil, err
	}
	return &next, nil
}

// Setting returns the resolved metadata (value, source, lock state) for key.
func (c *Config) Setting(key string) (ResolvedSetting, bool) {
	s, ok := c.resolved[key]
	return s, ok
}

// AllSettings returns all resolved settings in canonical schema order.
func (c *Config) AllSettings() []ResolvedSetting {
	out := make([]ResolvedSetting, 0, len(c.order))
	for _, k := range c.order {
		out = append(out, c.resolved[k])
	}
	return out
}

// EffectiveSettings returns all settings in schema order with the values the
// Instance runs with: after trimming and lower-casing, after S3 values are
// normalized, and after a Workspace's local root or S3 override loses to the
// other one from a higher layer. AllSettings keeps the values as written,
// which the Admin screens show; this is for `outpost config dump`.
//
// A Workspace map whose entries come from several layers is labelled with
// the highest of them.
func (c *Config) EffectiveSettings() []ResolvedSetting {
	effective := map[string]any{
		"server.public_url":            c.PublicURL,
		HTTPSEnforcementKey:            c.HTTPSEnforcement,
		"storage.backend":              c.StorageBackend,
		"log.level":                    c.LogLevel,
		"log.format":                   c.LogFormat,
		"auth.login_mode":              c.AuthLoginMode,
		"auth.registration_mode":       c.AuthRegistrationMode,
		"bootstrap.admin_email":        c.BootstrapAdminEmail,
		"bootstrap.admin_username":     c.BootstrapAdminUsername,
		"bootstrap.admin_display_name": c.BootstrapAdminDisplayName,
		"storage.s3.endpoint":          c.StorageS3.Endpoint,
		"storage.s3.region":            c.StorageS3.Region,
		"storage.s3.bucket":            c.StorageS3.Bucket,
		"storage.s3.prefix":            c.StorageS3.Prefix,
		SMTPHostKey:                    c.SMTP.Host,
		SMTPSecurityKey:                c.SMTP.Security,
		SMTPUsernameKey:                c.SMTP.Username,
		SMTPFromAddressKey:             c.SMTP.FromAddress,
		MetricsListenAddrKey:           c.Metrics.ListenAddr,
		AIEmbeddingsURLKey:             c.AI.Embeddings.URL,
		AIEmbeddingsModelFileKey:       c.AI.Embeddings.ModelFile,
		AIEmbeddingsModelKey:           c.AI.Embeddings.Model,
		MCPMaxTierKey:                  c.MCP.MaxTier,
		MobilePushContactEmailKey:      c.MobilePush.ContactEmail,
		MobilePushRelayURLKey:          c.MobilePush.RelayURL,
		MobilePushRelayCAFileKey:       c.MobilePush.RelayCAFile,
	}
	out := c.AllSettings()
	for i, s := range out {
		if v, ok := effective[s.Key]; ok {
			out[i].Value = v
			continue
		}
		switch s.Key {
		case "storage.workspace_local_roots":
			paths := make(map[string]string, len(c.workspaceLocalRoots))
			sources := make([]Source, 0, len(c.workspaceLocalRoots))
			for slug, root := range c.workspaceLocalRoots {
				paths[slug] = root.Path
				sources = append(sources, root.Source)
			}
			out[i].Value, out[i].Source = paths, highestSource(sources)
		case "storage.workspace_s3_overrides":
			buckets := make(map[string]string, len(c.workspaceS3Overrides))
			sources := make([]Source, 0, len(c.workspaceS3Overrides))
			for slug, rule := range c.workspaceS3Overrides {
				buckets[slug] = rule.Bucket
				sources = append(sources, rule.Source)
			}
			out[i].Value, out[i].Source = buckets, highestSource(sources)
		}
	}
	return out
}

func highestSource(sources []Source) Source {
	best := SourceDefault
	for _, src := range sources {
		switch {
		case src == SourceEnv:
			return SourceEnv
		case src == SourceTOML:
			best = SourceTOML
		case src == SourceDB && best == SourceDefault:
			best = SourceDB
		}
	}
	return best
}
