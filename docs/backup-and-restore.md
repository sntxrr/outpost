# Back up and restore

A complete backup of an Outpost Instance has three parts. Each is backed up a
different way, and you need all three to rebuild the Instance on a new
machine.

| Part | What it holds | How to back it up |
| ---- | ------------- | ----------------- |
| **Database archive** | Users, settings, Calendars, Contacts, Tasks, Scratchpads, Mail Account settings, the Drive and Notes index, semantic search vectors (when enabled), Share Links | `outpost backup` and the daily scheduled backup |
| **Master Key** | The key that unlocks saved passwords, sign-in secrets and TOTP | Copy it once, and after each rotation, to somewhere separate from the other backups |
| **Storage Backend and data directory files** | Drive and Notes files, downloaded mail, and the backup archives themselves | Your own file backup tool, or S3 bucket versioning |

The database archive never contains the Master Key, raw Drive or Notes files
from the Storage Backend, or the raw downloaded mail store under `cache/mail/`.
That keeps it smaller and means a stolen archive cannot unlock saved passwords
on its own.

> **Warning: Current database archives are unencrypted.** Each
> `outpost-backup-*.tar.gz` archive is an unencrypted SQLite snapshot written
> with mode `0600` (readable only by the Outpost OS user). Saved external
> passwords, OIDC/SMTP secrets, TOTP secrets, and Share Link tokens inside it
> stay encrypted under the Master Key, **but everything else in the database is
> plaintext — including Users, Calendars, Contacts, Tasks, Scratchpads, audit
> logs, SQLite full-text search tables holding readable email bodies, Note
> contents, and extracted Drive document text, and — when embeddings are
> enabled — semantic search chunk excerpts (`embedding_chunks.excerpt_text`)
> and vector tables (`vec0`).** Encrypt every copy you send
> off the machine (for example with `restic`, with `Borg` using repository
> encryption, or by encrypting the offsite backup before uploading to S3, a
> NAS, or cloud storage) until optional built-in archive encryption
> ([ADR-0032](adr/0032-optional-encrypted-backup-archives.md)) ships.

**Mail downloaded over POP3 and then deleted from the mail server exists only
in Outpost's data directory**, under `cache/mail/`. It is not in the database
archive, and the mail server no longer has it. If a POP3 account is set to
delete mail from the server, back up the data directory's files or that mail
is lost with the disk. Mail from IMAP accounts is also kept under
`cache/mail/`, but the server still has it, and it downloads again after a
restore.

## Database archives

### Scheduled backups

