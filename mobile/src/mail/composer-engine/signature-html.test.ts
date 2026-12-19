import {
  reassembleSignatureDiv,
  replaceSignatureDiv,
  stripSignatureDiv,
} from './signature-html';

describe('signature-html (<div data-signature=""> strip & reassemble)', () => {
  it('returns body unchanged and null signature when no signature div exists', () => {
    const html = '<p>Hello team,</p><p>See you at 2pm.</p>';
    expect(stripSignatureDiv(html)).toEqual({
      bodyHtml: html,
      signatureHtml: null,
    });
  });

  it('strips <div data-signature=""> including nested divs and reassembles losslessly', () => {
    const body = '<h1>Quarterly Plan</h1><p>Please review the draft.</p>';
    const sig =
      '<div data-signature=""><p>Best,</p><div><p><strong>Alex Rivera</strong></p></div></div>';
    const full = `${body}${sig}`;

    const stripped = stripSignatureDiv(full);
    expect(stripped.bodyHtml).toBe(body);
    expect(stripped.signatureHtml).toBe(sig);

    expect(reassembleSignatureDiv(stripped.bodyHtml, stripped.signatureHtml)).toBe(full);
  });

  it('supports bare data-signature attribute without empty string value', () => {
    const full = '<p>Body</p><div data-signature><p>-- Sam</p></div>';
    const stripped = stripSignatureDiv(full);
    expect(stripped.bodyHtml).toBe('<p>Body</p>');
    expect(stripped.signatureHtml).toBe('<div data-signature><p>-- Sam</p></div>');
  });

  it('wraps raw inner signature html in <div data-signature=""> when reassembling', () => {
    expect(reassembleSignatureDiv('<p>Hi</p>', '<p>Thanks, Alex</p>')).toBe(
      '<p>Hi</p><div data-signature=""><p>Thanks, Alex</p></div>',
    );
  });

  it('replaces or removes an existing signature without duplicating it', () => {
    const initial =
      '<p>Hello</p><div data-signature=""><p>Old signature</p></div>';
    expect(replaceSignatureDiv(initial, '<p>New signature</p>')).toBe(
      '<p>Hello</p><div data-signature=""><p>New signature</p></div>',
    );
    expect(replaceSignatureDiv(initial, null)).toBe('<p>Hello</p>');
  });
});
