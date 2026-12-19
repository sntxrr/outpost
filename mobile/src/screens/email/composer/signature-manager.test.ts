import {
  applyExplicitSignatureHtml,
  applyExplicitSignatureText,
  assembleDraftBodyHtml,
  convertPlainBodyToRichParts,
  convertRichPartsToPlainBody,
  extractEditableBodyAndSignature,
  resolveIdentityDefaultSignature,
  swapSignatureOnIdentityChangeHtml,
  swapSignatureOnIdentityChangeText,
} from './signature-manager';
import type { MailIdentityResource, MailSignatureResource } from './types';

const WORK_SIG: MailSignatureResource = {
  id: 'sig_work',
  name: 'Work',
  body_html: '<p>Best,<br><strong>Maya Lin</strong></p>',
  body_text: 'Best,\nMaya Lin',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sig_work',
};

const PERSONAL_SIG: MailSignatureResource = {
  id: 'sig_personal',
  name: 'Personal',
  body_html: '<p>Cheers,<br>Maya</p>',
  body_text: 'Cheers,\nMaya',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sig_personal',
};

const WORK_IDENTITY: MailIdentityResource = {
  id: 'sid_work',
  account_id: 'mac_work',
  display_name: 'Maya Lin',
  email: 'maya@work.example',
  is_primary: true,
  reply_to: '',
  new_signature_id: WORK_SIG.id,
  new_signature_html: WORK_SIG.body_html,
  new_signature_text: WORK_SIG.body_text,
  reply_signature_id: WORK_SIG.id,
  reply_signature_html: WORK_SIG.body_html,
  reply_signature_text: WORK_SIG.body_text,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sid_work',
};

const PERSONAL_IDENTITY: MailIdentityResource = {
  id: 'sid_personal',
  account_id: 'mac_personal',
  display_name: 'Maya',
  email: 'maya@home.example',
  is_primary: true,
  reply_to: '',
  new_signature_id: PERSONAL_SIG.id,
  new_signature_html: PERSONAL_SIG.body_html,
  new_signature_text: PERSONAL_SIG.body_text,
  reply_signature_id: '',
  reply_signature_html: '',
  reply_signature_text: '',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sid_personal',
};

describe('composer signature manager', () => {
  it('strips <div data-signature=""> cleanly on load and reassembles without touching body HTML', () => {
    const raw =
      '<p>Hello <strong>team</strong>,</p><ul><li>Item 1</li></ul>' +
      '<div data-signature=""><p>Best,<br><strong>Maya Lin</strong></p></div>';

    const extracted = extractEditableBodyAndSignature(raw, [WORK_SIG, PERSONAL_SIG]);
    expect(extracted.bodyHtml).toBe('<p>Hello <strong>team</strong>,</p><ul><li>Item 1</li></ul>');
    expect(extracted.signatureId).toBe('sig_work');
    expect(extracted.signatureHtml).toContain('Maya Lin');

    const assembled = assembleDraftBodyHtml(extracted.bodyHtml, PERSONAL_SIG.body_html);
    expect(assembled).toBe(
      '<p>Hello <strong>team</strong>,</p><ul><li>Item 1</li></ul>' +
        '<div data-signature=""><p>Cheers,<br>Maya</p></div>',
    );
    // Repeated swaps never nest or corrupt <div data-signature> wrappers.
    expect((assembled.match(/data-signature/g) ?? []).length).toBe(1);
  });

  it('auto-swaps an untouched signature when switching From identity and preserves user edits', () => {
    const oldSig = resolveIdentityDefaultSignature(WORK_IDENTITY, false);
    const nextSig = resolveIdentityDefaultSignature(PERSONAL_IDENTITY, false);

    // Untouched signature auto-swaps cleanly without modifying body HTML.
    const swapped = swapSignatureOnIdentityChangeHtml({
      currentSignatureHtml: WORK_SIG.body_html,
      currentSignatureId: WORK_SIG.id,
      oldDefault: oldSig,
      nextDefault: nextSig,
    });
    expect(swapped.swapped).toBe(true);
    expect(swapped.signatureId).toBe(PERSONAL_SIG.id);
    expect(swapped.signatureHtml).toBe(PERSONAL_SIG.body_html);

    // User-edited signature stays untouched when switching identities.
    const edited = swapSignatureOnIdentityChangeHtml({
      currentSignatureHtml: '<p>Custom sign-off, Maya</p>',
      currentSignatureId: null,
      oldDefault: oldSig,
      nextDefault: nextSig,
    });
    expect(edited.swapped).toBe(false);
    expect(edited.signatureHtml).toBe('<p>Custom sign-off, Maya</p>');

    // Explicitly removed signature stays removed when switching identities.
    const removed = swapSignatureOnIdentityChangeHtml({
      currentSignatureHtml: null,
      currentSignatureId: '',
      oldDefault: oldSig,
      nextDefault: nextSig,
    });
    expect(removed.swapped).toBe(false);
    expect(removed.signatureHtml).toBeNull();
  });

  it('supports explicit signature selection and No signature removal', () => {
    const applied = applyExplicitSignatureHtml(PERSONAL_SIG);
    expect(applied.signatureId).toBe('sig_personal');
    expect(applied.signatureHtml).toBe(PERSONAL_SIG.body_html);

    const cleared = applyExplicitSignatureHtml(null);
    expect(cleared.signatureId).toBe('');
    expect(cleared.signatureHtml).toBeNull();
  });

  it('auto-swaps and explicitly replaces plain-text signatures cleanly', () => {
    const oldSig = resolveIdentityDefaultSignature(WORK_IDENTITY, false);
    const nextSig = resolveIdentityDefaultSignature(PERSONAL_IDENTITY, false);
    const initial = 'Hello there,\n\n-- \nBest,\nMaya Lin';

    const swapped = swapSignatureOnIdentityChangeText(initial, oldSig, nextSig);
    expect(swapped).toBe('Hello there,\n\n-- \nCheers,\nMaya');

    // Edited plain-text signature is preserved.
    const edited = 'Hello there,\n\n-- \nBest,\nMaya Lin (Mobile)';
    expect(swapSignatureOnIdentityChangeText(edited, oldSig, nextSig)).toBe(edited);

    // Explicit removal strips `-- ` block cleanly.
    expect(applyExplicitSignatureText(swapped, null)).toBe('Hello there,');
  });

  it('round-trips body + signature between rich HTML and plain text', () => {
    const plain = convertRichPartsToPlainBody('<p>Hi team</p><p>See you soon.</p>', WORK_SIG);
    expect(plain).toBe('Hi team\n\nSee you soon.\n\n-- \nBest,\nMaya Lin');

    const rich = convertPlainBodyToRichParts(plain, [WORK_SIG, PERSONAL_SIG]);
    expect(rich.bodyHtml).toBe('<p>Hi team</p><p>See you soon.</p>');
    expect(rich.signatureId).toBe('sig_work');
    expect(rich.signatureHtml).toBe(WORK_SIG.body_html);
  });
});