Outpost writes a database archive every 24 hours while it runs, with no setup.
It keeps the newest 7 and deletes older ones. Change this with the
`backup.*` settings ([settings reference](configuration.md#backups)):

| Setting | Default | What it does |
| ------- | ------- | ------------ |
| `OUTPOST_BACKUP_SCHEDULE_ENABLED` | `true` | Set to `false` to stop scheduled backups |
| `OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS` | `24` | Hours between scheduled backups (1 to 8760) |
| `OUTPOST_BACKUP_KEEP_SCHEDULED` | `7` | How many scheduled archives to keep |
| `OUTPOST_BACKUP_KEEP_PRE_MIGRATION` | `5` | How many pre-upgrade database copies to keep |

These take effect after a restart. The newest archive of each kind is always
kept.

### Back up by hand

`outpost backup` writes an archive while Outpost keeps running:

```sh
# Docker Compose
docker compose exec outpost outpost backup

# Bare metal (see install.md, "Running commands on bare metal")
outpost-run backup
```

It prints the archive's path, size, Outpost version and checksum. By default the archive goes
in `<data directory>/backups/manual/`. Use `--output <file or folder>` to
write it somewhere else, and `--json` for output a script can read.

Admins can also press **Back up now** on the Admin **Backups** screen, which
lists each archive with its time, kind and size. Archives are never offered for
download in the browser.

### Where archives are kept

Everything is under `backups/` in the data directory
(`/var/lib/outpost/backups/` in Docker and with systemd):

| Folder | What is in it | Cleaned up |
| ------ | ------------- | ---------- |
| `scheduled/` | The daily archives | Newest 7 kept |
| `manual/` | Archives from `outpost backup` and **Back up now** | Never |
| `pre-migration/` | A copy of the database Outpost saves before an upgrade changes it | Newest 5 kept |

Archives are named `outpost-backup-<UTC time>.tar.gz` and created with file
mode `0600`. Each holds an unencrypted SQLite snapshot of the database and a
`manifest.json` with the Outpost version, database schema version, time and
checksum.

These folders sit on the same disk as the Instance. Copy them off the machine
with the data directory backup below, and **encrypt any offsite copy** (using an
encrypted backup tool such as `restic` or `Borg` with repository encryption
enabled, or encrypting your offsite backup before sending it with `rsync` or to
an object store or cloud folder) until optional archive encryption
([ADR-0032](adr/0032-optional-encrypted-backup-archives.md)) ships. Note that
`pre-migration/` holds plain `.db` copies too — exclude it if you sync only
encrypted archives offsite.

### Check an archive

```sh
outpost backup verify outpost-backup-20261203T030000Z.tar.gz
```

This checks the archive is whole and its checksum matches. It needs no
settings and can run on any machine with the `outpost` binary.

## The Master Key

The Master Key encrypts saved mail passwords, provider sign-ins, TOTP secrets
and other secrets in the database. Without it, a restored database starts with
those secrets unreadable.

Where it is depends on how you set it up:

- **Generated (the default):** the file `master.key` in the data directory.
  Outpost creates it on first start. Until an Admin confirms they saved it,
  Outpost shows a prompt that lets them download it. Default fresh installs emit
  a non-failing `master_key_location` warning in `outpost doctor` until you move
  the key outside `OUTPOST_DATA_DIR`; Outpost never moves an existing key file
  automatically.
- **Your own file (recommended):** the path in `OUTPOST_MASTER_KEY_FILE`, kept
  outside `OUTPOST_DATA_DIR`.
- **A setting:** the value of `OUTPOST_MASTER_KEY`.

Copy the generated key out:

```sh
# Docker Compose
docker compose cp outpost:/var/lib/outpost/master.key ./outpost-master.key

# Bare metal
sudo cat /var/lib/outpost/master.key
```

Keep it in a password manager or another place separate from the database
archives. Anyone with both can read the saved passwords.

### Keep the Master Key outside the data directory

Even if your backup command excludes `master.key`, a volume snapshot or full
copy of `OUTPOST_DATA_DIR` can still sweep the key up alongside your database
archives. Keeping the active key file outside `OUTPOST_DATA_DIR` with
`OUTPOST_MASTER_KEY_FILE` (or supplying `OUTPOST_MASTER_KEY` from a secret
manager) separates the two and clears the `master_key_location` warning in
`outpost doctor`.

**Docker Compose:**

1. Copy the key out of the `outpost-data` volume to a host path outside the
   volume (for example `/etc/outpost/master.key`), owned by `10001:10001` with
   mode `0600` (or `0400`):

   ```sh
   sudo install -d -m 0755 /etc/outpost
   sudo install -m 0600 -o 10001 -g 10001 /dev/null /etc/outpost/master.key
   docker compose exec -T outpost cat /var/lib/outpost/master.key | sudo tee /etc/outpost/master.key >/dev/null
   ```

2. Mount that file read-only outside `/var/lib/outpost` in `docker-compose.yml`
   and set `OUTPOST_MASTER_KEY_FILE`:

   ```yaml
   services:
     outpost:
       environment:
         OUTPOST_MASTER_KEY_FILE: "/run/secrets/outpost_master_key"
       volumes:
         - outpost-data:/var/lib/outpost
         - /etc/outpost/master.key:/run/secrets/outpost_master_key:ro
   ```

3. Apply the change, verify with `outpost doctor`, and remove the old copy
   inside the volume once `master_key` and `master_key_location` both pass:

   ```sh
   docker compose up -d
   docker compose exec outpost outpost doctor
   docker compose exec outpost rm /var/lib/outpost/master.key
   ```

**Bare metal with systemd:**

1. Stop Outpost and move `/var/lib/outpost/master.key` into `/etc/outpost/`,
   owned by `outpost:outpost` with mode `0600`:

   ```sh
   sudo systemctl stop outpost
   sudo mv /var/lib/outpost/master.key /etc/outpost/master.key
   sudo chown outpost:outpost /etc/outpost/master.key
   sudo chmod 0600 /etc/outpost/master.key
   ```

2. Add `OUTPOST_MASTER_KEY_FILE=/etc/outpost/master.key` to
   `/etc/outpost/outpost.env` (for example with
   `sudoedit /etc/outpost/outpost.env`).
3. Start Outpost and verify:

   ```sh
   sudo systemctl start outpost
   outpost-run doctor
   ```

After a [Master Key rotation](account-api.md#instance-master-key-rotation),
save the new key. Keep the old one too, for as long as you keep archives taken
before the rotation: restoring one of those needs the key that was in use
when it was taken.

If the Master Key is lost for good, see
[Instance Master Key recovery](account-api.md#instance-master-key-recovery).
`outpost keys reset-unreadable` keeps Users, Drive and Notes and clears only
the secrets it can no longer read.

## Storage Backend and data directory files

Back these up with a tool that copies files off the machine, such as `restic`,
`Borg` or `rsync`. Run it after the day's scheduled backup, or run `outpost backup`
just before it, so the newest database archive goes along. `restic` always
encrypts data before sending it offsite, and `Borg` does so when initialized
with repository encryption (do not use `--encryption=none`). If you use `rsync`,
plain S3 copies, or a cloud sync folder, encrypt the entire offsite copy —
otherwise `backups/` (including `backups/pre-migration/*.db`), `scratchpads/`,
`cache/mail/`, and local `storage/` all land offsite in plaintext.

**Back up:**

- The data directory: `/var/lib/outpost` with systemd. In Docker it is the
  `outpost-data` volume; `docker volume inspect <project>_outpost-data` shows
  its folder on the host (`<project>` is usually the Compose folder's name).
  This includes `backups/`, private Workspace Scratchpads in `scratchpads/`, the
  downloaded mail in `cache/mail/`, and, unless you moved it, Drive and Notes
  storage in `storage/`.
- Any Storage Backend folder outside the data directory: the path in
  `OUTPOST_STORAGE_LOCAL_ROOT` (or set in Admin) and any per-Workspace roots
  in `OUTPOST_WORKSPACE_LOCAL_ROOTS`. Include the `.outpost-storage-id` file
  at the top of each.
- For S3-compatible storage, turn on versioning or replication on the bucket
  with your provider. Outpost does not copy bucket contents.

**Leave out:**

- `outpost.db`, `outpost.db-wal` and `outpost.db-shm`. A file copy of a
  database in use can be broken. The archives in `backups/` cover it.
- `master.key`, which you keep separately.
- `cache/previews/`, which Outpost rebuilds.

An example with restic on bare metal:

```sh
sudo restic -r <repository> backup /var/lib/outpost \
  --exclude /var/lib/outpost/outpost.db \
  --exclude '/var/lib/outpost/outpost.db-*' \
  --exclude /var/lib/outpost/master.key \
  --exclude /var/lib/outpost/cache/previews
```

## Restore

`outpost restore` puts a database archive back. Stop Outpost first: restore
refuses to run while the server holds the data directory.

Before it changes anything, restore checks that:

- the archive is whole;
- this `outpost` binary is at least as new as the one that wrote it (an older
  archive is fine; the next start upgrades it);
- the Master Key in place can unlock the archive's keys.

It then moves the current database aside to
`<data directory>/outpost-pre-restore-<time>.db`, so a mistaken restore can be
undone, and puts the archive's database in its place.

On the next start, Outpost compares the restored database with the files
really in each Storage Backend, so files added or removed since the archive
was taken show up correctly. Share Links stay on files whose path has not
changed. IMAP mail downloads again through normal sync.

### Roll back on the same machine

Use this to undo a bad change. The Master Key and files are already in place.

Docker Compose:

```sh
docker compose stop outpost
docker compose run --rm --no-deps outpost restore \
  /var/lib/outpost/backups/scheduled/outpost-backup-20261203T030000Z.tar.gz
docker compose start outpost
```

Bare metal:

```sh
sudo systemctl stop outpost
outpost-run restore /var/lib/outpost/backups/scheduled/outpost-backup-20261203T030000Z.tar.gz
sudo systemctl start outpost
```

Anything created after the archive was taken is gone from the database. Files
written to the Storage Backend since then stay, and appear again after the
comparison on start.

### Rebuild on a new machine

1. [Install](install.md) the same Outpost version as the archive, or a newer
   one, and do not start it yet. With Docker, run `docker compose create` in
   place of `docker compose up -d`. With systemd, leave out `--now` when you
   enable the service.
2. Put back the data directory and Storage Backend files from your file
   backup. On bare metal, make them owned by `outpost:outpost`. In Docker, by
   `10001:10001`.
3. Put back the Master Key: place it outside `OUTPOST_DATA_DIR` with mode
   `0600` (owned by `outpost:outpost` on bare metal or `10001:10001` in Docker)
   and set `OUTPOST_MASTER_KEY_FILE`, or set `OUTPOST_MASTER_KEY`. If you still
   use the default layout, copy `master.key` into the data directory with mode
   `0600`, owned like the rest.
4. Restore the newest database archive, as in
   [Roll back on the same machine](#roll-back-on-the-same-machine).
5. Start Outpost and run `outpost doctor`.

If restore says the Master Key cannot unlock the archive, the key in place is
not the one in use when the archive was taken. Put the right key back and run
it again. Nothing has changed yet.

### If a restore is interrupted

If restore stops part-way (the machine loses power, or the process is
killed), Outpost will not start on that data directory, and `outpost doctor`
fails its `database_integrity` check. Both say where the database from before
the restore is (`outpost-pre-restore-<time>.db` in the data directory) and
which archive was being restored. Nothing is lost. Choose one:

- **Finish the restore:** run the same `outpost restore <archive>` again. It
  checks the archive again and puts it in place.
- **Go back:** run `outpost restore --undo`. It moves the database from before
  the restore back to `outpost.db`.

Either way, if the stopped restore had already put a database in place, it is
kept as `outpost-interrupted-restore-<time>.db` rather than deleted. Delete it
once Outpost is running again.

## Check it works

Restore one archive onto a spare machine or a throwaway data directory now and
then, and sign in. `outpost doctor` fails its `backups` check when the last
scheduled backup failed, or when the newest archive is more than twice the
schedule's interval old.
