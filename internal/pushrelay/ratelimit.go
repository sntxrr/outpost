package pushrelay

import (
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
)

const (
	// DefaultEnrollPerIPLimit is the default in-memory enroll burst per IP per hour.
	DefaultEnrollPerIPLimit = 5
	// DefaultEnrollPerSubnetLimit is the default in-memory enroll burst per IPv4 /24 or IPv6 /48 per hour.
	DefaultEnrollPerSubnetLimit = 20
	// DefaultEnrollWindow is the rolling window for enrollment IP/subnet rate limits.
	DefaultEnrollWindow = time.Hour

	// DefaultDevicePerMinute is the spec per-device burst limit (30/min).
	DefaultDevicePerMinute = 30
	// DefaultDevicePerDay is the spec per-device daily limit (500/day).
	DefaultDevicePerDay = 500

	// DefaultInstancePerMinute is the default per-Instance push burst limit.
	DefaultInstancePerMinute = 600
	// DefaultInstancePerDay is the default per-Instance daily push limit.
	DefaultInstancePerDay = 20000

	rateLimitSweepInterval = 5 * time.Minute
)

// EnrollRateLimitConfig configures the in-memory-only enrollment IP/subnet limiter.
type EnrollRateLimitConfig struct {
	PerIPLimit     int
	PerSubnetLimit int
	Window         time.Duration
}

// EnrollRateLimiter enforces in-memory-only sliding-window limits per client IP
// and per subnet (IPv4 /24, IPv6 /48). Client IPs are never logged or persisted.
type EnrollRateLimiter struct {
	clock          clock.Clock
	perIPLimit     int
	perSubnetLimit int
	window         time.Duration

	mu        sync.Mutex
	byIP      map[netip.Addr][]time.Time
	bySubnet  map[netip.Prefix][]time.Time
	lastSweep time.Time
}

// NewEnrollRateLimiter creates an in-memory IP/subnet enrollment rate limiter.
func NewEnrollRateLimiter(clk clock.Clock, cfg EnrollRateLimitConfig) *EnrollRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	perIP := cfg.PerIPLimit
	if perIP <= 0 {
		perIP = DefaultEnrollPerIPLimit
	}
	perSubnet := cfg.PerSubnetLimit
	if perSubnet <= 0 {
		perSubnet = DefaultEnrollPerSubnetLimit
	}
	win := cfg.Window
	if win <= 0 {
		win = DefaultEnrollWindow
	}
	return &EnrollRateLimiter{
		clock:          clk,
		perIPLimit:     perIP,
		perSubnetLimit: perSubnet,
		window:         win,
		byIP:           make(map[netip.Addr][]time.Time),
		bySubnet:       make(map[netip.Prefix][]time.Time),
		lastSweep:      clk.Now().UTC(),
	}
}

// Allow checks whether an enrollment request from remoteAddr is permitted.
// It never includes the IP address in any returned error.
func (l *EnrollRateLimiter) Allow(remoteAddr string) error {
	addr, ok := parseClientAddr(remoteAddr)
	if !ok {
		// Unparseable remote address falls into an unspecified bucket rather than failing open.
		addr = netip.IPv4Unspecified()
	}
	subnet := addrSubnet(addr)
	now := l.clock.Now().UTC()

	l.mu.Lock()
	defer l.mu.Unlock()

	if now.Sub(l.lastSweep) >= rateLimitSweepInterval {
		l.sweepLocked(now)
	}

	ipEvents := pruneWindow(l.byIP[addr], now, l.window)
	subnetEvents := pruneWindow(l.bySubnet[subnet], now, l.window)

	if len(ipEvents) >= l.perIPLimit {
		l.byIP[addr] = ipEvents
		l.bySubnet[subnet] = subnetEvents
		return &RateLimitError{
			Scope:      "enroll_ip",
			RetryAfter: retryAfterForOldest(ipEvents[0], now, l.window),
		}
	}
	if len(subnetEvents) >= l.perSubnetLimit {
		l.byIP[addr] = ipEvents
		l.bySubnet[subnet] = subnetEvents
		return &RateLimitError{
			Scope:      "enroll_subnet",
			RetryAfter: retryAfterForOldest(subnetEvents[0], now, l.window),
		}
	}

	l.byIP[addr] = append(ipEvents, now)
	l.bySubnet[subnet] = append(subnetEvents, now)
	return nil
}

func (l *EnrollRateLimiter) sweepLocked(now time.Time) {
	for k, ev := range l.byIP {
		pruned := pruneWindow(ev, now, l.window)
		if len(pruned) == 0 {
			delete(l.byIP, k)
		} else {
			l.byIP[k] = pruned
		}
	}
	for k, ev := range l.bySubnet {
		pruned := pruneWindow(ev, now, l.window)
		if len(pruned) == 0 {
			delete(l.bySubnet, k)
		} else {
			l.bySubnet[k] = pruned
		}
	}
	l.lastSweep = now
}

func parseClientAddr(raw string) (netip.Addr, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return netip.Addr{}, false
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Addr{}, false
	}
	return addr.Unmap(), true
}

func addrSubnet(addr netip.Addr) netip.Prefix {
	bits := 24
	if addr.Is6() {
		bits = 48
	}
	p, err := addr.Prefix(bits)
	if err != nil {
		return netip.PrefixFrom(addr, addr.BitLen())
	}
	return p.Masked()
}

