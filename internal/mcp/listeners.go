package mcp

import (
	"context"
	"sync"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

type listenerCtxKey struct{}

func withListener(ctx context.Context, l *toolListListener) context.Context {
	return context.WithValue(ctx, listenerCtxKey{}, l)
}

func listenerFromContext(ctx context.Context) *toolListListener {
	if ctx == nil {
		return nil
	}
	l, _ := ctx.Value(listenerCtxKey{}).(*toolListListener)
	return l
}

// toolListListener tracks one open MCP 2026-07-28 subscriptions/listen stream
// that opted into toolsListChanged notifications.
type toolListListener struct {
	session       *sdkmcp.ServerSession
	cancel        context.CancelFunc
	principal     *authctx.Principal
	credID        string
	credKind      authctx.MCPCredentialKind
	oauthFamilyID string
	workspaceID   string

	// lastEffective is initialized on construction and thereafter owned solely
	// by this listener's pump goroutine.
	lastEffective auth.MCPPermissions

	ackOnce  sync.Once
	ackedCh  chan struct{}
	notifyCh chan struct{}
}

func newToolListListener(
	session *sdkmcp.ServerSession,
	cancel context.CancelFunc,
	principal *authctx.Principal,
	effective auth.MCPPermissions,
) *toolListListener {
	l := &toolListListener{
		session:       session,
		cancel:        cancel,
		principal:     principal,
		lastEffective: effective,
		ackedCh:       make(chan struct{}),
		notifyCh:      make(chan struct{}, 1),
	}
	if principal != nil {
		l.credID = principal.MCPCredentialID
		l.credKind = principal.MCPCredentialKind
		l.oauthFamilyID = principal.OAuthFamilyID
		l.workspaceID = principal.WorkspaceID
	}
	return l
}

func (l *toolListListener) markAcked() {
	l.ackOnce.Do(func() {
		close(l.ackedCh)
	})
}

func (l *toolListListener) signal() {
	select {
	case l.notifyCh <- struct{}{}:
	default:
	}
}

// listenerHub indexes open subscriptions/listen tool-change streams by
// credential, OAuth family, and Workspace so permission changes push targeted
// notifications and revocations/shutdown close streams immediately.
type listenerHub struct {
	mu            sync.Mutex
	closed        bool
	all           map[*toolListListener]struct{}
	byCred        map[string]map[*toolListListener]struct{}
	byWorkspace   map[string]map[*toolListListener]struct{}
	byOAuthFamily map[string]map[*toolListListener]struct{}
}

func newListenerHub() *listenerHub {
	return &listenerHub{
		all:           make(map[*toolListListener]struct{}),
		byCred:        make(map[string]map[*toolListListener]struct{}),
		byWorkspace:   make(map[string]map[*toolListListener]struct{}),
		byOAuthFamily: make(map[string]map[*toolListListener]struct{}),
	}
}

func (h *listenerHub) add(l *toolListListener) bool {
	if h == nil || l == nil {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return false
	}
	h.all[l] = struct{}{}
	addListenerIndex(h.byCred, l.credID, l)
	addListenerIndex(h.byWorkspace, l.workspaceID, l)
	addListenerIndex(h.byOAuthFamily, l.oauthFamilyID, l)
	return true
}

func (h *listenerHub) remove(l *toolListListener) {
	if h == nil || l == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.all, l)
	removeListenerIndex(h.byCred, l.credID, l)
	removeListenerIndex(h.byWorkspace, l.workspaceID, l)
	removeListenerIndex(h.byOAuthFamily, l.oauthFamilyID, l)
}

func (h *listenerHub) notifyCredential(credID string) {
	if h == nil || credID == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for l := range h.byCred[credID] {
		l.signal()
	}
}

func (h *listenerHub) notifyAll() {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for l := range h.all {
		l.signal()
	}
}

func (h *listenerHub) disconnectCredential(credID string) {
	if h == nil || credID == "" {
		return
	}
	cancels := h.collectCancels(func() map[*toolListListener]struct{} { return h.byCred[credID] })
	for _, cancel := range cancels {
		cancel()
	}
}

func (h *listenerHub) disconnectOAuthFamily(familyID string) {
	if h == nil || familyID == "" {
		return
	}
	cancels := h.collectCancels(func() map[*toolListListener]struct{} { return h.byOAuthFamily[familyID] })
	for _, cancel := range cancels {
		cancel()
	}
}

func (h *listenerHub) disconnectWorkspace(workspaceID string) {
	if h == nil || workspaceID == "" {
		return
	}
	cancels := h.collectCancels(func() map[*toolListListener]struct{} { return h.byWorkspace[workspaceID] })
	for _, cancel := range cancels {
		cancel()
	}
}

func (h *listenerHub) disconnectAccessTokens() {
	if h == nil {
		return
	}
	h.mu.Lock()
	var cancels []context.CancelFunc
	for l := range h.all {
		if l.credKind == authctx.MCPCredentialToken && l.cancel != nil {
			cancels = append(cancels, l.cancel)
		}
	}
	h.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (h *listenerHub) disconnectAll() {
	if h == nil {
		return
	}
	cancels := h.collectCancels(func() map[*toolListListener]struct{} { return h.all })
	for _, cancel := range cancels {
		cancel()
	}
}

func (h *listenerHub) shutdown() {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.closed = true
	cancels := make([]context.CancelFunc, 0, len(h.all))
	for l := range h.all {
		if l.cancel != nil {
			cancels = append(cancels, l.cancel)
		}
	}
	h.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (h *listenerHub) count() int {
	if h == nil {
		return 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.all)
}

func (h *listenerHub) collectCancels(pick func() map[*toolListListener]struct{}) []context.CancelFunc {
	h.mu.Lock()
	defer h.mu.Unlock()
	set := pick()
	if len(set) == 0 {
		return nil
	}
	cancels := make([]context.CancelFunc, 0, len(set))
	for l := range set {
		if l.cancel != nil {
			cancels = append(cancels, l.cancel)
		}
	}
	return cancels
}

func addListenerIndex(idx map[string]map[*toolListListener]struct{}, key string, l *toolListListener) {
	if key == "" {
		return
	}
	set := idx[key]
	if set == nil {
		set = make(map[*toolListListener]struct{})
		idx[key] = set
	}
	set[l] = struct{}{}
}

func removeListenerIndex(idx map[string]map[*toolListListener]struct{}, key string, l *toolListListener) {
	if key == "" {
		return
	}
	set := idx[key]
	if set == nil {
		return
	}
	delete(set, l)
	if len(set) == 0 {
		delete(idx, key)
	}
}
