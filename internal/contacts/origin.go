package contacts

import (
	"errors"
	"fmt"
	"strings"
)

// ErrInvalidOrigin is returned when a Contact, Contact Group, or Address Book
// write receives a zero or otherwise invalid Origin. Every write must supply
// an explicit Origin constructed by one of the Origin* functions.
var ErrInvalidOrigin = errors.New("contacts: missing or invalid write origin")

// ErrMCPForbidden is returned when an OriginKindMCP write attempts a
// destructive operation disallowed for MCP clients (such as deleting a Contact
// Group or Address Book, merging Contacts, or permanently deleting a Contact
// without moving it to Contacts Trash).
var ErrMCPForbidden = errors.New("contacts: operation not permitted for MCP origin")

func mcpForbidden(reason string) error {
	return fmt.Errorf("%w: %s", ErrMCPForbidden, reason)
}

// OriginKind identifies which subsystem is performing a Contacts write.
// The zero value is invalid and rejected by every write method.
type OriginKind uint8

const (
	originInvalid OriginKind = iota

	// OriginKindUser is a User's direct create, edit, move, copy, merge, or
	// delete through the Contacts API. It enforces writable Address Books,
	// updates group memberships when a Contact is deleted, and enqueues
	// outbound provider sync pushes for synced Address Books.
	OriginKindUser

	// OriginKindDAV is an embedded CardDAV client PUT or DELETE. It enforces
	// writable Address Books, updates group memberships when a Contact is
	// deleted, and enqueues outbound provider sync pushes for synced Address Books.
	OriginKindDAV

	// OriginKindImport is a vCard import job or sync-conflict duplicate copy.
	// It enforces writable Address Books, updates group memberships when a
	// Contact is deleted, and enqueues outbound provider sync pushes for
	// synced Address Books.
	OriginKindImport

	// OriginKindProviderMirror is a provider sync pull, conflict overwrite
	// local mirror, or synced Address Book lifecycle change (follow, rename,
	// detach, disconnect, read-only update). It never echoes pushes back to
	// the provider, allows read-only and synced Address Books, preserves the
	// provider's raw vCard version, and leaves group card rewriting to the
	// provider's own group updates.
	OriginKindProviderMirror

	// OriginKindRepair is an idempotent internal startup or migration repair
	// pass (such as rewriting legacy CardDAV UIDs and Apple group member
	// references). It never enqueues outbound provider pushes, allows read-only
	// synced Address Books, never trashes on delete, and leaves group card
	// updates to the repair pass itself.
	OriginKindRepair

	// OriginKindMCP is an MCP client's create, edit, Contact Group create/edit,
	// or individual Contact soft-delete. It enforces writable Address Books,
	// updates group memberships when a Contact is deleted, enqueues outbound
	// provider sync pushes for synced Address Books, moves deleted individual
	// Contacts to restorable Contacts Trash, and rejects Contact Group deletion,
	// Address Book deletion, merges, and permanent Contact deletion.
	OriginKindMCP
)

// Origin describes why a Contacts write is happening and governs write side
// effects (provider outbox queueing, read-only and synced Address Book
// enforcement, native vCard conversion, and group membership cleanup on
// delete). Its zero value is invalid and rejected.
type Origin struct {
	kind   OriginKind
	userID string
}

// OriginUser builds the write Origin for a User's direct Contacts API write.
// userID must be non-empty.
func OriginUser(userID string) Origin {
	return Origin{
		kind:   OriginKindUser,
		userID: userID,
	}
}

// OriginDAV builds the write Origin for an embedded CardDAV PUT or DELETE.
func OriginDAV() Origin {
	return Origin{kind: OriginKindDAV}
}

// OriginImport builds the write Origin for a vCard import job or conflict-copy
// creation.
func OriginImport() Origin {
	return Origin{kind: OriginKindImport}
}

// OriginProviderMirror builds the write Origin for provider sync pulls,
// conflict resolution that mirrors remote or explicit-push state, and synced
// Address Book lifecycle updates.
func OriginProviderMirror() Origin {
	return Origin{kind: OriginKindProviderMirror}
}

// OriginRepair builds the write Origin for an idempotent internal startup or
// data repair pass.
func OriginRepair() Origin {
	return Origin{kind: OriginKindRepair}
}

// OriginMCP builds the write Origin for an MCP client's Contacts write.
// userID must be non-empty.
func OriginMCP(userID string) Origin {
	return Origin{
		kind:   OriginKindMCP,
		userID: userID,
	}
}

// Kind returns the Origin's kind (or 0 for an invalid zero Origin).
func (o Origin) Kind() OriginKind {
	return o.kind
}

// UserID returns the acting User ID for OriginKindUser and OriginKindMCP writes.
func (o Origin) UserID() string {
	return o.userID
}

// Validate rejects a zero or malformed Origin.
func (o Origin) Validate() error {
	switch o.kind {
	case OriginKindUser, OriginKindMCP:
		if strings.TrimSpace(o.userID) == "" {
			return ErrInvalidOrigin
		}
		return nil
	case OriginKindDAV, OriginKindImport, OriginKindProviderMirror, OriginKindRepair:
		return nil
	default:
		return ErrInvalidOrigin
	}
}

// PushesToProvider reports whether writes on synced Address Books with this
// Origin enqueue outbound provider sync pushes and convert new cards to the
// synced Address Book's native vCard version.
func (o Origin) PushesToProvider() bool {
	switch o.kind {
	case OriginKindUser, OriginKindDAV, OriginKindImport, OriginKindMCP:
		return true
	default:
		return false
	}
}

// AllowsReadOnlyAddressBook reports whether this Origin may write to an
// Address Book marked read_only or manage a synced Address Book directly.
func (o Origin) AllowsReadOnlyAddressBook() bool {
	return o.kind == OriginKindProviderMirror || o.kind == OriginKindRepair
}

// UpdatesGroupMembershipsOnDelete reports whether deleting a Contact with this
// Origin also rewrites Contact Groups in the same Address Book to drop the
// deleted Contact's UID. Provider mirrors and startup repairs leave group cards
// to their own explicit updates.
func (o Origin) UpdatesGroupMembershipsOnDelete() bool {
	return o.kind != OriginKindProviderMirror && o.kind != OriginKindRepair
}

// TrashesOnDelete reports whether deleting a Contact with this Origin moves it
// into restorable Contacts Trash instead of erasing it immediately.
func (o Origin) TrashesOnDelete() bool {
	return o.kind == OriginKindUser || o.kind == OriginKindDAV || o.kind == OriginKindMCP
}
