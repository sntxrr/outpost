import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ImageOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailSenderPhotosPrefix } from './sender-avatar';
import './html-body.css';

export type MailMessageHTML = components['schemas']['MailMessageHTMLResource'];

export const mailMessageHTMLKey = (userID: string, messageID: string, loadRemote = false) =>
  ['mail', userID, 'message-html', messageID, loadRemote ? 'remote' : 'blocked'] as const;

/** Every message's HTML for one User, to refetch after the allowed senders change. */
export const mailMessageHTMLPrefix = (userID: string) => ['mail', userID, 'message-html'] as const;

export const mailRemoteImageSendersKey = (userID: string) => ['mail', userID, 'remote-image-senders'] as const;

// Raster types an inline image may become. The server already refuses
// anything else; this keeps a data: URL from ever carrying SVG or HTML.
const inlineImageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);

// Most text the inline images may add to one document. A message that
// repeats a large image past this shows it as a broken image instead of
// making the tab build a document hundreds of megabytes long.
const maxInlineDataChars = 48 * 1024 * 1024;

function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read inline image'));
    reader.readAsDataURL(blob);
  });
}

// The frame has no origin of its own, so it can't send the session cookie
// to fetch /inline URLs. Fetch each inline image here, with the session, and
// swap its URL in the document for a data: URL the frame's CSP allows.
async function inlineImages(doc: MailMessageHTML, signal: AbortSignal): Promise<string> {
  let html = doc.html;
  const images = doc.inline_images ?? [];
  const resolved = await Promise.all(
    images.map(async (image) => {
      try {
        const response = await fetch(image.url, { credentials: 'same-origin', signal });
        if (!response.ok) return null;
        const blob = await response.blob();
        if (!inlineImageTypes.has(blob.type)) return null;
        return { url: image.url, dataURL: await blobToDataURL(blob) };
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    }),
  );
  let budget = maxInlineDataChars;
  for (const image of resolved) {
    if (!image || !image.dataURL.startsWith('data:image/')) continue;
    // The sanitizer writes each inline URL inside quotes: "…" in src
    // attributes and <style>, &#34;…&#34; in style attributes. Matching the
    // quotes keeps one URL from rewriting another it is a prefix of.
    for (const quote of ['"', '&#34;']) {
      const needle = quote + image.url + quote;
      const parts = html.split(needle);
      const cost = (parts.length - 1) * image.dataURL.length;
      if (parts.length === 1 || cost > budget) continue;
      budget -= cost;
      html = parts.join(quote + image.dataURL + quote);
    }
  }
  return html;
}

export function useMailMessageHTML(userID: string, messageID: string | null, enabled = true, loadRemote = false) {
  return useQuery<MailMessageHTML>({
    queryKey: mailMessageHTMLKey(userID, messageID ?? '', loadRemote),
    enabled: enabled && Boolean(messageID),
    // Keep showing the message, images blocked, while the copy with images
    // loads, instead of flashing back to "Loading message…".
    placeholderData: (previous) => (previous?.id === messageID ? previous : undefined),
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET('/api/v1/mail/messages/{id}/html', {
          signal,
          params: { path: { id: messageID as string }, query: loadRemote ? { load_remote: true } : {} },
        }),
      );
      return { ...data, html: await inlineImages(data, signal) };
    },
  });
}

interface RemoteImagesNoticeProps {
  userID: string;
  doc: MailMessageHTML;
  loading: boolean;
  onLoad: () => void;
}

/**
 * Says remote images are blocked and offers to load them, once or always for
 * this sender.
 */
function RemoteImagesNotice({ userID, doc, loading, onLoad }: RemoteImagesNoticeProps) {
  const client = useQueryClient();
  const [allowing, setAllowing] = useState(false);
  const [error, setError] = useState('');
  const canLoad = doc.remote_image_count > 0 && !doc.remote_images_loaded;
  const busy = loading || allowing;

  async function allowSender() {
    setAllowing(true);
    setError('');
    try {
      requireData(
        await apiClient.POST('/api/v1/mail/remote-image-senders', { body: { address: doc.sender_address } }),
      );
      await Promise.all([
        client.invalidateQueries({ queryKey: mailMessageHTMLPrefix(userID) }),
        client.invalidateQueries({ queryKey: mailRemoteImageSendersKey(userID) }),
        client.invalidateQueries({ queryKey: mailSenderPhotosPrefix(userID) }),
      ]);
    } catch {
      setError('Could not save this sender. Try again.');
    } finally {
      setAllowing(false);
    }
  }

  return (
    <div className="mail-remote-notice" data-testid="mail-remote-notice">
      <p role="status" data-testid="mail-remote-blocked">
        <ImageOff size={15} aria-hidden="true" />
        <span>
          {loading
            ? 'Loading remote images…'
            : 'Remote images in this message are blocked to protect your privacy.'}
        </span>
      </p>
      {canLoad && (
        <div className="mail-remote-actions">
          <button type="button" className="secondary-button" disabled={busy} onClick={onLoad}
            data-testid="mail-load-images">
            Load images
          </button>
          {doc.sender_address && (
            <button type="button" className="text-button" disabled={busy} onClick={() => void allowSender()}
              data-testid="mail-always-load-images">
              Always load images from {doc.sender_address}
            </button>
          )}
        </div>
      )}
      {error && <p role="alert" className="inline-error">{error}</p>}
    </div>
  );
}

export interface FocusableElementLike {
  focus: (options?: FocusOptions) => void;
}

