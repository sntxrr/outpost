-- name: GetSyncConnectionKind :one
SELECT kind FROM sync_connections WHERE workspace_id = ? AND id = ?;

-- name: CreateDAVConnection :exec
INSERT INTO dav_connections (connection_id, provider, account_label, server_url, origin, auth_kind,
    oauth_application_id, credential_cipher, calendar_home_url, grant_read_only)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- Google Calendar accounts share the provider account tables with CalDAV.
-- name: GetDAVConnection :one
SELECT sc.id, sc.workspace_id, sc.kind, sc.state, sc.detail, sc.job_id, sc.last_success_at, sc.last_attempt_at,
    d.provider, d.account_label, d.server_url, d.origin, d.auth_kind, d.oauth_application_id,
    d.credential_cipher, d.calendar_home_url, d.addressbook_home_url, d.read_only, d.grant_read_only, d.contacts_scope_missing, sc.conflict_policy,
    u.id AS user_id, u.status AS user_status
FROM sync_connections sc
JOIN dav_connections d ON d.connection_id = sc.id
JOIN workspaces w ON w.id = sc.workspace_id
JOIN users u ON u.id = w.user_id
WHERE sc.workspace_id = ? AND sc.id = ? AND sc.kind IN ('caldav', 'google');

-- name: ListDAVConnections :many
SELECT sc.id, sc.kind, sc.state, sc.detail, sc.last_success_at, sc.job_id, j.status AS job_status,
    d.provider, d.account_label, d.origin, d.auth_kind, CAST(d.credential_cipher <> '' AS BOOLEAN) AS refreshable,
    d.read_only, d.grant_read_only, d.contacts_scope_missing, sc.conflict_policy, CAST(COALESCE(a.scopes, '') AS TEXT) AS oauth_scopes,
    (SELECT count(*) FROM dav_pushes p WHERE p.connection_id = sc.id) AS pending_changes,
    (SELECT count(*) FROM dav_pushes p WHERE p.connection_id = sc.id AND p.error <> '') AS failed_changes,
    (SELECT count(*) FROM sync_conflicts c WHERE c.connection_id = sc.id) AS conflicts
FROM sync_connections sc
JOIN dav_connections d ON d.connection_id = sc.id
LEFT JOIN jobs j ON j.id = sc.job_id AND j.workspace_id = sc.workspace_id
LEFT JOIN sync_oauth_applications a ON a.id = d.oauth_application_id
WHERE sc.workspace_id = sqlc.arg(workspace_id) AND sc.id > sqlc.arg(after_id)
ORDER BY sc.id LIMIT sqlc.arg(page_size);

-- name: UpdateDAVCredentials :exec
UPDATE dav_connections SET credential_cipher = sqlc.arg(credential_cipher),
    oauth_application_id = sqlc.arg(oauth_application_id), account_label = sqlc.arg(account_label),
    grant_read_only = sqlc.arg(grant_read_only)
WHERE connection_id = sqlc.arg(connection_id)
  AND connection_id IN (SELECT id FROM sync_connections WHERE workspace_id = sqlc.arg(workspace_id));

-- name: SetDAVAccountLabel :exec
UPDATE dav_connections SET account_label = ? WHERE connection_id = ?;

-- name: SetDAVCalendarHome :exec
UPDATE dav_connections SET calendar_home_url = ? WHERE connection_id = ?;

-- name: SetDAVAddressBookHome :exec
UPDATE dav_connections SET addressbook_home_url = ? WHERE connection_id = ?;

-- name: SetSyncConnectionState :exec
UPDATE sync_connections SET state = ?, detail = ? WHERE workspace_id = ? AND id = ?;

-- Polling skips connections that wait for the User to reauthorize them. A
-- connection with a local change due for upload is due at once. A Google
-- account with an unread webhook notification is due once the last attempt
-- is older than webhook_due_before.
-- name: ListDueDAVConnections :many
SELECT sc.id, sc.workspace_id, sc.last_attempt_at,
    CAST(EXISTS (SELECT 1 FROM dav_pushes p WHERE p.connection_id = sc.id AND p.next_attempt_at <= sqlc.arg(now))
        AS BOOLEAN) AS push_due,
    CAST(d.webhook_seq <> d.webhook_synced_seq AND sc.last_attempt_at <= sqlc.arg(webhook_due_before) AS BOOLEAN)
        AS webhook_due
