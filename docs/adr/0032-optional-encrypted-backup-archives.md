---
status: proposed
---

# Optional Encrypted Backup Archives

Outpost's current database backups (`outpost backup` and scheduled daily runs) write `0600` `.tar.gz` archives holding an unencrypted SQLite `VACUUM INTO` snapshot of `outpost.db` plus `manifest.json` ([ADR-0007](0007-instance-administration-tls-observability-and-backup.md)). While saved external passwords, OIDC/SMTP secrets, TOTP secrets, and Share Link token ciphertexts inside `outpost.db` are encrypted under Data Encryption Keys (DEKs) wrapped by the `Instance Master Key` ([ADR-0002](0002-multi-user-auth-and-credential-encryption.md)), all other SQLite tables — Users, Calendars, Contacts, Tasks, Scratchpads, email headers, email bodies (`mail_fts`), Note contents (`notes_fts`), extracted Drive document text (`drive_fts`), Drive/Notes indexes, and audit logs — are plaintext inside the archive.

This ADR specifies **optional, opt-in encrypted database backup archives** (`.tar.gz.enc`) for a follow-up implementation spec. Until that follow-up ships, Outpost continues to write unencrypted `.tar.gz` archives and warns `Admin`s to encrypt any offsite copy ([Back up and restore](../backup-and-restore.md)).

## Decision

### 1. Opt-in encryption with a dedicated Backup Encryption Key separate from the Instance Master Key

- **Unencrypted `.tar.gz` remains the default.** Existing zero-config installs, scripts, and deduplicating backup tools such as `restic` (or `Borg` with repository encryption enabled) keep working without changes. Encryption turns on only when an `Admin` explicitly configures a Backup Encryption Key.
- **Strictly separate key material.** Backup archives use a dedicated 256-bit Backup Encryption Key (or multi-key ring), never the `Instance Master Key` and never a subkey derived from it.
  - Keeping the two keys separate preserves distinct trust boundaries: exposing a Backup Encryption Key on a restore-drill host or offsite machine never lets an attacker unwrap saved external passwords, OIDC/SMTP secrets, TOTP secrets, or forge `App Password` / `MCP Access Token` HMACs (which require the `Instance Master Key`).
  - It also keeps key lifecycles independent: rotating the `Instance Master Key` (`outpost keys rotate`) does not affect archive decryption, rotating the Backup Encryption Key does not require offline DB re-wrapping, and [ADR-0002](0002-multi-user-auth-and-credential-encryption.md)'s non-destructive Master Key loss boundary (`outpost keys reset-unreadable`) stays intact.
  - **Enforced separation:** `outpost serve`, `outpost backup`, `outpost config check`, and `outpost doctor` compare every key in the Backup Encryption Key ring against every key in the active `Instance Master Key` ring in constant time (`subtle.ConstantTimeCompare`) and refuse any match, regardless of `key_id` or hex/base64 encoding.
