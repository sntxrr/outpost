<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/outpost-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/outpost-logo-light.svg">
    <img alt="Outpost" src="docs/images/outpost-logo-light.svg" height="48">
  </picture>
</h1>

*A small, distinctive place of refuge, connected to a much larger landscape of people, ideas, and possibilities.*

A self-hosted personal cloud for individuals, families, and small teams. Outpost brings **Mail**, **Calendar**, **Contacts**, **Tasks**, **Drive**, and **Notes** together in one private workspace you run on your own hardware.

**[User Guide (GitHub Wiki)](https://github.com/tumbleweedlabs/outpost/wiki)** · **[Install](https://github.com/tumbleweedlabs/outpost/wiki/Install)** · **[Changelog](CHANGELOG.md)** · **[Discussions](https://github.com/tumbleweedlabs/outpost/discussions)**

> **Latest release:** [v1.0.4](https://github.com/tumbleweedlabs/outpost/releases/tag/v1.0.4) — graduates the `v1.0.3-beta` cycle into the `1.0.4` server baseline for the native iOS & Android apps, adding a unified **Phone look** across every web screen, full desktop/tablet **Surface style** parity, zero-content **Mobile Push** via the standalone **Push Relay**, **Mobile Pairing** QR sign-in, **HTTPS-only** server prep (`OUTPOST_HTTPS_ENFORCEMENT=warn`/`enforce` + local-HTTPS quickstart `compose.yaml`), Calendar solo **Event** vs **Sent Invitation** handling with reminder unit pickers and continuous multi-day Month bars, a paged **Recent Notes** view, Web Tasks Styled Markdown formatting bar and Waiting-on-Email blockers, and a fixed icons-only **Navigation Rail** ([v1.0.4 release notes](docs/releases/v1.0.4.md)).

![Outpost workspace showing Notes alongside Mail, Calendar, Contacts, Tasks, and Drive](docs/images/outpost-workspace.png)

## The Outpost Ethos

Most of digital life happens on rented land, inside platforms built to capture your attention and turn the record of your days into someone else's business.

An outpost is something else, built out in open country, overlooking a wide landscape. It has a solid roof, a cozy workspace, and the familiar things that belong to you. It is a place to sit down with a warm cup, think clearly, and stay connected on your own terms.

### Small

Staying small is a design choice. Outpost is made for you, your family, or your small team. Software built to satisfy massive organizations eventually buries productivity beneath the very systems designed to enable it.

Owning your own space shouldn't mean devoting your life to maintaining it. Outpost is deliberately lightweight, modest in its hardware requirements, and uncomplicated to tend to.

### Distinctive

Personal software shouldn't feel like a compromise. Too many tools either feel cold and utilitarian or copy the same washed-out corporate template.

Outpost is opinionated about the details you live with every day. It is designed to draw you in and stay out of your way: calm type, generous space, and a sense that everything belongs together. What feels familiar in one place carries through to the next, and conversations stay connected to the plans and work they start.

### A place of refuge

Outpost is home to the quiet scaffolding of your life. The tools you rely on shouldn't double as an ad engine or growth funnel.

Outpost doesn't compete for your attention. It's calm, unhurried, and there when you need it. It runs on hardware you control. Everything you bring remains yours, free to take with you wherever you go.

### Connected to a larger landscape

An outpost is a secure and dependable place of your own. It offers shelter without isolation.

Outpost is built on open standards, fitting naturally into the world you already live and work in. Your choice of tools shouldn't change how you connect with others.

## Inside Outpost

<table>
  <thead>
    <tr>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Mail">Mail</a></th>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Calendar">Calendar</a></th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-mail.png" alt="Outpost Mail with Mail Views in the sidebar and an open meeting invitation showing Accept, Maybe, Decline, and Propose new time" />
        <p>An email client, not a mail server — no SMTP hosting or DNS records required. Connect Gmail, Microsoft 365, Fastmail, iCloud, Proton Mail Bridge, or any IMAP/POP3/SMTP account, with Mail Views (VIP, Invites, Notifications, Newsletters, Purchases, and Rule-backed Views), Follow-up Reminders, One-Click Unsubscribe, Mail Rules, multiple Signatures, inline image sizing, Compose Send checks, smart Move suggestions, thread-connected drafts, mail-first meeting invites, full-history mail search, Outbox approvals for AI assistants, pinning, snoozing, scheduled send, Contacts avatars, and linked tasks.</p>
      </td>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-calendar.png" alt="Outpost Calendar showing a multi-calendar Week view with Birthdays and Tasks overlays" />
        <p>A native CalDAV server that syncs directly with Apple Calendar, DAVx⁵, and Thunderbird (including virtual Birthdays and Tasks calendars), and syncs two-way with Google, iCloud, Fastmail, and other DAV servers. Includes Day, Work Week, Week, Month (with continuous multi-day bars), and Agenda views, clean Event vs. Invitation handling, reminder unit pickers, video meeting links, single-occurrence RSVPs and counter-proposals, private Linked Emails, and 30-day Trash.</p>
      </td>
    </tr>
    <tr>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Contacts">Contacts</a></th>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Tasks">Tasks</a></th>
    </tr>
    <tr>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-contacts.png" alt="Outpost Contacts showing Address Books, Contact Groups, and linked tasks" />
        <p>A native CardDAV server and two-way sync hub for Google, iCloud, Fastmail, and standard CardDAV servers. Organize color-coded Address Books and Contact Groups, jump quickly with the A–Z rail, recover deleted contacts from 30-day Trash, merge duplicates, import or export vCards, and link contacts directly to tasks.</p>
      </td>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-tasks.png" alt="Outpost Tasks showing Kanban Board columns, subtasks, tags, Waiting On blockers, and links" />
        <p>A built-in Kanban board (organized into customizable Stages) and list view with one-level subtasks, Styled Markdown descriptions, due and start dates, recurrence, reminders, and Waiting On blockers (tasks, emails, contacts, tags, or notes). Link tasks across every app, and see due tasks right on your calendar.</p>
      </td>
    </tr>
    <tr>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Drive">Drive</a></th>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Notes">Notes</a></th>
    </tr>
    <tr>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-drive.png" alt="Outpost Drive showing folder navigation, file list, and Details inspector" />
        <p>Plain files and folders on your local disk (including existing folders synced with tools like Syncthing) or in an S3-compatible bucket (Backblaze B2, MinIO, AWS, iDrive e2, etc.), with native previews, shared <code>#tags</code>, full-text and PDF search, and read-only <a href="https://github.com/tumbleweedlabs/outpost/wiki/Drive#share-links">Share Links</a>.</p>
      </td>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-workspace.png" alt="Outpost Notes showing folders, note list, and Styled Markdown editor" />
        <p>A native Markdown editor with Styled and Raw views that saves ordinary <code>.md</code> files right inside your Drive storage — compatible with Obsidian and any text editor. Includes Recent and Pinned views, wikilinks, <code>@</code> Item Links across apps, inline tables, <code>#tags</code> shared with Tasks and Drive, YAML properties, templates, and a private Scratchpad.</p>
      </td>
    </tr>
    <tr>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/Workbench">Workbench</a></th>
      <th align="left" width="50%"><a href="https://github.com/tumbleweedlabs/outpost/wiki/User-Settings">Make it your own</a></th>
    </tr>
    <tr>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-workbench.png" alt="Outpost Workbench right-edge drawer over Mail with Mini Calendar, Tasks tab, and private Scratchpad" />
        <p>Press <code>Ctrl+]</code> from any app on desktop or tablets to open a resizable right-edge drawer that floats over your workspace — or pin it beside the active app on wide monitors (<code>≥1440px</code>) and wide tablets. Keeps a Mini Calendar, grouped Tasks list, and private on-disk Markdown Scratchpad (with one-click <strong>Save as Note</strong>) within reach wherever you work.</p>
      </td>
      <td valign="top" width="50%">
        <img src="docs/images/outpost-themes.png" alt="User Settings Profile and Appearance rendered in the Tokyo Night dark theme" />
        <p>Ships with 14 built-in themes (shown here in <strong>Tokyo Night</strong>), native Light, Dark, and System modes, three desktop/tablet Surface styles (<em>Inset &amp; Cards</em>, <em>Inset &amp; Flat</em>, and <em>Flat Architectural</em>) with optional cross-device sync, a unified edge-to-edge <strong>Phone look</strong> on narrow and sideways phone screens, and customizable keyboard shortcuts.</p>
      </td>
    </tr>
  </tbody>
</table>

## Under the hood

- **Single binary & Docker image:** Ships as a static, pure-Go (`CGO_ENABLED=0`) binary with the React and TypeScript web app embedded, or as a multi-arch (`linux/amd64`, `linux/arm64`) non-root Docker image. No separate database server, Redis instance, or message broker required.
- **SQLite + plain-file storage:** App state, durable background jobs, unified cross-app full-text search (FTS5), and optional hybrid Semantic Search (`sqlite-vec`, powered by a local `llama-server` helper or external OpenAI-compatible `/v1/embeddings` API) run on one SQLite database in WAL mode. Drive files and Notes stay ordinary files and Markdown on local disk or an S3-compatible bucket, watched and reconciled automatically so tools like Obsidian and Syncthing work cleanly alongside Outpost.
- **Open protocols, real-time sync & MCP:** Built-in CalDAV and CardDAV server with revocable per-device App Passwords, two-way sync with Google, iCloud, Fastmail, Microsoft 365, and standard IMAP/POP3/SMTP/DAV servers, an opt-in built-in MCP server at `/mcp` (OAuth 2.1 + PKCE and scoped access tokens with server-enforced safety walls), live cross-tab updates over Server-Sent Events (SSE), optional desktop notifications via Web Push, and opt-in zero-content Mobile Push via the standalone Push Relay.
- **Security & privacy defaults:** Argon2id password hashing, TOTP two-step verification with recovery codes, optional OIDC single sign-on, Mobile Pairing QR sign-in, revocable server-side sessions, OAuth 2.1 with PKCE, HTTPS enforcement (`OUTPOST_HTTPS_ENFORCEMENT`) with local-HTTPS quickstart Compose, and envelope AEAD encryption rooted in a rotatable Instance Master Key for saved external credentials. All fonts, icons, and scripts are served by your Instance with zero external tracking, optional external lookups can be turned off Instance-wide or per User, and remote email images stay blocked until you choose to load them.
- **Operations & backups:** Built-in scheduled atomic SQLite snapshots (`VACUUM INTO`) with integrity checks, `outpost doctor` diagnostics, an in-app Admin panel for system monitoring, background jobs, and audit logs, an optional Prometheus `/metrics` listener, and isolated media preview helpers (`ffmpeg`, `libvips`, `poppler`) bundled in the Docker image.

## Documentation

All user and operator documentation lives in the **[Outpost Wiki](https://github.com/tumbleweedlabs/outpost/wiki)**:

### User Guide

- **Start here:** [Getting Started](https://github.com/tumbleweedlabs/outpost/wiki/Getting-Started) and [Signing In & Account Security](https://github.com/tumbleweedlabs/outpost/wiki/Signing-In-and-Account-Security)
- **Apps:** [Mail](https://github.com/tumbleweedlabs/outpost/wiki/Mail), [Calendar](https://github.com/tumbleweedlabs/outpost/wiki/Calendar), [Contacts](https://github.com/tumbleweedlabs/outpost/wiki/Contacts), [Tasks](https://github.com/tumbleweedlabs/outpost/wiki/Tasks), [Drive](https://github.com/tumbleweedlabs/outpost/wiki/Drive) (including [Share Links](https://github.com/tumbleweedlabs/outpost/wiki/Drive#share-links)), and [Notes](https://github.com/tumbleweedlabs/outpost/wiki/Notes)
- **Workbench & Workspace Header:** [Workbench](https://github.com/tumbleweedlabs/outpost/wiki/Workbench), [Search & Command Palette](https://github.com/tumbleweedlabs/outpost/wiki/Search-and-Command-Palette), [Notifications](https://github.com/tumbleweedlabs/outpost/wiki/Notifications), and [Working Across Apps](https://github.com/tumbleweedlabs/outpost/wiki/Working-Across-Apps)
- **AI:** [AI Assistants](https://github.com/tumbleweedlabs/outpost/wiki/AI-Assistants) (connect Claude, ChatGPT and other assistants, and what they can never do) and the [AI Assistants (MCP) Reference](https://github.com/tumbleweedlabs/outpost/wiki/AI-Assistants-MCP-Reference)
- **User menu & devices:** [User Settings](https://github.com/tumbleweedlabs/outpost/wiki/User-Settings), [Admin](https://github.com/tumbleweedlabs/outpost/wiki/Admin), [Keyboard Shortcuts](https://github.com/tumbleweedlabs/outpost/wiki/Keyboard-Shortcuts), and [Sync Calendars & Contacts with Other Apps](https://github.com/tumbleweedlabs/outpost/wiki/Sync-Calendars-and-Contacts-with-Other-Apps)

### Running an Instance

- [Install](https://github.com/tumbleweedlabs/outpost/wiki/Install) with Docker Compose or on bare metal with systemd, including the reverse proxy and TLS
- [Upgrade](https://github.com/tumbleweedlabs/outpost/wiki/Upgrade), [release notes](docs/releases/), and the [changelog](CHANGELOG.md)
- [Back Up & Restore](https://github.com/tumbleweedlabs/outpost/wiki/Back-Up-and-Restore)
- [Server Configuration](https://github.com/tumbleweedlabs/outpost/wiki/Server-Configuration) and [Configuration Reference](https://github.com/tumbleweedlabs/outpost/wiki/Configuration-Reference) (every setting with its environment variable and default)
- [Storage & S3](https://github.com/tumbleweedlabs/outpost/wiki/Storage-and-S3) and [Sign-in & Calendar Providers](https://github.com/tumbleweedlabs/outpost/wiki/Sign-in-and-Calendar-Providers)
- [Email Delivery (SMTP)](https://github.com/tumbleweedlabs/outpost/wiki/Email-Delivery-SMTP) and [Metrics & Health Checks](https://github.com/tumbleweedlabs/outpost/wiki/Metrics-and-Health-Checks)
- [Command Line & Recovery](https://github.com/tumbleweedlabs/outpost/wiki/Command-Line-and-Recovery), [Account API](https://github.com/tumbleweedlabs/outpost/wiki/Account-API), [Notes File Format](https://github.com/tumbleweedlabs/outpost/wiki/Notes-File-Format), and [Glossary](https://github.com/tumbleweedlabs/outpost/wiki/Glossary)
- [Release checklist](docs/release-checklist.md), for maintainers

## Support and contributions

- **Questions and ideas:** Start a thread in [GitHub Discussions](https://github.com/tumbleweedlabs/outpost/discussions) for setup help, tips, or feature ideas.
- **Bug reports and feature requests:** Open a [GitHub Issue](https://github.com/tumbleweedlabs/outpost/issues) (check existing issues first, and include your Outpost version and deployment setup when reporting a bug).
- **Security issues:** Please do not file public issues for security vulnerabilities. Report them privately through the repository's [Security tab](https://github.com/tumbleweedlabs/outpost/security).
- **Contributing:** We welcome contributions. Pull requests are currently closed to non-contributors, so email [outpost@tumbleweedlabs.com](mailto:outpost@tumbleweedlabs.com) to become a contributor. See the [Development guide](docs/development.md) for building from source, running `make dev` or Docker locally, running tests and protocol interop checks, and updating the OpenAPI contract.

## License

Outpost is licensed under the [Apache License 2.0](LICENSE).
