--!strict

-- Outpost Drive directory annotation plugin for Strata (api_version = 2).
-- Reads the hidden read-only `.outpost-drive-status.json` virtual file directly
-- via `strata.fs.read_text` with zero subprocesses and fail-closed JSON decoding.

local M = {}

local STATUS_FILENAME = ".outpost-drive-status.json"
local MAX_STATUS_BYTES = 2 * 1024 * 1024
local STATUS_TTL_MS = 2000

type StateSpec = {
	tone: AnnotationTone,
	icon: string?,
	label_key: string,
	a11y_key: string,
	dimmed: boolean,
	muted_cell: boolean,
	show_badge: boolean,
	tint_name: boolean,
	sort_rank: number,
}

local STATE_SPECS: { [string]: StateSpec } = {
	conflict = {
		tone = "danger",
		icon = "strata-triangle-alert",
		label_key = "Sync conflict",
		a11y_key = "Outpost Drive: Sync conflict",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = true,
		sort_rank = 100,
	},
	pending = {
		tone = "info",
		icon = "strata-clock",
		label_key = "Pending sync",
		a11y_key = "Outpost Drive: Pending sync",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 70,
	},
	uploading = {
		tone = "accent",
		icon = "strata-arrow-up",
		label_key = "Uploading",
		a11y_key = "Outpost Drive: Uploading",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 60,
	},
	downloading = {
		tone = "info",
		icon = "strata-download",
		label_key = "Downloading",
		a11y_key = "Outpost Drive: Downloading",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 50,
	},
	available_offline = {
		tone = "success",
		icon = "strata-circle-check",
		label_key = "Available offline",
		a11y_key = "Outpost Drive: Available offline",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 30,
	},
	online_only = {
		tone = "muted",
		icon = "strata-cloud",
		label_key = "Online only",
		a11y_key = "Outpost Drive: Online only",
		dimmed = true,
		muted_cell = true,
		show_badge = true,
		tint_name = false,
		sort_rank = 20,
	},
	cached = {
		tone = "muted",
		icon = nil,
		label_key = "Synced",
		a11y_key = "Outpost Drive: Synced",
		dimmed = false,
		muted_cell = true,
		show_badge = false,
		tint_name = false,
		sort_rank = 10,
	},
	ignored = {
		tone = "muted",
		icon = nil,
		label_key = "Not synced",
		a11y_key = "Outpost Drive: Not synced",
		dimmed = false,
		muted_cell = true,
		show_badge = false,
		tint_name = false,
		sort_rank = 0,
	},
}

local function cfg_bool(cfg: JsonObject?, key: string, default: boolean): boolean
	if type(cfg) ~= "table" then
		return default
	end
	local v = cfg[key]
	if type(v) == "boolean" then
		return v
	end
	return default
end

local function join_status_path(dir: string): string
	if string.sub(dir, -1) == "/" then
		return dir .. STATUS_FILENAME
	end
	return dir .. "/" .. STATUS_FILENAME
end

local function format_count(template: string, count: number): string
	return (string.gsub(template, "%%{count}", tostring(math.floor(count))))
end

local function build_item_annotation(state_name: string, is_dir: boolean): ItemAnnotation?
	local spec = STATE_SPECS[state_name]
	if not spec then
		return nil
	end

	local label = strata.i18n.tr(spec.label_key)
	local cell: ColumnCell = {
		text = label,
		tone = spec.tone,
		muted = spec.muted_cell,
		sort_rank = spec.sort_rank,
	}

	local ann: ItemAnnotation = {
		dimmed = spec.dimmed and not is_dir,
		cells = {
			sync_status = cell,
		},
		a11y_label = strata.i18n.tr(spec.a11y_key),
	}

	if spec.show_badge then
		ann.badge = {
			tone = spec.tone,
			style = "icon",
			icon = spec.icon,
		}
	end

	if spec.tint_name then
		ann.name_tone = spec.tone
	end

	return ann
end

local function build_header_badges(
	mount_status: string,
	conflict_count: number,
	pending_count: number
): { HeaderBadge }
	local badges: { HeaderBadge } = {}

	if conflict_count > 0 then
		local text: string
		if conflict_count == 1 then
			text = strata.i18n.tr("1 Sync Conflict")
		else
			text = format_count(strata.i18n.tr("%{count} Sync Conflicts"), conflict_count)
		end
		table.insert(badges, {
			id = "conflicts",
			text = text,
			icon = "strata-triangle-alert",
			tone = "danger",
		})
	end

	if mount_status == "locked" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Drive locked"),
			icon = "strata-lock",
			tone = "danger",
		})
	elseif mount_status == "error" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Sync error"),
			icon = "strata-triangle-alert",
			tone = "danger",
		})
	elseif mount_status == "paused" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Sync paused"),
			icon = "strata-pause",
			tone = "warning",
		})
	elseif mount_status == "offline" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Offline"),
			icon = "strata-unplug",
			tone = "muted",
		})
	elseif mount_status == "syncing" then
		local text: string
		if pending_count > 0 then
			text = format_count(strata.i18n.tr("Syncing (%{count} pending)"), pending_count)
		else
			text = strata.i18n.tr("Syncing")
		end
		table.insert(badges, {
			id = "mount",
			text = text,
			icon = "strata-refresh",
			tone = "accent",
		})
	end

	return badges
end

function M.annotate_directory(ctx: DirectoryAnnotateCtx): DirectoryAnnotation?
	if type(ctx) ~= "table" or type(ctx.dir) ~= "string" or #ctx.dir == 0 then
		return nil
	end

	local status_path = join_status_path(ctx.dir)
	local ok_read, raw = pcall(strata.fs.read_text, status_path, MAX_STATUS_BYTES)
	if not ok_read or type(raw) ~= "string" or #raw == 0 then
		return nil
	end

	local ok_decode, payload = pcall(strata.json.decode, raw)
	if not ok_decode or type(payload) ~= "table" then
		return nil
	end

	if payload.version ~= 1 then
		return nil
	end

	local mount_status = if type(payload.mount_status) == "string" then payload.mount_status else "idle"
	local conflict_count = if type(payload.conflict_count) == "number" and payload.conflict_count == payload.conflict_count
		then math.max(0, math.floor(payload.conflict_count))
		else 0
	local pending_count = if type(payload.pending_count) == "number" and payload.pending_count == payload.pending_count
		then math.max(0, math.floor(payload.pending_count))
		else 0

	local items: { [string]: ItemAnnotation } = {}
	local raw_items = payload.items
	if type(raw_items) == "table" then
		for name, entry in raw_items do
			if type(name) == "string" and type(entry) == "table" and type(entry.state) == "string" then
				local ann = build_item_annotation(entry.state, entry.is_dir == true)
				if ann then
					items[name] = ann
				end
			end
		end
	end

	local show_header_badge = cfg_bool(ctx.config, "show_header_badge", true)
	local header_badges: { HeaderBadge } = if show_header_badge
		then build_header_badges(mount_status, conflict_count, pending_count)
		else {}

	return {
		active = true,
		header_badges = header_badges,
		items = items,
		ttl_ms = STATUS_TTL_MS,
	}
end

return M
