# Release checklist

How a release is cut, and the checks a person runs before tagging it or
before landing a major protocol change
([ADR-0017](adr/0017-phased-mvp-build-sequence-and-testing-strategy.md)).
The release workflow builds and tests everything a machine can. The sections
after "Publish to the VPS" cover what it cannot: real hardware, real phones
and real accounts. Record each run in the results table at the end of its
section, and link the table from the release notes in `docs/releases/`.

## Cut a release

The **Release** workflow (`.github/workflows/release.yml`) builds a release on
GitHub's machines. It runs when a `v*` tag is pushed, and by hand. Its jobs:

- **Binaries** build the static `outpost` binary for Linux x86-64
  (`linux-amd64`), Linux arm64 (`linux-arm64`) and macOS on Apple silicon
  (`darwin-arm64`), check the version each one reports, and check the
  license and notice files (`make check-licenses`, `make check-notices`).
- **Image** builds the Docker image for `linux/amd64` and `linux/arm64` and
  pushes it to `ghcr.io/tumbleweedlabs/outpost` as `candidate-<tag>`.
- **Packaging checks** start the image on each architecture with the
  reference Compose file and the dev one, start each binary on a matching
  machine, run `outpost doctor` against them, and validate the Compose file
  and systemd units.
- **Vulnerability scan** runs `make check-vulns`.
- **Backup, restore and upgrade drill** runs `scripts/test-release-upgrade.py`
  from the previous release's tag to the candidate. For `v1.0.0` it also
  starts from `v0.3.0-beta` and `v0.1.0-alpha`.
