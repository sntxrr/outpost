/*
 * Minimal Outpost Web Push service worker (ADR-0026).
 * Handles only push and notificationclick: no caching and no offline mode.
 */

const RANDOM_REF_PATTERN = /^prf_[A-Za-z0-9_-]{24,43}$/;
const COLLAPSE_ID_PATTERN = /^op_[A-Za-z0-9_-]{24}$/;
const LEGACY_RESOURCE_ID_PATTERN = /^(?:msg|mfu|evt|tsk)_[0-9a-f-]+$/i;
const NOTIFICATION_ICON = '/icon-192.png';
const STATUS_BATCH_LIMIT = 200;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  event.waitUntil(handlePush(event));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = sanitizeAppURL(event.notification.data && event.notification.data.url);
  event.waitUntil(openOrFocusApp(targetPath));
});

async function handlePush(event) {
  let payload = null;
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = null;
    }
  }

  const type = payload && (
    payload.type === 'mail'
    || payload.type === 'mail_followup'
    || payload.type === 'calendar_reminder'
    || payload.type === 'task_reminder'
  )
    ? payload.type
    : '';
  const rawReference = payload && typeof payload.reference === 'string' ? payload.reference.trim() : '';
  const rawLegacyID = payload && typeof payload.id === 'string' ? payload.id.trim() : '';
  const rawCollapseID = payload && typeof payload.collapse_id === 'string' ? payload.collapse_id.trim() : '';
  const occurrence = payload && typeof payload.occurrence === 'string' ? payload.occurrence.trim() : '';

  const isRandomRef = RANDOM_REF_PATTERN.test(rawReference);
  const isLegacyID = !isRandomRef && LEGACY_RESOURCE_ID_PATTERN.test(rawLegacyID);
  const lookupID = isRandomRef ? rawReference : isLegacyID ? rawLegacyID : '';
  const validCollapseID = COLLAPSE_ID_PATTERN.test(rawCollapseID) ? rawCollapseID : '';

  const genericTitle = type === 'calendar_reminder'
    ? 'Calendar reminder'
    : type === 'task_reminder'
      ? 'Task reminder'
      : type === 'mail_followup'
        ? 'Follow-up reminder'
        : 'New mail';
  const genericAppPath = type === 'calendar_reminder'
    ? '/calendar'
    : type === 'task_reminder'
      ? '/tasks'
      : type === 'mail_followup'
        ? '/mail?view=follow_ups'
        : '/mail';

  const fallbackTag = validCollapseID
    ? 'outpost-fallback-' + validCollapseID
    : lookupID
      ? 'outpost-fallback-' + lookupID
      : 'outpost-push-generic';

  const fallbackData = {
    url: genericAppPath,
    type: type || 'mail',
    ...(isRandomRef ? { reference: lookupID } : {}),
    ...(validCollapseID ? { collapse_id: validCollapseID } : {}),
  };

  if (!lookupID) {
    await self.registration.showNotification(genericTitle, {
      body: 'Open Outpost to view.',
      icon: NOTIFICATION_ICON,
      tag: fallbackTag,
      data: fallbackData,
    });
    return;
  }

  const params = new URLSearchParams();
  if (type) params.set('type', type);
  if (isLegacyID && occurrence) params.set('occurrence', occurrence);
  const qs = params.toString();
  const detailURL = '/api/v1/push/notifications/' + encodeURIComponent(lookupID) + (qs ? '?' + qs : '');

  let response;
  try {
    response = await fetch(detailURL, {
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    await self.registration.showNotification(genericTitle, {
      body: 'Open Outpost to view.',
      icon: NOTIFICATION_ICON,
      tag: fallbackTag,
      data: fallbackData,
    });
    return;
  }

  if (response.status === 401) {
    await self.registration.showNotification(genericTitle, {
      body: 'Sign in to view.',
      icon: NOTIFICATION_ICON,
      tag: 'outpost-auth-' + (type || 'push'),
      data: { url: '/login', type: type || 'mail', expired: true },
    });
    return;
  }

  // Always show a generic notification on 404/5xx so userVisibleOnly: true is
  // respected and the browser never shows a generic background-update banner.
  if (!response.ok) {
    await self.registration.showNotification(genericTitle, {
      body: 'Open Outpost to view.',
      icon: NOTIFICATION_ICON,
      tag: fallbackTag,
      data: fallbackData,
    });
    if (response.status === 404) {
      await sweepResolvedNotifications(isRandomRef ? lookupID : '');
    }
    return;
  }

  let detail;
  try {
    detail = await response.json();
  } catch {
    await self.registration.showNotification(genericTitle, {
      body: 'Open Outpost to view.',
      icon: NOTIFICATION_ICON,
      tag: fallbackTag,
      data: fallbackData,
    });
    return;
  }

  const detailRef = (typeof detail.reference === 'string' && RANDOM_REF_PATTERN.test(detail.reference.trim()))
    ? detail.reference.trim()
    : (isRandomRef ? lookupID : '');
  const detailCollapseID = (typeof detail.collapse_id === 'string' && COLLAPSE_ID_PATTERN.test(detail.collapse_id.trim()))
    ? detail.collapse_id.trim()
    : validCollapseID;
  const effectiveOccurrence = (typeof detail.occurrence === 'string' && detail.occurrence.trim())
    ? detail.occurrence.trim()
    : occurrence;

  // Chromium allows skipping showNotification when a focused client window is
  // already showing the target (ADR-0008 targets modern Chromium browsers).
  if (await hasFocusedClientOnTarget(detail, effectiveOccurrence)) {
    await sweepResolvedNotifications(detailRef);
    return;
  }

  const title = typeof detail.title === 'string' && detail.title.trim() ? detail.title : genericTitle;
  const body = typeof detail.body === 'string' ? detail.body : '';
  const tag = typeof detail.tag === 'string' && detail.tag ? detail.tag : 'outpost-push-' + lookupID;
  const url = sanitizeAppURL(detail.url || genericAppPath);

  await self.registration.showNotification(title, {
    body,
    icon: NOTIFICATION_ICON,
    tag,
    data: {
      url,
      type: detail.event_type || detail.type || type || 'mail',
      target_id: detail.target_id || detail.id || lookupID,
      target_kind: typeof detail.target_kind === 'string' ? detail.target_kind : '',
      reference: detailRef,
      collapse_id: detailCollapseID,
      occurrence: effectiveOccurrence,
      user_id: typeof detail.user_id === 'string' ? detail.user_id : '',
      shown_at: Date.now(),
    },
  });

  await sweepResolvedNotifications(detailRef);
}

/**
 * Checks currently open OS notifications carrying random prf_... references
 * against POST /api/v1/push/notifications/status and closes any reported as
 * resolved (next-push sweep when no Outpost tab is open).
 */
async function sweepResolvedNotifications(excludeReference) {
  if (!self.registration || typeof self.registration.getNotifications !== 'function') {
    return;
  }
  let active;
  try {
    active = await self.registration.getNotifications();
  } catch {
    return;
  }
  if (!Array.isArray(active) || active.length === 0) {
    return;
  }

  const byRef = new Map();
  for (const n of active) {
    const ref = n && n.data && typeof n.data.reference === 'string' ? n.data.reference.trim() : '';
    if (!ref || !RANDOM_REF_PATTERN.test(ref)) continue;
    if (excludeReference && ref === excludeReference) continue;
    const bucket = byRef.get(ref);
    if (bucket) bucket.push(n);
    else byRef.set(ref, [n]);
  }
  if (byRef.size === 0) {
    return;
  }

  const refs = [...byRef.keys()];
  for (let i = 0; i < refs.length; i += STATUS_BATCH_LIMIT) {
    const batch = refs.slice(i, i + STATUS_BATCH_LIMIT);
    let resp;
    try {
      resp = await fetch('/api/v1/push/notifications/status', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ references: batch }),
      });
    } catch {
      return;
    }
    if (!resp.ok) {
      return;
    }
    let data;
    try {
      data = await resp.json();
    } catch {
      return;
    }
    const statuses = data && typeof data.statuses === 'object' && data.statuses !== null
      ? data.statuses
      : null;
    if (!statuses) continue;

    for (const ref of batch) {
      const status = statuses[ref];
      if (status && status.resolved === true) {
        const list = byRef.get(ref) || [];
        for (const n of list) {
          try {
            n.close();
          } catch {
            // Ignore close errors.
          }
        }
      }
    }
  }
}

