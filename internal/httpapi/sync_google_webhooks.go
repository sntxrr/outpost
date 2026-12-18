package httpapi

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/syncconn"
)

const (
	// Senders of this many requests that match no open channel within the
	// window are refused until the window passes.
	googleWebhookFailures = 30
	googleWebhookWindow   = 10 * time.Minute
)

// registerGoogleWebhooks adds the notification endpoint. Notifications carry
// no content Outpost uses: the body is never read, and a verified
// notification only makes the account due for its normal incremental sync.
// The Workspace always comes from the stored channel, never the request.
//
// Explicitly exempt from Enforce-mode HTTPS refusal: Google webhook deliveries
// are authenticated via stored channel tokens rather than User credentials.
func registerGoogleWebhooks(root chi.Router, deps Dependencies) {
	limiter := auth.NewLoginRateLimiter(deps.Clock, auth.RateLimitConfig{
		MaxUserAttempts: googleWebhookFailures, MaxIPAttempts: googleWebhookFailures, Window: googleWebhookWindow,
	})
	root.Post(syncconn.GoogleWebhookPath, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if deps.SyncConn == nil || deps.SyncConn() == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		err := deps.SyncConn().AcceptGoogleNotification(r.Context(), r.Header)
		switch {
		case errors.Is(err, syncconn.ErrUnknownGoogleChannel):
			// Only misses count, and only after the check: a sender that
			// also forwards many stale channels (Google itself, or every
			// request behind one proxy) still reaches its live ones.
			ip := ClientInfoFromContext(r.Context()).IP
			if ok, retry := limiter.Check(ip); !ok {
				w.Header().Set("Retry-After", strconv.Itoa(int(retry/time.Second)))
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			limiter.RecordFailure(ip)
			w.WriteHeader(http.StatusNotFound)
		case err != nil:
			if deps.Logger != nil {
				deps.Logger.Error("google webhook notification failed", "error", err)
			}
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusOK)
		}
	})
}
