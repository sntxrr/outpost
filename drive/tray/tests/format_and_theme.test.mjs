import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeExpiryIso,
  formatBytes,
  formatDeviceAttribution,
  formatSyncStateLabel,
  formatTimestamp,
  resolveShareCopyUrl,
  shortMountPath,
} from "../ui/format.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tokensCssPath = path.resolve(__dirname, "../ui/tokens.css");
const webPalettesPath = path.resolve(__dirname, "../../../web/src/appearance/palettes.css");

test("tokens.css matches Outpost Graphite Light and Dark design tokens", () => {
  const tokensCss = fs.readFileSync(tokensCssPath, "utf8");
  const webPalettes = fs.readFileSync(webPalettesPath, "utf8");

  // Verify core light/dark tokens align with web/src/appearance/palettes.css
  for (const [token, lightVal, darkVal] of [
    ["--bg-chrome", "#f1f2f4", "#0b0c0f"],
    ["--bg-canvas", "#ffffff", "#14161b"],
    ["--bg-elevated", "#ffffff", "#1a1d24"],
    ["--text-primary", "#111318", "#f1f3f7"],
    ["--text-secondary", "#4b5162", "#a2a8b8"],
    ["--accent", "#2563eb", "#3b82f6"],
    ["--status-ok", "#0f7234", "#22c55e"],
    ["--status-warn", "#965204", "#f59e0b"],
    ["--status-err", "#bf2121", "#f37878"],
  ]) {
    assert.ok(
      webPalettes.includes(`${token}: light-dark(${lightVal}, ${darkVal})`),
      `expected web palettes.css to contain ${token}`
    );
    assert.ok(
      tokensCss.includes(`${token}: ${lightVal};`),
      `expected tokens.css Light theme to define ${token}: ${lightVal}`
    );
    assert.ok(
      tokensCss.includes(`${token}: ${darkVal};`),
      `expected tokens.css Dark theme to define ${token}: ${darkVal}`
    );
  }
  assert.match(tokensCss, /color-scheme:\s*light dark;/);
  assert.match(tokensCss, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(tokensCss, /:root\[data-mode="dark"\]/);
  assert.match(tokensCss, /:root\[data-mode="light"\]/);
});

test("formatBytes formats zero, bytes, KiB, MiB, GiB cleanly", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1.0 KiB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MiB");
  assert.equal(formatBytes(2.5 * 1024 * 1024 * 1024), "2.5 GiB");
  assert.equal(formatBytes(-1), "0 B");
});

test("formatDeviceAttribution formats device name and source cleanly", () => {
  assert.equal(
    formatDeviceAttribution("Workstation", "drive"),
    "Workstation (Outpost Drive)"
  );
  assert.equal(
    formatDeviceAttribution("Firefox on Linux", "web"),
    "Firefox on Linux (Web)"
  );
  assert.equal(formatDeviceAttribution("iPhone", "mobile"), "iPhone (Mobile)");
  assert.equal(formatDeviceAttribution(null, "external"), "External edit");
  assert.equal(formatDeviceAttribution("", "server"), "Outpost server");
  assert.equal(formatDeviceAttribution(null, null), "Unknown device");
});

test("formatSyncStateLabel uses canonical ADR-0039 vocabulary", () => {
  assert.equal(formatSyncStateLabel("idle", true), "Up to date");
  assert.equal(formatSyncStateLabel("syncing", true), "Syncing");
  assert.equal(formatSyncStateLabel("paused", true), "Paused");
  assert.equal(formatSyncStateLabel("offline", false), "Offline");
  assert.equal(formatSyncStateLabel("locked", false), "Locked");
  assert.equal(formatSyncStateLabel("signed_out", false), "Signed out");
  assert.equal(formatSyncStateLabel("error", true), "Sync Error");
});

test("resolveShareCopyUrl resolves relative share paths against instance URL and rejects unsafe schemes", () => {
  assert.equal(
    resolveShareCopyUrl(
      { url: "/s/tok123", can_copy: true, status: "active" },
      "https://cloud.example.com/"
    ),
    "https://cloud.example.com/s/tok123"
  );
  assert.equal(
    resolveShareCopyUrl(
      { url: "https://share.example.com/s/tok456", can_copy: true, status: "active" },
      "https://cloud.example.com"
    ),
    "https://share.example.com/s/tok456"
  );
  assert.equal(
    resolveShareCopyUrl(
      { url: "javascript:alert(1)", can_copy: true, status: "active" },
      "https://cloud.example.com"
    ),
    null
  );
  assert.equal(
    resolveShareCopyUrl(
      { url: "/s/tok123", can_copy: false, status: "active" },
      "https://cloud.example.com"
    ),
    null
  );
  assert.equal(
    resolveShareCopyUrl(
      { url: "/s/tok123", can_copy: true, status: "revoked" },
      "https://cloud.example.com"
    ),
    null
  );
});

test("computeExpiryIso converts presets to UTC RFC 3339", () => {
  const base = Date.UTC(2026, 11, 23, 12, 0, 0);
  assert.equal(computeExpiryIso("never", base), null);
  assert.equal(computeExpiryIso("24h", base), "2026-12-24T12:00:00.000Z");
  assert.equal(computeExpiryIso("7d", base), "2026-12-30T12:00:00.000Z");
  assert.equal(computeExpiryIso("30d", base), "2027-01-22T12:00:00.000Z");
});

test("formatTimestamp handles RFC 3339, numeric Unix-seconds strings from daemon, and empty values", () => {
  assert.equal(formatTimestamp(null), "Unknown time");
  assert.equal(formatTimestamp(""), "Unknown time");
  const fromRfc = formatTimestamp("2026-12-23T12:00:00Z");
  assert.ok(fromRfc.includes("2026"), `expected formatted year in ${fromRfc}`);
  // Real daemon emits ConflictSummary timestamps as Unix-seconds strings!
  const fromUnixStr = formatTimestamp("1798013100");
  assert.ok(
    fromUnixStr !== "1798013100" && fromUnixStr.includes("2026"),
    `expected formatted date instead of raw digits, got: ${fromUnixStr}`
  );
  assert.equal(shortMountPath("/home/alice/Outpost Drive", "/home/alice"), "~/Outpost Drive");
  assert.equal(shortMountPath("/mnt/drive", "/home/alice"), "/mnt/drive");
});
