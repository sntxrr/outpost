package syncconn

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

func davFollowed(collection sqlcgen.DavCollection) bool {
	return collection.CalendarID.Valid || collection.AddressBookID.Valid
}

func davContacts(collection sqlcgen.DavCollection) bool {
	return collection.Pillar == string(providersync.PillarContacts)
}

// followDAVAddressBookTx creates the local mirror of a remote address book. It
// is read-only when the provider or the User does not allow changes, and its
// initial display color inherits any matching provider Mail Account's color in
// the same Workspace (or falls back to the next unused preset).
func (s *Service) followDAVAddressBookTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	bookID, err := id.New(id.PrefixAddressBook)
	if err != nil {
		return err
	}
	color, err := q.GetLinkedMailAccountColorForDAVConnection(ctx, sqlcgen.GetLinkedMailAccountColorForDAVConnectionParams{
		WorkspaceID:  collection.WorkspaceID,
		ConnectionID: collection.ConnectionID,
	})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err := s.contacts.CreateAddressBookWithColorTx(ctx, q, contacts.OriginProviderMirror(), collection.WorkspaceID, bookID, collection.RemoteName, color); err != nil {
		return err
	}
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	if _, err := q.LinkDAVAddressBook(ctx, sqlcgen.LinkDAVAddressBookParams{
		WorkspaceID:  collection.WorkspaceID,
		ID:           bookID,
		ConnectionID: sql.NullString{String: collection.ConnectionID, Valid: true},
		ReadOnly:     davReadOnly(collection, connectionReadOnly),
	}); err != nil {
		return err
	}
	_, err = q.FollowDAVAddressBookCollection(ctx, sqlcgen.FollowDAVAddressBookCollectionParams{
		WorkspaceID:   collection.WorkspaceID,
		ID:            collection.ID,
		AddressBookID: sql.NullString{String: bookID, Valid: true},
	})
	return err
}

// applyRemoteAddressBookNameTx follows the provider's Address Book name.
func (s *Service) applyRemoteAddressBookNameTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	if !collection.AddressBookID.Valid || collection.NamePreference || collection.RemoteName == "" {
		return nil
	}
	_, err := s.contacts.RenameAddressBookTx(ctx, q, contacts.OriginProviderMirror(), collection.WorkspaceID, collection.AddressBookID.String, collection.RemoteName)
	return err
}

// applyLinkedAddressBookColorsTx inherits a linked provider Mail Account's
// color onto followed Address Books of connectionID whose color has not been
// customized by the User (for OAuth providers like Google whose account email
// is learned during the first sync).
func (s *Service) applyLinkedAddressBookColorsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, connectionID string) error {
	color, err := q.GetLinkedMailAccountColorForDAVConnection(ctx, sqlcgen.GetLinkedMailAccountColorForDAVConnectionParams{
		WorkspaceID:  workspaceID,
		ConnectionID: connectionID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{
		WorkspaceID:  workspaceID,
		ConnectionID: connectionID,
	})
	if err != nil {
		return err
	}
	for _, c := range collections {
		if !c.AddressBookID.Valid || c.ColorPreference {
			continue
		}
		if _, err := s.contacts.UpdateAddressBookTx(ctx, q, contacts.OriginProviderMirror(), workspaceID, c.AddressBookID.String, contacts.AddressBookPatch{Color: &color}); err != nil {
			return err
		}
	}
	return nil
}

// davCardLocalID is the Contact or Contact Group a stored member points at.
func davCardLocalID(card sqlcgen.DavCard) string {
	switch {
	case card.Kind == "contact" && card.ContactID.Valid:
		return card.ContactID.String
	case card.Kind == "group" && card.GroupID.Valid:
		return card.GroupID.String
	}
	return ""
}

func (s *Service) applyFetchedAddressBookTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, item FetchedCollection) (string, error) {
	key := sqlcgen.SetDAVCollectionStateParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}
	if item.Err != nil {
		key.State, key.Detail = "error", item.Err.Error()
		return key.State, q.SetDAVCollectionState(ctx, key)
	}
	if item.Unchanged {
		return collection.State, nil
	}
	bookID := collection.AddressBookID.String
	cards, err := q.ListDAVCards(ctx, collection.ID)
	if err != nil {
		return "", err
	}
	stored := make(map[string]sqlcgen.DavCard, len(cards))
	live := 0
	for _, card := range cards {
		stored[card.Href] = card
		if davCardLocalID(card) != "" {
			live++
		}
	}
	pending, err := pendingPushes(ctx, q, collection.ID)
	if err != nil {
		return "", err
	}
	var removed []string
	if item.Full {
		present := make(map[string]bool, len(item.Members))
		for _, member := range item.Members {
			present[member.Href] = true
		}
		for href := range stored {
			if !present[href] {
				removed = append(removed, href)
			}
		}
	} else {
		for _, href := range item.Removed {
			if _, ok := stored[href]; ok {
				removed = append(removed, href)
			}
		}
	}
	// A previously populated Address Book that suddenly reports no cards
	// keeps its local copies until the User confirms.
	removedLive := 0
	for _, href := range removed {
		if davCardLocalID(stored[href]) != "" {
			removedLive++
		}
	}
	if live > 0 && removedLive == live && len(item.Objects) == 0 && !collection.AllowEmpty {
		key.State, key.Detail = StateEmptyGuard, "The provider unexpectedly reported this Address Book as empty. Local contacts were kept."
		return key.State, q.SetDAVCollectionState(ctx, key)
	}

	skipped := 0
	attached := make(map[string]bool)
	for _, object := range item.Objects {
		// A provider change to a card with an unsent local change is a
		// collision: the provider copy stays live and the local edit is kept.
		if settled, err := s.settleIncomingTx(ctx, q, collection, pending, object.Href, &object); settled || err != nil {
			if err != nil {
				return "", err
			}
			if kept, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: object.Href}); err == nil && davCardLocalID(kept) != "" {
				attached[davCardLocalID(kept)] = true
			}
			continue
		}
		ok, err := s.applyRemoteCardTx(ctx, q, collection, bookID, stored, object, attached, nil)
		if err != nil {
			return "", err
		}
		if !ok {
			skipped++
		}
		if err := refreshFetchedCardConflicts(ctx, q, collection.ID, object); err != nil {
			return "", err
		}
	}
	for _, href := range removed {
		card := stored[href]
		if settled, err := s.settleIncomingTx(ctx, q, collection, pending, href, nil); settled || err != nil {
			if err != nil {
				return "", err
			}
			continue
		}
		if err := q.DeleteDAVCard(ctx, sqlcgen.DeleteDAVCardParams{CollectionID: collection.ID, Href: href}); err != nil {
			return "", err
		}
		if err := refreshConflicts(ctx, q, collection.ID, href, "", "", ""); err != nil {
			return "", err
		}
		local := davCardLocalID(card)
		if local == "" || attached[local] {
			continue // A renamed member kept its Contact or Contact Group.
		}
		if err := s.removeSyncedCardTx(ctx, q, collection.WorkspaceID, card.Kind, local); err != nil {
			return "", err
		}
	}
	state, detail := "", ""
	if skipped > 0 {
		state, detail = "error", fmt.Sprintf("%d %s could not be imported and %s skipped.", skipped, plural(skipped, "card", "cards"), plural(skipped, "was", "were"))
	}
	if item.AfterApplyTx != nil {
		if err := item.AfterApplyTx(ctx, q); err != nil {
			return "", err
		}
	}
	return state, q.SaveDAVCollectionCursor(ctx, sqlcgen.SaveDAVCollectionCursorParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, SyncToken: item.Token, Ctag: item.CTag, State: state, Detail: detail,
	})
}

