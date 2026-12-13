package mail

import (
	"context"
	"net"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2/imapclient"
)

// Each Mail Account talks to its mail server over at most two connections:
// the IDLE connection that watches INBOX (idle.go) and one command
// connection for everything else. The command slot is that second
// connection. Sync, flag write-back, on-demand body and part downloads,
// remote search, draft sync, OAuth checks, reconnects, the Sent copy and
// low-priority background archive backfill each take the slot before they
// dial and give it back after they log out, so they queue behind one another
// instead of opening more connections or failing.
//
// All normal callers (sync, on-demand opens, remote search, Outbox/Sent,
// draft sync, flag write-back, folder management, OAuth checks, connection
// tests, and reconnects) run at normal priority and take precedence over
// low-priority archive backfill. Normal-priority callers record themselves
// as waiting before blocking so a low-priority holder can yield immediately
// between work slices.
//
// Never take the slot while already holding it for the same account, and
// never wait on work that needs it while you hold it: that work would wait
// forever.

type commandSlotPriority uint8

const (
	commandSlotPriorityNormal commandSlotPriority = iota
	commandSlotPriorityLow
)

type commandSlotWaiter struct {
	granted chan struct{}
	active  bool
}

type commandSlot struct {
	mu          sync.Mutex
	held        bool
	highWaiters []*commandSlotWaiter
	lowWaiters  []*commandSlotWaiter
	// yieldCh is closed whenever len(highWaiters) > 0 and replaced with a fresh
	// open channel whenever len(highWaiters) returns to 0.
	yieldCh chan struct{}
}

func newCommandSlot() *commandSlot {
	return &commandSlot{
		yieldCh: make(chan struct{}),
	}
}

func (s *Service) commandSlotFor(accountID string) *commandSlot {
	if val, ok := s.commandSlots.Load(accountID); ok {
		return val.(*commandSlot)
	}
	slot := newCommandSlot()
	val, _ := s.commandSlots.LoadOrStore(accountID, slot)
	return val.(*commandSlot)
}

func (c *commandSlot) acquire(ctx context.Context, accountID string, priority commandSlotPriority, onWait func(string, commandSlotPriority)) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	c.mu.Lock()
	if !c.held {
		// Invariant: held == false implies both waiter queues are empty.
		c.held = true
		c.mu.Unlock()
		return c.makeRelease(), nil
	}

	w := &commandSlotWaiter{
		granted: make(chan struct{}),
		active:  true,
	}
	c.enqueueLocked(w, priority, false)
	c.mu.Unlock()

	if onWait != nil {
		onWait(accountID, priority)
	}

	for {
		select {
		case <-w.granted:
			if err := ctx.Err(); err != nil {
				c.release()
				return nil, err
			}
			if priority == commandSlotPriorityLow {
				c.mu.Lock()
				if len(c.highWaiters) > 0 {
					// A normal-priority caller queued after handoff and before
					// this goroutine resumed. Pass the slot directly to it and
					// keep our place at the front of the low-priority queue.
					c.releaseLocked()
					w = &commandSlotWaiter{
						granted: make(chan struct{}),
						active:  true,
					}
					c.enqueueLocked(w, commandSlotPriorityLow, true)
					c.mu.Unlock()
					continue
				}
				c.mu.Unlock()
			}
			return c.makeRelease(), nil
		case <-ctx.Done():
			c.mu.Lock()
			if w.active {
				c.removeWaiterLocked(w, priority)
				c.mu.Unlock()
				return nil, ctx.Err()
			}
			// releaseLocked already popped w and handed ownership to us; pass
			// the slot to the next waiter (or mark it free) before returning.
			c.releaseLocked()
			c.mu.Unlock()
			return nil, ctx.Err()
		}
	}
}

func (c *commandSlot) enqueueLocked(w *commandSlotWaiter, priority commandSlotPriority, front bool) {
	if priority == commandSlotPriorityLow {
		if front {
			c.lowWaiters = append(c.lowWaiters, nil)
			copy(c.lowWaiters[1:], c.lowWaiters)
			c.lowWaiters[0] = w
		} else {
			c.lowWaiters = append(c.lowWaiters, w)
		}
		return
	}
	c.highWaiters = append(c.highWaiters, w)
	if len(c.highWaiters) == 1 {
		close(c.yieldCh)
	}
}

func (c *commandSlot) removeWaiterLocked(w *commandSlotWaiter, priority commandSlotPriority) {
	w.active = false
	if priority == commandSlotPriorityLow {
		c.lowWaiters = deleteCommandSlotWaiter(c.lowWaiters, w)
		return
	}
	before := len(c.highWaiters)
	c.highWaiters = deleteCommandSlotWaiter(c.highWaiters, w)
	if before > 0 && len(c.highWaiters) == 0 {
		c.yieldCh = make(chan struct{})
	}
}

func deleteCommandSlotWaiter(waiters []*commandSlotWaiter, target *commandSlotWaiter) []*commandSlotWaiter {
	for i, w := range waiters {
		if w == target {
			copy(waiters[i:], waiters[i+1:])
			waiters[len(waiters)-1] = nil
			return waiters[:len(waiters)-1]
		}
	}
	return waiters
}

func (c *commandSlot) release() {
	c.mu.Lock()
	c.releaseLocked()
	c.mu.Unlock()
}