- **Infrastructure-only configuration (never in SQLite, never auto-generated).**
  - Two boot-time infrastructure settings (`env > outpost.toml`, matching `security.master_key` / `security.master_key_file`, redacted in `outpost config dump --redacted` and `slog`):
    - `OUTPOST_BACKUP_ENCRYPTION_KEY` / `backup.encryption_key`
    - `OUTPOST_BACKUP_ENCRYPTION_KEY_FILE` / `backup.encryption_key_file` (recommended, stored outside `OUTPOST_DATA_DIR` with mode `0600` or `0400`)
  - **No inline-vs-file ambiguity:** `config.Validate` rejects configurations where both `backup.encryption_key` and `backup.encryption_key_file` resolve non-empty at the same time (for example, an inline key in `outpost.toml` paired with `OUTPOST_BACKUP_ENCRYPTION_KEY_FILE` in the environment), failing fast rather than silently picking one over the other.
  - **Shared ring syntax with backup-specific errors:** Uses the same multi-key ring format as `internal/crypto/keyring.go` — either a single bare 32-byte key (base64 or 64-char hex, assigned `key_id: "default"`) or one or more `<key_id>:<key>` entries separated by commas or newlines (`#` comments and blank lines ignored). The first entry is the primary key used to encrypt new archives; secondary entries remain usable for decrypting older archives during rotation. Because `crypto.ParseKeyRing` wraps parse failures in `ErrInvalidMasterKey` (`"crypto: invalid master key"`), implementation must extract a purpose-neutral ring parser or wrap errors in a dedicated `ErrInvalidBackupKey` (`"backup: invalid encryption key"`) so `outpost config check`, `outpost doctor`, and `outpost backup` never misreport Backup Encryption Key problems as Master Key errors.
  - **Never auto-generated and never falls back to plaintext.** Outpost never creates a `backup.key` file inside `OUTPOST_DATA_DIR`. If `backup.encryption_key` or `backup.encryption_key_file` is configured and the file is missing, unreadable, or malformed, `outpost serve`, `outpost config check`, and `outpost backup` fail closed rather than writing an unencrypted archive.
  - A helper command `outpost backup keygen` generates a fresh `<key_id>:<base64>` 256-bit key to `stdout` without writing inside `OUTPOST_DATA_DIR`.
  - **Key rotation without downtime.** To rotate the Backup Encryption Key, an `Admin` prepends a new `<key_id>:<key>` entry to the Backup Encryption Key file (for example `bk2:<new>` above `bk1:<old>`) and restarts Outpost. New archives encrypt under `bk2`. Once old keys are stored safely offline (such as in a password manager), removing `bk1` from the live Instance's key file immediately prevents a future live-host compromise from decrypting historical `bk1` archives.
- **Scope.** Encryption applies to `scheduled` and `manual` archives (`outpost backup`, Admin **Back up now**, and scheduled backup runs). Automatic local `pre-migration` `.db` copies (`<OUTPOST_DATA_DIR>/backups/pre-migration/outpost-pre-migration-v*.db`, written by `internal/db` right before schema upgrades) are local crash-recovery copies beside live `outpost.db` and remain plain `.db` files; offsite sync scripts that copy `backups/` without an encrypting backup tool (such as `restic` or encrypted `Borg`) must exclude `backups/pre-migration/` and copy only `backups/scheduled/` and `backups/manual/`.

### 2. Archive envelope, file extension, and manifest metadata

- **Distinct filename extension, detected by magic bytes with mismatch guard.**
  - Unencrypted archives keep `outpost-backup-<YYYYMMDDTHHMMSSZ>[-<n>].tar.gz` (mode `0600`, starting with gzip magic `0x1f 0x8b`).
  - Encrypted archives use `outpost-backup-<YYYYMMDDTHHMMSSZ>[-<n>].tar.gz.enc` (mode `0600`, starting with 8-byte ASCII magic `OPBAK01\n`).
  - When `outpost backup --output <exact-file>` is given an explicit filename while encryption is enabled, the exact destination path is honored as today; directory targets and default paths generate the `.tar.gz.enc` name.
  - `ReadManifest`, `Verify`, and `Restore` inspect leading magic bytes (`OPBAK01\n` vs. `0x1f 0x8b`) rather than trusting extensions alone, **and fail closed with `ErrInvalidArchive` if a filename ending in `.enc` contains unencrypted gzip magic bytes (`0x1f 0x8b`)** so a plaintext swap on offsite storage can never masquerade as an encrypted archive. An `OPBAK01\n` file is always handled as encrypted regardless of filename.
- **Binary envelope layout (`.tar.gz.enc`):**

  ```text
  [ 8 bytes ]   magic: "OPBAK01\n"
  [ 4 bytes ]   header_len: big-endian uint32 (1 <= header_len <= 65536)
  [ L bytes ]   header_json: UTF-8 JSON outer envelope header
  [ N bytes ]   ciphertext: streaming ChaCha20-Poly1305 chunks (N >= 17)
  [ 32 bytes ]  trailer_sha256: SHA-256(magic || header_len || header_json || ciphertext)
  ```