- **Load gate** seeds a Reference Workspace, checks idle memory and
  start-up time against fixed limits, and compares list and search speed
  with the baseline for GitHub's machine (see
  [The load-gate baseline](#the-load-gate-baseline)). Its measurements are
  saved as the `load-gate-results` artifact.
- **Protocol interop** runs `make test-interop` from the Protocol interop
  workflow (`.github/workflows/interop.yml`): the sync client against
  Radicale, the DAV server against vdirsyncer, and the mail client against
  Dovecot and Mailpit.
- **Release** runs only when every job above passed. It points the `<tag>`
  image tag at the tested image and creates or updates a draft GitHub
  Release named "Outpost &lt;tag&gt;" with these files:
  `outpost-<tag>-linux-amd64.tar.gz`, `outpost-<tag>-linux-arm64.tar.gz`,
  `outpost-<tag>-darwin-arm64.tar.gz`, `outpost-<tag>-notices.tar.gz` and
  `SHA256SUMS`. A tag with a `-` in it, such as `v1.0.0-rc.1`, is marked a
  prerelease.

The API-break check runs elsewhere: on every PR, in the required `all-contract`
GitHub check ([development.md](development.md#api-contract)), so a release never finds a break for the
first time.

`make build-release TAG=v1.0.0` builds the same binary archives on your own
machine, for a look before tagging. The release workflow's files are the ones
that ship.

### Steps

1. **Write the release notes** in `docs/releases/<tag>.md` and add the
   release to `CHANGELOG.md`. The workflow uses that file as the Release's
   text. List any deliberate API change, and link the results tables from
   this checklist.
2. **Refresh the README, wiki, and screenshots.** Once the release notes and
   `CHANGELOG.md` are on `main`, run `/update-docs` so `README.md`,
   `docs/images/`, and the GitHub Wiki reflect the release before tagging.
   Review the text diffs and before/after screenshots at the review stop
   before approving the push.
3. **Try a dry run** (optional). Start the workflow by hand on the branch
   about to be tagged:

   ```sh
   gh workflow run release.yml --ref <branch>
   ```

   It runs every check and builds every file, then stops before the Release
   job. Only a `candidate-…` image tag is pushed, and no Release is made. GitHub only offers a workflow started by
   hand once its file is on `main`.
4. **Tag and push** from `main`:

   ```sh
   git tag v1.0.0
   git push origin v1.0.0
   ```

   The workflow refuses a tag that is not shaped like `v1.0.0` or
   `v1.0.0-rc.1`, and refuses to touch a Release that is already published.
   A draft is fine: a rerun updates it. To rerun for a tag that already
   exists:

   ```sh
   gh workflow run release.yml --ref v1.0.0 -f publish=true
   ```

5. **Review the draft Release.** Check that the text and the five files are
   there, and that the manual sections below have results for this release.
6. **Publish it.** Publishing starts the **Publish release** workflow below.

### The load-gate baseline

The load gate compares list and search speed with a stored baseline for the
machine it runs on, in `internal/loadgate/baseline.json`. A run on a machine with no
entry fails. GitHub's machine (`github-ubuntu-latest`) has no entry yet, so
the first release workflow run will fail its load gate. Record the entry once:

1. Open the failed run and download the `load-gate-results` artifact.
2. Copy the `baseline_entry` object from its `results.json` into
   `internal/loadgate/baseline.json`, under `runners` as
   `"github-ubuntu-latest"`.
3. Land that change as code (on the fixes branch, or in the spec PR), then
   run the workflow again.

A dry run before the first tag gets the artifact without failing a real
release.

To measure on your own machine, `make load-gate` builds and runs the gate
against the baseline for `local-<os>-<arch>`, and
`make load-gate LOADGATE_ARGS=-record` writes this machine's entry into
`baseline.json`. Record a new baseline only for a change that is meant to
make Outpost slower, and say why in the commit.

## Publish to the VPS

One Instance on the VPS always runs the newest release. It is a beta
environment that real devices can reach, and it keeps its data from one
release to the next, so each release upgrades data that earlier releases
wrote. Day-to-day review stays on the Mac's live Instance.

Publishing the GitHub Release starts the **Publish release** workflow
(`.github/workflows/publish-release.yml`). It rebuilds nothing:

1. It checks that the image the release workflow pushed as `<tag>` is in
   GHCR for both `linux/amd64` and `linux/arm64`, then points the `release`
   tag at that same image and checks both tags agree.
2. It checks every setting below, then stops the Instance on the VPS and
   archives its data volume to
   `~/outpost-backups/<volume>/outpost-<UTC time>-before-<tag>.tar.gz`
   (`scripts/vps-backup`). The newest three archives are kept. A failed backup
   starts the Instance again and ends the run. A volume name that does not
   exist ends the run before anything is stopped.
3. It calls Coolify's deploy webhook, which pulls `release` and starts it on
   the same volume. Outpost saves its own copy of the database before it
   applies a new migration ([Upgrade](upgrade.md#after-the-upgrade)).
4. It waits until `/api/v1/meta` at the Instance's address reports the
   released version. When it does not within 15 minutes, the run fails and
   the old container is started again, unless a container is already running
   on the data. When Coolify has already removed the old container, that
   step fails too and says nothing is running: start the Instance in
   Coolify.

After each release:

- [ ] The **Publish release** run for the tag is green.
- [ ] The Instance opens and you can sign in with the account you already
      had. Data from before the release is still there.

To publish a release that already exists, start the run by hand:

```sh
gh workflow run publish-release.yml -f tag=v1.0.0
```

To go back to an older release, restore the backup taken before the newer
one (below), then set the application's image tag in Coolify to the older
version tag and deploy it. Outpost does not undo migrations, so the older
image on the newer data is not enough.

### One-time setup

Menu names move between Coolify versions; follow the closest match.

In Coolify:

1. Add a registry login for `ghcr.io` on the server, with a GitHub token
   that has the `read:packages` scope. The image is private.
2. Create an application from a Docker image, `ghcr.io/tumbleweedlabs/outpost`
   with the tag `release`, listening on port 8080.
3. Give it the Instance's domain with `https://`, so Coolify's proxy gets the
   certificate.
4. Add one persistent volume mounted at `/var/lib/outpost`. It holds the
   database, the Master Key and the Drive files. Never remove it or mount a
   new one in its place: that is a fresh Instance.
5. Set `OUTPOST_PUBLIC_URL` to the same `https://` address. Set
   `OUTPOST_TRUSTED_PROXIES` to the proxy's address as the container sees it
   ([Install](install.md#reverse-proxy-and-tls)).
6. Turn off any option that starts the new container before the old one
   stops. Outpost locks its data folder, so a second container on the same
   volume fails to start.
7. Create an API token with the `deploy` permission only, and copy the
   application's deploy webhook address.
8. Deploy the application once by hand. The workflow backs up a volume that
   exists, so the first install is not its job.

On the VPS, as a user that may run `docker`: add an SSH key made for this
workflow to `~/.ssh/authorized_keys`, and find the volume's real name with
`docker volume ls` once the application has been deployed the first time.
Coolify adds its own prefix to the name you gave.

In the GitHub repository, under **Settings → Secrets and variables →
Actions**:

| Kind     | Name                  | Value                                                         |
| -------- | --------------------- | ------------------------------------------------------------- |
| Variable | `VPS_OUTPOST_URL`     | The Instance's address, such as `https://cloud.example.com`   |
| Variable | `VPS_DATA_VOLUME`     | The Docker volume's name on the VPS                           |
| Variable | `VPS_SSH_HOST`        | The VPS's host name or IP address                             |
| Variable | `VPS_SSH_USER`        | The user to connect as                                        |
| Variable | `VPS_SSH_PORT`        | The SSH port, when it is not 22                               |
| Secret   | `VPS_SSH_KEY`         | The private half of the workflow's SSH key                    |
| Secret   | `VPS_SSH_KNOWN_HOSTS` | The VPS's host key lines (see below)                          |
| Secret   | `COOLIFY_DEPLOY_URL`  | The application's deploy webhook address, `https://` only     |
| Secret   | `COOLIFY_TOKEN`       | The Coolify API token                                         |

For `VPS_SSH_KNOWN_HOSTS`, use the key your own machine already trusts for
the VPS: `ssh-keygen -F <host>` prints its lines (`ssh-keygen -F
'[<host>]:<port>'` for a port other than 22). A key fetched fresh with
`ssh-keyscan` proves nothing until its fingerprint matches the one
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints on the VPS itself.

Set `VPS_OUTPOST_URL` last. Until it is set, the workflow points `release` at
the new image and skips the VPS. Once it is set, every other setting must be
there, and a run that finds one missing fails before it touches the VPS.

### Restore a backup

On the VPS, with the Instance's container stopped in Coolify:

```sh
docker run --rm --user 0:0 --entrypoint sh \
  -v <volume>:/data -v ~/outpost-backups/<volume>:/backup:ro \
  ghcr.io/tumbleweedlabs/outpost:<tag the backup was taken before> \
  -c 'tar -tzf /backup/<archive> >/dev/null && find /data -mindepth 1 -delete && tar -xzf /backup/<archive> -C /data'
```

The command reads the whole archive before it deletes anything, so a wrong
name or a damaged archive leaves the volume as it was.

Then set the application's image tag in Coolify to the release that wrote
that data and deploy it. The archive holds everything in the volume except
`cache/previews`, which Outpost rebuilds. The backups sit on the VPS's own
disk: they undo a bad upgrade, and they do not survive losing the VPS.

## Restore from an Outpost backup, on the VPS

The release workflow's drill restores archives on a throwaway machine. This
run restores one on the VPS's real data, with `outpost restore` rather than
the volume archive above.

1. Make something you will recognize: a test event and a Note.
2. List the database archives and pick the newest scheduled one, which was
   taken before step 1:

   ```sh
   docker exec <container> ls -l /var/lib/outpost/backups/scheduled/
   ```

3. From a checkout on your own machine, take a volume archive so the run can
   be undone. This stops the Instance and leaves it stopped:

   ```sh
   ssh <vps> bash -s -- backup <volume> before-restore-test <scripts/vps-backup
   ```

4. Restore with the running release's image:

   ```sh
   docker run --rm -v <volume>:/var/lib/outpost \
     ghcr.io/tumbleweedlabs/outpost:<tag> \
     restore /var/lib/outpost/backups/scheduled/<archive>
   ```

5. Start the Instance in Coolify, then run
   `docker exec <container> outpost doctor`.

- [ ] Restore printed `Backup restored` and the path of the safety copy.
- [ ] The Instance starts and you can sign in. The test event from step 1 is
      gone, and data from before it is there.
- [ ] The Note file from step 1 is still in Drive's `Notes/` folder after
      the start-up comparison, and shows in Notes again.
- [ ] Mail Accounts sync without asking for passwords again.
- [ ] `outpost doctor` passes.

| Date | Release | Archive | Tester | Result | Notes |
| ---- | ------- | ------- | ------ | ------ | ----- |
| | | | | | |

## Master Key rotation

Run on the VPS, or on a throwaway Instance with real data in it. Read
[Instance Master Key rotation](account-api.md#instance-master-key-rotation)
first. With the generated `master.key` (the VPS's mode), rotation removes the
old key at once, so every DAV App Password stops working and Users must make
new ones.

1. Take an `outpost backup`, and copy the current `master.key` somewhere
   safe.
2. Stop the Instance in Coolify, then rotate:

   ```sh
   docker run --rm -v <volume>:/var/lib/outpost \
     ghcr.io/tumbleweedlabs/outpost:<tag> keys rotate
   ```

3. Start the Instance and copy the new key out:
   `docker cp <container>:/var/lib/outpost/master.key ./outpost-master.key`.
   Store it with the old one.

- [ ] Sign-in, TOTP and Mail Accounts work without asking for anything again.
- [ ] Provider accounts (Sync Connections) keep syncing.
- [ ] An App Password made before the rotation is refused, and a new one
      works.
- [ ] `outpost doctor` passes its `master_key` check.
- [ ] `outpost backup verify` passes on a new archive, and `outpost restore`
      of an archive taken before the rotation refuses the new key with a
      clear message.

| Date | Release | Where | Tester | Result | Notes |
| ---- | ------- | ----- | ------ | ------ | ----- |
| | | | | | |

## arm64 install on real hardware

The release workflow starts the arm64 image and binary on GitHub's arm64
machines. This run installs them on hardware people use, such as a Raspberry
Pi 5 or an Ampere VPS, following [Install](install.md).

- [ ] Docker Compose: the reference stack starts with the release's image,
      `docker compose exec outpost outpost doctor` passes, and the Instance
      opens over HTTPS.
- [ ] Upload a photo, a PDF and a short video to Drive. Each shows a
      preview.
- [ ] Connect a Mail Account and a phone calendar. Both sync.
- [ ] Note how long the first start and the first page take.

| Date | Release | Hardware | OS | Install | Tester | Result | Notes |
| ---- | ------- | -------- | -- | ------- | ------ | ------ | ----- |
| | | | | Docker Compose | | | |
| | | | | Bare metal | | | |

## Bare-metal install with systemd

The release workflow validates the systemd units, but only a real Linux
machine runs them. Use a fresh Debian or Ubuntu server, x86-64 or arm64, and
follow [Install](install.md#bare-metal-with-systemd) word for word, from the
release's archive and the tag's `deploy/systemd/` files.

1. Before installing, from a checkout of the tag:

   ```sh
   scripts/check-deploy --strict
   ```

   This runs `docker compose config` on the reference Compose file and
   `systemd-analyze verify` on the units. `--strict` fails if either tool is
   missing.

2. Install, put a proxy in front, and create the first Admin.

- [ ] `scripts/check-deploy --strict` passes on real Linux.
- [ ] `systemctl status outpost` is active, and `journalctl -u outpost`
      shows no errors.
- [ ] The `outpost-run` function from the install guide works:
      `outpost-run doctor` passes, and `outpost-run backup` writes an archive
      owned by `outpost`.
- [ ] `sudo systemctl restart outpost` and a reboot both bring it back.
- [ ] An upgrade by the [Upgrade](upgrade.md#bare-metal) steps keeps the
      data.
- [ ] `outpost-run restore` of that archive works with the service stopped,
      and refuses while it runs.
- [ ] With the preview packages installed, `outpost-run doctor` reports the
      media tools.

| Date | Release | Distribution | Architecture | Tester | Result | Notes |
| ---- | ------- | ------------ | ------------ | ------ | ------ | ----- |
| | | | | | | |

## Obsidian against a live Storage Backend

Notes are plain Markdown files in the Workspace's `Notes/` folder, and
Obsidian can edit that folder directly
([ADR-0007](adr/0006-drive-notes-storage-backend-and-indexing.md)). This run
checks that Outpost keeps up when another app writes the files.

**Desktop.** Open the `Notes/` folder as an Obsidian vault: directly on the
machine that holds local storage, or through a Syncthing copy of it.

**Mobile.** Open a synced copy of `Notes/` in Obsidian on iOS or Android,
using Syncthing, or the S3 bucket through a sync plugin when the Workspace
uses S3-compatible storage.

For each:

- [ ] A Note made in Obsidian appears in Outpost, and one made in Outpost
      appears in Obsidian.
- [ ] Edits made on either side show on the other, and a Note open in Outpost
      while Obsidian changes it does not lose either edit silently.
- [ ] Renaming a Note in Obsidian keeps it in Outpost, and links that
      Obsidian rewrote still work in Outpost.
- [ ] An attachment pasted in Obsidian shows in the Note in Outpost.
- [ ] Deleting a Note in Obsidian removes it from Outpost.
- [ ] After a batch of changes while Outpost was stopped, **Rescan** in
      Drive picks them all up.

| Date | Release | Obsidian version | Device and OS | Storage and sync | Tester | Result | Notes |
| ---- | ------- | ---------------- | ------------- | ---------------- | ------ | ------ | ----- |
| | | | macOS | Local, direct | | | |
| | | | | Local, Syncthing | | | |
| | | | iOS | | | | |
| | | | Android | | | | |

## Calendar and contacts apps (CalDAV and CardDAV)

`make test-interop` ([development.md](development.md#protocol-interop-dav-and-mail)) already runs Radicale and
vdirsyncer. This section covers the apps people use every day: Apple Calendar
and Contacts on macOS and iOS, DAVx⁵ on Android, and Thunderbird.

### Before you start

1. Run the release candidate with an HTTPS `OUTPOST_PUBLIC_URL` that the
   devices can reach. iOS and macOS refuse plain HTTP accounts unless you
   override them, so test the setup people will really use.
2. Sign in as a test User. In Calendar, create a Calendar called `Interop`
   with one all-day event and one weekly event. In Contacts, create an Address
   Book called `Interop` with two Contacts, one of them with a photo, and a
   Contact Group holding one of them.
3. In **Settings → Security → App Passwords**, create one App Password per
   app. Copy the server URL and username shown there.
4. Note the app and OS versions. They go in the results table.

### Apple Calendar and Contacts (macOS and iOS)

Add the account as a CalDAV account and again as a CardDAV account. On macOS
use **System Settings → Internet Accounts → Add Other Account**. On iOS use
**Settings → Apps → Calendar (or Contacts) → Accounts → Add Account → Other**.
Use **Advanced** or **Manual** setup with the server URL, username and App
Password. Menu names move between OS versions; follow the closest match.

- [ ] Setup finds the account from the server URL alone, without a full
      collection path.
- [ ] The `Interop` Calendar appears with its Outpost color. The weekly event
      repeats.
- [ ] An event created in Apple Calendar appears in Outpost. Edits to its
      time and title, and its deletion, show in Outpost after a refresh.
- [ ] An event created or edited in Outpost appears in Apple Calendar after it
      refreshes.
- [ ] Editing one occurrence of the weekly event in Apple Calendar changes
      only that occurrence in Outpost.
- [ ] Renaming or recoloring the Calendar in Apple Calendar shows in
      Outpost, and the other way round.
- [ ] Both Contacts appear in Apple Contacts with the photo. The Group shows
      as a group with its member.
- [ ] A Contact created, edited or deleted in Apple Contacts shows in
      Outpost, and the other way round.
- [ ] Adding a Contact to the Group in Apple Contacts adds the membership in
      Outpost.
- [ ] Edit the same event in Outpost and, before it refreshes, in Apple
      Calendar. Outpost refuses Apple's stale save, and Apple reloads the
      event instead of overwriting the Outpost edit.
- [ ] Revoking the App Password in Outpost makes Apple ask for a new
      password.

### DAVx⁵ (Android)

Choose **Login with URL and user name** with the server URL, username and App
Password. Sync to the phone's calendar and contacts apps.

- [ ] DAVx⁵ finds both the `Interop` Calendar and the `Interop` Address Book
      from the server URL.
- [ ] Events, the weekly series and Contacts with the photo show in the
      phone's apps.
- [ ] Creating, editing and deleting an event and a Contact on the phone
      shows in Outpost after a DAVx⁵ sync.
- [ ] Changes made in Outpost reach the phone on the next DAVx⁵ sync.
- [ ] With the Address Book's group setting on **Groups are separate
      vCards**, the Group and its member appear. A membership change on the
      phone shows in Outpost.
- [ ] A second sync with no changes reports nothing to do. Check the DAVx⁵
      sync log or debug info.
- [ ] Revoking the App Password makes DAVx⁵ report an authentication error.

### Thunderbird

Add a calendar with **New Calendar → On the Network** and an address book with
**New Address Book → Add CardDAV Address Book**. Enter the server URL and
username, then the App Password when asked.

- [ ] Thunderbird finds the `Interop` Calendar and Address Book from the
      server URL.
- [ ] Events, the weekly series and Contacts show. Thunderbird may leave out
      the photo, but the photo must survive an edit made in Thunderbird.
- [ ] Creating, editing and deleting an event and a Contact in Thunderbird
      shows in Outpost, and the other way round.
- [ ] Fields Thunderbird does not show (the photo, custom labels) are still in
      Outpost after a Thunderbird edit.

### Results

| Date | Release | App and version | OS and version | Tester | Result | Notes |
| ---- | ------- | --------------- | -------------- | ------ | ------ | ----- |
| | | Apple Calendar | macOS | | | |
| | | Apple Contacts | macOS | | | |
| | | Apple Calendar | iOS | | | |
| | | Apple Contacts | iOS | | | |
| | | DAVx⁵ | Android | | | |
| | | Thunderbird | | | | |

Write a failure up as a GitHub issue labeled `needs-triage` and link it in
**Notes**.

## Provider accounts (Sync Connections)

`make test-interop` syncs with a local Radicale server, and the Go suite
fakes Google. This section runs the same flows against real accounts. Use
test accounts with nothing you'd miss, because the checks edit and delete on
the provider.

### Before you start

1. Use the same HTTPS release candidate as above. For instant Google
   updates, its `OUTPOST_PUBLIC_URL` must be on a public host name.
2. In Google Cloud, create an OAuth client for a web application. Add
   `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback` as a redirect URI,
   and turn on the Google Calendar API and the People API. As an Admin in
   **Admin → Connected accounts → Sign in with a provider**, add a Google OAuth
   application with its client ID and secret.
3. On a Google test account, create a Calendar called `Interop` with one
   event and a weekly event that has a Meet link and a guest. From a second
   Google account, invite the test account to an event so it has an
   invitation to answer. Create a contact label (Contact Group) with two
   contacts, one of them with a photo.
4. On a second provider (iCloud with an app-specific password, Fastmail, or
   another CalDAV/CardDAV server), create a Calendar and an Address Book
   called `Interop` with one event, one weekly event, and two Contacts in a
   group.
5. Note the provider and the account type. They go in the results table.

### Google Calendar and Contacts

- [ ] **Connect an account** with Google signs in, lists the Calendars and Google Contacts,
      and follows the ones you pick. They arrive with their Google names and
      colors.
- [ ] The weekly event repeats, and its Meet link and guests show.
- [ ] An event created, edited or deleted in Outpost shows in Google
      Calendar, and the other way round after **Sync now**.
- [ ] Answering an invitation in Outpost shows your reply in Google.
- [ ] With instant updates on (**Admin → Connected accounts**), an edit in
      Google Calendar shows in Outpost within a minute without **Sync now**.
- [ ] A contact created, edited or deleted in Outpost shows in Google
      Contacts, and the other way round. Fields Outpost doesn't show are still
      on Google after an Outpost edit.
- [ ] The Google label shows as a Contact Group. Creating, renaming and
      deleting a group, and adding or removing a member, in Outpost shows in
      Google, and the other way round. Deleting the group keeps its contacts.
- [ ] Adding or changing the photo of a Google contact, in Outpost or from
      a native app over CardDAV, is refused, and the contact keeps its Google
      photo.
- [ ] Turning on the read-only switch for the account stops Outpost edits
      from reaching Google, and Outpost says why.
- [ ] Revoking Outpost's access in the Google account makes the connection
      ask to reauthorize. **Reauthorize** brings it back without duplicates.

### CalDAV and CardDAV account

- [ ] **Connect an account** with the provider finds the account from the provider's
      server URL and lists both the Calendar and the Address Book.
- [ ] Events, the weekly series, Contacts and the group arrive.
- [ ] An event and a Contact created, edited or deleted in Outpost show in
      the provider's own app, and the other way round after **Sync now**.
- [ ] Adding a Contact to the group in Outpost shows in the provider's app.
- [ ] Turning on the read-only switch for the Address Book stops Outpost
      edits from reaching the provider.

### Sync Conflicts

Use either account. Edit an item on the provider, then edit the same item in
Outpost before Outpost syncs again. Outpost checks about every 3 minutes
while it is open, so be quick, or turn off instant Google updates first.

- [ ] The conflict count appears and opens the conflict drawer. It shows
      the changed fields side by side.
- [ ] **Keep remote** keeps the provider's version in Outpost.
- [ ] **Overwrite remote with my edit** sends the Outpost version to the
      provider.
- [ ] **Duplicate as a separate item** keeps both.
- [ ] With the account set to let the remote (or the local) copy win, the
      next conflict settles itself the chosen way.

### Native apps on synced collections

- [ ] A followed Google or CalDAV Calendar doesn't show in a native app until
      you turn on DAV access for it in **Settings → Calendar & Contacts**. Then it does.
- [ ] An edit made in the native app reaches the provider.

### Disconnect

- [ ] **Disconnect** on each account counts the events and Contacts it
      affects. Keeping local copies leaves them as ordinary Calendars and
      Address Books. Nothing is deleted on the provider.

### Results

| Date | Release | Provider and account type | Area | Tester | Result | Notes |
| ---- | ------- | ------------------------- | ---- | ------ | ------ | ----- |
| | | Google | Calendar | | | |
| | | Google | Contacts and Contact Groups | | | |
| | | | CalDAV and CardDAV | | | |
| | | | Sync Conflicts | | | |
| | | | Native apps and Disconnect | | | |
| 2026-11-30 | v0.2.0-alpha (`fixes/v0.2` at `7e9ac00`) | iCloud, app-specific password | CalDAV and CardDAV | Andrew | PASS | Connecting failed until [#300](https://github.com/tumbleweedlabs/outpost/issues/300). Connected, and events and Contacts created, edited and deleted on each side reached the other. Group membership and the read-only switch not checked. |
| 2026-11-30 | v0.2.0-alpha (`fixes/v0.2` at `7e9ac00`) | iCloud, app-specific password | Sync Conflicts | Andrew | PASS | Keep remote, Overwrite remote and Duplicate. The automatic remote-wins and local-wins settings not checked. |
| 2026-11-30 | v0.2.0-alpha (`fixes/v0.2` at `7e9ac00`) | iCloud, app-specific password | Native apps and Disconnect | Andrew | Disconnect PASS | Disconnect counted the affected items and kept local copies. DAV access to a followed collection from a native app not checked. |

Write a failure up as a GitHub issue labeled `needs-triage` and link it in
**Notes**.

## Mail accounts

`make test-interop` ([development.md](development.md#protocol-interop-dav-and-mail)) already tests Outpost's mail
client against Dovecot and Mailpit, and the Chromium suite drives a local fake
mail server. This section runs Mail against real providers and checks that
other mail apps see what Outpost does. The checks send, move and delete real
mail, so use test mailboxes or a folder of mail you don't need, and send only
to addresses you own.

Never paste a mail password, app password or OAuth secret into chat, an issue,
a test or the repository. Type it into **Settings → Mail** on the Instance
being tested. If an agent is running the Instance for you, it asks for the
password through a private secret prompt, not in chat.

### Before you start

1. Use the same HTTPS release candidate as above, with a public host name if
   you want to test Gmail sign-in from a phone.
2. **Gmail sign-in.** In Google Cloud, use the OAuth client from "Provider
   accounts", or create one for a web application with
   `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback` as a redirect URI. On the
   OAuth consent screen, add the `https://mail.google.com/` scope and add the
   test Gmail account as a test user. As an Admin, add the Google OAuth
   application in **Admin → Connected accounts → Sign in with a provider** if it
   isn't there yet. One Google application serves Calendar, Contacts and Mail.
3. **Microsoft 365 sign-in (optional).** In the Microsoft Entra admin center,
   register an application for "Accounts in any organizational directory
   and personal Microsoft accounts" with a web redirect URI of
   `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`, give it the delegated
   permissions `IMAP.AccessAsUser.All`, `SMTP.Send` and `offline_access`, and
   create a client secret. SMTP AUTH must be allowed for the test mailbox. Add
   it as a Microsoft 365 application in **Provider sign-in (OAuth)**.
4. **App passwords.** Create an app-specific password for the Fastmail
   account (Settings → Privacy & Security → App passwords, with IMAP and SMTP
   access) and for the iCloud account (account.apple.com → Sign-In and
   Security → App-Specific Passwords).
5. In each mailbox, have at least: one unread message, one conversation with
   a reply, one message with a PDF attachment, one calendar invitation from
   another account you own, and one HTML message from another account you
   own that shows an image from a web address (for example a newsletter you
   forward to yourself). In one IMAP mailbox, also keep a message older than
   the local copy window (90 days by default) that holds a word no newer
   message has, and note that word.
6. Sign in to the same mailboxes in Thunderbird on a computer and in a phone's
   mail app (Apple Mail on iOS, or Gmail or another IMAP app on Android).
   These are the "other apps" below.
7. Note each provider, sign-in method and app version for the results table.

### Connect each account

In **Settings → Mail → Add a Mail Account**, pick the preset and enter the
address. For a password or app password, use **Test connection** before
**Add account**. Gmail and Microsoft 365 with OAuth have no Test connection
button: **Continue to Google sign-in** or **Continue to Microsoft sign-in**
checks the account while adding it.

- [ ] **Gmail with OAuth.** Choose Gmail and **Continue to Google sign-in**. Google
      asks for mail access, returns to Outpost, and the account is added with
      no password typed into Outpost. Pass: the Inbox lists the same newest
      messages Gmail's own web app shows.
- [ ] **Fastmail with an app password.** Choose Fastmail; the server
      settings fill in. Pass: the connection test passes and the Inbox
      matches Fastmail's web app.
- [ ] **iCloud with an app-specific password.** Choose iCloud. Pass: the
      connection test passes and the Inbox matches iCloud Mail on the web.
- [ ] **Your own IMAP account (Generic IMAP/SMTP).** Enter the incoming and
      outgoing servers, ports and security from your provider's help page.
      Pass: the connection test passes, the folder tree matches your provider
      (Sent, Drafts, Trash, Spam and Archive show with their roles; if one
      is wrong, fix it under the account's folder roles), and the Inbox
      matches.
- [ ] **POP3.** Choose POP3/SMTP on an account that allows POP3 (Gmail,
      for example, once POP is on in Gmail's settings). Leave **Mail left on
      the server** on **Leave it on the server**. Pass: messages download
      into the local Inbox, and after **Sync now** on the account nothing is
      duplicated and the messages are still on the server (look in the
      provider's web app).
- [ ] **Microsoft 365 with OAuth (optional).** Choose Microsoft 365 and
      **Continue to Microsoft sign-in**. Pass: the account is added with no password and the Inbox matches
      Outlook on the web.
- [ ] A wrong password is refused by **Test connection** with a message that
      names the sign-in as the problem, and nothing is saved.

### Read, triage and send

Run these on at least one OAuth account and one app-password account.

- [ ] Opening an unread message marks it read after a short pause. Pass:
      it shows as read in Thunderbird and on the phone within a few minutes.
- [ ] Open the prepared HTML message. Pass: it shows with its layout, its
      web image stays blocked, and choosing **Load images** shows it.
- [ ] Star a message, archive one, move one to a folder with `V`, and move one to Trash
      one. Pass: each change shows in Thunderbird and on the phone, and in the
      provider's web app.
- [ ] Do the same four actions in Thunderbird or on the phone. Pass: Outpost
      shows each one within a few minutes, or at once while the Inbox is open
      on an account that supports `IDLE`.
- [ ] A new message sent to the account from another address appears in
      Outpost without a reload, and the unread count on the rail goes up.
- [ ] Write a message to an address you own and send it. Undo it within the
      Undo delay, then send it again. Pass: the recipient gets exactly one
      copy, and the sent message is in the provider's Sent folder once (look
      in Thunderbird or the web app).
- [ ] Reply and Reply all. Pass: the recipient's mail app threads the reply
      under the original.
- [ ] Start a message and leave it without sending. Pass: it appears in the
      provider's Drafts folder in Thunderbird, and disappears from there once
      sent from Outpost.
- [ ] Schedule a send a few minutes ahead, and snooze a conversation until a
      few minutes ahead. Pass: the message goes out at that time, and the
      conversation comes back to the Inbox as unread.
- [ ] Search finds a message by sender, subject and a word in its body, and
      **Search older mail on server** finds the older prepared message: a
      search for its noted word finds nothing locally, and the button then
      lists it.
- [ ] **Command Palette.** Typing a sender's name in the Command Palette
      lists the message under Email, and choosing it opens it.

### Drive, Contacts and Calendar

- [ ] **Save to Drive** on the PDF attachment puts it in the Drive folder you
      pick, where it previews.
- [ ] Attach a Drive file to a new message and send it. Pass: the recipient
      gets the file intact.
- [ ] Adding a sender to Contacts creates the Contact. Typing their name in
      To suggests them first.
- [ ] Open the invitation. **Accept** on its card adds the event to the
      Calendar you chose. Pass: the organizer's account receives an
      "Accepted" reply.
- [ ] On a local Outpost Calendar, create an event with your other address
      as a guest and send the invitation. Pass: it arrives there as an
      invitation that mail app can answer. Cancelling the event sends a
      cancellation that removes it from that app's calendar.

### POP3 retention

- [ ] Change the POP3 account to **Delete it from the server after** one
      day and check the next day, or to **Delete it from the server once
      downloaded**. Pass:
      the messages stay in Outpost and are gone from the server (the
      provider's web app or Thunderbird over POP3 no longer sees new copies).
- [ ] With either delete setting on, **Remove account** on the POP3
      account warns that its mail is only in Outpost before it deletes
      anything.

### Reconnect and remove

- [ ] Revoke Outpost's access in the Google account (or change the app
      password on another provider). Pass: Outpost pauses the account, shows
      **Reconnect** in every open tab, and sync resumes after you sign in
      again, with no duplicate messages.
- [ ] **Remove account** on an IMAP account. Pass: its mail leaves Outpost, and the mailbox
      in Thunderbird and on the phone is unchanged.

### Results

| Date | Release | Provider and sign-in | Area | Tester | Result | Notes |
| ---- | ------- | -------------------- | ---- | ------ | ------ | ----- |
| | | Gmail, OAuth | Connect | | | |
| | | Fastmail, app password | Connect | | | |
| | | iCloud, app-specific password | Connect | | | |
| | | Own IMAP account | Connect | | | |
| | | POP3 | Connect and retention | | | |
| | | Microsoft 365, OAuth (optional) | Connect | | | |
| | | | Read, triage and send | | | |
| | | Thunderbird | Sees Outpost's changes | | | |
| | | Phone mail app | Sees Outpost's changes | | | |
| | | | Drive, Contacts and Calendar | | | |
| | | | Reconnect and remove | | | |

Write a failure up as a GitHub issue labeled `needs-triage` and link it in
**Notes**.
