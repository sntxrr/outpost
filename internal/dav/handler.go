package dav

import (
	"context"
	"database/sql"
	"encoding/xml"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const (
	// RootPath is the root URL prefix for embedded CalDAV and CardDAV endpoints.
	RootPath = "/dav/"
	// ScopeDAV is the OAuth 2.0 scope required to access embedded CalDAV/CardDAV
	// with a Bearer token.
	ScopeDAV = "dav"

	calDAVNamespace     = "urn:ietf:params:xml:ns:caldav"
	maxDAVEventBytes    = 1 << 20
	maxDAVPropertyBytes = 64 << 10
)

const basicDAVChallenge = `Basic realm="Outpost DAV", charset="UTF-8"`
const bearerDAVChallenge = `Bearer realm="Outpost DAV"`

// davCompliance advertises WebDAV, CalDAV, CardDAV and RFC 6578 support.
const davCompliance = "1, calendar-access, addressbook, sync-collection"

// Credential describes a verified DAV App Password credential.
type Credential struct {
	AppPasswordID string
	UserID        string
	WorkspaceID   string
	CanWrite      bool
}

// Authenticator is the narrow authentication and write-authorization seam
// required by the embedded CalDAV/CardDAV server. It avoids coupling
// internal/dav to internal/auth.
type Authenticator interface {
	VerifyPassword(ctx context.Context, identifier, password string) (Credential, error)
	AuthenticateBearer(ctx context.Context, r *http.Request) (*authctx.Principal, error)
	DAVHandle(ctx context.Context, userID, workspaceID string) (string, error)
	AuthorizePasswordWriteTx(ctx context.Context, q *sqlcgen.Queries, cred Credential) (bool, error)
	AuthorizeBearerWriteTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error
}

// Options configures the embedded CalDAV and CardDAV Handler. All collaborators
// except Logger (which defaults to slog.Default), Tasks (optional; nil leaves
// _tasks hidden), VirtualCalendarPreferences (optional; nil leaves virtual
// calendars hidden), and Config (optional; nil disables Enforce-mode HTTPS
// checks in isolated unit tests) are required.
type Options struct {
	Store                      *db.Store
	Auth                       Authenticator
	Calendar                   *calendar.Service
	Contacts                   *contacts.Service
	Tasks                      *tasks.Service
	VirtualCalendarPreferences VirtualCalendarPreferencesFunc
	Config                     func() *config.Config
	Logger                     *slog.Logger
}

// Handler serves the embedded CalDAV and CardDAV HTTP protocol surface on top
// of Calendar, Contacts, Tasks, and a narrow Authenticator.
type Handler struct {
	store        *db.Store
	auth         Authenticator
	calendar     *calendar.Service
	contacts     *contacts.Service
	tasks        *tasks.Service
	virtualPrefs VirtualCalendarPreferencesFunc
	config       func() *config.Config
	logger       *slog.Logger
}

// NewHandler constructs an embedded CalDAV/CardDAV Handler with explicit typed
// dependencies.
func NewHandler(opts Options) (*Handler, error) {
	if opts.Store == nil {
		return nil, errors.New("dav: db store is required")
	}
	if opts.Auth == nil {
		return nil, errors.New("dav: authenticator is required")
	}
	if opts.Calendar == nil {
		return nil, errors.New("dav: calendar service is required")
	}
	if opts.Contacts == nil {
		return nil, errors.New("dav: contacts service is required")
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Handler{
		store:        opts.Store,
		auth:         opts.Auth,
		calendar:     opts.Calendar,
		contacts:     opts.Contacts,
		tasks:        opts.Tasks,
		virtualPrefs: opts.VirtualCalendarPreferences,
		config:       opts.Config,
		logger:       logger,
	}, nil
}

func isWellKnownDAVPath(path string) bool {
	return path == "/.well-known/caldav" || path == "/.well-known/carddav"
}

func redirectWellKnownDAV(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, RootPath, http.StatusTemporaryRedirect)
}

// Middleware routes /.well-known/caldav, /.well-known/carddav, /dav, and /dav/*
// before chi method dispatch so WebDAV methods stay on the DAV surface.
func Middleware(handlerFn func() *Handler) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case isWellKnownDAVPath(r.URL.Path):
				redirectWellKnownDAV(w, r)
			case r.URL.Path == "/dav" || strings.HasPrefix(r.URL.Path, RootPath):
				var h *Handler
				if handlerFn != nil {
					h = handlerFn()
				}
				if h == nil {
					if r.Method == http.MethodOptions {
						w.Header().Set("DAV", davCompliance)
					}
					w.Header().Set("Cache-Control", "private, no-store")
					w.Header().Set("X-Content-Type-Options", "nosniff")
					http.Error(w, http.StatusText(http.StatusServiceUnavailable), http.StatusServiceUnavailable)
					return
				}
				h.ServeHTTP(w, r)
			default:
				next.ServeHTTP(w, r)
			}
		})
	}
}