- **Outer envelope header (`header_json`):** Cleartext JSON containing only non-sensitive operational metadata so `backup.List`, retention pruning, `outpost doctor`, the Admin Backups screen, and keyless envelope verification work without holding old decryption keys:

  ```json
  {
    "envelope_version": 1,
    "encrypted": true,
    "alg": "hkdf-sha256-chacha20poly1305-stream-v1",
    "kdf": "hkdf-sha256",
    "key_id": "bk1",
    "salt": "<base64-encoded 32-byte CSPRNG salt>",
    "chunk_size": 65536,
    "payload_format": "tar.gz",
    "created_at": "2026-12-12T03:00:00.123456789Z",
    "outpost_version": "1.1.0",
    "schema_version": 42
  }
  ```

  - `created_at` encodes UTC `time.Time` in RFC 3339 nanosecond format (matching `Manifest.CreatedAt` in `internal/backup/backup.go`), and outer/inner timestamp cross-checks compare parsed timestamps with `time.Equal`.
  - `database_size` and `database_sha256` are **intentionally omitted** from the outer header so offsite observers cannot learn exact database sizes or compare database hashes across snapshots; both stay inside the encrypted inner `manifest.json`.
  - Readers strictly bound `header_len` (`<= 64 KiB`), validate `chunk_size` to `[4096, 1048576]` (default `65536` bytes — preventing memory-exhaustion attacks from untrusted files), require `salt` to decode to exactly 32 bytes, and validate `key_id` with `internal/crypto`'s identifier rule (`[A-Za-z0-9_-]{1,64}`).
- **Streaming chunked AEAD (STREAM construction):**
  - Uses Go's stdlib `crypto/hkdf` + `golang.org/x/crypto/chacha20poly1305` (both already in `go.mod`, zero new dependencies) so arbitrarily large SQLite snapshots encrypt and decrypt in constant memory without buffering the archive in RAM.
  - **Per-archive payload key:** `K_payload = HKDF-SHA256(ikm=backup_key[key_id], salt=salt, info="outpost:v1:backup-archive-payload", len=32)`.
  - **Per-chunk nonce (12 bytes):** bytes `0..2` are zero (`0x00`), bytes `3..10` hold the 64-bit big-endian chunk index `i` (`0, 1, 2, ...`, refusing overflow past `2^64 - 1`), and byte `11` holds `last_chunk_flag` (`0x00` for every non-final chunk, `0x01` for the final chunk).
  - **Header-bound AEAD Associated Data (AAD):** every chunk passes `"outpost:v1:backup-chunk:" || SHA-256(magic || header_len || header_json)` as AAD, cryptographically binding every outer header byte (`envelope_version`, `alg`, `kdf`, `key_id`, `salt`, `chunk_size`, `payload_format`, `created_at`, `outpost_version`, `schema_version`) so any header tampering or downgrade fails AEAD authentication on chunk 0.
  - **Final-chunk framing (1-byte lookahead, no trailing empty chunk):** Every non-final chunk has exact ciphertext length `chunk_size + 16`. For any non-empty payload (every valid `.tar.gz`), the final chunk holds `1..chunk_size` plaintext bytes (`17..chunk_size + 16` ciphertext bytes) and seals with `last_chunk_flag = 0x01`. Total ciphertext length `N` therefore always satisfies `N >= 17` and `(N % (chunk_size + 16)) == 0 || (N % (chunk_size + 16)) >= 17`. Truncating at any chunk boundary or reordering/dropping chunks fails AEAD authentication.
  - **Compress-then-encrypt rationale:** Compressing `outpost.db` into `.tar.gz` before encrypting keeps the existing 3–5× SQLite compression ratio and feeds decrypted bytes straight into `internal/backup`'s existing `.tar.gz` verifier. Backups are offline Admin-only whole-database snapshots never exposed to an interactive chosen-plaintext oracle, so CRIME/BREACH-style length oracles do not apply here.