export interface HTMLFrameLike {
  blur: () => void;
  closest: (selector: string) => FocusableElementLike | null;
}

export interface FocusReclaimDocumentLike {
  readonly activeElement: unknown;
  readonly visibilityState: DocumentVisibilityState;
  querySelector: (selector: string) => FocusableElementLike | null;
  addEventListener: (type: 'visibilitychange', listener: () => void) => void;
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
}

export interface FocusReclaimWindowLike {
  addEventListener: (type: 'focus', listener: () => void) => void;
  removeEventListener: (type: 'focus', listener: () => void) => void;
}

const READING_PANE_FOCUS_SELECTOR = '.mail-reading-pane[tabindex], .mail-split-reader[tabindex]';
const SELECTED_ROW_FOCUS_SELECTOR = '.mail-row-item[data-selected="true"] .mail-message-row';

/**
 * When focus is still trapped inside a sandboxed HTML email iframe after the
 * User returns from a link opened in another tab/window, blurs the iframe and
 * moves focus (without scrolling) to a non-text container in the reading pane
 * (or the selected message row) so single-key shortcuts work immediately.
 */
export function reclaimHTMLFrameFocus(
  frame: HTMLFrameLike | null,
  doc: Pick<FocusReclaimDocumentLike, 'activeElement' | 'querySelector'> = document,
): boolean {
  if (!frame || doc.activeElement !== frame) return false;
  frame.blur();
  const target =
    frame.closest(READING_PANE_FOCUS_SELECTOR) ??
    doc.querySelector(SELECTED_ROW_FOCUS_SELECTOR);
  target?.focus({ preventScroll: true });
  return true;
}

/**
 * Listens to `document` `visibilitychange` (returning to `visible`) and
 * `window` `focus` to reclaim trapped iframe focus on return to Outpost.
 * Leaves plain clicks inside the iframe untouched while the tab stays visible,
 * so selecting and copying text inside the email body keeps working.
 */
export function attachHTMLFrameFocusReclaim(
  getFrame: () => HTMLFrameLike | null,
  doc: FocusReclaimDocumentLike = document,
  win: FocusReclaimWindowLike = window,
): () => void {
  const reclaim = () => {
    reclaimHTMLFrameFocus(getFrame(), doc);
  };
  const onVisibilityChange = () => {
    if (doc.visibilityState === 'visible') reclaim();
  };
  doc.addEventListener('visibilitychange', onVisibilityChange);
  win.addEventListener('focus', reclaim);
  return () => {
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win.removeEventListener('focus', reclaim);
  };
}

interface MailHTMLBodyProps {
  userID: string;
  messageID: string;
  subject: string;
  /** Plain-text alternative, shown when the HTML can't be loaded. */
  textBody?: string;
}

/**
 * Shows a message's sanitized HTML in a frame that can't run script, reach
 * the app's origin or submit forms. Remote images stay blocked until the
 * reader loads them, through the Instance's image proxy unless the Admin has
 * switched it off. Links open in a new tab with no referrer.
 */
export function MailHTMLBody({ userID, messageID, subject, textBody }: MailHTMLBodyProps) {
  // Loading images is a choice for one message at a time: opening another
  // message starts with its images blocked again.
  const [loadRemoteFor, setLoadRemoteFor] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadRemote = loadRemoteFor === messageID;
  const query = useMailMessageHTML(userID, messageID, true, loadRemote);

  useEffect(() => attachHTMLFrameFocusReclaim(() => frameRef.current), []);

  if (query.isPending) {
    return (
      <div className="mail-html-status" role="status" data-testid="mail-message-body">
        <p className="muted">Loading message…</p>
      </div>
    );
  }
  if (query.isError) {
    return textBody ? (
      <div className="mail-message-prose" data-testid="mail-message-body">
        {textBody}
      </div>
    ) : (
      <div className="mail-html-status" role="alert" data-testid="mail-message-body">
        <p className="inline-error">Could not show this message.</p>
      </div>
    );
  }

  const doc = query.data;
  // A cached document that loads remote images was built under the image
  // settings of its day. Until it is fetched again, the Admin may have
  // switched the proxy back on since, so showing it could send the reader
  // straight to the sender.
  if (doc.remote_images_loaded && !query.isFetchedAfterMount) {
    return (
      <div className="mail-html-status" role="status" data-testid="mail-message-body">
        <p className="muted">Loading message…</p>
      </div>
    );
  }
  // `csp` is CSP Embedded Enforcement: the browser holds the frame to this
  // policy as well as the one in the document's own meta tag.
  const frameCSP = { csp: doc.content_security_policy } as Record<string, string>;
  return (
    <div className="mail-html-body" data-testid="mail-message-body">
      {doc.remote_content_blocked && !doc.remote_images_loaded && (
        <RemoteImagesNotice
          userID={userID}
          doc={doc}
          loading={query.isPlaceholderData}
          onLoad={() => setLoadRemoteFor(messageID)}
        />
      )}
      {/* The browser fixes a frame's embedded policy when it starts loading,
          so a new policy (images loaded, or the Admin's proxy switch) needs a
          new frame rather than a changed attribute. */}
      <iframe
        ref={frameRef}
        key={messageID + '\n' + doc.content_security_policy}
        className="mail-html-frame"
        title={subject ? `Message: ${subject}` : 'Message content'}
        data-testid="mail-html-frame"
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        allow=""
        srcDoc={doc.html}
        {...frameCSP}
      />
    </div>
  );
}