// refreshFetchedCardConflicts shows a fetched provider card in the open
// conflicts of its member, linked to the Contact or Contact Group that now
// mirrors it.
func refreshFetchedCardConflicts(ctx context.Context, q *sqlcgen.Queries, collectionID string, object providersync.Object) error {
	mirror, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collectionID, Href: object.Href})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return refreshConflicts(ctx, q, collectionID, object.Href, object.Data, object.ETag, davCardLocalID(mirror))
}

// removeSyncedCardTx deletes a mirrored Contact or Contact Group. Group cards
// are left as the provider sends them, so a removed Contact is not also
// rewritten out of its groups here; the provider's group update follows.
func (s *Service) removeSyncedCardTx(ctx context.Context, q *sqlcgen.Queries, workspace, kind, localID string) error {
	if kind == "group" {
		return s.contacts.DeleteContactGroupByIDTx(ctx, q, contacts.OriginProviderMirror(), workspace, localID)
	}
	return s.contacts.DeleteContactByIDTx(ctx, q, contacts.OriginProviderMirror(), workspace, localID)
}

func newSyncedCardID(restored *davCard, kind string, prefix id.Prefix) (string, error) {
	if restored != nil && restored.kind == kind && restored.id != "" {
		return restored.id, nil
	}
	return id.New(prefix)
}