func (c *commandSlot) releaseLocked() {
	if len(c.highWaiters) > 0 {
		w := c.highWaiters[0]
		copy(c.highWaiters, c.highWaiters[1:])
		c.highWaiters[len(c.highWaiters)-1] = nil
		c.highWaiters = c.highWaiters[:len(c.highWaiters)-1]
		if len(c.highWaiters) == 0 {
			c.yieldCh = make(chan struct{})
		}
		w.active = false
		close(w.granted)
		return
	}
	if len(c.lowWaiters) > 0 {
		w := c.lowWaiters[0]
		copy(c.lowWaiters, c.lowWaiters[1:])
		c.lowWaiters[len(c.lowWaiters)-1] = nil
		c.lowWaiters = c.lowWaiters[:len(c.lowWaiters)-1]
		w.active = false
		close(w.granted)
		return
	}
	c.held = false
}

func (c *commandSlot) makeRelease() func() {
	var once sync.Once
	return func() {
		once.Do(c.release)
	}
}

func (c *commandSlot) hasHigherPriorityWaiter() bool {
	c.mu.Lock()
	waiting := len(c.highWaiters) > 0
	c.mu.Unlock()
	return waiting
}

func (c *commandSlot) isBusy() bool {
	c.mu.Lock()
	busy := c.held || len(c.highWaiters) > 0
	c.mu.Unlock()
	return busy
}

func (s *Service) allCommandSlotsBusy(accountIDs []string) bool {
	if len(accountIDs) == 0 {
		return false
	}
	for _, id := range accountIDs {
		val, ok := s.commandSlots.Load(id)
		if !ok {
			return false
		}
		if !val.(*commandSlot).isBusy() {
			return false
		}
	}
	return true
}

func (c *commandSlot) yieldNotify() <-chan struct{} {
	c.mu.Lock()
	ch := c.yieldCh
	c.mu.Unlock()
	return ch
}

// lowPriorityCommandSlot is a held low-priority command slot for one Mail
// Account. Release frees the slot (and stops account-removal tracking when
// acquired through acquireLowPriorityDialSlot); ShouldYield and YieldCh let
// the holder yield immediately between work slices whenever any normal-priority
// caller queues for the account.
type lowPriorityCommandSlot struct {
	slot    *commandSlot
	release func()
}

// Release frees the held command slot. Safe to call more than once.
func (l *lowPriorityCommandSlot) Release() {
	if l == nil || l.release == nil {
		return
	}
	l.release()
}

// ShouldYield reports whether any normal-priority caller is currently waiting
// for this account's command slot.
func (l *lowPriorityCommandSlot) ShouldYield() bool {
	if l == nil || l.slot == nil {
		return false
	}
	return l.slot.hasHigherPriorityWaiter()
}

// YieldCh returns a channel that is closed while any normal-priority caller is
// queued for this account's command slot, or closes as soon as one queues.
// Callers that wake on it should still check ShouldYield in case the waiter
// canceled before handoff.
func (l *lowPriorityCommandSlot) YieldCh() <-chan struct{} {
	if l == nil || l.slot == nil {
		return nil
	}
	return l.slot.yieldNotify()
}

// acquireCommandSlot waits for the account's command slot at normal priority.
// It records itself as a waiting normal-priority caller before blocking so any
// low-priority holder can yield between work slices. Normal-priority waiters
// get the slot in FIFO order ahead of low-priority waiters. It returns an error
// only when ctx ends first. Call release after the connection is closed.
func (s *Service) acquireCommandSlot(ctx context.Context, accountID string) (release func(), err error) {
	return s.acquireCommandSlotWithPriority(ctx, accountID, commandSlotPriorityNormal)
}

func (s *Service) acquireCommandSlotWithPriority(ctx context.Context, accountID string, priority commandSlotPriority) (release func(), err error) {
	slot := s.commandSlotFor(accountID)
	var onWait func(string, commandSlotPriority)
	if fn := s.onCommandSlotWait.Load(); fn != nil {
		onWait = *fn
	}
	return slot.acquire(ctx, accountID, priority, onWait)
}

// withCommandSlot runs fn while it holds the account's command slot at normal
// priority.
func (s *Service) withCommandSlot(ctx context.Context, accountID string, fn func() error) error {
	release, err := s.acquireCommandSlot(ctx, accountID)
	if err != nil {
		return err
	}
	defer release()
	return fn()
}

// markSyncDirty records that the server reported a change for the account
// (new mail, an expunge, a flag change) that the running or queued sync may
// have missed. finishAccountSync runs the sync again when it is set.
func (s *Service) markSyncDirty(accountID string) {
	s.syncDirty.Store(accountID, struct{}{})
}

// takeSyncDirty clears the account's dirty flag and reports whether it was set.
func (s *Service) takeSyncDirty(accountID string) bool {
	_, ok := s.syncDirty.LoadAndDelete(accountID)
	return ok
}

// logoutAndCloseIMAP logs out cleanly and waits for the server to close its
// end of the connection (bounded by conn's deadline) before closing the local
// socket. That ensures the server has freed the connection slot before the
// next command connection dials. The wait is bounded by timeout on its own,
// because the client clears the socket's read deadline after each reply, so a
// server that answers LOGOUT but keeps the socket open would otherwise hold
// the account's command slot forever.
func logoutAndCloseIMAP(client *imapclient.Client, conn net.Conn, timeout time.Duration) {
	if client == nil {
		return
	}
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if conn != nil {
		_ = conn.SetDeadline(time.Now().Add(timeout))
	}
	if err := client.Logout().Wait(); err == nil {
		wait := time.NewTimer(timeout)
		select {
		case <-client.Closed():
		case <-wait.C:
		}
		wait.Stop()
	}
	_ = client.Close()
}
