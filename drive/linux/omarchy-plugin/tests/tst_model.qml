import QtQuick
import QtTest
import "../Model.js" as Model

TestCase {
  name: "OutpostDriveModel"

  function test_neutralizeMarkup_strips_tags_controls_and_bounds_length() {
    var evil = "<b>evil</b><img src=\"https://evil.test/p\">&amp;\n\t\x00hello"
    var clean = Model.neutralizeMarkup(evil, 200)
    verify(clean.indexOf("<") === -1, "must not contain raw '<'")
    verify(clean.indexOf(">") === -1, "must not contain raw '>'")
    verify(clean.indexOf("\x00") === -1, "must not contain NUL")
    verify(clean.indexOf("\n") === -1, "must collapse newlines")
    verify(clean.indexOf("evil") !== -1, "preserves human-readable words")

    // Bidi control characters are also stripped
    var bidi = "safe\u202eevil.exe"
    compare(Model.neutralizeMarkup(bidi), "safeevil.exe")

    // Normal filenames pass through intact
    compare(Model.neutralizeMarkup("Q4 Budget (2026) - Draft.xlsx"), "Q4 Budget (2026) - Draft.xlsx")

    // Length bounding
    var longStr = ""
    for (var i = 0; i < 400; i++) longStr += "a"
    verify(Model.neutralizeMarkup(longStr, 80).length <= 80)
  }

  function test_safeHttpsUrl_accepts_https_and_loopback_and_rejects_dangerous_schemes() {
    compare(
      Model.safeHttpsUrl("https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0"),
      "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0"
    )
    compare(Model.safeHttpsUrl("http://127.0.0.1:8080/drive"), "http://127.0.0.1:8080/drive")
    compare(Model.safeHttpsUrl("http://localhost:3000"), "http://localhost:3000")
    compare(Model.safeHttpsUrl("http://example.com/insecure"), "")
    compare(Model.safeHttpsUrl("javascript:alert(1)"), "")
    compare(Model.safeHttpsUrl("file:///etc/passwd"), "")
    compare(Model.safeHttpsUrl("https://user:pass@github.com/x"), "")
    compare(Model.safeHttpsUrl("https://github.com/<script>"), "")
  }

  function test_normalizeTab_maps_valid_tabs_and_defaults_to_status() {
    compare(Model.normalizeTab("status"), "status")
    compare(Model.normalizeTab("OFFLINE"), "offline")
    compare(Model.normalizeTab(" conflicts "), "conflicts")
    compare(Model.normalizeTab("shares"), "shares")
    compare(Model.normalizeTab("unknown"), "status")
    compare(Model.normalizeTab(""), "status")
    compare(Model.normalizeTab(null), "status")
  }

  function test_ipc_request_builders_and_message_parser() {
    var leaseLine = Model.buildLeaseRequest("req-1", 60, false)
    var lease = JSON.parse(leaseLine)
    compare(lease.v, 1)
    compare(lease.id, "req-1")
    compare(lease.method, "lease_plugin")
    compare(lease.params.plugin_id, "com.tumbleweedlabs.outpost-drive")
    compare(lease.params.kind, "omarchy_shell")
    compare(lease.params.ttl_secs, 60)
    compare(lease.params.release, false)

    var releaseLine = Model.buildLeaseRequest("req-2", 0, true)
    var release = JSON.parse(releaseLine)
    compare(release.params.release, true)

    var sub = JSON.parse(Model.buildSubscribeRequest("req-3"))
    compare(sub.method, "subscribe")
    verify(sub.params.events.indexOf("open_ui_requested") !== -1)
    verify(sub.params.events.indexOf("conflicts_changed") !== -1)

    // Response parsing
    var resp = Model.parseIpcMessage("{\"v\":1,\"id\":\"req-1\",\"ok\":true,\"result\":{\"active\":true}}")
    compare(resp.kind, "response")
    compare(resp.id, "req-1")
    compare(resp.ok, true)
    compare(resp.result.active, true)

    // Push event parsing
    var ev = Model.parseIpcMessage("{\"v\":1,\"seq\":7,\"event\":\"open_ui_requested\",\"data\":{\"tab\":\"conflicts\",\"target\":\"omarchy_panel\"}}")
    compare(ev.kind, "event")
    compare(ev.seq, 7)
    compare(ev.event, "open_ui_requested")
    compare(ev.data.tab, "conflicts")

    // Malformed line fails safely
    compare(Model.parseIpcMessage("{not json").kind, "invalid")
  }

  function test_argv_builders_prevent_option_and_shell_injection() {
    // Conflict open uses -- separator before ID
    var openMine = Model.buildConflictOpenArgv("-evil-id", "mine")
    compare(openMine, ["outpost-drive", "conflicts", "open", "--mine", "--", "-evil-id"])
    var openServer = Model.buildConflictOpenArgv("cnf_1", "server")
    compare(openServer, ["outpost-drive", "conflicts", "open", "--server", "--", "cnf_1"])
    compare(Model.buildConflictOpenArgv("", "mine").length, 0)

    // Open UI
    compare(Model.buildOpenUiArgv("conflicts"), ["outpost-drive", "open-ui", "--tab", "conflicts"])
    compare(Model.buildOpenUiArgv("bogus"), ["outpost-drive", "open-ui", "--tab", "status"])

    // Open folder uses xdg-open with safe absolute paths and preserves trailing spaces
    compare(Model.buildOpenFolderArgv("/home/alice/Outpost Drive/Notes"), ["xdg-open", "/home/alice/Outpost Drive/Notes"])
    compare(Model.buildOpenFolderArgv("/home/alice/Outpost Drive/Trip "), ["xdg-open", "/home/alice/Outpost Drive/Trip "])
    compare(Model.buildOpenFolderArgv("--evil"), [])
    compare(Model.buildOpenFolderArgv("relative/path"), [])
    compare(Model.buildFolioOpenArgv("/home/alice/Outpost Drive/Notes"), ["xdg-open", "/home/alice/Outpost Drive/Notes"])

    // File manager classification & auth CLI builders
    compare(Model.classifyFileManagerDesktopId("io.github.lgse.Strata.desktop").supported, true)
    compare(Model.classifyFileManagerDesktopId("thunar.desktop").supported, false)
    compare(Model.buildCliLoginArgv("https://cloud.tumbleweedlabs.com"), ["outpost-drive", "--json", "login", "--server", "https://cloud.tumbleweedlabs.com"])
    compare(Model.buildCliLoginArgv("http://evil.example"), [])
    compare(Model.buildCliLogoutArgv("export"), ["outpost-drive", "--json", "logout", "--export-unsaved"])
    compare(Model.buildCliLogoutArgv("discard"), ["outpost-drive", "--json", "logout", "--discard"])

    // wl-copy uses -- before payload
    compare(Model.buildWlCopyArgv("-n https://example.com/s/1"), ["wl-copy", "--", "-n https://example.com/s/1"])

    // Single-pass template formatting never corrupts $& or %2 inside filenames
    var trickyConflict = {
      id: "cnf_tricky",
      localPath: "100%2 done a$&b.md",
      localAbsPath: "/home/alice/Outpost Drive/100%2 done a$&b.md",
      serverDeviceName: "Laptop",
      serverSource: "drive"
    }
    var trickyNotif = Model.buildConflictNotificationArgv(trickyConflict, 1, "/home/alice/Outpost Drive", null)
    var trickyBody = trickyNotif[trickyNotif.indexOf("--body-text") + 1]
    compare(trickyBody, "100%2 done a$&b.md changed on Laptop via drive while you had local edits.")

    // Conflict notification argv neutralizes markup-shaped filename & device name
    var conflict = {
      id: "cnf_9",
      localPath: "Notes/<b>secret<img src=x>&amp;.md",
      localAbsPath: "/home/alice/Outpost Drive/Notes/<b>secret<img src=x>&amp;.md",
      serverDeviceName: "<i>Work Laptop</i>",
      serverSource: "drive"
    }
    var notif = Model.buildConflictNotificationArgv(conflict, 1, "/home/alice/Outpost Drive", null)
    compare(notif[0], "omarchy-notification-send")
    var bodyIdx = notif.indexOf("--body-text")
    verify(bodyIdx !== -1)
    var body = notif[bodyIdx + 1]
    verify(body.indexOf("<") === -1 && body.indexOf(">") === -1, "notification body must neutralize markup")
    verify(body.indexOf("Work Laptop") !== -1)

    // Two clickable buttons: Resolve Conflict and Show in Folio
    var firstAction = notif.indexOf("--action")
    verify(firstAction !== -1)
    compare(notif[firstAction + 1], "Resolve Conflict")
    compare(notif[firstAction + 2], "outpost-drive")
    compare(notif[firstAction + 3], "open-ui")
    compare(notif[firstAction + 4], "--tab")
    compare(notif[firstAction + 5], "conflicts")

    var secondAction = notif.indexOf("--action", firstAction + 1)
    verify(secondAction !== -1)
    compare(notif[secondAction + 1], "Open folder")
    compare(notif[secondAction + 2], "xdg-open")
    compare(notif[secondAction + 3], "/home/alice/Outpost Drive/Notes")
  }

  function test_reducers_status_offline_conflicts_shares_and_compat_updates() {
    var statusRaw = {
      daemon_pid: 4242,
      version: "0.1.0",
      mountpoint: "/home/alice/Outpost Drive",
      mounted: true,
      account: { signed_in: true, instance_url: "https://cloud.example.test", user_id: "usr_1", locked: false },
      sync: {
        state: "syncing",
        online: true,
        paused: false,
        cursor_seq: 99,
        pending_changes_count: 3,
        active_transfers: 2,
        conflicts_count: 1,
        state_token: 12,
        last_error: null
      },
      cache: {
        auto_cache_bytes: 536870912,
        available_offline_bytes: 1073741824,
        effective_cap_bytes: 2147483648,
        raw_cap_bytes: 2147483648,
        filesystem_free_bytes: 10737418240,
        auto_cache_paused: false,
        offline_items_count: 4
      },
      updates: {
        severity: "warning",
        banner_headline: "Update recommended",
        banner_detail: "Server recommends updating Outpost Drive.",
        action_url: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
        compatibility: {
          state: "update_recommended",
          sync_paused: false,
          warn_drive_protocol_revision: 2,
          headline: "Update recommended",
          detail: "Server recommends updating Outpost Drive.",
          missing_capabilities: []
        },
        update: {
          state: "update_available",
          current_version: "0.1.0",
          latest_version: "0.2.0",
          release_tag: "drive-v0.2.0",
          release_url: "https://github.com/tumbleweedlabs/outpost/releases/tag/drive-v0.2.0",
          notice_headline: "Update Outpost Drive",
          notice_detail: "Outpost Drive 0.2.0 is available."
        }
      }
    }

    var st = Model.reduceDaemonStatus(statusRaw)
    compare(st.mounted, true)
    compare(st.account.signedIn, true)
    compare(st.sync.activeTransfers, 2)
    compare(st.sync.pendingChangesCount, 3)
    compare(st.sync.conflictsCount, 1)
    compare(st.cache.availableOfflineBytes, 1073741824)
    compare(st.cache.autoCacheBytes, 536870912)
    compare(st.cache.autoCacheRatio, 0.25)
    compare(st.compatibility.state, "update_recommended")
    compare(st.compatibility.showBanner, true)
    compare(st.update.available, true)
    compare(st.update.latestVersion, "0.2.0")

    // Bar state highlights conflicts
    var barState = Model.computeBarState(st, true)
    compare(barState.iconVariant, "conflict")
    compare(barState.iconGlyph, Model.BAR_ICON_GLYPHS.conflict)
    compare(barState.alarming, true)
    compare(barState.conflictCount, 1)

    // 426 app_too_old refusal surfaces critical compatibility banner
    var blockedRaw = JSON.parse(JSON.stringify(statusRaw))
    blockedRaw.updates.compatibility.state = "client_too_old"
    blockedRaw.updates.compatibility.sync_paused = true
    blockedRaw.updates.severity = "blocking"
    var blocked = Model.reduceDaemonStatus(blockedRaw)
    compare(blocked.compatibility.blocking, true)
    compare(blocked.compatibility.syncPaused, true)

    // Offline reducer enforces Free Up Space guard on pending/conflict items
    var offline = Model.reduceOfflineList({
      mountpoint: "/home/alice/Outpost Drive",
      items: [
        { item_id: "i1", path: "/home/alice/Outpost Drive/Notes", rel_path: "Notes", kind: "folder", recursive: true, sync_state: "available_offline", display_label: "Available Offline", size_bytes: 2048, marked_at: 1700000000 },
        { item_id: "i2", path: "/home/alice/Outpost Drive/Draft.md", rel_path: "Draft.md", kind: "file", recursive: false, sync_state: "pending_changes", display_label: "Pending Changes", size_bytes: 512, marked_at: 1700000001 }
      ]
    })
    compare(offline.length, 2)
    compare(offline[0].canFree, true)
    compare(offline[1].canFree, false)
    compare(offline[1].freeBlockedReason, "pending")

    // Conflict reducer & deduplication
    var conflicts = Model.reduceConflictList({
      conflicts: [
        {
          id: "cnf_1",
          item_id: "i1",
          local_path: "Notes/<b>plan<img src=x>.md",
          local_abs_path: "/home/alice/Outpost Drive/Notes/<b>plan<img src=x>.md",
          server_copy_abs_path: "/home/alice/.local/share/outpost-drive/conflicts/cnf_1",
          local_modified_at: "2026-12-23T10:00:00Z",
          server_modified_at: "2026-12-23T10:05:00Z",
          server_device_name: "ThinkPad",
          server_source: "drive",
          active_share_count: 2,
          reason: "version_conflict",
          created_at: 1700000000
        }
      ]
    }, "/home/alice/Outpost Drive")
    compare(conflicts.length, 1)
    compare(conflicts[0].attribution, "ThinkPad via drive")
    compare(conflicts[0].parentDir, "/home/alice/Outpost Drive/Notes")
    compare(conflicts[0].canOpenMine, true)
    compare(conflicts[0].canOpenServer, true)
    compare(conflicts[0].activeShareCount, 2)
    compare(conflicts[0].isTrashImpactHold, false)
    compare(Model.hasStandardConflicts(conflicts), true)

    // Share-Link Trash-impact hold reducer (both kind and reason forms)
    var trashHolds = Model.reduceConflictList({
      conflicts: [
        {
          id: "cnf_trash_1",
          item_id: "i9",
          kind: "trash_impact_hold",
          local_path: "Shared/Plan.pdf",
          active_share_count: 3,
          affected_item_count: 1,
          reason: "trash_share_link_impact",
          created_at: 1734980000
        }
      ]
    }, "/home/alice/Outpost Drive")
    compare(trashHolds.length, 1)
    compare(trashHolds[0].isTrashImpactHold, true)
    compare(Model.hasStandardConflicts(trashHolds), false)

    var diff1 = Model.diffNewConflicts({}, conflicts)
    compare(diff1.newConflicts.length, 1)
    var diff2 = Model.diffNewConflicts(diff1.nextSeenMap, conflicts)
    compare(diff2.newConflicts.length, 0)
    var diff3 = Model.diffNewConflicts(diff2.nextSeenMap, [])
    compare(diff3.newConflicts.length, 0)
    var diff4 = Model.diffNewConflicts(diff3.nextSeenMap, conflicts)
    compare(diff4.newConflicts.length, 1)

    // Share Link reducer
    var shares = Model.reduceShareList({
      shares: [
        {
          id: "shr_1",
          item_id: "i1",
          item_name: "<b>deck</b>.pdf",
          item_path: "Slides/<b>deck</b>.pdf",
          label: "Board deck",
          status: "active",
          url: "https://cloud.example.test/s/abc123",
          can_copy: true,
          password_protected: true,
          view_count: 5,
          download_count: 2,
          expires_at: "2026-12-30T00:00:00Z",
          created_at: "2026-12-23T00:00:00Z",
          updated_at: "2026-12-23T00:00:00Z"
        }
      ]
    })
    compare(shares.length, 1)
    compare(shares[0].displayTarget, "Slides/<b>deck</b>.pdf")
    compare(shares[0].canCopy, true)
    compare(shares[0].passwordProtected, true)
    compare(shares[0].safeUrl, "https://cloud.example.test/s/abc123")
  }

  function test_formatShortTimestamp_handles_unix_seconds_and_iso() {
    var tsPattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/
    var fromUnixStr = Model.formatShortTimestamp("1734980000")
    var fromUnixNum = Model.formatShortTimestamp(1734980000)
    var fromIso = Model.formatShortTimestamp("2024-12-23T18:53:20Z")
    verify(tsPattern.test(fromUnixStr), "expected formatted timestamp, got: " + fromUnixStr)
    compare(fromUnixStr, fromUnixNum)
    compare(fromUnixStr, fromIso)
    compare(Model.formatShortTimestamp("", "Unknown time"), "Unknown time")
    compare(Model.formatShortTimestamp(null, "Unknown time"), "Unknown time")
    compare(Model.formatShortTimestamp("bad-date"), "bad-date")
  }

  function test_formatBytes_uses_iec_units() {
    compare(Model.formatBytes(0), "0 B")
    compare(Model.formatBytes(1024), "1 KiB")
    compare(Model.formatBytes(1572864), "1.5 MiB")
    compare(Model.formatBytes(1073741824), "1 GiB")
  }

  function test_parseShareExpiresToIso_and_cli_fallback_argv() {
    var baseMs = Date.UTC(2026, 11, 23, 12, 0, 0)
    var exp24h = Model.parseShareExpiresToIso("24h", baseMs)
    compare(exp24h.ok, true)
    compare(exp24h.iso, "2026-12-24T12:00:00Z")

    var expEmpty = Model.parseShareExpiresToIso("", baseMs)
    compare(expEmpty.ok, true)
    compare(expEmpty.iso, null)

    var expBad = Model.parseShareExpiresToIso("next tuesday", baseMs)
    compare(expBad.ok, false)

    // Standalone CLI fallback never puts passwords on argv and always uses -- before paths/ids
    var shareArgv = Model.buildCliCreateShareArgv("-weird.md", "Q4", "2026-12-24T12:00:00Z", true)
    compare(shareArgv, [
      "outpost-drive", "--json", "share", "create",
      "--label", "Q4", "--expires", "2026-12-24T12:00:00Z",
      "--password-stdin", "--", "-weird.md"
    ])
    compare(Model.buildCliResolveConflictArgv("cnf_1", false, "keep_both"), [
      "outpost-drive", "--json", "conflicts", "resolve", "--keep-both", "--", "cnf_1"
    ])
    compare(Model.buildCliResolveConflictArgv("", true, "keep_server"), [
      "outpost-drive", "--json", "conflicts", "resolve", "--all", "--keep-server"
    ])
    compare(Model.buildCliResolveConflictArgv("cnf_trash", false, "confirm_trash_revoke_shares"), [
      "outpost-drive", "--json", "conflicts", "resolve", "--confirm-trash", "--", "cnf_trash"
    ])
    compare(Model.buildCliResolveConflictArgv("cnf_trash", false, "cancel_trash_keep_file"), [
      "outpost-drive", "--json", "conflicts", "resolve", "--keep-file", "--", "cnf_trash"
    ])
    compare(Model.buildCliResolveConflictArgv("", true, "confirm_trash_revoke_shares"), [])
    compare(Model.buildCliResolveConflictArgv("", true, "cancel_trash_keep_file"), [])
    compare(Model.buildCliFreeAutoCacheArgv(), ["outpost-drive", "--json", "free-up-space"])
    compare(Model.buildCliFreeItemArgv("-dash.txt"), ["outpost-drive", "--json", "free-up-space", "--", "-dash.txt"])
    compare(Model.buildCliFreeItemArgv("/home/alice/Outpost Drive/Trip "), ["outpost-drive", "--json", "free-up-space", "--", "/home/alice/Outpost Drive/Trip "])
    compare(Model.buildCliFreeItemArgv(""), [])
    compare(Model.buildCliFreeItemArgv("   "), [])

    // Resolve summary distinguishes full success, partial failure, and total failure
    var totalFail = Model.summarizeResolveResult({ resolved_count: 0, failed: ["cnf_1: locked"] })
    compare(totalFail.totalFailure, true)
    compare(totalFail.allSucceeded, false)
    compare(totalFail.resolvedCount, 0)
    compare(totalFail.failedCount, 1)

    var partial = Model.summarizeResolveResult({ resolved_count: 2, failed: ["cnf_3: conflict"] })
    compare(partial.partialFailure, true)
    compare(partial.resolvedCount, 2)
    compare(partial.failedCount, 1)

    var okRes = Model.summarizeResolveResult({ resolved_count: 3, failed: [] })
    compare(okRes.allSucceeded, true)
    compare(okRes.resolvedCount, 3)

    // Subscribe list includes item_status_changed
    verify(Model.SUBSCRIBE_EVENTS.indexOf("item_status_changed") !== -1)
  }
}