// applyRemoteCardTx mirrors one fetched card. It returns false when the card
// could not be used. When restored is non-nil and matches the card's kind, a
// newly inserted row reuses restored.id instead of minting a fresh ID.
func (s *Service) applyRemoteCardTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, bookID string,
	stored map[string]sqlcgen.DavCard, object providersync.Object, attached map[string]bool, restored *davCard) (bool, error) {
	record := sqlcgen.UpsertDAVCardParams{CollectionID: collection.ID, Href: object.Href, Etag: object.ETag, Kind: "ignored"}
	entry, err := contacts.InspectDAV(object.Data)
	if err != nil {
		return false, q.UpsertDAVCard(ctx, record)
	}
	var projected contacts.GroupCard
	if entry.Group {
		if projected, err = contacts.InspectDAVGroup(entry.Card); err != nil {
			return false, q.UpsertDAVCard(ctx, record)
		}
	}
	workspace := collection.WorkspaceID
	var person sqlcgen.Contact
	var group sqlcgen.ContactGroup
	if previous, ok := stored[object.Href]; ok {
		switch local := davCardLocalID(previous); {
		case local == "":
		case previous.Kind == "group":
			group, err = q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: workspace, ID: local})
		default:
			person, err = q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: workspace, ID: local})
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	previousKind, previousID := "contact", person.ID
	if group.ID != "" {
		previousKind, previousID = "group", group.ID
	}
	if previousID != "" && attached[previousID] {
		return false, q.UpsertDAVCard(ctx, record) // Another member already claimed it.
	}
	if previousID == "" || contacts.NormalizeUID(person.Uid+group.Uid) != entry.UID {
		// Match by UID so a refreshed or renamed member keeps its identity.
		matchPerson, matchGroup, err := contacts.AddressObjectByUIDTx(ctx, q, workspace, bookID, entry.UID)
		if err != nil {
			return false, err
		}
		matched := matchPerson.ID + matchGroup.ID
		if matched != "" && attached[matched] {
			return false, q.UpsertDAVCard(ctx, record) // Two members share a UID.
		}
		if previousID != "" && previousID != matched {
			if err := s.removeSyncedCardTx(ctx, q, workspace, previousKind, previousID); err != nil {
				return false, err
			}
		}
		person, group = matchPerson, matchGroup
	}
	// A card that switched between a person and a group replaces the old row.
	if entry.Group && person.ID != "" {
		if err := s.contacts.DeleteContactTx(ctx, q, contacts.OriginProviderMirror(), person); err != nil {
			return false, err
		}
		person = sqlcgen.Contact{}
	}
	if !entry.Group && group.ID != "" {
		if err := s.contacts.DeleteContactGroupTx(ctx, q, contacts.OriginProviderMirror(), group); err != nil {
			return false, err
		}
		group = sqlcgen.ContactGroup{}
	}
	if entry.Group {
		group, err = s.upsertSyncedGroupTx(ctx, q, workspace, bookID, group, entry.Card, projected, restored)
		var problem *httpx.Problem
		if errors.As(err, &problem) {
			// Its UID clashes with another group. Imported groups may share a
			// name (migration 00031), so the name is never the cause.
			return false, q.UpsertDAVCard(ctx, record)
		}
		if err != nil {
			return false, err
		}
		attached[group.ID] = true
		record.Kind, record.GroupID = "group", sql.NullString{String: group.ID, Valid: true}
		return true, q.UpsertDAVCard(ctx, record)
	}
	if person.ID == "" {
		contactID, err := newSyncedCardID(restored, ItemContact, id.PrefixContact)
		if err != nil {
			return false, err
		}
		person, err = s.contacts.InsertContactTx(ctx, q, contacts.OriginProviderMirror(), workspace, bookID, contactID, entry.UID, "", entry.Card)
		if err != nil {
			return false, err
		}
	} else {
		if providersync.GoogleCardResource(object.Data) != "" {
			// Google has no field for some vCard properties; the Contact keeps
			// its own.
			if kept, err := contacts.InspectDAV(providersync.KeepUnmappedProperties(entry.Card, person.Card)); err == nil {
				entry = kept
			}
		}
		if person, err = s.contacts.ReplaceContactTx(ctx, q, contacts.OriginProviderMirror(), person, entry.Card); err != nil {
			return false, err
		}
	}
	attached[person.ID] = true
	record.Kind, record.ContactID = "contact", sql.NullString{String: person.ID, Valid: true}
	return true, q.UpsertDAVCard(ctx, record)
}

func (s *Service) upsertSyncedGroupTx(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string,
	current sqlcgen.ContactGroup, card string, projected contacts.GroupCard, restored *davCard) (sqlcgen.ContactGroup, error) {
	if current.ID == "" {
		groupID, err := newSyncedCardID(restored, ItemGroup, id.PrefixContactGroup)
		if err != nil {
			return current, err
		}
		return s.contacts.InsertContactGroupTx(ctx, q, contacts.OriginProviderMirror(), workspace, bookID, groupID, "", card, projected)
	}
	if current.Card == card {
		return current, nil
	}
	before, err := contacts.ParseGroupCard(current.Card)
	if err != nil {
		before = contacts.GroupCard{}
	}
	return s.contacts.UpdateContactGroupTx(ctx, q, contacts.OriginProviderMirror(), current, projected.Name, card,
		contacts.MemberDifference(projected.MemberUIDs, before.MemberUIDs), contacts.MemberDifference(before.MemberUIDs, projected.MemberUIDs))
}

// disconnectSyncedAddressBookTx keeps a mirrored Address Book as an ordinary
// writable one, or removes it with its Contacts and Contact Groups.
func (s *Service) disconnectSyncedAddressBookTx(ctx context.Context, q *sqlcgen.Queries, workspace, bookID string, keep bool) error {
	if keep {
		// Only the book changes: it turns writable and visible to native
		// CardDAV clients, which then read its Contacts as a new book. The
		// Contacts and Contact Groups themselves are untouched.
		return s.contacts.DetachSyncedAddressBookTx(ctx, q, contacts.OriginProviderMirror(), workspace, bookID)
	}
	return s.contacts.DeleteAddressBookTx(ctx, q, contacts.OriginProviderMirror(), workspace, bookID)
}