- **Outer SHA-256 trailer (`trailer_sha256`):**
  - Fixed 32-byte digest at `EOF - 32` computed over `magic || header_len || header_json || ciphertext`.
  - Purpose: accidental bit-rot and truncated-transfer detection on keyless storage hosts (`outpost backup verify --envelope-only`). It is explicitly **not** a tamper-proof authenticator against an active attacker (who could recompute an unkeyed SHA-256); real authenticity comes exclusively from the AEAD tags verified with the Backup Encryption Key.
- **Inner `manifest.json` and operational metadata:**
  - The decrypted payload is a standard single-member `.tar.gz` containing `manifest.json` (`format_version: 1`) followed by `outpost.db`.
  - For unencrypted `.tar.gz` archives, `manifest.json` stays byte-for-byte identical to today (`encryption` omitted; any `encryption` block inside a plaintext `.tar.gz` is rejected).
  - For encrypted `.tar.gz.enc` archives, inner `manifest.json` includes an additive `"encryption": { "alg": "hkdf-sha256-chacha20poly1305-stream-v1", "key_id": "<id>" }` object. During decryption, `Verify` and `Restore` cross-check that the inner `manifest.json` matches the outer envelope header's `outpost_version`, `schema_version`, `created_at` (via `time.Equal`), `alg`, and `key_id`, failing closed on any mismatch.
  - `backup.Entry`, `backup_runs`, `AdminBackupItem`, CLI `--json` output, and `backup.created` / `backup.restored` `audit_logs` metadata record `encrypted: bool` and `encryption_key_id` (omitted when false). `AdminBackupSchedule` reports read-only encryption status (`encryption_enabled`, `encryption_key_id`, `encryption_source`), never key material.
  - `backup.List` and `Prune` recognize both `.tar.gz` and `.tar.gz.enc` in `scheduled/` and `manual/`, counting both together under `backup.keep_scheduled` so enabling or disabling encryption does not strand old archives.
- **Plaintext staging hygiene during encrypted `Create`:**
  - Today, `Create` (`internal/backup/backup.go`) places its temporary `.outpost-backup-work-*` directory and temporary archive inside `destDir`. When encryption is enabled, `destDir` may be an untrusted external or offsite mount (for example `outpost backup --output /mnt/nas/`).
  - **Hard rule:** When encryption is enabled, **no plaintext snapshot, plaintext tarball, or decrypted verification extract may ever be written to `destDir`**. All plaintext staging (`VACUUM INTO` snapshot, streaming tar/gzip into the AEAD encryptor, and post-write verification extraction) must live inside a private `0700` local work directory on the Instance (under `<OUTPOST_DATA_DIR>/backups/.work/`, or a private `0700` local temp directory when `DataDir` is not set), with stale `.outpost-backup-work-*` directories swept on Instance startup and at the start of `Create` so a `SIGKILL` or power loss never leaves orphaned plaintext snapshots behind. Only the encrypted `.tmp` file (and its atomic link/rename to `.tar.gz.enc`) may ever be written to `destDir`.
  - Post-write verification runs full decryption + inner verification using the active Backup Encryption Key (extracting only inside the private local work directory) before atomically publishing the ciphertext archive into `destDir`, preserving Outpost's guarantee that a broken archive is never published.

### 3. How `outpost restore` locates the decryption key and fails closed

- **CLI flags and resolution precedence:**
  - `outpost restore [--config outpost.toml] [--backup-key-file <path>] [--allow-unencrypted] [--json] <archive>`
  - Outpost deliberately does **not** add a raw `--backup-key <secret>` CLI argument, because command-line flags leak in process listings (`ps`) and shell history. `--backup-key-file -` reads the key ring from `stdin` (for piping from a secret manager without touching disk).
  - Precedence for locating the Backup Encryption Key ring:
    1. `--backup-key-file <path>` (or `-` for `stdin`) — always overrides config when passed.
    2. Resolved config from `config.Resolve` (`env > outpost.toml`): either `backup.encryption_key` (`OUTPOST_BACKUP_ENCRYPTION_KEY`) or `backup.encryption_key_file` (`OUTPOST_BACKUP_ENCRYPTION_KEY_FILE`), never both at once (rejected by `config.Validate`).
  - No fallback file inside `OUTPOST_DATA_DIR` is ever read.
