package dav

import (
	"context"
	"database/sql"
	"encoding/xml"
	"errors"
	"net/http"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const cardDAVNamespace = "urn:ietf:params:xml:ns:carddav"

func cardDAVProperty(name string, children ...Element) Element {
	return Element{XMLName: xml.Name{Space: cardDAVNamespace, Local: name}, Children: children}
}

func cardDAVError(status int, condition string, children ...Element) davFailure {
	return davFailure{status: status, condition: cardDAVProperty(condition, children...)}
}

// cardDAVRequest serves Address Books under /dav/<handle>/contacts/. It shares
// authentication, preconditions and report plumbing with CalDAV. Card writes
// use the same Contact and Contact Group writers as the browser.
type cardDAVRequest struct {
	calDAVRequest
}

func (d cardDAVRequest) serve(w http.ResponseWriter, r *http.Request) error {
	allow := "OPTIONS, PROPFIND"
	switch d.target.kind {
	case davAddressBookResource:
		allow += ", REPORT"
	case davCardResource:
		allow = "OPTIONS, PROPFIND, REPORT, GET, HEAD"
		if d.caller.canWrite {
			allow += ", PUT, DELETE"
		}
	}
	switch r.Method {
	case http.MethodOptions:
		if d.target.kind != davAddressBookHomeResource {
			book, err := d.addressBook(r.Context(), d.handler.store.Queries())
			if err != nil {
				return err
			}
			if book.ReadOnly {
				allow = strings.TrimSuffix(allow, ", PUT, DELETE")
			}
		}
		w.Header().Set("Allow", allow)
		w.WriteHeader(http.StatusNoContent)
		return nil
	case "PROPFIND":
		return d.propfind(w, r)
	case "REPORT":
		if d.target.kind != davAddressBookHomeResource {
			return d.report(w, r)
		}
	case http.MethodGet, http.MethodHead:
		if d.target.kind == davCardResource {
			return d.readCard(w, r)
		}
	case http.MethodPut, http.MethodDelete:
		if d.target.kind == davCardResource {
			if !d.caller.canWrite {
				return davFailure{status: http.StatusForbidden}
			}
			return d.writeCard(w, r)
		}
	}
	w.Header().Set("Allow", allow)
	return davFailure{status: http.StatusMethodNotAllowed}
}

func (d cardDAVRequest) addressBook(ctx context.Context, q *sqlcgen.Queries) (sqlcgen.AddressBook, error) {
	row, err := q.GetDAVAddressBook(ctx, sqlcgen.GetDAVAddressBookParams{
		WorkspaceID: d.caller.workspaceID, Slug: d.target.slug,
	})
	if err != nil && strings.Contains(err.Error(), "no such column: color") {
		legacy, legacyErr := q.GetDAVAddressBookLegacy(ctx, sqlcgen.GetDAVAddressBookLegacyParams{
			WorkspaceID: d.caller.workspaceID, Slug: d.target.slug,
		})
		if legacyErr != nil {
			return sqlcgen.AddressBook{}, legacyErr
		}
		return sqlcgen.AddressBook{
			ID:               legacy.ID,
			WorkspaceID:      legacy.WorkspaceID,
			Name:             legacy.Name,
			Slug:             legacy.Slug,
			DavRevision:      legacy.DavRevision,
			SyncConnectionID: legacy.SyncConnectionID,
			ReadOnly:         legacy.ReadOnly,
			DavExposed:       legacy.DavExposed,
			Color:            contacts.AddressBookPalette[0],
		}, nil
	}
	return row, err
}

// davAddressObject is the Contact or Contact Group stored at one member URL.
type davAddressObject struct {
	contact sqlcgen.Contact
	group   sqlcgen.ContactGroup
}

func (o davAddressObject) isGroup() bool { return o.group.ID != "" }

func (o davAddressObject) id() string {
	if o.isGroup() {
		return o.group.ID
	}
	return o.contact.ID
}

func (o davAddressObject) version() int64 {
	if o.isGroup() {
		return o.group.Version
	}
	return o.contact.Version
}

func (o davAddressObject) card() string {
	if o.isGroup() {
		return o.group.Card
	}
	return o.contact.Card
}

func (o davAddressObject) uid() string {
	if o.isGroup() {
		return o.group.Uid
	}
	return o.contact.Uid
}

func (o davAddressObject) name() string {
	if o.isGroup() {
		return contacts.DAVCardName(o.group.ID, o.group.DavName)
	}
	return contacts.DAVCardName(o.contact.ID, o.contact.DavName)
}

// The DAV ETag is the browser ETag, so both identify the same card version.
func (o davAddressObject) etag() string {
	return davAddressObjectETag(o.id(), o.version())
}

// davAddressObjectETag matches the browser ETag of the Contact or Contact
// Group the ID names, so listings and GET agree without loading the card.
func davAddressObjectETag(objectID string, version int64) string {
	if strings.HasPrefix(objectID, string(id.PrefixContactGroup)+"_") {
		return contacts.GroupETag(objectID, version)
	}
	return contacts.ContactETag(objectID, version)
}

// object returns the card at the request's member URL.
func (d cardDAVRequest) object(ctx context.Context, q *sqlcgen.Queries, bookID string) (davAddressObject, error) {
	return d.objectNamed(ctx, q, bookID, d.target.name)
}

func (d cardDAVRequest) objectNamed(ctx context.Context, q *sqlcgen.Queries, bookID, name string) (davAddressObject, error) {
	person, err := q.GetDAVContact(ctx, sqlcgen.GetDAVContactParams{
		WorkspaceID: d.caller.workspaceID, AddressBookID: bookID, Name: name,
	})
	if !errors.Is(err, sql.ErrNoRows) {
		return davAddressObject{contact: person}, err
	}
	group, err := q.GetDAVContactGroup(ctx, sqlcgen.GetDAVContactGroupParams{
		WorkspaceID: d.caller.workspaceID, AddressBookID: bookID, Name: name,
	})
	return davAddressObject{group: group}, err
}

// objectByID loads a card listed by a change or query row.
func (d cardDAVRequest) objectByID(ctx context.Context, q *sqlcgen.Queries, bookID, objectID string) (davAddressObject, error) {
	var out davAddressObject
	var err error
	if strings.HasPrefix(objectID, string(id.PrefixContactGroup)+"_") {
		out.group, err = q.GetContactGroup(ctx, sqlcgen.GetContactGroupParams{WorkspaceID: d.caller.workspaceID, ID: objectID})
		if err == nil && out.group.AddressBookID != bookID {
			err = sql.ErrNoRows
		}
	} else {
		out.contact, err = q.GetContact(ctx, sqlcgen.GetContactParams{WorkspaceID: d.caller.workspaceID, ID: objectID})
		if err == nil && out.contact.AddressBookID != bookID {
			err = sql.ErrNoRows
		}
	}
	return out, err
}

func addressBookETag(book sqlcgen.AddressBook) string {
	return calendar.CollectionETag(book.ID+"-dav", book.DavRevision)
}

func (d cardDAVRequest) checkCardDAVIf(r *http.Request, q *sqlcgen.Queries, book sqlcgen.AddressBook, current string) (bool, error) {
	self := State{ETag: current}
	if d.target.kind == davAddressBookResource && book.ID != "" {
		self.SyncToken = cardDAVSyncToken(book.ID, book.DavRevision)
	}
	return d.evaluateDAVIf(r, self, func(target davResource) (State, error) {
		return d.addressBookState(r.Context(), q, target, book)
	})
}

// checkReadCardDAVIf uses the same read snapshot as the property or report result.
// book must be the target Address Book when the request addresses one of its URLs.
func (d cardDAVRequest) checkReadCardDAVIf(r *http.Request, q *sqlcgen.Queries, book sqlcgen.AddressBook) error {
	if len(r.Header.Values("If")) == 0 {
		return nil
	}
	tag := ""
	if book.ID != "" {
		tag = addressBookETag(book)
	}
	if d.target.kind == davCardResource {
		object, err := d.object(r.Context(), q, book.ID)
		if err != nil {
			return err
		}
		tag = object.etag()
	}
	_, err := d.checkCardDAVIf(r, q, book, tag)
	return err
}

func (d cardDAVRequest) addressBookState(ctx context.Context, q *sqlcgen.Queries, target davResource, book sqlcgen.AddressBook) (State, error) {
	if target.kind != davAddressBookResource && target.kind != davCardResource {
		return State{}, sql.ErrNoRows
	}
	lookup := d
	lookup.target = target
	if target.slug != book.Slug || book.ID == "" {
		var err error
		book, err = lookup.addressBook(ctx, q)
		if err != nil {
			return State{}, err
		}
	}
	if target.kind == davAddressBookResource {
		return State{ETag: addressBookETag(book), SyncToken: cardDAVSyncToken(book.ID, book.DavRevision)}, nil
	}
	object, err := lookup.object(ctx, q, book.ID)
	if err != nil {
		return State{}, err
	}
	return State{ETag: object.etag()}, nil
}