// ServeHTTP serves /.well-known/{caldav,carddav}, /dav, and /dav/* requests.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if isWellKnownDAVPath(r.URL.Path) {
		redirectWellKnownDAV(w, r)
		return
	}
	if !h.httpsAllowed(r) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.Error(w, "HTTPS is required", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodOptions {
		w.Header().Set("DAV", davCompliance)
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	h.serveDAV(w, r)
}

func (h *Handler) httpsAllowed(r *http.Request) bool {
	if h.config == nil {
		return true
	}
	cfg := h.config()
	if cfg == nil || !cfg.HTTPSEnforced() {
		return true
	}
	if cfg.InLimitedHTTPState() {
		return false
	}
	trusted := cfg.TrustedProxyPrefixes()
	return httpx.IsSecureRequest(r, trusted) || httpx.IsSameMachineLoopback(r, cfg.ParsedPublicURL(), trusted)
}

type davFailure struct {
	status    int
	condition Element
	reason    string
	cause     error
}

func (e davFailure) Error() string { return http.StatusText(e.status) }

func calDAVError(status int, condition string, children ...Element) davFailure {
	return davFailure{status: status, condition: calDAVProperty(condition, children...)}
}

func calDAVProperty(name string, children ...Element) Element {
	return Element{XMLName: xml.Name{Space: calDAVNamespace, Local: name}, Children: children}
}

type davIdentity struct {
	userID      string
	workspaceID string
	canWrite    bool
	basic       Credential
	bearer      *authctx.Principal
}

func (h *Handler) authenticateDAV(r *http.Request) (davIdentity, error) {
	if len(r.Header.Values("Authorization")) != 1 {
		return davIdentity{}, authctx.ErrUnauthenticated
	}
	if username, password, ok := r.BasicAuth(); ok {
		cred, err := h.auth.VerifyPassword(r.Context(), username, password)
		return davIdentity{userID: cred.UserID, workspaceID: cred.WorkspaceID, canWrite: cred.CanWrite, basic: cred}, err
	}
	p, err := h.auth.AuthenticateBearer(r.Context(), r)
	if err != nil {
		return davIdentity{}, err
	}
	if p == nil || p.AuthKind != authctx.AuthKindOAuthBearer {
		return davIdentity{}, authctx.ErrUnauthenticated
	}
	if !p.HasScope(ScopeDAV) {
		return davIdentity{}, davFailure{status: http.StatusForbidden}
	}
	return davIdentity{userID: p.UserID, workspaceID: p.WorkspaceID, canWrite: true, bearer: p}, nil
}

type davResource struct {
	href string
	kind davResourceKind
	slug string
	name string
}

type davResourceKind int

const (
	davRootResource davResourceKind = iota
	davPrincipalResource
	davHomeResource
	davCalendarResource
	davEventResource
	// CardDAV resources follow every CalDAV kind. The CardDAV handler
	// receives them before CalDAV method dispatch.
	davAddressBookHomeResource
	davAddressBookResource
	davCardResource
)

func (k davResourceKind) cardDAV() bool { return k >= davAddressBookHomeResource }

// PrincipalPath returns the stable DAV principal URL path for handle.
func PrincipalPath(handle string) string { return RootPath + url.PathEscape(handle) + "/" }

// CalendarHomePath returns the stable CalDAV calendar-home-set URL path for handle.
func CalendarHomePath(handle string) string { return PrincipalPath(handle) + "calendars/" }

// ContactsHomePath returns the stable CardDAV addressbook-home-set URL path for handle.
func ContactsHomePath(handle string) string { return PrincipalPath(handle) + "contacts/" }

// MemberSegment escapes a DAV collection member filename for use in a URL path.
func MemberSegment(name string) string { return url.PathEscape(name) }

// CalendarPath returns the stable CalDAV collection URL path for handle and slug.
func CalendarPath(handle, slug string) string { return davCalendarPath(handle, slug) }

func davCalendarPath(handle, slug string) string {
	return CalendarHomePath(handle) + url.PathEscape(slug) + "/"
}

func davAddressBookPath(handle, slug string) string {
	return ContactsHomePath(handle) + url.PathEscape(slug) + "/"
}

func parseDAVPath(escaped, handle string) (davResource, error) {
	missing := davFailure{status: http.StatusNotFound}
	if escaped == "/dav" || escaped == RootPath {
		return davResource{href: RootPath, kind: davRootResource}, nil
	}
	rest, ok := strings.CutPrefix(escaped, RootPath)
	if !ok {
		return davResource{}, missing
	}
	segments := strings.Split(strings.TrimSuffix(rest, "/"), "/")
	if len(segments) > 4 {
		return davResource{}, missing
	}
	for i, segment := range segments {
		value, err := url.PathUnescape(segment)
		if err != nil || value == "" || value == "." || value == ".." || strings.ContainsAny(value, "/\\") ||
			!utf8.ValidString(value) || strings.ContainsFunc(value, unicode.IsControl) {
			return davResource{}, missing
		}
		segments[i] = value
	}
	if segments[0] != handle || (len(segments) > 1 && segments[1] != "calendars" && segments[1] != "contacts") {
		return davResource{}, missing
	}
	if len(segments) > 1 && segments[1] == "contacts" {
		switch len(segments) {
		case 2:
			return davResource{href: ContactsHomePath(handle), kind: davAddressBookHomeResource}, nil
		case 3:
			return davResource{href: davAddressBookPath(handle, segments[2]), kind: davAddressBookResource, slug: segments[2]}, nil
		default:
			if strings.HasSuffix(rest, "/") {
				return davResource{}, missing
			}
			return davResource{href: davAddressBookPath(handle, segments[2]) + url.PathEscape(segments[3]), kind: davCardResource,
				slug: segments[2], name: segments[3]}, nil
		}
	}
	switch len(segments) {
	case 1:
		return davResource{href: PrincipalPath(handle), kind: davPrincipalResource}, nil
	case 2:
		return davResource{href: CalendarHomePath(handle), kind: davHomeResource}, nil
	case 3:
		return davResource{href: davCalendarPath(handle, segments[2]), kind: davCalendarResource, slug: segments[2]}, nil
	default:
		if strings.HasSuffix(rest, "/") {
			return davResource{}, missing
		}
		return davResource{href: davCalendarPath(handle, segments[2]) + url.PathEscape(segments[3]), kind: davEventResource,
			slug: segments[2], name: segments[3]}, nil
	}
}

func (h *Handler) serveDAV(w http.ResponseWriter, r *http.Request) {
	caller, err := h.authenticateDAV(r)
	if err != nil {
		var failure davFailure
		if errors.As(err, &failure) && failure.status == http.StatusForbidden {
			w.Header().Set("WWW-Authenticate", bearerDAVChallenge+`, error="insufficient_scope", scope="dav"`)
		}
		h.writeDAVError(w, r, err)
		return
	}
	handle, err := h.auth.DAVHandle(r.Context(), caller.userID, caller.workspaceID)
	if err != nil {
		h.writeDAVError(w, r, err)
		return
	}
	target, err := parseDAVPath(r.URL.EscapedPath(), handle)
	if err != nil {
		h.writeDAVError(w, r, err)
		return
	}
	request := calDAVRequest{handler: h, caller: caller, handle: handle, target: target}
	serve := request.serve
	if target.kind.cardDAV() {
		serve = cardDAVRequest{request}.serve
	}
	if err := serve(w, r); err != nil {
		h.writeDAVError(w, r, err)
	}
}

func (h *Handler) writeDAVError(w http.ResponseWriter, r *http.Request, err error) {
	var failure davFailure
	var problem *httpx.Problem
	switch {
	case errors.As(err, &problem) && problem.Status >= 400 && problem.Status < 500:
		// Shared Workspace writers report client errors as API problems.
		// DAV clients only receive the status.
		failure.status = problem.Status
	case errors.As(err, &failure):
		if failure.condition.XMLName.Local != "" {
			_ = WriteXML(w, failure.status, Property("error", failure.condition))
			return
		}
	case errors.Is(err, authctx.ErrUnauthenticated):
		failure.status = http.StatusUnauthorized
		w.Header().Add("WWW-Authenticate", basicDAVChallenge)
		challenge := bearerDAVChallenge
		if fields := strings.Fields(r.Header.Get("Authorization")); len(fields) != 0 && strings.EqualFold(fields[0], "Bearer") {
			challenge += `, error="invalid_token"`
		}
		w.Header().Add("WWW-Authenticate", challenge)
	case errors.Is(err, sql.ErrNoRows):
		failure.status = http.StatusNotFound
	default:
		failure.status = http.StatusInternalServerError
		if h.logger != nil {
			logging.FromContext(r.Context(), h.logger).ErrorContext(r.Context(), "DAV request failed", "error", err)
		}
	}
	http.Error(w, http.StatusText(failure.status), failure.status)
}

type calDAVRequest struct {
	handler *Handler
	caller  davIdentity
	handle  string
	target  davResource
}

func (d calDAVRequest) serve(w http.ResponseWriter, r *http.Request) error {
	virtual := d.isVirtualCalendar()
	allow := "OPTIONS, PROPFIND"
	if d.target.kind == davCalendarResource {
		allow += ", REPORT"
		if d.caller.canWrite && !virtual {
			allow += ", PROPPATCH"
		}
	}
	if d.target.kind == davEventResource {
		allow = "OPTIONS, PROPFIND, REPORT, GET, HEAD"
		if d.caller.canWrite && !virtual {
			allow += ", PUT, DELETE"
		}
	}
	switch r.Method {
	case http.MethodOptions:
		if virtual {
			if err := d.checkVirtualVisible(r.Context()); err != nil {
				return err
			}
		} else if d.target.kind >= davCalendarResource {
			cal, err := d.calendar(r.Context(), d.handler.store.Queries())
			if err != nil {
				return err
			}
			if cal.ReadOnly {
				allow = strings.TrimSuffix(allow, ", PUT, DELETE")
			}
		}
		w.Header().Set("Allow", allow)
		w.WriteHeader(http.StatusNoContent)
		return nil
	case "PROPFIND":
		return d.propfind(w, r)
	case "REPORT":
		if d.target.kind >= davCalendarResource {
			return d.report(w, r)
		}
	case "PROPPATCH":
		if d.target.kind == davCalendarResource {
			if virtual {
				if err := d.checkVirtualVisible(r.Context()); err != nil {
					return err
				}
				return davFailure{status: http.StatusForbidden}
			}
			if !d.caller.canWrite {
				return davFailure{status: http.StatusForbidden}
			}
			return d.proppatch(w, r)
		}
	case http.MethodGet, http.MethodHead:
		if d.target.kind == davEventResource {
			if virtual {
				return d.readVirtualEvent(w, r)
			}
			return d.readEvent(w, r)
		}
	case http.MethodPut, http.MethodDelete:
		if d.target.kind == davEventResource {
			if virtual {
				if err := d.checkVirtualVisible(r.Context()); err != nil {
					return err
				}
				return davFailure{status: http.StatusForbidden}
			}
			if !d.caller.canWrite {
				return davFailure{status: http.StatusForbidden}
			}
			return d.writeEvent(w, r)
		}
	}
	w.Header().Set("Allow", allow)
	return davFailure{status: http.StatusMethodNotAllowed}
}

func (d calDAVRequest) calendar(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.Calendar, error) {
	return q.GetDAVCalendar(ctx, sqlcgen.GetDAVCalendarParams{
		WorkspaceID: d.caller.workspaceID, Slug: d.target.slug,
	})
}

func readDAVBody(w http.ResponseWriter, r *http.Request, max int64) ([]byte, error) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	if err != nil {
		var oversized *http.MaxBytesError
		if errors.As(err, &oversized) {
			return nil, davFailure{status: http.StatusRequestEntityTooLarge}
		}
		return nil, davFailure{status: http.StatusBadRequest, reason: "read_body_failed", cause: err}
	}
	return raw, nil
}

func hasDAVMediaType(r *http.Request, types ...string) bool {
	kind, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err == nil {
		for _, want := range types {
			if kind == want {
				return true
			}
		}
	}
	return false
}