- **Fail-closed behavior inside `Restore`'s safety order (`internal/backup/restore.go`):**
  1. Acquire `outpost.lock` (refuse if `outpost serve` is running).
  2. Inspect leading magic bytes and filename **before** writing `restore_in_progress` or moving the current `outpost.db`:
     - **Filename/magic mismatch (`.enc` file with gzip `0x1f 0x8b` bytes):** Fail closed immediately with `ErrInvalidArchive`.
     - **Encrypted archive (`OPBAK01\n`) with no Backup Encryption Key supplied:** Fail closed immediately with a dedicated error naming the required `key_id` from the outer header and how to provide it (`--backup-key-file`, `OUTPOST_BACKUP_ENCRYPTION_KEY_FILE`, or `OUTPOST_BACKUP_ENCRYPTION_KEY`).
     - **Encrypted archive whose `key_id` is absent from the supplied key ring:** Fail closed immediately, naming the archive's `key_id` and the key IDs present in the ring.
     - **Wrong key, tampered header, tampered ciphertext, or truncated stream:** Fail closed on outer SHA-256 or AEAD authentication failure, returning a clear error distinguishing key/authentication failure from missing-key failure. Each chunk is authenticated in memory before any decrypted byte enters the gzip/tar extractor, and the private staging directory (`0700` inside `OUTPOST_DATA_DIR`, extracted snapshot `0600`) is removed on `defer` so partial plaintext never survives a failure.
     - **Outer/inner metadata mismatch:** Fail closed if decrypted inner `manifest.json` disagrees with the outer envelope header (`outpost_version`, `schema_version`, `created_at` via `time.Equal`, `alg`, `key_id`).
     - **Unencrypted archive (`0x1f 0x8b`) when any Backup Encryption Key is configured or passed:** Fail closed by default unless the `Admin` explicitly passes `--allow-unencrypted`. Requiring `--allow-unencrypted` whenever any Backup Encryption Key is resolved (whether via `--backup-key-file`, env var, or `outpost.toml`) prevents an attacker with write access to offsite storage from silently downgrading an encrypted backup to an unauthenticated plaintext archive, while still letting an `Admin` deliberately restore a pre-encryption legacy archive.
     - **Unencrypted archive (`0x1f 0x8b`) when no Backup Encryption Key is configured or passed:** Restores normally, matching today's behavior.
  3. Refuse schema versions newer than the binary (`ErrSchemaNewer`).
  4. Verify the **Instance Master Key** unwraps every wrapped DEK in the restored `outpost.db` (independent of the Backup Encryption Key — both keys are verified before the live database is touched).
  5. Proceed with Steps 5–8 unchanged: write `restore_in_progress`, move existing `outpost.db` (+ `-wal`/`-shm`) to the dated safety copy, atomically place the restored database, sync Scratchpads, write `restore_reconcile`, clear `restore_in_progress`, and record `backup.restored` in `audit_logs`. All loaded Backup Encryption Key bytes are zeroized (`ring.Zeroize()`) on exit.
- **Resuming an interrupted restore (`internal/backup/interrupted.go`):**
  - `RestoreIntent` records additive `encrypted` and `encryption_key_id` fields when restoring an encrypted archive. If the restore stops part-way, `outpost serve` and `outpost doctor` include the archive's `key_id` and remind the `Admin` to supply `--backup-key-file` (or keep the Backup Encryption Key configured) when re-running `outpost restore <archive>`. `outpost restore --undo` needs no Backup Encryption Key because it puts back the local pre-restore database safety copy.

### 4. What `outpost backup verify` checks with vs. without the key

`outpost backup verify` keeps its standalone zero-config behavior for unencrypted `.tar.gz` archives (when no Backup Encryption Key is configured) and extends its signature for encrypted archives:

```text
outpost backup verify [--config outpost.toml] [--backup-key-file <path>] [--envelope-only] [--allow-unencrypted] [--temp-dir <dir>] [--json] <archive>
```