FROM sync_connections sc
JOIN dav_connections d ON d.connection_id = sc.id
JOIN workspaces w ON w.id = sc.workspace_id
JOIN users u ON u.id = w.user_id
LEFT JOIN jobs j ON j.id = sc.job_id AND j.workspace_id = sc.workspace_id
WHERE sc.kind IN ('caldav', 'google') AND u.status = 'active' AND d.credential_cipher <> ''
    AND sc.state <> 'reauthorization_required'
    AND (sc.last_attempt_at <= sqlc.arg(due_before)
        OR EXISTS (SELECT 1 FROM dav_pushes p WHERE p.connection_id = sc.id AND p.next_attempt_at <= sqlc.arg(now))
        OR (d.webhook_seq <> d.webhook_synced_seq AND sc.last_attempt_at <= sqlc.arg(webhook_due_before)))
    AND coalesce(j.status, '') NOT IN ('queued', 'running')
ORDER BY sc.last_attempt_at, sc.id LIMIT 50;

-- name: UpsertDAVCollection :one
INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (connection_id, href) DO UPDATE SET
    remote_name = excluded.remote_name, remote_color = excluded.remote_color,
    remote_writable = excluded.remote_writable, available = TRUE
RETURNING *;

-- name: ListDAVCollections :many
SELECT * FROM dav_collections WHERE workspace_id = ? AND connection_id = ? ORDER BY remote_name, id;

-- name: ListDAVExposedCollectionIDs :many
SELECT dc.id FROM dav_collections dc
LEFT JOIN calendars c ON c.id = dc.calendar_id AND c.workspace_id = dc.workspace_id
LEFT JOIN address_books a ON a.id = dc.address_book_id AND a.workspace_id = dc.workspace_id
WHERE dc.workspace_id = ? AND dc.connection_id = ? AND (c.dav_exposed OR a.dav_exposed);

-- name: GetDAVCollection :one
SELECT * FROM dav_collections WHERE workspace_id = ? AND id = ?;

-- The followed collection a local change to a Calendar is sent to. An
-- account whose sign-in only grants reads never has one.
-- name: GetDAVCollectionForCalendar :one
SELECT * FROM dav_collections
WHERE dav_collections.workspace_id = ? AND dav_collections.calendar_id = ?
    AND NOT EXISTS (SELECT 1 FROM dav_connections d WHERE d.connection_id = dav_collections.connection_id AND d.grant_read_only);

-- name: GetDAVCollectionForAddressBook :one
SELECT * FROM dav_collections WHERE workspace_id = ? AND address_book_id = ?;

-- name: MarkDAVCollectionUnavailable :exec
UPDATE dav_collections SET available = FALSE WHERE workspace_id = ? AND id = ?;

-- name: FollowDAVCollection :one
UPDATE dav_collections SET calendar_id = sqlc.arg(calendar_id), sync_token = '', ctag = '', state = '', detail = '',
    name_preference = FALSE, color_preference = FALSE, allow_empty = FALSE
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: FollowDAVAddressBookCollection :one
UPDATE dav_collections SET address_book_id = sqlc.arg(address_book_id), sync_token = '', ctag = '', state = '',
    detail = '', name_preference = FALSE, color_preference = FALSE, allow_empty = FALSE
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: UnfollowDAVCollection :exec
UPDATE dav_collections SET calendar_id = NULL, address_book_id = NULL, sync_token = '', ctag = '', state = '', detail = '', allow_empty = FALSE
WHERE workspace_id = ? AND id = ?;

-- name: DeleteDAVCollection :exec
DELETE FROM dav_collections WHERE workspace_id = ? AND id = ?;

-- name: SaveDAVCollectionCursor :exec
UPDATE dav_collections SET sync_token = ?, ctag = ?, state = ?, detail = ?, allow_empty = FALSE
WHERE workspace_id = ? AND id = ?;

-- name: SetDAVCollectionState :exec
UPDATE dav_collections SET state = ?, detail = ? WHERE workspace_id = ? AND id = ?;

-- name: AllowDAVCollectionEmpty :exec
UPDATE dav_collections SET allow_empty = TRUE WHERE workspace_id = ? AND id = ?;

-- name: SetDAVCollectionPreferences :exec
UPDATE dav_collections SET name_preference = name_preference OR sqlc.arg(name_preference),
    color_preference = color_preference OR sqlc.arg(color_preference)
WHERE workspace_id = sqlc.arg(workspace_id) AND calendar_id = sqlc.arg(calendar_id);

-- name: SetDAVAddressBookColorPreference :exec
UPDATE dav_collections SET color_preference = TRUE
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id);

