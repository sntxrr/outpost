/*
 * Minimal Outpost Web Push service worker (ADR-0026).
 * Handles only push and notificationclick: no caching and no offline mode.
 */

const RESOURCE_ID_PATTERN = /^[a-z]{3}_[0-9a-f-]+$/i;
const NOTIFICATION_ICON = '/icon-192.png';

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
  const id = payload && typeof payload.id === 'string' ? payload.id.trim() : '';
  const occurrence = payload && typeof payload.occurrence === 'string' ? payload.occurrence.trim() : '';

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

  if (!id || !RESOURCE_ID_PATTERN.test(id)) {
    await self.registration.showNotification(genericTitle, {
      body: 'Open Outpost to view.',
      icon: NOTIFICATION_ICON,
      tag: 'outpost-push-generic',
      data: { url: genericAppPath, type: type || 'mail' },
    });
    return;
  }

  const params = new URLSearchParams();
  if (type) params.set('type', type);
  if (occurrence) params.set('occurrence', occurrence);
  const qs = params.toString();
  const detailURL = '/api/v1/push/notifications/' + encodeURIComponent(id) + (qs ? '?' + qs : '');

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
      tag: 'outpost-fallback-' + id,
      data: { url: genericAppPath, type: type || 'mail' },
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
      tag: 'outpost-fallback-' + id,
      data: { url: genericAppPath, type: type || 'mail' },
    });
    return;
  }

  let detail;
  try {
    detail = await response.json();
  } catch {
    await self.registration.showNotification(genericTitle, {
      body: 'Open Outpost to view.',
      icon: NOTIFICATION_ICON,
      tag: 'outpost-fallback-' + id,
      data: { url: genericAppPath, type: type || 'mail' },
    });
    return;
  }

  // Chromium allows skipping showNotification when a focused client window is
  // already showing the target (ADR-0008 targets modern Chromium browsers).
  if (await hasFocusedClientOnTarget(detail, occurrence)) {
    return;
  }

  const title = typeof detail.title === 'string' && detail.title.trim() ? detail.title : genericTitle;
  const body = typeof detail.body === 'string' ? detail.body : '';
  const tag = typeof detail.tag === 'string' && detail.tag ? detail.tag : 'outpost-push-' + id;
  const url = sanitizeAppURL(detail.url || genericAppPath);

  await self.registration.showNotification(title, {
    body,
    icon: NOTIFICATION_ICON,
    tag,
    data: {
      url,
      type: detail.event_type || detail.type || type || 'mail',
      target_id: detail.target_id || id,
      user_id: typeof detail.user_id === 'string' ? detail.user_id : '',
      shown_at: Date.now(),
    },
  });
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