| Check | Unencrypted `.tar.gz` | Encrypted `.tar.gz.enc` **with key** (default) | Encrypted `.tar.gz.enc` **without key** (default) | Encrypted `.tar.gz.enc` **without key + `--envelope-only`** |
| ----- | --------------------- | ---------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------- |
| Exit code on valid archive | `0` (requires `--allow-unencrypted` if a Backup Encryption Key is active) | `0` | **Non-zero (fails closed)** — reports required `key_id` | `0` (explicit partial check) |
| Magic bytes, `.enc` mismatch guard, header bounds & outer JSON schema | Gzip magic + `.enc` guard | Checked | Checked (to report `key_id`) | Checked |
| Structural chunk framing (`N >= 17`, valid final chunk size) | N/A | Checked | Not reached | Checked |
| Outer SHA-256 trailer (bit-rot / truncation detection) | N/A | Checked | Not reached | Checked |
| Key lookup + streaming AEAD tag & header-AAD authentication | N/A | Checked | Skipped (error) | **Not checked** (cannot detect active tampering) |
| Inner gzip CRC32/ISIZE, strict tar paths, trailing bytes | Checked | Checked | Skipped (error) | **Not checked** |
| Inner `manifest.json` + outer/inner header cross-check | Manifest only | Checked | Skipped (error) | **Not checked** |
| Extracted `outpost.db` size & constant-time `database_sha256` | Checked | Checked | Skipped (error) | **Not checked** |
| Read-only SQLite `PRAGMA integrity_check` & schema match | Checked | Checked | Skipped (error) | **Not checked** |

- **Why default keyless verify fails closed:** Monitoring scripts and cron jobs treat exit `0` from `outpost backup verify` as proof that the archive contains an intact, restorable SQLite database. Silently returning `0` without decrypting would mask a missing/wrong key or corrupt inner database until a real restore failed.
- **Consistent plaintext downgrade guard:** Just like `outpost restore`, `outpost backup verify` fails closed on a `.enc` filename carrying gzip magic bytes and requires `--allow-unencrypted` whenever a Backup Encryption Key is resolved (via `--backup-key-file`, env, or config) and the target is an unencrypted `.tar.gz`.
- **When `--envelope-only` is used:** Offsite storage hosts that intentionally do not hold the Backup Encryption Key can run `outpost backup verify --envelope-only <archive>` to confirm the file is a well-formed Outpost encrypted archive whose bytes were not truncated or corrupted in transit. Human output explicitly prints `Verification scope: envelope-only (not decrypted; SQLite integrity not checked)` alongside `Key ID`, `Outpost version`, `Schema version`, and `Created at`; `--json` reports `"verified": true`, `"encrypted": true`, `"key_id": "<id>"`, `"verification_scope": "envelope_only"`, and `"integrity_check": "skipped"`. Passing `--envelope-only` for an unencrypted `.tar.gz` fails with a clear usage error.
- **Full verification with key and temporary plaintext handling:** Uses the same key resolution precedence as `outpost restore` (`--backup-key-file` > resolved config). Keyed verification extracts `outpost.db` into a private `0700` staging directory (file mode `0600`, removed on `defer`) placed under `--temp-dir` when specified, otherwise under `<OUTPOST_DATA_DIR>/backups/.work/` when `--config` / `OUTPOST_DATA_DIR` is active, and falling back to a private `0700` subdir under `os.TempDir()` for standalone runs (documenting that Admins running keyed verification on shared hosts should point `--temp-dir` to a private encrypted or `tmpfs` directory). Human output prints `Encrypted: yes (key_id: <id>)`, `Verification scope: full`, and `Integrity check: ok`; `--json` reports `"verified": true`, `"encrypted": true`, `"key_id": "<id>"`, `"verification_scope": "full"`, and `"integrity_check": "ok"`.

### 5. `outpost doctor` checks

When the follow-up spec lands, `outpost doctor` adds a non-failing `backup_key_location` warning whenever `backup.encryption_key_file` resolves (after symlinks) inside `OUTPOST_DATA_DIR` (mirroring `master_key_location`), fails its backup-key check if the configured key file is unreadable/invalid or duplicates any `Instance Master Key` entry, and keeps the existing `backups` freshness check working on `.tar.gz.enc` files via their cleartext outer envelope header.

