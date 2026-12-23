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

	// DriveProtocolRevision is the current integer Outpost Drive protocol
	// revision implemented by this Instance (ADR-0039, parallel to ADR-0037).
	DriveProtocolRevision = 1
	// MinDriveProtocolRevision is the lowest Outpost Drive protocol revision
	// this Instance still accepts before refusing with app_too_old.
	MinDriveProtocolRevision = 1
	// WarnDriveProtocolRevision is the warn-below revision advertised so
	// Outpost Drive clients can show an "update soon" notice one release ahead.
	WarnDriveProtocolRevision = 1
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

// DriveProtocolPolicy groups the server's current, minimum accepted, and
// warn-below Outpost Drive protocol revisions so tests can inject custom
// policies without mutating process globals.
type DriveProtocolPolicy struct {
	Current int
	Min     int
	Warn    int
}

// DefaultDriveProtocolPolicy returns the compiled-in Outpost Drive protocol policy.
func DefaultDriveProtocolPolicy() DriveProtocolPolicy {
	return DriveProtocolPolicy{
		Current: DriveProtocolRevision,
		Min:     MinDriveProtocolRevision,
		Warn:    WarnDriveProtocolRevision,
	}
}
