import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const Model = require("../Model.js")

// 1. Markup neutralization for AutoText/tooltip/notification safety
{
  const evil = "<b>evil</b><img src=\"https://evil.test/x\">&amp;\n\r\u0000ok"
  const clean = Model.neutralizeMarkup(evil, 200)
  assert.equal(clean.includes("<"), false)
  assert.equal(clean.includes(">"), false)
  assert.equal(clean.includes("\u0000"), false)
  assert.equal(clean.includes("\n"), false)
  assert.equal(clean.includes("evil"), true)
  assert.equal(Model.neutralizeMarkup("Notes/2026 Plan.md"), "Notes/2026 Plan.md")
  assert.equal(Model.neutralizeMarkup("safe\u202eevil.exe"), "safeevil.exe")
}

// 2. URL safety
{
  assert.equal(
    Model.safeHttpsUrl("https://github.com/tumbleweedlabs/outpost/releases"),
    "https://github.com/tumbleweedlabs/outpost/releases"
  )
  assert.equal(Model.safeHttpsUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080")
  assert.equal(Model.safeHttpsUrl("javascript:alert(1)"), "")
  assert.equal(Model.safeHttpsUrl("http://evil.example/"), "")
}

// 3. Argv builders (zero shell interpolation, option-injection safe)
{
  assert.deepEqual(
    Model.buildConflictOpenArgv("-id", "mine"),
    ["outpost-drive", "conflicts", "open", "--mine", "--", "-id"]
  )
  assert.deepEqual(
    Model.buildConflictOpenArgv("cnf_1", "server"),
    ["outpost-drive", "conflicts", "open", "--server", "--", "cnf_1"]
  )
  assert.deepEqual(
    Model.buildOpenUiArgv("shares"),
    ["outpost-drive", "open-ui", "--tab", "shares"]
  )
  assert.deepEqual(
    Model.buildWlCopyArgv("-n test"),
    ["wl-copy", "--", "-n test"]
  )
  assert.deepEqual(Model.buildOpenFolderArgv("--bad"), [])
  assert.deepEqual(
    Model.buildOpenFolderArgv("/home/alice/Outpost Drive/Notes"),
    ["xdg-open", "/home/alice/Outpost Drive/Notes"]
  )
  assert.deepEqual(Model.buildFolioOpenArgv("--bad"), [])
  assert.deepEqual(
    Model.buildDetectFileManagerArgv(),
    ["xdg-mime", "query", "default", "inode/directory"]
  )
  assert.deepEqual(Model.classifyFileManagerDesktopId("io.github.lgse.Strata.desktop\n"), {
    desktopId: "io.github.lgse.Strata.desktop",
    name: "Strata",
    supported: true
  })
  assert.deepEqual(Model.classifyFileManagerDesktopId("org.gnome.Nautilus.desktop"), {
    desktopId: "org.gnome.Nautilus.desktop",
    name: "Files",
    supported: true
  })
  assert.deepEqual(Model.classifyFileManagerDesktopId("thunar.desktop"), {
    desktopId: "thunar.desktop",
    name: "Thunar",
    supported: false
  })
  assert.equal(Model.classifyFileManagerDesktopId("").supported, true)

  // Login / logout CLI argv builders
  assert.deepEqual(
    Model.buildCliLoginArgv("https://cloud.tumbleweedlabs.com"),
    ["outpost-drive", "--json", "login", "--server", "https://cloud.tumbleweedlabs.com"]
  )
  assert.deepEqual(Model.buildCliLoginArgv("http://evil.example"), [])
  assert.deepEqual(Model.buildCliLoginArgv("--bad"), [])
  assert.deepEqual(Model.buildCliLogoutArgv("normal"), ["outpost-drive", "--json", "logout"])
  assert.deepEqual(Model.buildCliLogoutArgv("export"), ["outpost-drive", "--json", "logout", "--export-unsaved"])
  assert.deepEqual(Model.buildCliLogoutArgv("discard"), ["outpost-drive", "--json", "logout", "--discard"])
  assert.deepEqual(Model.buildCliLogoutArgv("bogus"), [])
  assert.deepEqual(
    Model.buildFolderPickerArgv("zenity", "/home/alice/Outpost Drive", "Choose folder"),
    ["zenity", "--file-selection", "--directory", "--title=Choose folder", "--filename=/home/alice/Outpost Drive/"]
  )
  assert.deepEqual(
    Model.buildFolderPickerArgv("kdialog", "/home/alice/Outpost Drive", "Choose folder"),
    ["kdialog", "--getexistingdirectory", "/home/alice/Outpost Drive", "--title", "Choose folder"]
  )

  const notif = Model.buildConflictNotificationArgv(
    {
      id: "cnf_1",
      localPath: "Docs/<b>a<img src=x>.md",
      localAbsPath: "/home/alice/Outpost Drive/Docs/<b>a<img src=x>.md",
      serverDeviceName: "<img>Laptop",
      serverSource: "drive"
    },
    1,
    "/home/alice/Outpost Drive",
    null
  )
  assert.equal(notif[0], "omarchy-notification-send")
  const body = notif[notif.indexOf("--body-text") + 1]
  assert.equal(body.includes("<"), false)
  assert.equal(body.includes(">"), false)
  assert.ok(notif.includes("Resolve Conflict"))
  assert.ok(notif.includes("Open folder"))
  assert.ok(notif.includes("xdg-open"))
  assert.ok(notif.includes("/home/alice/Outpost Drive/Docs"))

  // Single-pass template substitution preserves $& and %2 in filenames
  const tricky = Model.buildConflictNotificationArgv(
    {
      id: "cnf_2",
      localPath: "100%2 done a$&b.md",
      localAbsPath: "/home/alice/Outpost Drive/100%2 done a$&b.md",
      serverDeviceName: "Laptop",
      serverSource: "drive"
    },
    1,
    "/home/alice/Outpost Drive",
    null
  )
  assert.equal(
    tricky[tricky.indexOf("--body-text") + 1],
    "100%2 done a$&b.md changed on Laptop via drive while you had local edits."
  )

  // Paths with trailing spaces survive intact; blank per-item Free Up Space is rejected
  assert.deepEqual(
    Model.buildCliFreeItemArgv("/home/alice/Outpost Drive/Trip "),
    ["outpost-drive", "--json", "free-up-space", "--", "/home/alice/Outpost Drive/Trip "]
  )
  assert.deepEqual(Model.buildCliFreeItemArgv(""), [])
  assert.deepEqual(Model.buildCliFreeAutoCacheArgv(), ["outpost-drive", "--json", "free-up-space"])
  assert.equal(Model.stripTrailingNewlines("/home/alice/Outpost Drive/Trip \n"), "/home/alice/Outpost Drive/Trip ")

  // Resolve summary distinguishes failure vs success
  const failSum = Model.summarizeResolveResult({ resolved_count: 0, failed: ["cnf_1: locked"] })
  assert.equal(failSum.totalFailure, true)
  assert.equal(failSum.allSucceeded, false)

  // Trash-impact hold CLI strategies (--confirm-trash / --keep-file) are supported per-item and blocked for --all
  assert.deepEqual(
    Model.buildCliResolveConflictArgv("cnf_trash_1", false, "confirm_trash_revoke_shares"),
    ["outpost-drive", "--json", "conflicts", "resolve", "--confirm-trash", "--", "cnf_trash_1"]
  )
  assert.deepEqual(
    Model.buildCliResolveConflictArgv("cnf_trash_1", false, "cancel_trash_keep_file"),
    ["outpost-drive", "--json", "conflicts", "resolve", "--keep-file", "--", "cnf_trash_1"]
  )
  assert.deepEqual(Model.buildCliResolveConflictArgv("", true, "confirm_trash_revoke_shares"), [])
  assert.deepEqual(Model.buildCliResolveConflictArgv("", true, "cancel_trash_keep_file"), [])
}

// 4. IPC builders & parsers
{
  const lease = JSON.parse(Model.buildLeaseRequest("l1", 60, false))
  assert.equal(lease.method, "lease_plugin")
  assert.equal(lease.params.plugin_id, "com.tumbleweedlabs.outpost-drive")
  const ev = Model.parseIpcMessage("{\"v\":1,\"seq\":2,\"event\":\"conflicts_changed\",\"data\":{\"conflicts_count\":2}}")
  assert.equal(ev.kind, "event")
  assert.equal(ev.event, "conflicts_changed")
}

// 5. Conflict diff deduplication, trash-impact classification & formatters
{
  const conflicts = [{ id: "c1" }, { id: "c2" }]
  const r1 = Model.diffNewConflicts({}, conflicts)
  assert.equal(r1.newConflicts.length, 2)
  const r2 = Model.diffNewConflicts(r1.nextSeenMap, conflicts)
  assert.equal(r2.newConflicts.length, 0)
  assert.equal(Model.formatBytes(1024 * 1024), "1 MiB")

  // Trash-impact hold classification by kind or reason; excluded from standard bulk check
  const reduced = Model.reduceConflictList(
    {
      conflicts: [
        {
          id: "cnf_trash_kind",
          item_id: "i1",
          kind: "trash_impact_hold",
          local_path: "Shared/Report.pdf",
          active_share_count: 2,
          reason: "trash_share_link_impact",
          created_at: 1734980000
        },
        {
          id: "cnf_trash_reason",
          item_id: "i2",
          local_path: "Shared/Deck.pdf",
          active_share_count: 1,
          reason: "trash_share_link_impact",
          created_at: 1734980001
        }
      ]
    },
    "/home/alice/Outpost Drive"
  )
  assert.equal(reduced[0].isTrashImpactHold, true)
  assert.equal(reduced[1].isTrashImpactHold, true)
  assert.equal(Model.hasStandardConflicts(reduced), false)

  // formatShortTimestamp handles Unix-second strings, Unix-second numbers, and ISO-8601 strings
  const tsPattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/
  const fromUnixStr = Model.formatShortTimestamp("1734980000")
  const fromUnixNum = Model.formatShortTimestamp(1734980000)
  const fromIso = Model.formatShortTimestamp("2024-12-23T18:53:20Z")
  assert.match(fromUnixStr, tsPattern)
  assert.equal(fromUnixStr, fromUnixNum)
  assert.equal(fromUnixStr, fromIso)
  assert.equal(Model.formatShortTimestamp("", "Unknown time"), "Unknown time")
  assert.equal(Model.formatShortTimestamp(null, "Unknown time"), "Unknown time")
  assert.equal(Model.formatShortTimestamp("not-a-timestamp"), "not-a-timestamp")

  // Bar icon glyphs map every state to Material Design Cloud Nerd Font glyphs
  const idleSt = Model.defaultStatus()
  idleSt.account.signedIn = true
  idleSt.sync.online = true
  idleSt.sync.state = "idle"
  const idleBar = Model.computeBarState(idleSt, true)
  assert.equal(idleBar.iconGlyph, Model.BAR_ICON_GLYPHS.idle)
  assert.equal(idleBar.syncing, false)

  const syncSt = JSON.parse(JSON.stringify(idleSt))
  syncSt.sync.state = "syncing"
  const syncBar = Model.computeBarState(syncSt, true)
  assert.equal(syncBar.iconGlyph, Model.BAR_ICON_GLYPHS.syncing)
  assert.equal(syncBar.syncing, true)

  const errSt = JSON.parse(JSON.stringify(idleSt))
  errSt.sync.state = "error"
  const errBar = Model.computeBarState(errSt, true)
  assert.equal(errBar.iconGlyph, Model.BAR_ICON_GLYPHS.conflict)
  assert.equal(errBar.alarming, true)

  const stoppedBar = Model.computeBarState(idleSt, false)
  assert.equal(stoppedBar.iconGlyph, Model.BAR_ICON_GLYPHS.paused)
}

console.log("Model.js Node.js test suite passed")