## Considered Options

- **Reusing or deriving the Backup Encryption Key from the `Instance Master Key`:** Rejected. Collapses two security boundaries into one secret, makes Backup Encryption Key rotation and Master Key rotation interfere with each other, and means giving a restore-drill or verification machine the backup key would also let it decrypt every User's saved mail/sync/TOTP credentials and forge `App Password` / `MCP Access Token` HMACs.
- **Using `filippo.io/age` (X25519 public-key recipient or scrypt passphrase):** Considered seriously. Public-key encryption lets the live Instance hold only a public key so a live-host compromise cannot decrypt historical archives, and archives can be decrypted with the standalone `age` CLI. Rejected for v1 because: (1) `age` headers do not carry operational metadata (`created_at`, `outpost_version`, `schema_version`) or an unkeyed ciphertext digest, which would require wrapping `age` inside a second outer container anyway so `backup.List`, Admin Backups, `outpost doctor`, and `--envelope-only` verify keep working; (2) a public-key-only Instance cannot run `Create`'s post-write decryption + SQLite `PRAGMA integrity_check` on the written file before publishing it; (3) it adds a third-party crypto dependency and a second key format distinct from Outpost's `<key_id>:<base64>` key ring. Outpost's symmetric key ring still protects historical archives after rotation by removing retired `key_id`s from the live Instance's key file, and `envelope_version` leaves room to add an asymmetric recipient mode (e.g., `OPBAK02\n` or a new `alg`) in a future version if needed.
- **Encrypting only `outpost.db` inside a normal `.tar.gz` (plaintext `manifest.json` + `outpost.db.enc`):** Rejected. Reusing the `.tar.gz` extension makes encrypted and unencrypted archives look identical on offsite storage, leaks `database_size` and `database_sha256` unless `manifest.json` is split, and compressing already-encrypted bytes destroys gzip's 3–5× compression ratio unless `outpost.db` is double-wrapped inside `.tar`.
- **Single-shot AEAD over the entire `.tar.gz` in memory:** Rejected. Buffering a multi-hundred-megabyte or multi-gigabyte SQLite backup archive in RAM risks out-of-memory crashes on small self-hosted VPSes and single-board computers; 64 KiB STREAM chunking bounds memory usage cleanly.
- **Making keyless `outpost backup verify` succeed (exit `0`) by default:** Rejected. Scripts expect exit `0` from `outpost backup verify` to guarantee SQLite integrity; failing closed by default while offering explicit `--envelope-only` protects automated checks from silent false positives.

## Consequences

- **Backwards compatible by default:** Existing `.tar.gz` archives, scheduled backups, `restic`/encrypted `Borg` workflows, and standalone `outpost backup verify` commands keep working unchanged until an `Admin` opts into `OUTPOST_BACKUP_ENCRYPTION_KEY` or `OUTPOST_BACKUP_ENCRYPTION_KEY_FILE`.
- **Offsite confidentiality without sacrificing operational tooling:** `backup.List`, `Prune`, `outpost doctor`, and the Admin Backups screen read non-sensitive envelope headers from `.tar.gz.enc` files without needing retired decryption keys, while sensitive database contents, sizes, and content hashes remain encrypted and no plaintext staging files ever land on external `--output` mounts.
- **Two keys to safeguard when enabled:** `Admin`s who enable backup encryption must store the Backup Encryption Key separately from both offsite archives and the `Instance Master Key`. Losing the Backup Encryption Key renders encrypted archives permanently unreadable (by design); losing the `Instance Master Key` alone still leaves the backup decryptable and recoverable via `outpost keys reset-unreadable`.
- **Follow-up implementation scope:** This ADR records the design only. No encryption code ships in this release; the implementation, config schema fields, CLI flags, `AdminBackupItem` / `AdminBackupSchedule` OpenAPI additions, `GLOSSARY.md` entry for `Backup Encryption Key`, and test coverage land in a dedicated follow-up spec.
