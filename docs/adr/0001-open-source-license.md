---
status: accepted
---

# Use Apache-2.0 for Outpost

Outpost will be licensed under the **Apache License 2.0 (Apache-2.0)** with standard **Inbound = Outbound** contributions (Apache-2.0 §5, no CLA or DCO). Because permissive libraries exist across all five apps (Email, Drive, Notes, Calendar, Contacts), Outpost does not need strong copyleft to integrate core dependencies, and Apache-2.0 maximizes self-hoster and community adoption while adding an explicit patent grant and patent-retaliation clause and avoiding friction when sharing code with future native desktop/mobile App Store clients.

## Considered Options

- **AGPL-3.0**: Closes the SaaS/managed-hosting loophole (§13) and allows direct in-process embedding of GPL-3.0/AGPL-3.0 components, but introduces corporate adoption friction and creates App Store / code-sharing friction for future native clients unless paired with a CLA and dual-licensing.
- **MPL-2.0**: File-level weak copyleft, but server-side-only SaaS modifications do not trigger source disclosure while adding file-header and minified-JS source-link compliance overhead.
- **MIT**: Simplest permissive license (including GPLv2-only compatibility), but lacks an explicit patent grant and patent-retaliation clause.

## Consequences

- **Inbound dependency boundary**: In-process dependencies may use permissive licenses (MIT, Apache-2.0, BSD, ISC), MPL-2.0 (with source-link compliance for any minified browser JS/Wasm), or dynamically linked LGPL-2.1+/3.0 libraries without GPL optional modules (e.g., `libvips` without Poppler, `libheif` decoding without `x265`). No GPL or AGPL code may be linked or embedded in-process. The pure-Go `sqlite-vec` extension bundled through `modernc.org/sqlite/vec` is MIT-licensed and its upstream notice (`LICENSE-SQLITE_VEC`) is propagated in `NOTICE` and `notices/go-licenses.txt`.
- **Process isolation for GPL/AGPL tools and optional helpers**: Tools such as distro-packaged `ffmpeg` (`--enable-gpl`), `poppler-utils`, or any optional GPL/AGPL CalDAV/CardDAV sidecar must run strictly as separate CLI subprocesses or isolated HTTP/DAV services (never `--enable-nonfree`). The optional local `llama-server` **AI Helper** (`ggml-org/llama.cpp`, MIT) likewise runs strictly as a separate supervised subprocess.
- **Release & container compliance**: Releases must propagate `LICENSE` and `NOTICE` attributions (including `LICENSE-SQLITE_VEC`) and automate Corresponding Source pointers/offers for any GPL/LGPL distro packages bundled in official container images (`/usr/share/doc/outpost/debian-sources.txt`). Non-apt bundled helpers fetched from pinned upstream releases — specifically `llama-server` from `ggml-org/llama.cpp` — must carry their upstream license and exact pinned source/release/SHA-256 provenance inside the image at `/usr/share/doc/outpost/llama.cpp/LICENSE` and `/usr/share/doc/outpost/llama.cpp/source.txt`.
- **Future relicensing**: Published versions remain Apache-2.0 irrevocably. Without a CLA, relicensing past external contributions requires contributor consent, though Apache-2.0's one-way compatibility with GPLv3/AGPLv3 still allows future combined releases under AGPL-3.0 if ever needed.