-- name: SetSyncedCalendarDisplay :one
UPDATE calendars SET name = sqlc.arg(name), color = sqlc.arg(color), version = version + 1
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: LinkDAVCalendar :one
UPDATE calendars SET sync_connection_id = sqlc.arg(connection_id), read_only = sqlc.arg(read_only), dav_exposed = FALSE,
    color = sqlc.arg(color)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: LinkDAVAddressBook :one
UPDATE address_books SET sync_connection_id = sqlc.arg(connection_id), read_only = sqlc.arg(read_only), dav_exposed = FALSE
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: GetLinkedMailAccountColorForDAVConnection :one
SELECT CAST(lower(m.color) AS TEXT) AS color
FROM dav_connections d
JOIN mail_accounts m ON m.workspace_id = sqlc.arg(workspace_id)
WHERE d.connection_id = sqlc.arg(connection_id)
  AND trim(d.account_label) <> ''
  AND lower(trim(m.email)) = lower(trim(d.account_label))
  AND (
      lower(m.provider) = lower(d.provider)
      OR (lower(d.provider) = 'google' AND lower(m.provider) = 'gmail')
  )
  AND m.color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'
ORDER BY m.sort_position, m.id
LIMIT 1;

-- name: SetSyncedAddressBookName :exec
UPDATE address_books SET name = sqlc.arg(name) WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- Keeping copies turns a mirrored Address Book into an ordinary local one.
-- name: DetachSyncedAddressBook :exec
UPDATE address_books SET sync_connection_id = NULL, read_only = FALSE WHERE workspace_id = ? AND id = ?;

-- name: DeleteAddressBook :exec
DELETE FROM address_books WHERE workspace_id = ? AND id = ?;

-- name: CountSyncConnectionContacts :one
SELECT count(*) FROM contacts p
JOIN address_books a ON a.id = p.address_book_id AND a.workspace_id = p.workspace_id
WHERE a.workspace_id = ? AND a.sync_connection_id = ?;

-- name: CountAddressBookContacts :one
SELECT count(*) FROM contacts WHERE workspace_id = ? AND address_book_id = ?;

-- name: ListSyncConnectionAddressBooks :many
SELECT * FROM address_books WHERE workspace_id = ? AND sync_connection_id = ? ORDER BY id;

-- name: ListAddressBookContactIDs :many
SELECT id FROM contacts WHERE workspace_id = ? AND address_book_id = ? ORDER BY id;

-- name: ListAddressBookGroupIDs :many
SELECT id FROM contact_groups WHERE workspace_id = ? AND address_book_id = ? ORDER BY id;

-- name: ListDAVCards :many
SELECT * FROM dav_cards WHERE collection_id = ?;

-- name: UpsertDAVCard :exec
INSERT INTO dav_cards (collection_id, href, etag, kind, contact_id, group_id) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (collection_id, href) DO UPDATE SET etag = excluded.etag, kind = excluded.kind,
    contact_id = excluded.contact_id, group_id = excluded.group_id;

-- name: DeleteDAVCard :exec
DELETE FROM dav_cards WHERE collection_id = ? AND href = ?;

-- name: DeleteDAVCards :exec
DELETE FROM dav_cards WHERE collection_id = ?;

-- name: ListDAVObjects :many
SELECT * FROM dav_objects WHERE collection_id = ?;

-- name: GetDAVObject :one
SELECT * FROM dav_objects WHERE collection_id = ? AND href = ?;

-- name: GetDAVObjectForEvent :one
SELECT * FROM dav_objects WHERE collection_id = ? AND event_id = ? AND kind = 'event' LIMIT 1;

-- name: SetDAVConnectionReadOnly :exec
UPDATE dav_connections SET read_only = sqlc.arg(read_only)
WHERE connection_id = sqlc.arg(connection_id)
  AND connection_id IN (SELECT id FROM sync_connections WHERE workspace_id = sqlc.arg(workspace_id));

-- name: SetDAVCollectionReadOnly :one
UPDATE dav_collections SET read_only = sqlc.arg(read_only)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) RETURNING *;

-- name: SetCalendarReadOnly :one
UPDATE calendars SET read_only = sqlc.arg(read_only), version = version + 1
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND read_only <> sqlc.arg(read_only) RETURNING *;

-- name: SetAddressBookReadOnly :one
UPDATE address_books SET read_only = sqlc.arg(read_only)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND read_only <> sqlc.arg(read_only) RETURNING *;

