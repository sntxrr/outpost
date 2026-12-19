/**
 * Strict defense-in-depth Content Security Policy for first-party Expo `"use dom"`
 * editors (Mail Composer Tiptap and Wave 2/3 Notes/Tasks CodeMirror 6).
 *
 * `connect-src 'none'` ensures the DOM editor can never initiate outbound network
 * requests, and `img-src 'self' data: blob:` prevents remote tracking pixel loads.
 */
export const EDITOR_DOM_CSP_PROD =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none';";

export const EDITOR_DOM_CSP_DEV =
  "default-src 'self' 'unsafe-inline' 'unsafe-eval'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none';";

export function buildEditorDomCsp(options?: { readonly dev?: boolean }): string {
  return options?.dev ? EDITOR_DOM_CSP_DEV : EDITOR_DOM_CSP_PROD;
}

const CSP_META_ATTR = 'data-outpost-editor-csp';

export function ensureDomCspMeta(doc: Document, policy: string): HTMLMetaElement {
  const existing = doc.head.querySelector<HTMLMetaElement>(`meta[${CSP_META_ATTR}="true"]`);
  if (existing) {
    if (existing.content !== policy) {
      existing.content = policy;
    }
    return existing;
  }
  const meta = doc.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = policy;
  meta.setAttribute(CSP_META_ATTR, 'true');
  doc.head.prepend(meta);
  return meta;
}
