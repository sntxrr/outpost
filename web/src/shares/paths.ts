export function shareAPIURL(token: string, action: string, relative = '') {
  const base = '/api/v1/public/shares/' + encodeURIComponent(token) + '/' + action;
  return relative ? base + '?' + new URLSearchParams({ path: relative }) : base;
}

export function sharePageURL(token: string, relative = '', kind: 'folder' | 'file' = 'folder') {
  const base = '/s/' + encodeURIComponent(token);
  return relative ? base + '?' + new URLSearchParams({ [kind]: relative }) : base;
}

export function withShareVersion(href: string, etag: string) {
  return href + (href.includes('?') ? '&' : '?') + 'version=' + encodeURIComponent(etag);
}

export function parentFolder(relative: string) {
  return relative.slice(0, Math.max(0, relative.lastIndexOf('/')));
}