async function hasFocusedClientOnTarget(detail, occurrence) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (
    detail.type === 'mail'
    || detail.type === 'mail_followup'
    || detail.type === 'calendar_reminder'
    || detail.type === 'task_reminder'
  ) {
    const focused = windows.filter((client) => isFocusedSameOriginClient(client));
    if (focused.length === 0) {
      return false;
    }
    const checks = await Promise.all(focused.map(async (client) => {
      const reply = await askClientIfTargetOpen(client, detail, occurrence);
      if (detail.type === 'mail' || detail.type === 'mail_followup') {
        if (reply !== null) return reply;
        return isFocusedOnTarget(client, detail, occurrence);
      }
      return reply === true || isFocusedOnTarget(client, detail, occurrence);
    }));
    return checks.some(Boolean);
  }
  return windows.some((client) => isFocusedOnTarget(client, detail, occurrence));
}

function isFocusedSameOriginClient(client) {
  if (!client || !client.focused || !client.url) return false;
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function askClientIfTargetOpen(client, detail, occurrence) {
  if (typeof MessageChannel === 'undefined' || typeof client.postMessage !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.onmessage = null;
      try {
        channel.port1.close();
      } catch {
        // Ignore close errors.
      }
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 300);
    channel.port1.onmessage = (event) => {
      done(Boolean(event.data && event.data.open === true));
    };
    try {
      client.postMessage(
        {
          type: 'outpost:check-open-target',
          id: detail.id || '',
          target_id: detail.target_id || '',
          occurrence: occurrence || '',
        },
        [channel.port2],
      );
    } catch {
      done(null);
    }
  });
}

