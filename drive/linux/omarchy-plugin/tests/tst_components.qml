import QtQuick
import QtTest
import Quickshell
import "../" as Plugin

// Real QML component behavior tests executing Service.qml, FallbackClient.qml,
// and Panel.qml inside Qt 6.8 QML V4 against accurate Quickshell stubs
// (including read-only StdioCollector.text and runningChanged-only start failures).
TestCase {
  name: "OutpostDriveComponents"

  function _findChildByProp(obj, propName, propValue) {
    if (!obj) return null
    var children = obj.data || obj.children || []
    for (var i = 0; i < children.length; i++) {
      var c = children[i]
      if (!c) continue
      if (propValue === undefined ? (c[propName] !== undefined) : (c[propName] === propValue)) {
        return c
      }
      var nested = _findChildByProp(c, propName, propValue)
      if (nested) return nested
    }
    return null
  }

  function _findProcessByCommand0(obj, cmd0) {
    if (!obj) return null
    var children = obj.data || obj.children || []
    for (var i = 0; i < children.length; i++) {
      var c = children[i]
      if (!c) continue
      if (Array.isArray(c.command) && c.command.length > 0 && c.command[0] === cmd0) {
        return c
      }
      var nested = _findProcessByCommand0(c, cmd0)
      if (nested) return nested
    }
    return null
  }

  function _findSocket(obj) {
    return _findChildByProp(obj, "simulateReceiveLine", undefined)
  }

  function test_service_disconnect_resets_busy_and_filters_open_ui_target_and_resolve_failures() {
    Quickshell._resetForTest()
    Quickshell._env = { XDG_RUNTIME_DIR: "/run/user/1000" }

    var comp = Qt.createComponent("../Service.qml")
    compare(comp.status, Component.Ready, comp.errorString())
    var svc = comp.createObject(null)
    verify(svc !== null)

    var sock = _findSocket(svc)
    verify(sock !== null)

    // Before first get_status reply, daemonReachable stays false (no transient "signed out" flash).
    compare(svc.connected, true)
    compare(svc.daemonReachable, false)

    // Find initial get_status and list_conflicts request IDs from socket writes.
    var statusId = ""
    var conflictsId = ""
    for (var i = 0; i < sock._writes.length; i++) {
      var parsed = JSON.parse(sock._writes[i].trim())
      if (parsed.method === "get_status") statusId = parsed.id
      if (parsed.method === "list_conflicts") conflictsId = parsed.id
    }
    verify(statusId !== "")
    verify(conflictsId !== "")

    // Deliver status -> daemonReachable flips true.
    sock.simulateReceiveLine(JSON.stringify({
      v: 1,
      id: statusId,
      ok: true,
      result: {
        daemon_pid: 1234,
        version: "0.1.0",
        mountpoint: "/home/alice/Outpost Drive",
        mounted: true,
        account: { signed_in: true, instance_url: "https://cloud.example.test", user_id: "u1", locked: false },
        sync: { state: "idle", online: true, paused: false, cursor_seq: 1, pending_changes_count: 0, active_transfers: 0, conflicts_count: 1, state_token: 1 }
      }
    }))
    compare(svc.daemonReachable, true)

    // Initial conflict seed MUST NOT emit desktop notification spam on shell startup.
    sock.simulateReceiveLine(JSON.stringify({
      v: 1,
      id: conflictsId,
      ok: true,
      result: {
        conflicts: [{
          id: "cnf_existing",
          item_id: "i1",
          local_path: "Notes/a.md",
          local_abs_path: "/home/alice/Outpost Drive/Notes/a.md",
          reason: "version_conflict",
          created_at: 1700000000
        }]
      }
    }))
    compare(Quickshell._detachedCalls.length, 0)

    // A genuinely new conflict arriving later DOES emit omarchy-notification-send.
    sock._writes = []
    svc.refreshConflicts()
    var secondConflictsId = JSON.parse(sock._writes[0].trim()).id
    sock.simulateReceiveLine(JSON.stringify({
      v: 1,
      id: secondConflictsId,
      ok: true,
      result: {
        conflicts: [
          { id: "cnf_existing", item_id: "i1", local_path: "Notes/a.md", local_abs_path: "/home/alice/Outpost Drive/Notes/a.md", reason: "version_conflict", created_at: 1700000000 },
          { id: "cnf_new", item_id: "i2", local_path: "Notes/b.md", local_abs_path: "/home/alice/Outpost Drive/Notes/b.md", server_device_name: "Laptop", server_source: "drive", reason: "version_conflict", created_at: 1700000010 }
        ]
      }
    }))
    compare(Quickshell._detachedCalls.length, 1)
    compare(Quickshell._detachedCalls[0][0], "omarchy-notification-send")

    // open_ui_requested filters strictly by target === "omarchy_panel".
    var openedTabs = []
    svc.openPanelRequested.connect(function(tab) { openedTabs.push(tab) })
    sock.simulateReceiveLine(JSON.stringify({
      v: 1, seq: 2, event: "open_ui_requested",
      data: { tab: "conflicts", target: "existing_offline_manager" }
    }))
    compare(openedTabs.length, 0)
    sock.simulateReceiveLine(JSON.stringify({
      v: 1, seq: 3, event: "open_ui_requested",
      data: { tab: "conflicts", target: "omarchy_panel" }
    }))
    compare(openedTabs, ["conflicts"])

    // Bulk resolve returning 0 resolved + 1 failed reports error, NOT fake "Resolved 1".
    sock._writes = []
    svc.resolveAllConflicts("keep_mine")
    compare(svc.busy, true)
    var resId = JSON.parse(sock._writes[0].trim()).id
    sock.simulateReceiveLine(JSON.stringify({
      v: 1, id: resId, ok: true,
      result: { resolved_count: 0, failed: ["cnf_new: locked"] }
    }))
    compare(svc.busy, false)
    compare(svc.actionNotice, "")
    verify(svc.actionError.indexOf("cnf_new: locked") !== -1)

    // Disconnect mid-action invokes pending callback and resets busy to false.
    svc.togglePause()
    compare(svc.busy, true)
    sock.connected = false
    compare(svc.busy, false)
    verify(svc.actionError !== "")

    // wl-copy failure sets actionError instead of falsely announcing "Copied".
    svc.clearActionError()
    svc.actionNotice = ""
    svc.copyText("https://cloud.example.test/s/abc", false)
    var copyProc = _findProcessByCommand0(svc, "wl-copy")
    verify(copyProc !== null)
    copyProc.simulateStartFailure()
    compare(svc.actionNotice, "")
    verify(svc.actionError !== "")

    svc.destroy()
  }

  function test_fallback_client_does_not_assign_readonly_stdio_and_handles_missing_binary() {
    var comp = Qt.createComponent("../FallbackClient.qml")
    compare(comp.status, Component.Ready, comp.errorString())
    var fb = comp.createObject(null)
    verify(fb !== null)

    // refreshStatus ran in Component.onCompleted without throwing on read-only StdioCollector.text.
    var statusProc = _findProcessByCommand0(fb, "outpost-drive")
    verify(statusProc !== null)
    statusProc.simulateFinish(0, JSON.stringify({
      daemon_pid: 99,
      version: "0.1.0",
      mountpoint: "/home/alice/Outpost Drive",
      mounted: true,
      account: { signed_in: true, instance_url: "https://cloud.example.test", user_id: "u1", locked: false },
      sync: { state: "idle", online: true, paused: false, cursor_seq: 5, pending_changes_count: 0, active_transfers: 0, conflicts_count: 0, state_token: 2 }
    }), "")
    compare(fb.daemonReachable, true)
    compare(fb.status.mountpoint, "/home/alice/Outpost Drive")

    // Missing binary during action (runningChanged without exited) unsticks busy cleanly.
    fb.syncNow()
    compare(fb.busy, true)
    var actionProc = null
    var children = fb.data || fb.children || []
    for (var i = 0; i < children.length; i++) {
      var c = children[i]
      if (c && Array.isArray(c.command) && c.command.indexOf("sync") !== -1) {
        actionProc = c
        break
      }
    }
    verify(actionProc !== null)
    actionProc.simulateStartFailure()
    compare(fb.busy, false)
    verify(fb.actionError !== "")

    fb.destroy()
  }

  function test_panel_picker_falls_back_from_missing_zenity_to_kdialog_and_syncs_settings() {
    var svcComp = Qt.createComponent("../Service.qml")
    var fakeSvc = svcComp.createObject(null)
    verify(fakeSvc !== null)

    var fakeBar = {
      foreground: "#ffffff",
      barForeground: "#ffffff",
      urgent: "#ff5555",
      fontFamily: "sans-serif",
      shell: {
        serviceFor: function(id) {
          return id === "com.tumbleweedlabs.outpost-drive" ? fakeSvc : null
        }
      }
    }

    var panelComp = Qt.createComponent("../Panel.qml")
    compare(panelComp.status, Component.Ready, panelComp.errorString())
    var panel = panelComp.createObject(null, {
      bar: fakeBar,
      settings: { notifyOnConflicts: false }
    })
    verify(panel !== null)

    // Panel synced barWidget settings.notifyOnConflicts into Service.qml.
    compare(fakeSvc.notifyOnConflicts, false)

    // Launching picker must not throw on read-only StdioCollector.text.
    panel.launchPicker("offline_folder")
    compare(panel._pickerRunning, true)
    var zenityProc = _findProcessByCommand0(panel, "zenity")
    verify(zenityProc !== null)

    // Missing zenity (runningChanged without exited) falls back to kdialog.
    zenityProc.simulateStartFailure()
    compare(panel._pickerRunning, true)
    compare(panel._pickerTool, "kdialog")
    var kdialogProc = _findProcessByCommand0(panel, "kdialog")
    verify(kdialogProc !== null)

    // Missing kdialog too unblocks _pickerRunning and surfaces a clear error.
    kdialogProc.simulateStartFailure()
    compare(panel._pickerRunning, false)
    verify(panel.activeError !== "")

    panel.destroy()
    fakeSvc.destroy()
  }

  function _findAllButtonsByText(obj, label, out) {
    if (!obj) return out
    if (obj.text === label && typeof obj.clicked === "function") {
      out.push(obj)
    }
    var children = obj.data || obj.children || []
    for (var i = 0; i < children.length; i++) {
      _findAllButtonsByText(children[i], label, out)
    }
    return out
  }

  function test_conflicts_tab_renders_trash_impact_hold_actions_and_dispatches_strategies() {
    Quickshell._resetForTest()
    Quickshell._env = { XDG_RUNTIME_DIR: "/run/user/1000" }

    var resolvedCalls = []
    var fakeSvc = {
      busy: false,
      conflictsTotalCount: 1,
      conflicts: [
        {
          id: "cnf_trash_1",
          itemId: "i1",
          kind: "trash_impact_hold",
          isTrashImpactHold: true,
          localPath: "Shared/Quarterly.pdf",
          localAbsPath: "/home/alice/Outpost Drive/Shared/Quarterly.pdf",
          serverCopyAbsPath: "",
          parentDir: "/home/alice/Outpost Drive/Shared",
          localModifiedAt: "1734980000",
          serverModifiedAt: "",
          attribution: "",
          activeShareCount: 2,
          affectedItemCount: 1,
          reason: "trash_share_link_impact",
          createdAt: 1734980000,
          canOpenMine: true,
          canOpenServer: false
        }
      ],
      resolveConflict: function(id, choice) {
        resolvedCalls.push({ id: id, choice: choice })
      },
      resolveAllConflicts: function(choice) {
        resolvedCalls.push({ all: true, choice: choice })
      },
      openConflictSide: function() {},
      openInFolio: function() {}
    }

    var fakeStrings = {
      t: function(k) { return k },
      tn: function(k) { return k + " %1" }
    }

    var tabComp = Qt.createComponent("../ConflictsTab.qml")
    compare(tabComp.status, Component.Ready, tabComp.errorString())
    var tab = tabComp.createObject(null, {
      service: fakeSvc,
      strings: fakeStrings,
      width: 360
    })
    verify(tab !== null)

    // Bulk standard actions must be hidden when only trash_impact_hold conflicts exist.
    compare(tab.hasStandardConflicts, false)

    // Trash-impact buttons are visible and dispatch confirm_trash_revoke_shares & cancel_trash_keep_file.
    var confirmBtns = _findAllButtonsByText(tab, "conflicts.confirmTrashRevokeShares", [])
    var keepBtns = _findAllButtonsByText(tab, "conflicts.cancelTrashKeepFile", [])
    compare(confirmBtns.length, 1)
    compare(keepBtns.length, 1)
    compare(confirmBtns[0].visible, true)
    compare(keepBtns[0].visible, true)

    confirmBtns[0].clicked()
    keepBtns[0].clicked()
    compare(resolvedCalls.length, 2)
    compare(resolvedCalls[0].id, "cnf_trash_1")
    compare(resolvedCalls[0].choice, "confirm_trash_revoke_shares")
    compare(resolvedCalls[1].id, "cnf_trash_1")
    compare(resolvedCalls[1].choice, "cancel_trash_keep_file")

    // Service.qml also accepts confirm_trash_revoke_shares and rejects bulk trash-impact calls.
    var svcComp = Qt.createComponent("../Service.qml")
    var svc = svcComp.createObject(null)
    var sock = _findSocket(svc)
    sock._writes = []
    svc.resolveAllConflicts("confirm_trash_revoke_shares")
    compare(sock._writes.length, 0)
    svc.resolveConflict("cnf_trash_1", "confirm_trash_revoke_shares")
    compare(sock._writes.length, 1)
    var sent = JSON.parse(sock._writes[0].trim())
    compare(sent.method, "resolve_conflict")
    compare(sent.params.conflict_id, "cnf_trash_1")
    compare(sent.params.resolution, "confirm_trash_revoke_shares")

    // FallbackClient.qml maps confirm_trash_revoke_shares -> --confirm-trash and blocks bulk.
    var fbComp = Qt.createComponent("../FallbackClient.qml")
    var fb = fbComp.createObject(null)
    fb.resolveAllConflicts("confirm_trash_revoke_shares")
    compare(fb.busy, false)
    fb.resolveConflict("cnf_trash_1", "confirm_trash_revoke_shares")
    compare(fb.busy, true)
    var fbActionProc = null
    var fbChildren = fb.data || fb.children || []
    for (var i = 0; i < fbChildren.length; i++) {
      var ch = fbChildren[i]
      if (ch && Array.isArray(ch.command) && ch.command.indexOf("--confirm-trash") !== -1) {
        fbActionProc = ch
        break
      }
    }
    verify(fbActionProc !== null)
    compare(fbActionProc.command, [
      "outpost-drive", "--json", "conflicts", "resolve", "--confirm-trash", "--", "cnf_trash_1"
    ])
    fbActionProc.simulateFinish(0, JSON.stringify({ resolved_count: 1, failed: [] }), "")
    compare(fb.busy, false)

    fb.destroy()
    svc.destroy()
    tab.destroy()
  }
}
