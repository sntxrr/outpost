package contacts_test

import (
	"context"
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestOriginMCPPropertiesAndValidation(t *testing.T) {
	t.Parallel()

	mcp := contacts.OriginMCP("usr_123")
	if mcp.Kind() != contacts.OriginKindMCP {
		t.Fatalf("Kind() = %v, want OriginKindMCP", mcp.Kind())
	}
	if mcp.UserID() != "usr_123" {
		t.Fatalf("UserID() = %q, want %q", mcp.UserID(), "usr_123")
	}
	if err := mcp.Validate(); err != nil {
		t.Fatalf("Validate() = %v, want nil", err)
	}
	if !mcp.TrashesOnDelete() {
		t.Fatal("TrashesOnDelete() = false, want true")
	}
	if !mcp.PushesToProvider() {
		t.Fatal("PushesToProvider() = false, want true")
	}
	if mcp.AllowsReadOnlyAddressBook() {
		t.Fatal("AllowsReadOnlyAddressBook() = true, want false")
	}
	if !mcp.UpdatesGroupMembershipsOnDelete() {
		t.Fatal("UpdatesGroupMembershipsOnDelete() = false, want true")
	}

	for _, bad := range []contacts.Origin{contacts.OriginMCP(""), contacts.OriginMCP("   ")} {
		if err := bad.Validate(); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("Validate(%+v) = %v, want ErrInvalidOrigin", bad, err)
		}
	}
}

func TestOriginMCPWriteTrashRestoreAndProviderPush(t *testing.T) {
	t.Parallel()

	for _, synced := range []bool{false, true} {
		mode := "local"
		if synced {
			mode = "synced"
		}
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			h := newHarness(t)
			ctx := t.Context()
			wsID := h.principal.WorkspaceID
			userOrigin := contacts.OriginUser(h.principal.UserID)
			mcpOrigin := contacts.OriginMCP(h.principal.UserID)

			var book sqlcgen.AddressBook
			if synced {
				book = h.createSyncedBook(t, h.principal, "carddav", "Synced "+mode, false)
			} else {
				book = h.createBook(t, h.principal, "Local "+mode)
			}
			roBook := h.createSyncedBook(t, h.principal, "carddav", "ReadOnly "+mode, true)

			// Read-only Address Book is rejected under OriginMCP.
			err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.CreateContactTx(ctx, q, mcpOrigin, wsID, roBook.ID, contacts.Edit{
					FirstName: strPtr("Blocked"),
				})
				return err
			})
			if err == nil {
				t.Fatal("expected error writing to read-only Address Book under OriginMCP")
			}

			// Create Contact and Contact Group under OriginMCP.
			h.outbox.reset()
			var ada sqlcgen.Contact
			var team sqlcgen.ContactGroup
			if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				var err error
				ada, err = h.svc.CreateContactTx(ctx, q, mcpOrigin, wsID, book.ID, contacts.Edit{
					FirstName: strPtr("Ada"),
					LastName:  strPtr("Lovelace"),
					Details: []contacts.Detail{
						{Line: -1, Kind: "EMAIL", Label: "work", Value: "ada@example.test"},
					},
				})
				if err != nil {
					return err
				}
				team, err = h.svc.CreateContactGroupTx(ctx, q, mcpOrigin, wsID, book.ID, contacts.GroupCreate{
					Name: "Engineers",
				})
				return err
			}); err != nil {
				t.Fatalf("create contact and group under OriginMCP: %v", err)
			}
			calls := h.outbox.snapshot()
			if len(calls) != 2 || calls[0].op != "contact_upsert" || calls[1].op != "group_upsert" {
				t.Fatalf("expected contact_upsert + group_upsert on OriginMCP create, got %+v", calls)
			}

			// Edit Contact and rename/update Contact Group membership under OriginMCP.
			h.outbox.reset()
			ada, err = h.svc.EditContact(ctx, h.principal, mcpOrigin, ada.ID, contacts.ContactETag(ada.ID, ada.Version), contacts.Edit{
				Organization: strPtr("Analytical Engines"),
			})
			if err != nil {
				t.Fatalf("EditContact under OriginMCP: %v", err)
			}
			team, err = h.svc.EditContactGroup(ctx, h.principal, mcpOrigin, team.ID, contacts.GroupETag(team.ID, team.Version), contacts.GroupEdit{
				Name:          strPtr("Core Engineers"),
				AddContactIDs: []string{ada.ID},
			})
			if err != nil {
				t.Fatalf("EditContactGroup under OriginMCP: %v", err)
			}
			if team.Name != "Core Engineers" {
				t.Fatalf("team.Name = %q, want %q", team.Name, "Core Engineers")
			}

			// Delete individual Contact under OriginMCP -> moves to restorable Contacts Trash,
			// updates group membership, and enqueues outbound provider delete.
			h.outbox.reset()
			if err := h.svc.DeleteContact(ctx, h.principal, mcpOrigin, ada.ID, contacts.ContactETag(ada.ID, ada.Version)); err != nil {
				t.Fatalf("DeleteContact under OriginMCP: %v", err)
			}
			calls = h.outbox.snapshot()
			hasContactDelete, hasGroupUpsert := false, false
			for _, c := range calls {
				if c.op == "contact_delete" && c.resourceID == ada.ID {
					hasContactDelete = true
				}
				if c.op == "group_upsert" && c.resourceID == team.ID {
					hasGroupUpsert = true
				}
			}
			if !hasContactDelete || !hasGroupUpsert {
				t.Fatalf("expected contact_delete + group_upsert on OriginMCP delete, got %+v", calls)
			}

			if _, err := h.svc.GetContact(ctx, wsID, ada.ID); err == nil {
				t.Fatal("expected deleted contact absent from live GetContact")
			}
			trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
			if err != nil || len(trash.Items) != 1 || trash.Items[0].ID != ada.ID {
				t.Fatalf("expected Ada in Contacts Trash, got %+v err=%v", trash.Items, err)
			}
			detail, err := h.svc.GetTrashContact(ctx, wsID, ada.ID)
			if err != nil || len(detail.Groups) != 1 || detail.Groups[0].ID != team.ID {
				t.Fatalf("expected former group snapshotted in Trash, got %+v err=%v", detail, err)
			}

			// User restores Ada from Contacts Trash -> Contact and group membership return cleanly.
			restored, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, ada.ID)
			if err != nil {
				t.Fatalf("RestoreTrashContact: %v", err)
			}
			if restored.FirstName != "Ada" || restored.Organization != "Analytical Engines" {
				t.Fatalf("unexpected restored contact: %+v", restored)
			}
			memberships, err := h.svc.ListContactMemberships(ctx, wsID, restored.ID, "", 20)
			if err != nil || len(memberships.Page.Items) != 1 || memberships.Page.Items[0].ID != team.ID {
				t.Fatalf("expected Ada restored into Core Engineers group, got %+v err=%v", memberships.Page.Items, err)
			}
			trashAfter, err := h.svc.ListTrash(ctx, wsID, "", 50)
			if err != nil || len(trashAfter.Items) != 0 {
				t.Fatalf("expected empty Trash after restore, got %+v err=%v", trashAfter.Items, err)
			}
		})
	}
}

