# Install Outpost

Outpost runs as one program with one data directory. Pick one way to run it:

- **[Docker Compose](#docker-compose)** with the reference stack, which puts
  Caddy in front for HTTPS. This is the simplest choice for a VPS.
- **[Bare metal with systemd](#bare-metal-with-systemd)** on Linux, using the
  static binary from a GitHub Release, behind a reverse proxy you already run.

Both serve the Instance on an `https://` address. Every setting is listed in
the [settings reference](configuration.md). After installing, set up
[backups](backup-and-restore.md) before you put real data in.

## Before you start

- A domain name (for example `outpost.example.com`) whose DNS points at the
  server. Outpost needs a real `https://` address: phones and calendar apps
  refuse plain HTTP accounts, and session cookies are only marked secure on
  HTTPS.
- Ports 80 and 443 open to the internet if Caddy or your proxy gets its
  certificate from Let's Encrypt.
- For bare metal: an x86-64 or arm64 Linux server with systemd.

## Docker Compose

The reference stack is in the repository's `deploy/` folder:
`deploy/docker-compose.yml`, `deploy/Caddyfile` and `deploy/.env.example`.
Use the copies from the tag you are installing.

1. Copy the three files into a folder on the server, naming the example
   `.env`:

   ```sh
   mkdir ~/outpost && cd ~/outpost
   cp <checkout>/deploy/docker-compose.yml <checkout>/deploy/Caddyfile .
   cp <checkout>/deploy/.env.example .env
   ```

2. Edit `.env` and set `OUTPOST_DOMAIN` to your domain. To stay on one release
   instead of following the newest, also set `OUTPOST_IMAGE`, for example
   `ghcr.io/tumbleweedlabs/outpost:v1.0.0`. Without it the stack runs the
   `release` tag.
3. Start it:

   ```sh
   docker compose up -d
   ```

4. Open `https://<your domain>` and create the first Admin.

What the stack does:

- Caddy publishes ports 80 and 443, gets the certificate and forwards to
  Outpost on port 8080 inside a private Compose network. Outpost itself
  publishes no port.
- `OUTPOST_PUBLIC_URL` is `https://<OUTPOST_DOMAIN>` unless you set it in
  `.env`.
- `OUTPOST_TRUSTED_PROXIES` defaults to the private address ranges Docker uses,
  so Outpost sees each visitor's real address. Narrow it to Caddy's subnet if
  other containers join the network.
- All data lives in the `outpost-data` volume, mounted at `/var/lib/outpost`:
  the database, the generated Master Key (`master.key`), backups and Drive
  files. `docker compose down` keeps the volume. `docker compose down
  --volumes` deletes it, and with it the Instance.
- The image runs as user and group `10001:10001` and includes FFmpeg, libvips
  and Poppler (so every Drive preview works), plus `llama-server` (without model
  weights) for optional built-in semantic search.

### Master Key placement (Docker Compose)

On a fresh install, Outpost generates `/var/lib/outpost/master.key` inside the
`outpost-data` volume so first boot works without extra setup. Keeping the key
inside `OUTPOST_DATA_DIR` means a backup or snapshot of the volume can bundle
the Master Key with the encrypted database secrets, so `outpost doctor` emits a
non-failing `master_key_location` warning until you move it. Outpost never moves
an existing key file on its own.

For a hardened setup, place the Master Key file outside `OUTPOST_DATA_DIR` and
point `OUTPOST_MASTER_KEY_FILE` at it (or supply `OUTPOST_MASTER_KEY` from your
secret store). For example, mount a host file owned by `10001:10001` with mode
`0600` (or `0400`) read-only into the container:

```yaml
services:
  outpost:
    environment:
      OUTPOST_MASTER_KEY_FILE: "/run/secrets/outpost_master_key"
    volumes:
      - outpost-data:/var/lib/outpost
      - /etc/outpost/master.key:/run/secrets/outpost_master_key:ro
```

See [Back up and restore](backup-and-restore.md#keep-the-master-key-outside-the-data-directory)
for the steps to move an existing generated `master.key` safely.

To change a setting that `.env` does not cover, add it under `environment:` in
the `outpost` service and run `docker compose up -d` again. Run Outpost's
commands inside the running container:

```sh
docker compose exec outpost outpost doctor
```

The reference Caddyfile sends HSTS (`Strict-Transport-Security: max-age=31536000`)
so browsers enforce HTTPS for a year, including on proxy error pages. Outpost
also sends the same header on verified HTTPS requests.

## Bare metal with systemd

Each GitHub Release carries a static binary for Linux x86-64
(`linux-amd64`), Linux arm64 (`linux-arm64`) and macOS on Apple silicon
(`darwin-arm64`), plus a `SHA256SUMS` file. The systemd files are in the
repository's `deploy/systemd/` folder. Use the copies from the tag you are
installing.

1. Download the archive for your server and check it:

   ```sh
   TAG=v1.0.0
   ARCH=amd64   # or arm64
   gh release download "$TAG" -R tumbleweedlabs/outpost \
     -p "outpost-$TAG-linux-$ARCH.tar.gz" -p SHA256SUMS
   sha256sum --check --ignore-missing SHA256SUMS
   tar -xzf "outpost-$TAG-linux-$ARCH.tar.gz"
   ```

2. Install the binary and create the `outpost` system user:

   ```sh
   sudo install -m 0755 "outpost-$TAG-linux-$ARCH/outpost" /usr/local/bin/outpost
   sudo install -m 0644 deploy/systemd/outpost-sysusers.conf /etc/sysusers.d/outpost.conf
   sudo systemd-sysusers
   ```

3. Create the settings file from the example. It may hold secrets, so only
   root can read it:

   ```sh
   sudo install -d -m 0755 /etc/outpost
   sudo install -m 0600 -o root -g root deploy/systemd/outpost.env.example /etc/outpost/outpost.env
   sudoedit /etc/outpost/outpost.env
   ```

   Set `OUTPOST_PUBLIC_URL` to your `https://` address. The example already
   trusts a proxy on the same machine (`OUTPOST_TRUSTED_PROXIES=127.0.0.1/32,::1/128`).

4. Install and start the service:

   ```sh
   sudo install -m 0644 deploy/systemd/outpost.service /etc/systemd/system/outpost.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now outpost.service
   ```

5. Point your reverse proxy at `127.0.0.1:8080` (see
   [Reverse proxy and TLS](#reverse-proxy-and-tls)), then open your
   `https://` address and create the first Admin.

The service keeps its data in `/var/lib/outpost`, readable only by the
`outpost` user. Logs go to the journal: `journalctl -u outpost`. The unit runs
Outpost in a sandbox that can write only to its data directory. Change the
unit with `sudo systemctl edit outpost.service`; the comments at the top of
`outpost.service` show the overrides for an `outpost.toml` file, Drive storage
outside `/var/lib/outpost` (`ReadWritePaths=`), and direct TLS on port 443.

### Master Key placement (bare metal)

On a fresh install, Outpost generates `/var/lib/outpost/master.key` inside
`OUTPOST_DATA_DIR`, and `outpost doctor` emits a non-failing
`master_key_location` warning until you move it outside the data directory.
Outpost never moves an existing key file on its own.

To keep the Master Key separate from `/var/lib/outpost` backups, store it at
`/etc/outpost/master.key` owned by `outpost:outpost` with mode `0600` (or
`0400`), and set `OUTPOST_MASTER_KEY_FILE=/etc/outpost/master.key` in
`/etc/outpost/outpost.env`. The `outpost.service` unit already gives the
`outpost` user read access to `/etc/outpost`. See
[Back up and restore](backup-and-restore.md#keep-the-master-key-outside-the-data-directory)
for the steps to move an existing key file safely.

### Running commands on bare metal

Outpost's commands (`doctor`, `backup`, `restore` and the rest) must run as the
`outpost` user with the same settings as the service. This shell function does
that through systemd:

```sh
outpost-run() {
  sudo systemd-run --quiet --pipe --wait --collect \
    -p User=outpost -p Group=outpost \
    -p EnvironmentFile=/etc/outpost/outpost.env \
    -p Environment=OUTPOST_DATA_DIR=/var/lib/outpost \
    -p WorkingDirectory=/var/lib/outpost \
    /usr/local/bin/outpost "$@"
}

outpost-run doctor
```

### Drive previews on bare metal

Outpost works without any extra packages, but Drive previews of photos, PDFs
and video need FFmpeg, libvips and Poppler, and Linux's `prlimit` to run them
safely. On Debian or Ubuntu:

```sh
sudo apt install ffmpeg libvips-tools poppler-utils util-linux
```

`outpost doctor` reports which of these it found. A missing tool is a warning,
not a failure.

### Local AI helper (`llama-server`) on bare metal

Semantic search is optional and off by default. Outpost starts `llama-server`
only when built-in embeddings are configured; if you prefer, you can skip this
section and point `OUTPOST_AI_EMBEDDINGS_URL` at an existing OpenAI-compatible
endpoint (such as Ollama or LM Studio).

Outpost supervises `llama-server` strictly on `127.0.0.1` with a per-start
random API key, capped CPU threads, lowered scheduling priority (`nice`), and
Linux `prlimit` memory limits.

1. Install the runtime libraries (`libgomp1`, `libstdc++6`, OpenSSL 3) and
   `prlimit` (`util-linux`) on Debian 13+ or Ubuntu 24.04+:

   ```sh
   sudo apt install libgomp1 libssl3t64 libstdc++6 util-linux
   ```

   On Debian 12 or Ubuntu 22.04, use `libssl3` in place of `libssl3t64`.

2. Download the pinned `ggml-org/llama.cpp` (`b13171`, MIT License) CPU archive
   for your server architecture, verify its SHA-256 checksum, and install
   `llama-server` alongside its shared libraries:

   ```sh
   LLAMA_VER=b13171
   # For x86-64 (amd64):
   LLAMA_ARCH=x64
   LLAMA_SHA256=9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b
   # For arm64 instead, use:
   # LLAMA_ARCH=arm64
   # LLAMA_SHA256=3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d

   curl -fsSL -o "llama-${LLAMA_VER}.tar.gz" \
     "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_VER}/llama-${LLAMA_VER}-bin-ubuntu-${LLAMA_ARCH}.tar.gz"
   printf '%s  %s\n' "$LLAMA_SHA256" "llama-${LLAMA_VER}.tar.gz" | sha256sum -c -

   tar -xzf "llama-${LLAMA_VER}.tar.gz"
   sudo install -d -m 0755 /usr/local/lib/llama
   sudo cp -a \
     "llama-${LLAMA_VER}/llama-server" \
     "llama-${LLAMA_VER}/libllama-server-impl.so" \
     "llama-${LLAMA_VER}"/libllama-common.so* \
     "llama-${LLAMA_VER}"/libllama.so* \
     "llama-${LLAMA_VER}"/libmtmd.so* \
     "llama-${LLAMA_VER}"/libggml*.so* \
     /usr/local/lib/llama/
   sudo chmod 0755 /usr/local/lib/llama/llama-server
   sudo ln -sf /usr/local/lib/llama/llama-server /usr/local/bin/llama-server
   printf '/usr/local/lib/llama\n' | sudo tee /etc/ld.so.conf.d/llama.conf >/dev/null
   sudo ldconfig
   llama-server --version
   ```

3. Download the EmbeddingGemma GGUF model (~318 MiB), verify its SHA-256
   checksum, and place it in the Instance's models directory (model weights are
   never bundled with Outpost or the Docker image):

   ```sh
   MODEL_FILE=embeddinggemma-300M-Q8_0.gguf
   MODEL_SHA256=b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63

   curl -fsSL -o "$MODEL_FILE" \
     "https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF/resolve/main/${MODEL_FILE}"
   printf '%s  %s\n' "$MODEL_SHA256" "$MODEL_FILE" | sha256sum -c -

   sudo install -d -m 0750 -o outpost -g outpost /var/lib/outpost/models
   sudo install -m 0640 -o outpost -g outpost "$MODEL_FILE" "/var/lib/outpost/models/${MODEL_FILE}"
   ```

4. Enable built-in embeddings in `/etc/outpost/outpost.env`, restart Outpost,
   and confirm readiness with `outpost doctor`:

   ```sh
   # In /etc/outpost/outpost.env (relative paths resolve inside /var/lib/outpost/models/):
   OUTPOST_AI_EMBEDDINGS_MODEL_FILE=embeddinggemma-300M-Q8_0.gguf
   ```

   ```sh
   sudo systemctl restart outpost.service
   outpost-run doctor
   ```

   (In Docker Compose, copy or mount the verified `.gguf` file under
   `/var/lib/outpost/models/` and set `OUTPOST_AI_EMBEDDINGS_MODEL_FILE` in the
   `outpost` service environment.)

**Gemma license terms:** `embeddinggemma-300M-Q8_0.gguf` is a Google Gemma
model governed by the [Gemma Terms of Use](https://ai.google.dev/gemma/terms)
and the [Gemma Prohibited Use Policy](https://ai.google.dev/gemma/prohibited_use_policy),
which are separate from Outpost's Apache-2.0 license and `llama.cpp`'s MIT
license. Review and accept those terms before downloading or running
EmbeddingGemma weights, and follow their notice and use-restriction requirements
if you redistribute or deploy the model.

## Reverse proxy and TLS

Outpost needs to know its public address and which proxy it can trust:

- `OUTPOST_PUBLIC_URL` is the `https://` address people type. Outpost uses it
  for links, sign-in callbacks and secure cookies.
- `OUTPOST_TRUSTED_PROXIES` lists the addresses (or ranges) of your proxy.
  Outpost reads the visitor's real address and protocol from the
  `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host` headers only
  when a request comes from one of these. Leave out anything else: a trusted
  address can claim to be any visitor.

When `OUTPOST_PUBLIC_URL` uses `https://` and a request arrives over HTTPS
(direct TLS or `X-Forwarded-Proto: https` from a proxy listed in
`OUTPOST_TRUSTED_PROXIES`), Outpost sends HSTS
(`Strict-Transport-Security: max-age=31536000`), skipping `localhost` and
`*.localhost`. Plain HTTP requests and untrusted proxy headers never receive
HSTS.

Any proxy that forwards those headers works. The proxy must also:

- pass request bodies through without a small size limit, because Drive
  uploads can be large;
- not buffer responses, so live updates (server-sent events) arrive at once.

A Caddy site block, which does all of this by default:

```caddyfile
outpost.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

An nginx server block:

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name outpost.example.com;
    ssl_certificate     /etc/letsencrypt/live/outpost.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/outpost.example.com/privkey.pem;

    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 1h;
    }
}
```

`outpost doctor` checks that the public address and proxy settings agree
(the `public_url_proxy` check).

### Direct TLS, without a proxy

Outpost can serve HTTPS itself. Set `OUTPOST_TLS_CERT_FILE` and
`OUTPOST_TLS_KEY_FILE` to the PEM certificate chain and private key, and
`OUTPOST_PUBLIC_URL` to the `https://` address. Outpost then sends HSTS
(`Strict-Transport-Security: max-age=31536000`).

Outpost picks up a renewed certificate by itself within a second of the files
changing. Send `SIGHUP` (`sudo systemctl reload outpost` once the unit has the
`ExecReload=` override) to reload at once. If the new pair does not load,
Outpost logs the error and keeps serving the old one.

To listen on port 443 under systemd, set `OUTPOST_LISTEN_ADDR=:443` and add
the port-binding override shown in `outpost.service`. The `outpost` user must
be able to read the certificate and key.

## Check the install

Run `outpost doctor` (in Docker, `docker compose exec outpost outpost doctor`;
on bare metal, `outpost-run doctor`). It prints one line per check, with a fix
for anything that is wrong, and exits with an error when a check fails. It is
safe to run while Outpost is serving. It checks:

- the settings, and the permissions on the data directory and key file;
- the database's integrity, Tasks search index, and pending migrations;
- that the Master Key opens the stored keys, and whether the key file sits
  inside `OUTPOST_DATA_DIR` (a default fresh install emits a non-failing
  `master_key_location` warning until you move the key outside the data
  directory);
- that each Storage Backend can be reached and written;
- the Drive preview tools;
- the public address and proxy settings;
- the age of the newest backup.

Add `--json` for output a script can read.

To check settings without starting anything, run `outpost config check`. To
see the settings Outpost will use, with secrets hidden, run
`outpost config dump --redacted`.

## The first Admin

The first person to open a new Instance creates the Admin account. To create
it without the browser, set `OUTPOST_BOOTSTRAP_ADMIN_EMAIL` and
`OUTPOST_BOOTSTRAP_ADMIN_PASSWORD` before the first start
([settings reference](configuration.md#headless-bootstrap)), or run
`outpost bootstrap --email <email> --password <password>` while Outpost is
stopped. The settings are ignored once the Instance has been set up.

## Next steps

- [Back up the Instance](backup-and-restore.md), including the Master Key.
- [Set up Outbound SMTP](outbound-smtp.md) if you want storage warnings by
  email.
- [Turn on metrics](metrics.md) if you run Prometheus.
- Read [how to upgrade](upgrade.md) before the next release.