function isFocusedOnTarget(client, detail, occurrence) {
  if (!client || !client.focused || !client.url) return false;
  let clientURL;
  try {
    clientURL = new URL(client.url);
  } catch {
    return false;
  }
  if (clientURL.origin !== self.location.origin) return false;

  if (detail.type === 'mail' || detail.type === 'mail_followup') {
    if (clientURL.pathname !== '/mail' && !clientURL.pathname.startsWith('/mail/')) {
      return false;
    }
    const openMessage = clientURL.searchParams.get('message');
    if (!openMessage) return false;
    return openMessage === detail.target_id || openMessage === detail.id;
  }

  if (detail.type === 'calendar_reminder') {
    if (clientURL.pathname !== '/calendar' && !clientURL.pathname.startsWith('/calendar/')) {
      return false;
    }
    const openEvent = clientURL.searchParams.get('event');
    if (!openEvent || (openEvent !== detail.target_id && openEvent !== detail.id)) {
      return false;
    }
    const detailOcc = typeof occurrence === 'string' ? occurrence.trim() : '';
    const openOcc = (clientURL.searchParams.get('occurrence') || '').trim();
    if (detailOcc && openOcc && openOcc !== detailOcc) {
      return false;
    }
    return true;
  }

  if (detail.type === 'task_reminder') {
    if (!clientURL.pathname.startsWith('/tasks/')) {
      return false;
    }
    const seg = clientURL.pathname.slice('/tasks/'.length).replace(/\/+$/, '');
    if (!seg) return false;
    if (seg === detail.id || seg === detail.target_id) {
      return true;
    }
    const detailPath = typeof detail.url === 'string' ? sanitizeAppURL(detail.url) : '';
    if (detailPath.startsWith('/tasks/')) {
      const detailSeg = detailPath.slice('/tasks/'.length).replace(/\/+$/, '');
      if (detailSeg && normalizeTaskRefSegment(seg) === normalizeTaskRefSegment(detailSeg)) {
        return true;
      }
    }
    return false;
  }

  return false;
}

function normalizeTaskRefSegment(seg) {
  const match = /^t-0*([1-9]\d*)$/i.exec(seg);
  return match ? 't-' + match[1] : seg.toLowerCase();
}

function sanitizeAppURL(raw) {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) return '/';
  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (resolved.origin !== self.location.origin) return '/';
    return resolved.pathname + resolved.search + resolved.hash;
  } catch {
    return '/';
  }
}

async function openOrFocusApp(targetPath) {
  const targetURL = new URL(targetPath, self.location.origin).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const sameOrigin = windows.filter((client) => {
    try {
      return new URL(client.url).origin === self.location.origin;
    } catch {
      return false;
    }
  });
  const chosen = sameOrigin.find((c) => c.focused) || sameOrigin[0];
  if (chosen) {
    let targetClient = chosen;
    if (chosen.url !== targetURL && typeof chosen.navigate === 'function') {
      try {
        const navigated = await chosen.navigate(targetURL);
        if (navigated) targetClient = navigated;
      } catch {
        // Ignore navigate failure and still attempt to focus the existing tab.
      }
    }
    if (typeof targetClient.focus === 'function') {
      try {
        await targetClient.focus();
      } catch {
        // Browsers may reject focus() without a native gesture; tab is already navigated.
      }
    }
    return;
  }
  if (typeof self.clients.openWindow === 'function') {
    await self.clients.openWindow(targetURL);
  }
}