func TestOriginMCPRejectsGroupDeleteAddressBookDeleteAndMerge(t *testing.T) {
	t.Parallel()

	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)
	mcpOrigin := contacts.OriginMCP(h.principal.UserID)

	book := h.createBook(t, h.principal, "Personal")
	var c1, c2 sqlcgen.Contact
	var grp sqlcgen.ContactGroup
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		c1, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("Grace")})
		if err != nil {
			return err
		}
		c2, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("Grace"), LastName: strPtr("Hopper")})
		if err != nil {
			return err
		}
		grp, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "VIP"})
		return err
	}); err != nil {
		t.Fatalf("seed contacts: %v", err)
	}

	h.outbox.reset()

	// Contact Group deletion is rejected across all service entry points.
	if err := h.svc.DeleteContactGroup(ctx, h.principal, mcpOrigin, grp.ID, contacts.GroupETag(grp.ID, grp.Version)); !errors.Is(err, contacts.ErrMCPForbidden) {
		t.Fatalf("DeleteContactGroup under OriginMCP: got %v, want ErrMCPForbidden", err)
	}
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactGroupTx(ctx, q, mcpOrigin, grp)
	})
	if !errors.Is(err, contacts.ErrMCPForbidden) {
		t.Fatalf("DeleteContactGroupTx under OriginMCP: got %v, want ErrMCPForbidden", err)
	}
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactGroupByIDTx(ctx, q, mcpOrigin, wsID, grp.ID)
	})
	if !errors.Is(err, contacts.ErrMCPForbidden) {
		t.Fatalf("DeleteContactGroupByIDTx under OriginMCP: got %v, want ErrMCPForbidden", err)
	}

	// Address Book deletion is rejected (would permanently remove contacts and groups).
	if err := h.svc.DeleteAddressBook(ctx, h.principal, mcpOrigin, book.ID); !errors.Is(err, contacts.ErrMCPForbidden) {
		t.Fatalf("DeleteAddressBook under OriginMCP: got %v, want ErrMCPForbidden", err)
	}
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteAddressBookTx(ctx, q, mcpOrigin, wsID, book.ID)
	})
	if !errors.Is(err, contacts.ErrMCPForbidden) {
		t.Fatalf("DeleteAddressBookTx under OriginMCP: got %v, want ErrMCPForbidden", err)
	}

	// MergeContacts is rejected (permanently retires duplicates without Trash).
	if _, err := h.svc.MergeContacts(ctx, h.principal, mcpOrigin, book.ID, contacts.MergeRequest{
		SurvivorID: c1.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: c1.ID, IfMatch: contacts.ContactETag(c1.ID, c1.Version)},
			{ID: c2.ID, IfMatch: contacts.ContactETag(c2.ID, c2.Version)},
		},
	}); !errors.Is(err, contacts.ErrMCPForbidden) {
		t.Fatalf("MergeContacts under OriginMCP: got %v, want ErrMCPForbidden", err)
	}

	// Verify nothing was deleted or pushed to outbox.
	if got := h.outbox.snapshot(); len(got) != 0 {
		t.Fatalf("expected 0 outbox calls after rejected MCP deletes, got %+v", got)
	}
	if _, err := h.svc.GetContact(ctx, wsID, c1.ID); err != nil {
		t.Fatalf("c1 missing after rejected MCP deletes: %v", err)
	}
	if _, err := h.svc.GetContact(ctx, wsID, c2.ID); err != nil {
		t.Fatalf("c2 missing after rejected MCP deletes: %v", err)
	}
	groups, err := h.svc.ListContactGroups(ctx, wsID, book.ID, "", 50)
	if err != nil || len(groups.Items) != 1 || groups.Items[0].ID != grp.ID {
		t.Fatalf("expected VIP group intact, got %+v err=%v", groups.Items, err)
	}
}