-- Exposure decides whether native DAV clients see the collection. It is
-- separate from read_only: a hidden collection still syncs with its provider.
-- name: SetCalendarDAVExposed :one
UPDATE calendars SET dav_exposed = sqlc.arg(dav_exposed), version = version + 1
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND dav_exposed <> sqlc.arg(dav_exposed) RETURNING *;

-- name: SetAddressBookDAVExposed :one
UPDATE address_books SET dav_exposed = sqlc.arg(dav_exposed)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id) AND dav_exposed <> sqlc.arg(dav_exposed) RETURNING *;

-- name: GetDAVCardForItem :one
SELECT * FROM dav_cards WHERE collection_id = sqlc.arg(collection_id) AND kind = sqlc.arg(kind)
    AND (contact_id = sqlc.arg(item_id) OR group_id = sqlc.arg(item_id))
LIMIT 1;

-- name: GetDAVCard :one
SELECT * FROM dav_cards WHERE collection_id = ? AND href = ?;

-- name: GetContactCardByUID :one
SELECT card FROM contacts WHERE workspace_id = ? AND address_book_id = ? AND uid = ? LIMIT 1;

-- An account is read only when the User made it so, or when a Google
-- account only granted reading.
-- name: GetDAVConnectionReadOnly :one
SELECT CAST(d.read_only OR d.grant_read_only AS BOOLEAN) AS read_only
FROM dav_connections d
WHERE d.connection_id = ?;

-- name: GetDAVPush :one
SELECT * FROM dav_pushes WHERE collection_id = ? AND href = ?;

-- name: GetDAVPushForEvent :one
SELECT * FROM dav_pushes WHERE workspace_id = ? AND event_id = ? AND item_kind = 'event' ORDER BY updated_at DESC LIMIT 1;

-- name: GetCollectionPushForEvent :one
SELECT * FROM dav_pushes WHERE collection_id = ? AND event_id = ? AND item_kind = 'event' LIMIT 1;

-- name: GetCollectionPushForItem :one
SELECT * FROM dav_pushes WHERE collection_id = sqlc.arg(collection_id) AND item_kind = sqlc.arg(item_kind)
    AND event_id = sqlc.arg(item_id) LIMIT 1;

-- name: UpsertDAVPush :exec
INSERT INTO dav_pushes (collection_id, href, workspace_id, connection_id, item_kind, event_id, op, base_etag, ical, summary,
    next_attempt_at, updated_at)
VALUES (sqlc.arg(collection_id), sqlc.arg(href), sqlc.arg(workspace_id), sqlc.arg(connection_id), sqlc.arg(item_kind), sqlc.arg(event_id),
    sqlc.arg(op), sqlc.arg(base_etag), sqlc.arg(ical), sqlc.arg(summary), sqlc.arg(now), sqlc.arg(now))
ON CONFLICT (collection_id, href) DO UPDATE SET item_kind = excluded.item_kind, event_id = excluded.event_id, op = excluded.op, ical = excluded.ical,
    summary = excluded.summary, revision = dav_pushes.revision + 1, attempts = 0, overrides = 0, error = '',
    next_attempt_at = excluded.next_attempt_at, updated_at = excluded.updated_at;

-- Contacts go before Contact Groups, so a group's new members exist on the
-- provider when the group reaches it.
-- name: NextDuePush :one
SELECT * FROM dav_pushes WHERE connection_id = ? AND next_attempt_at <= ?
ORDER BY item_kind = 'group', updated_at, collection_id, href LIMIT 1;

-- name: ListDueDAVPushes :many
SELECT * FROM dav_pushes WHERE connection_id = ? AND next_attempt_at <= ?;

-- name: CountFailedDAVPushes :one
SELECT count(*) FROM dav_pushes WHERE connection_id = ? AND error <> '';

-- name: ListCollectionPushes :many
SELECT * FROM dav_pushes WHERE collection_id = ?;

-- name: DeleteDAVPush :exec
DELETE FROM dav_pushes WHERE collection_id = ? AND href = ?;

-- name: DeleteDAVPushRevision :execrows
DELETE FROM dav_pushes WHERE collection_id = ? AND href = ? AND revision = ?;

-- name: MoveDAVPush :execrows
-- Moves a change to the member URL its provider assigned. A change already
-- queued there stays, and the moved one is dropped: no row moves.
UPDATE OR IGNORE dav_pushes SET href = sqlc.arg(new_href)
WHERE collection_id = sqlc.arg(collection_id) AND href = sqlc.arg(old_href);

