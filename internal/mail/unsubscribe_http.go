package mail

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

const (
	// DefaultUnsubscribePostTimeout bounds one RFC 8058 one-click POST request.
	DefaultUnsubscribePostTimeout = 15 * time.Second
	// unsubscribePostUserAgent is fixed and non-identifying across all Instances.
	unsubscribePostUserAgent = "Outpost-Unsubscribe/1"
	// maxUnsubscribeResponseDrainBytes bounds how much response body we drain
	// before closing the connection.
	maxUnsubscribeResponseDrainBytes = 64 << 10
)

var (
	// ErrUnsubscribeBlocked means the target URL was not https:// or was
	// blocked by the SSRF-hardened outbound destination policy.
	ErrUnsubscribeBlocked = errors.New("unsubscribe destination blocked")
	// ErrUnsubscribeRedirect means the remote endpoint returned a 3xx redirect,
	// which RFC 8058 one-click POST refuses to follow.
	ErrUnsubscribeRedirect = errors.New("unsubscribe endpoint redirected")
	// ErrUnsubscribeTimeout means the outbound one-click POST timed out.
	ErrUnsubscribeTimeout = errors.New("unsubscribe request timed out")
	// ErrUnsubscribeHTTPStatus means the remote endpoint returned a non-2xx
	// (non-redirect) HTTP status code.
	ErrUnsubscribeHTTPStatus = errors.New("unsubscribe endpoint rejected request")
	// ErrUnsubscribeFailed covers other transport failures.
	ErrUnsubscribeFailed = errors.New("unsubscribe request failed")
)

// OneClickUnsubscribeClient executes RFC 8058 one-click HTTPS POST requests
// over Outpost's SSRF-hardened outbound policy with empty private-origin/host
// allowlists, https://-only enforcement, strict zero redirects, zero cookies /
// Authorization / Referer, fixed non-identifying User-Agent, keep-alives
// disabled, and bounded response drain.
type OneClickUnsubscribeClient struct {
	// Network supplies optional test DNS/Dial/RootCAs hooks. PrivateOrigins and
	// PrivateHosts are intentionally absent and never permitted.
	Network outbound.Network
	// Timeout bounds one request end-to-end. Zero uses DefaultUnsubscribePostTimeout.
	Timeout time.Duration
}

// Post sends the literal RFC 8058 one-click POST body ("List-Unsubscribe=One-Click")
// with Content-Type: application/x-www-form-urlencoded to rawURL.
//
// Any 2xx response returns nil. Any 3xx redirect, 4xx/5xx status, timeout,
// SSRF policy denial, or transport error returns a generic non-identifying
// error (never echoing the URL, tokens, or response body so Admin job logs
// remain free of Workspace content).
func (c OneClickUnsubscribeClient) Post(ctx context.Context, rawURL string) error {
	cleanURL, _, err := ValidateUnsubscribeHTTPSURL(rawURL)
	if err != nil {
		return ErrUnsubscribeBlocked
	}

	timeout := c.Timeout
	if timeout <= 0 {
		timeout = DefaultUnsubscribePostTimeout
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Construct an outbound policy with strictly empty PrivateOrigins and
	// PrivateHosts so Admin-approved private origins never weaken one-click
	// unsubscribe SSRF protection.
	policy := outbound.Policy{Network: c.Network}
	client := policy.Client()
	client.Timeout = timeout
	client.Jar = nil
	// RFC 8058 §3.1: strict zero redirects. Returning http.ErrUseLastResponse
	// prevents Go's net/http from following 3xx responses or rewriting POST to GET.
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, cleanURL, strings.NewReader(ListUnsubscribePostOneClick))
	if err != nil {
		return ErrUnsubscribeBlocked
	}
	req.Header = http.Header{
		"Content-Type": {"application/x-www-form-urlencoded"},
		"User-Agent":   {unsubscribePostUserAgent},
	}

	resp, err := client.Do(req)
	if err != nil {
		return classifyUnsubscribePostError(reqCtx, err)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxUnsubscribeResponseDrainBytes))
	_ = resp.Body.Close()

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return nil
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return fmt.Errorf("%w: HTTP %d", ErrUnsubscribeRedirect, resp.StatusCode)
	default:
		return fmt.Errorf("%w: HTTP %d", ErrUnsubscribeHTTPStatus, resp.StatusCode)
	}
}

func classifyUnsubscribePostError(ctx context.Context, err error) error {
	var netErr net.Error
	switch {
	case errors.Is(err, outbound.ErrDestination), errors.Is(err, outbound.ErrURL):
		return ErrUnsubscribeBlocked
	case errors.Is(ctx.Err(), context.DeadlineExceeded), errors.Is(err, context.DeadlineExceeded),
		errors.As(err, &netErr) && netErr.Timeout():
		return ErrUnsubscribeTimeout
	case errors.Is(ctx.Err(), context.Canceled), errors.Is(err, context.Canceled):
		return context.Canceled
	default:
		return ErrUnsubscribeFailed
	}
}

func (s *Service) executeOneClickUnsubscribePOST(ctx context.Context, rawURL string) error {
	return OneClickUnsubscribeClient{
		Network: s.providerNetwork,
		Timeout: DefaultUnsubscribePostTimeout,
	}.Post(ctx, rawURL)
}