// PushRateLimitConfig configures per-device and per-Instance send rate limits.
type PushRateLimitConfig struct {
	DevicePerMinute   int
	DevicePerDay      int
	InstancePerMinute int
	InstancePerDay    int
}

// PushRateLimiter enforces per-device (30/min, 500/day) and per-Instance
// sliding-window rate limits in memory using an injectable clock.
type PushRateLimiter struct {
	clock             clock.Clock
	devicePerMinute   int
	devicePerDay      int
	instancePerMinute int
	instancePerDay    int

	mu         sync.Mutex
	byDevice   map[string][]time.Time // keyed by token_hash
	byInstance map[string][]time.Time // keyed by relay_instance_id
	lastSweep  time.Time
}

// NewPushRateLimiter creates a per-device and per-Instance send rate limiter.
func NewPushRateLimiter(clk clock.Clock, cfg PushRateLimitConfig) *PushRateLimiter {
	if clk == nil {
		clk = clock.RealClock{}
	}
	dpm := cfg.DevicePerMinute
	if dpm <= 0 {
		dpm = DefaultDevicePerMinute
	}
	dpd := cfg.DevicePerDay
	if dpd <= 0 {
		dpd = DefaultDevicePerDay
	}
	ipm := cfg.InstancePerMinute
	if ipm <= 0 {
		ipm = DefaultInstancePerMinute
	}
	ipd := cfg.InstancePerDay
	if ipd <= 0 {
		ipd = DefaultInstancePerDay
	}
	return &PushRateLimiter{
		clock:             clk,
		devicePerMinute:   dpm,
		devicePerDay:      dpd,
		instancePerMinute: ipm,
		instancePerDay:    ipd,
		byDevice:          make(map[string][]time.Time),
		byInstance:        make(map[string][]time.Time),
		lastSweep:         clk.Now().UTC(),
	}
}

// Allow checks both per-Instance and per-device minute and daily limits before
// recording the send. Returns *RateLimitError with exact RetryAfter if blocked.
func (l *PushRateLimiter) Allow(relayInstanceID, tokenHash string) error {
	now := l.clock.Now().UTC()
	const dayWindow = 24 * time.Hour

	l.mu.Lock()
	defer l.mu.Unlock()

	if now.Sub(l.lastSweep) >= rateLimitSweepInterval {
		l.sweepLocked(now, dayWindow)
	}

	devEvents := pruneWindow(l.byDevice[tokenHash], now, dayWindow)
	instEvents := pruneWindow(l.byInstance[relayInstanceID], now, dayWindow)

	if rlErr := checkDualWindow(instEvents, now, l.instancePerMinute, l.instancePerDay, "instance"); rlErr != nil {
		l.byDevice[tokenHash] = devEvents
		l.byInstance[relayInstanceID] = instEvents
		return rlErr
	}
	if rlErr := checkDualWindow(devEvents, now, l.devicePerMinute, l.devicePerDay, "device"); rlErr != nil {
		l.byDevice[tokenHash] = devEvents
		l.byInstance[relayInstanceID] = instEvents
		return rlErr
	}

	l.byDevice[tokenHash] = append(devEvents, now)
	l.byInstance[relayInstanceID] = append(instEvents, now)
	return nil
}

func checkDualWindow(events24h []time.Time, now time.Time, perMin, perDay int, prefix string) *RateLimitError {
	if len(events24h) >= perDay {
		return &RateLimitError{
			Scope:      prefix + "_daily",
			RetryAfter: retryAfterForOldest(events24h[0], now, 24*time.Hour),
		}
	}
	cutoffMin := now.Add(-time.Minute)
	// events24h is sorted ascending; find first entry strictly after cutoffMin.
	idx := len(events24h)
	for i := len(events24h) - 1; i >= 0; i-- {
		if !events24h[i].After(cutoffMin) {
			break
		}
		idx = i
	}
	inMin := events24h[idx:]
	if len(inMin) >= perMin {
		return &RateLimitError{
			Scope:      prefix + "_minute",
			RetryAfter: retryAfterForOldest(inMin[0], now, time.Minute),
		}
	}
	return nil
}

func (l *PushRateLimiter) sweepLocked(now time.Time, window time.Duration) {
	for k, ev := range l.byDevice {
		pruned := pruneWindow(ev, now, window)
		if len(pruned) == 0 {
			delete(l.byDevice, k)
		} else {
			l.byDevice[k] = pruned
		}
	}
	for k, ev := range l.byInstance {
		pruned := pruneWindow(ev, now, window)
		if len(pruned) == 0 {
			delete(l.byInstance, k)
		} else {
			l.byInstance[k] = pruned
		}
	}
	l.lastSweep = now
}

func pruneWindow(events []time.Time, now time.Time, window time.Duration) []time.Time {
	cutoff := now.Add(-window)
	i := 0
	for i < len(events) && !events[i].After(cutoff) {
		i++
	}
	if i == 0 {
		return events
	}
	if i >= len(events) {
		return nil
	}
	remaining := make([]time.Time, len(events)-i)
	copy(remaining, events[i:])
	return remaining
}

func retryAfterForOldest(oldest, now time.Time, window time.Duration) time.Duration {
	wait := oldest.Add(window).Sub(now)
	if wait < time.Second {
		return time.Second
	}
	return wait
}
