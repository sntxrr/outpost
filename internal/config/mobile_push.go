package config

import (
	"fmt"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode"
)

const (
	MobilePushEnabledKey      = "mobile_push.enabled"
	MobilePushContactEmailKey = "mobile_push.contact_email"
	MobilePushRelayURLKey     = "mobile_push.relay_url"
	MobilePushRelayCAFileKey  = "mobile_push.relay_ca_file"

	// DefaultMobilePushRelayURL is the compiled-in official Outpost Push Relay URL.
	DefaultMobilePushRelayURL = "https://push.outpost.tumbleweedlabs.com"

	// MaxMobilePushContactEmailLen matches wire.MaxContactEmailLen (RFC 5321).
	MaxMobilePushContactEmailLen = 254
)

// MobilePushSettings holds Instance configuration for zero-content mobile push
// delivery via the Outpost Push Relay.
type MobilePushSettings struct {
	Enabled      bool
	ContactEmail string
	RelayURL     string
	RelayCAFile  string
}

// UsingCustomRelay reports whether mobile_push.relay_url overrides the
// compiled-in official Push Relay URL.
func (s MobilePushSettings) UsingCustomRelay() bool {
	u := strings.TrimRight(strings.TrimSpace(s.RelayURL), "/")
	return u != "" && !strings.EqualFold(u, DefaultMobilePushRelayURL)
}

func mobilePushFields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             MobilePushEnabledKey,
			EnvVar:          "OUTPOST_MOBILE_PUSH_ENABLED",
			Type:            TypeBool,
			Default:         false,
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Deliver zero-content wake-up pings to the Outpost iOS and Android apps through the Push Relay. Off by default; setting true via environment or outpost.toml counts as explicit Admin consent and enrolls automatically on startup.",
		},
		{
			Key:             MobilePushContactEmailKey,
			EnvVar:          "OUTPOST_MOBILE_PUSH_CONTACT_EMAIL",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: false,
			Description:     "Optional contact email shared with the Push Relay operator for outage or policy updates (max 254 characters, no verification loop).",
		},
		{
			Key:             MobilePushRelayURLKey,
			EnvVar:          "OUTPOST_MOBILE_PUSH_RELAY_URL",
			Type:            TypeString,
			Default:         DefaultMobilePushRelayURL,
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "HTTPS base URL of the Push Relay service. Config/env only (omitted from Admin UI); accepts public, LAN/Tailscale, and loopback HTTPS addresses for self-hosted relays.",
		},
		{
			Key:             MobilePushRelayCAFileKey,
			EnvVar:          "OUTPOST_MOBILE_PUSH_RELAY_CA_FILE",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeInfra,
			RestartRequired: true,
			Description:     "Optional path to a PEM CA certificate bundle trusted when connecting to mobile_push.relay_url (for self-hosted or test Push Relays).",
		},
	}
}

func (s *MobilePushSettings) assign(key string, val any) bool {
	switch key {
	case MobilePushEnabledKey:
		s.Enabled = val.(bool)
	case MobilePushContactEmailKey:
		s.ContactEmail = val.(string)
	case MobilePushRelayURLKey:
		s.RelayURL = val.(string)
	case MobilePushRelayCAFileKey:
		s.RelayCAFile = val.(string)
	default:
		return false
	}
	return true
}

func (s *MobilePushSettings) validate() error {
	if strings.ContainsFunc(s.ContactEmail, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", MobilePushContactEmailKey)
	}
	email, err := ValidateMobilePushContactEmail(s.ContactEmail)
	if err != nil {
		return fmt.Errorf("config %s: %w", MobilePushContactEmailKey, err)
	}
	s.ContactEmail = email

	if strings.ContainsFunc(s.RelayURL, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", MobilePushRelayURLKey)
	}
	relayURL, err := ValidateMobilePushRelayURL(s.RelayURL)
	if err != nil {
		return fmt.Errorf("config %s: %w", MobilePushRelayURLKey, err)
	}
	s.RelayURL = relayURL

	if strings.ContainsFunc(s.RelayCAFile, unicode.IsControl) {
		return fmt.Errorf("config %s must not contain control characters", MobilePushRelayCAFileKey)
	}
	s.RelayCAFile = strings.TrimSpace(s.RelayCAFile)
	return nil
}

// ValidateMobilePushContactEmail validates and normalizes the optional Push
// Relay operator contact email. Blank input is valid and returns "".
func ValidateMobilePushContactEmail(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > MaxMobilePushContactEmailLen {
		return "", fmt.Errorf("contact email must be at most %d characters", MaxMobilePushContactEmailLen)
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c <= 0x20 || c >= 0x7f {
			return "", fmt.Errorf("contact email must be printable ASCII without whitespace")
		}
	}
	local, domain, ok := strings.Cut(trimmed, "@")
	if !ok || local == "" || domain == "" || strings.Contains(domain, "@") || !strings.Contains(domain, ".") {
		return "", fmt.Errorf("enter a valid email address or leave blank")
	}
	if strings.HasPrefix(domain, ".") || strings.HasSuffix(domain, ".") || strings.Contains(domain, "..") {
		return "", fmt.Errorf("enter a valid email address or leave blank")
	}
	return trimmed, nil
}

// ValidateMobilePushRelayURL validates and normalizes mobile_push.relay_url.
// It requires https:// with a valid host and no credentials, query, or
// fragment, and allows public, private/LAN/Tailscale, and loopback HTTPS hosts
// (matching mail endpoint flexibility for self-hosted relays).
func ValidateMobilePushRelayURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("must be a valid https:// URL")
	}
	if strings.ContainsFunc(trimmed, unicode.IsControl) || strings.Contains(trimmed, "#") {
		return "", fmt.Errorf("must be a valid https:// URL without control characters or fragments")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || !strings.EqualFold(u.Scheme, "https") || u.User != nil || u.Host == "" {
		return "", fmt.Errorf("must be a valid https:// URL without credentials")
	}
	if u.RawQuery != "" || u.ForceQuery {
		return "", fmt.Errorf("must not include a query string")
	}
	if u.Path != "" && u.Path != "/" {
		return "", fmt.Errorf("must not include a path prefix (Push Relay signs bare /v1/ paths)")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || len(host) > 253 {
		return "", fmt.Errorf("must include a valid host name or IP address")
	}
	if port := u.Port(); port != "" {
		n, perr := strconv.ParseUint(port, 10, 16)
		if perr != nil || n == 0 {
			return "", fmt.Errorf("port must be between 1 and 65535")
		}
	}
	if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
		if !ip.IsValid() || ip.Zone() != "" {
			return "", fmt.Errorf("invalid IP address %q", host)
		}
	} else {
		for _, r := range host {
			if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '.') {
				return "", fmt.Errorf("invalid host name %q", host)
			}
		}
	}
	u.Scheme = "https"
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return strings.TrimRight(u.String(), "/"), nil
}
