package version

// Version metadata for the Outpost Instance.
// ServerVersion may be overridden at build time via -ldflags.
var (
	ServerVersion       = "0.0.0-dev"
	APIVersion          = "1"
	MinClientAPIVersion = "1"
)

const (
	// MobileProtocolRevision is the current integer mobile protocol revision
	// implemented by this Instance (ADR-0037).
	MobileProtocolRevision = 1
	// MinMobileProtocolRevision is the lowest mobile protocol revision this
	// Instance still accepts before refusing with app_too_old.
	MinMobileProtocolRevision = 1
	// WarnMobileProtocolRevision is the warn-below revision advertised so the
	// mobile app can show an "update soon" notice one release ahead.
	WarnMobileProtocolRevision = 1
)

// MobileProtocolPolicy groups the server's current, minimum accepted, and
// warn-below mobile protocol revisions so tests can inject custom policies
// without mutating process globals.
type MobileProtocolPolicy struct {
	Current int
	Min     int
	Warn    int
}

// DefaultMobileProtocolPolicy returns the compiled-in mobile protocol policy.
func DefaultMobileProtocolPolicy() MobileProtocolPolicy {
	return MobileProtocolPolicy{
		Current: MobileProtocolRevision,
		Min:     MinMobileProtocolRevision,
		Warn:    WarnMobileProtocolRevision,
	}
}