-- name: MarkDAVPushCreateSent :exec
UPDATE dav_pushes SET create_sent = TRUE WHERE collection_id = ? AND href = ?;

-- name: RebaseDAVPush :exec
UPDATE dav_pushes SET base_etag = ?, attempts = 0, error = '' WHERE collection_id = ? AND href = ?;

-- name: FailDAVPush :exec
UPDATE dav_pushes SET attempts = attempts + 1, error = ?, next_attempt_at = ?
WHERE collection_id = ? AND href = ? AND revision = ?;

-- name: RetryDAVPushes :exec
UPDATE dav_pushes SET next_attempt_at = sqlc.arg(now) WHERE connection_id = sqlc.arg(connection_id) AND next_attempt_at > sqlc.arg(now);

-- name: DeleteCollectionPushes :exec
DELETE FROM dav_pushes WHERE collection_id = ?;

-- name: CreateSyncConflict :exec
INSERT INTO sync_conflicts (id, workspace_id, connection_id, collection_id, href, item_kind, event_id, summary, reason, detail,
    local_op, local_ical, remote_ical, remote_etag, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: ListSyncConflicts :many
SELECT * FROM sync_conflicts WHERE workspace_id = sqlc.arg(workspace_id) AND connection_id = sqlc.arg(connection_id)
    AND id > sqlc.arg(after_id)
ORDER BY id LIMIT sqlc.arg(page_size);

-- name: GetSyncConflict :one
SELECT * FROM sync_conflicts WHERE workspace_id = ? AND id = ?;

-- name: DeleteSyncConflict :exec
DELETE FROM sync_conflicts WHERE workspace_id = ? AND id = ?;

-- name: DeleteSyncConflictsThrough :execrows
DELETE FROM sync_conflicts WHERE workspace_id = sqlc.arg(workspace_id) AND connection_id = sqlc.arg(connection_id)
    AND id <= sqlc.arg(through_id);

-- A later sync changed the provider copy behind open conflicts. Their
-- comparison shows the provider's current copy, and their version grows so a
-- resolution made against the older copy is refused.
-- name: RefreshSyncConflicts :exec
UPDATE sync_conflicts SET remote_ical = sqlc.arg(remote_ical), remote_etag = sqlc.arg(remote_etag),
    event_id = sqlc.arg(event_id), version = version + 1,
    reason = CASE
        WHEN reason = 'changed_remotely' AND sqlc.arg(remote_etag) = '' THEN 'deleted_remotely'
        WHEN reason = 'deleted_remotely' AND sqlc.arg(remote_etag) <> '' THEN 'changed_remotely'
        ELSE reason END
WHERE collection_id = sqlc.arg(collection_id) AND href = sqlc.arg(href)
    AND (remote_etag <> sqlc.arg(remote_etag) OR remote_ical <> sqlc.arg(remote_ical) OR event_id <> sqlc.arg(event_id));

-- name: GetSyncConflictPolicy :one
SELECT conflict_policy FROM sync_connections WHERE id = ?;

-- name: SetSyncConflictPolicy :execrows
UPDATE sync_connections SET conflict_policy = sqlc.arg(conflict_policy)
WHERE workspace_id = sqlc.arg(workspace_id) AND id = sqlc.arg(id);

-- local_wins sends the unsent change again against the provider's new
-- version, at once.
-- name: OverrideDAVPush :one
UPDATE dav_pushes SET base_etag = sqlc.arg(base_etag), overrides = overrides + 1, attempts = 0, error = '',
    next_attempt_at = sqlc.arg(now)
WHERE collection_id = sqlc.arg(collection_id) AND href = sqlc.arg(href) RETURNING overrides;

-- name: DeleteCollectionConflicts :exec
DELETE FROM sync_conflicts WHERE collection_id = ?;

-- name: UpsertDAVObject :exec
INSERT INTO dav_objects (collection_id, href, etag, kind, event_id) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (collection_id, href) DO UPDATE SET etag = excluded.etag, kind = excluded.kind, event_id = excluded.event_id;

-- name: DeleteDAVObject :exec
DELETE FROM dav_objects WHERE collection_id = ? AND href = ?;

-- name: DeleteDAVObjects :exec
DELETE FROM dav_objects WHERE collection_id = ?;

-- name: CountSyncConnectionEvents :one
SELECT count(*) FROM calendar_events e
JOIN calendars c ON c.id = e.calendar_id AND c.workspace_id = e.workspace_id
WHERE c.workspace_id = ? AND c.sync_connection_id = ?;

-- name: ListSyncConnectionCalendars :many
SELECT * FROM calendars WHERE workspace_id = ? AND sync_connection_id = ? ORDER BY id;

-- name: ClearUnreadableDAVCredentials :exec
UPDATE dav_connections SET credential_cipher = ''
WHERE connection_id IN (
    SELECT sc.id FROM sync_connections sc JOIN workspaces w ON w.id = sc.workspace_id
    WHERE w.user_id = sqlc.arg(user_id)
);

-- name: MarkDAVConnectionsForRecovery :exec
UPDATE sync_connections SET state = 'reauthorization_required',
    detail = 'The saved credentials could not be recovered. Reauthorize the connection to resume sync.'
WHERE kind IN ('caldav', 'google') AND workspace_id IN (SELECT id FROM workspaces WHERE user_id = sqlc.arg(user_id));

-- name: DeleteUserSyncOAuthGrants :exec
DELETE FROM sync_oauth_grants WHERE workspace_id IN (SELECT id FROM workspaces WHERE user_id = sqlc.arg(user_id));

-- name: CreateSyncOAuthApplication :one
INSERT INTO sync_oauth_applications (id, provider, name, authorization_url, token_url, client_id,
    client_secret_cipher, scopes, server_url)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *;

-- name: UpdateSyncOAuthApplication :one
UPDATE sync_oauth_applications SET name = ?, authorization_url = ?, token_url = ?, client_id = ?,
    client_secret_cipher = ?, scopes = ?, server_url = ?, revision = revision + 1
WHERE id = ? RETURNING *;

-- name: ListSyncOAuthApplications :many
SELECT * FROM sync_oauth_applications ORDER BY name, id;

-- name: GetSyncOAuthApplication :one
SELECT * FROM sync_oauth_applications WHERE id = ?;

-- name: DeleteSyncOAuthApplication :exec
DELETE FROM sync_oauth_applications WHERE id = ?;

-- name: ClearSyncOAuthClientSecrets :execrows
UPDATE sync_oauth_applications SET client_secret_cipher = '' WHERE client_secret_cipher <> '';

-- name: CreateSyncOAuthGrant :exec
INSERT INTO sync_oauth_grants (id, workspace_id, application_id, connection_id, state_hash, verifier_cipher, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?);

-- name: GetSyncOAuthGrantByState :one
SELECT * FROM sync_oauth_grants WHERE state_hash = ?;

-- name: GetSyncOAuthGrant :one
SELECT * FROM sync_oauth_grants WHERE workspace_id = ? AND id = ? AND purpose = 'sync';

-- name: CompleteSyncOAuthGrant :exec
UPDATE sync_oauth_grants SET token_cipher = ?, state_hash = 'used:' || id WHERE workspace_id = ? AND id = ?;

-- name: DeleteSyncOAuthGrant :exec
DELETE FROM sync_oauth_grants WHERE workspace_id = ? AND id = ?;

-- name: DeleteExpiredSyncOAuthGrants :exec
DELETE FROM sync_oauth_grants WHERE expires_at <= ?;

-- name: GetCalendarAccountAddress :one
-- The address of the provider account behind a synced Calendar, which is how
-- the account appears among an event's attendees.
SELECT d.account_label
FROM dav_collections c
JOIN dav_connections d ON d.connection_id = c.connection_id
WHERE c.workspace_id = ? AND c.calendar_id = ?;

-- name: ListSyncedCalendarAccountAddresses :many
-- Provider account labels for DAV and Google sync connections in a Workspace,
-- used to match the User's own synced Calendar account addresses.
SELECT DISTINCT d.account_label
FROM sync_connections sc
JOIN dav_connections d ON d.connection_id = sc.id
WHERE sc.workspace_id = ? AND sc.kind IN ('caldav', 'google') AND trim(d.account_label) <> '';

-- name: SampleAddressBookCardHead :one
-- The start of one person card in an Address Book, enough to read its VERSION.
SELECT CAST(substr(card, 1, 512) AS TEXT) AS head FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
ORDER BY id LIMIT 1;

-- name: SampleAddressBookGroupHead :one
SELECT CAST(substr(card, 1, 512) AS TEXT) AS head FROM contact_groups
WHERE workspace_id = sqlc.arg(workspace_id) AND address_book_id = sqlc.arg(address_book_id)
ORDER BY id LIMIT 1;
