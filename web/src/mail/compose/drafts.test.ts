import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailIdentity } from '../identities';
import {
  cleanDraftCalendarInvite,
  draftBody,
  fieldsFromDraft,
  isBlank,
  isDiscardableNewDraft,
  mergePendingRecipients,
  shouldForceSaveDraftOnClose,
  shouldShowPhoneDraftSavedToast,
  type ComposeFields,
  type MailDraft,
} from './drafts';
import { withoutSignatureHTML, type SignatureContent } from './signature';

const VOID_TAGS = new Set(['BR', 'HR', 'IMG']);

class FakeNode {
  static readonly TEXT_NODE = 3;
  static readonly ELEMENT_NODE = 1;
  nodeType: number;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  textContent: string | null = null;

  constructor(nodeType: number, textContent: string | null = null) {
    this.nodeType = nodeType;
    this.textContent = textContent;
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index >= 0) this.parentNode.childNodes.splice(index, 1);
    this.parentNode = null;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attrs: Map<string, string>;

  constructor(tagName: string, attrs: Map<string, string>) {
    super(FakeNode.ELEMENT_NODE, null);
    this.tagName = tagName.toUpperCase();
    this.attrs = attrs;
  }

  get classList() {
    const tokens = (this.attrs.get('class') ?? '').split(/\s+/u).filter(Boolean);
    return {
      contains: (name: string) => tokens.includes(name),
    };
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  append(child: FakeNode) {
    child.parentNode = this;
    this.childNodes.push(child);
  }

  querySelector(selector: string): FakeElement | null {
    const matchSignature = selector === 'div[data-signature]';
    for (const child of this.childNodes) {
      if (!(child instanceof FakeElement)) continue;
      if (matchSignature && child.tagName === 'DIV' && child.hasAttribute('data-signature')) {
        return child;
      }
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  private serialize(): string {
    const tag = this.tagName.toLowerCase();
    const attrText = Array.from(this.attrs.entries())
      .map(([k, v]) => ` ${k}="${v}"`)
      .join('');
    if (VOID_TAGS.has(this.tagName)) return `<${tag}${attrText}>`;
    return `<${tag}${attrText}>${this.innerHTML}</${tag}>`;
  }

  get innerHTML(): string {
    return this.childNodes
      .map((child) => (child instanceof FakeElement ? child.serialize() : (child.textContent ?? '')))
      .join('');
  }
}

function parseHTML(html: string): { body: FakeElement } {
  const body = new FakeElement('body', new Map());
  const stack: FakeElement[] = [body];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/gu;
  for (const match of html.matchAll(tokenRe)) {
    const [, closing, tagName, rawAttrs, selfClosing, text] = match;
    const parent = stack[stack.length - 1]!;
    if (text !== undefined) {
      parent.append(new FakeNode(FakeNode.TEXT_NODE, text));
      continue;
    }
    const upper = tagName!.toUpperCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i]!.tagName === upper) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const attrs = new Map<string, string>();
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu;
    for (const attrMatch of (rawAttrs ?? '').matchAll(attrRe)) {
      const name = attrMatch[1]!.toLowerCase();
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      attrs.set(name, value);
    }
    const el = new FakeElement(upper, attrs);
    parent.append(el);
    if (!selfClosing && !VOID_TAGS.has(upper)) {
      stack.push(el);
    }
  }
  return { body };
}

class FakeDOMParser {
  parseFromString(html: string) {
    return parseHTML(html);
  }
}

function emptyFields(patch: Partial<ComposeFields> = {}): ComposeFields {
  return {
    accountID: 'acc-1',
    identityID: '',
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    bodyHTML: '',
    quoteHTML: '',
    source: null,
    attachments: [],
    inlineImages: [],
    plainText: null,
    bodyText: '',
    calendarInvite: null,
    followUp: null,
    ...patch,
  };
}

const signature: SignatureContent = {
  id: 'sig_1',
  html: '<p>Best,<br>Alice</p>',
  text: 'Best,\nAlice',
};

const imageSignature: SignatureContent = {
  id: 'sig_2',
  html: '<p><img src="https://example.test/logo.png" alt="Logo"><br>Alice</p>',
  text: 'Alice',
};

beforeEach(() => {
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('DOMParser', FakeDOMParser);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isBlank and withoutSignatureHTML', () => {
  it('treats an untouched HTML signature as blank', () => {
    const fields = emptyFields({
      bodyHTML: '<p></p><div data-signature=""><p>Best,<br>Alice</p></div>',
    });
    expect(withoutSignatureHTML(fields.bodyHTML, signature)).toBe('<p></p>');
    expect(isBlank(fields, signature)).toBe(true);
  });

  it('normalizes ProseMirror trailing breaks inside div[data-signature]', () => {
    const fields = emptyFields({
      bodyHTML:
        '<p><br class="ProseMirror-trailingBreak"></p>' +
        '<div data-signature=""><p>Best,<br>Alice<br class="ProseMirror-trailingBreak"></p><p><br class="ProseMirror-trailingBreak"></p></div>',
    });
    expect(isBlank(fields, signature)).toBe(true);

    const formattedSig: SignatureContent = {
      ...signature,
      html: '<p><strong>Best,</strong></p><p><a href="https://alice.test">Alice</a></p>',
    };
    const withInlineTrailingBreak = emptyFields({
      bodyHTML:
        '<p></p><div data-signature="">' +
        '<p><strong>Best,<br class="ProseMirror-trailingBreak"></strong></p>' +
        '<p><a href="https://alice.test">Alice</a><br class="ProseMirror-trailingBreak"></p>' +
        '</div>',
    });
    expect(isBlank(withInlineTrailingBreak, formattedSig)).toBe(true);
  });

  it('still treats real added line breaks or text edits inside the signature as non-blank', () => {
    const addedBreak = emptyFields({
      bodyHTML: '<p></p><div data-signature=""><p>Best,<br><br>Alice</p></div>',
    });
    expect(isBlank(addedBreak, signature)).toBe(false);

    const editedText = emptyFields({
      bodyHTML: '<p></p><div data-signature=""><p>Best,<br>Alice!</p></div>',
    });
    expect(isBlank(editedText, signature)).toBe(false);
  });

  it('ignores images inside an untouched signature while preserving body images', () => {
    const signatureImageOnly = emptyFields({
      bodyHTML: '<p></p><div data-signature=""><p><img src="https://example.test/logo.png" alt="Logo"><br>Alice</p></div>',
    });
    expect(isBlank(signatureImageOnly, imageSignature)).toBe(true);

    const bodyImageWithSignature = emptyFields({
      bodyHTML:
        '<p><img src="/api/v1/mail/drafts/drf_1/attachments/att_1"></p>' +
        '<div data-signature=""><p><img src="https://example.test/logo.png" alt="Logo"><br>Alice</p></div>',
    });
    expect(isBlank(bodyImageWithSignature, imageSignature)).toBe(false);

    const replacedSignatureImage = emptyFields({
      bodyHTML: '<p></p><div data-signature=""><p><img src="https://example.test/other.png" alt="Logo"><br>Alice</p></div>',
    });
    expect(isBlank(replacedSignatureImage, imageSignature)).toBe(false);
  });
});

describe('isDiscardableNewDraft', () => {
  it('returns true for a brand new empty compose session', () => {
    expect(isDiscardableNewDraft({
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields: emptyFields(),
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(true);
  });

  it('returns true when only the untouched default plain-text or HTML signature is present', () => {
    expect(isDiscardableNewDraft({
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields: emptyFields({
        plainText: true,
        bodyText: '\n\n-- \nBest,\nAlice',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(true);

    expect(isDiscardableNewDraft({
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields: emptyFields({
        bodyHTML: '<p><br class="ProseMirror-trailingBreak"></p><div data-signature=""><p>Best,<br>Alice<br class="ProseMirror-trailingBreak"></p></div>',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(true);
  });

  it('returns false when the default signature has been edited', () => {
    expect(isDiscardableNewDraft({
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields: emptyFields({
        plainText: true,
        bodyText: 'Hi!\n\n-- \nBest,\nAlice',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(false);

    expect(isDiscardableNewDraft({
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields: emptyFields({
        bodyHTML: '<p></p><div data-signature=""><p>Cheers,<br>Alice</p></div>',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(false);
  });

  it('returns false when text, recipients, attachments, uploads, or uncommitted recipients exist', () => {
    const base = {
      isReopenedDraft: false,
      isReplyOrForward: false,
      hasUncommittedRecipients: false,
      hasUploads: false,
    };
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ subject: 'Hi' }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ bodyHTML: '<p>Hello</p>' }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ plainText: true, bodyText: 'Hello' }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ to: ['bob@example.test'] }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ cc: ['bob@example.test'] }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ bcc: ['bob@example.test'] }) })).toBe(false);
    expect(isDiscardableNewDraft({
      ...base,
      fields: emptyFields({
        attachments: [{ id: 'att-1', sourcePartID: '', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 12 }],
      }),
    })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ bodyHTML: '<p><img src="/img.png"></p>' }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields({ quoteHTML: '<blockquote>Earlier</blockquote>' }) })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields(), hasUncommittedRecipients: true })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, fields: emptyFields(), hasUploads: true })).toBe(false);
  });

  it('returns false for reopened drafts and replies/forwards even when blank', () => {
    const base = {
      fields: emptyFields({
        bodyHTML: '<p></p><div data-signature=""><p>Best,<br>Alice</p></div>',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    };
    expect(isDiscardableNewDraft({ ...base, isReopenedDraft: true, isReplyOrForward: false })).toBe(false);
    expect(isDiscardableNewDraft({ ...base, isReopenedDraft: false, isReplyOrForward: true })).toBe(false);
  });

  it('treats a draft with a calendarInvite as non-blank and non-discardable', () => {
    const fields = emptyFields({
      calendarInvite: {
        calendar_id: 'cal_1',
        start: '2026-12-15T10:00:00',
        end: '2026-12-15T11:00:00',
        all_day: false,
        timezone: 'America/New_York',
      },
    });
    expect(isBlank(fields, signature)).toBe(false);
    expect(isDiscardableNewDraft({
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields,
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(false);
  });
});

describe('calendar_invite draft serialization and restoration', () => {
  it('sends explicit null in draftBody when calendarInvite is cleared (tri-state PUT contract)', () => {
    const body = draftBody(emptyFields({ calendarInvite: null }));
    expect('calendar_invite' in body).toBe(true);
    expect(body.calendar_invite).toBeNull();
  });

  it('serializes timed and all-day calendar invites cleanly and strips none recurrence', () => {
    const timed = draftBody(emptyFields({
      calendarInvite: {
        calendar_id: ' cal_1 ',
        start: '2026-12-15T10:00:00',
        end: '2026-12-15T11:00:00',
        all_day: false,
        timezone: 'America/New_York',
        location: ' Room 4B ',
        conference_url: ' https://meet.example/abc ',
        recurrence: { frequency: 'none' },
      },
    }));
    expect(timed.calendar_invite).toEqual({
      calendar_id: 'cal_1',
      start: '2026-12-15T10:00:00',
      end: '2026-12-15T11:00:00',
      all_day: false,
      timezone: 'America/New_York',
      location: 'Room 4B',
      conference_url: 'https://meet.example/abc',
    });

    const allDay = cleanDraftCalendarInvite({
      calendar_id: 'cal_1',
      start: '2026-12-15',
      end: '2026-12-16',
      all_day: true,
      timezone: 'America/New_York',
      recurrence: { frequency: 'weekly', interval: 1, weekdays: ['TU'] },
    });
    expect(allDay).toEqual({
      calendar_id: 'cal_1',
      start: '2026-12-15',
      end: '2026-12-16',
      all_day: true,
      recurrence: { frequency: 'weekly', interval: 1, weekdays: ['TU'] },
    });

    // Unfinished/invalid sub-fields (half-typed URL, inverted end, invalid recurrence)
    // are omitted during draft save so autosave never fails and drops body/subject edits.
    const partial = draftBody(emptyFields({
      subject: 'Draft in progress',
      bodyHTML: '<p>Important notes</p>',
      calendarInvite: {
        calendar_id: 'cal_1',
        start: '2026-12-15T14:00:00',
        end: '2026-12-15T13:00:00',
        all_day: false,
        timezone: 'America/New_York',
        location: 'Room 2A',
        conference_url: 'https:/',
        recurrence: { frequency: 'daily', interval: 0 },
      },
    }));
    expect(partial.subject).toBe('Draft in progress');
    expect(partial.calendar_invite).toEqual({
      calendar_id: 'cal_1',
      start: '2026-12-15T14:00:00',
      all_day: false,
      timezone: 'America/New_York',
      location: 'Room 2A',
    });
  });

  it('restores calendarInvite via fieldsFromDraft and sets null when omitted', () => {
    const baseDraft: MailDraft = {
      id: 'drf_1',
      account_id: 'acc_1',
      identity_id: '',
      to: [{ address: 'bob@example.test' }],
      cc: [],
      bcc: [],
      subject: 'Kickoff',
      body_html: '<p>See you there</p>',
      quote_html: '',
      source_message_id: '',
      source_kind: '',
      attachments: [],
      plain_text: false,
      etag: '"drf_1-1"',
      created_at: '2026-12-09T00:00:00Z',
      updated_at: '2026-12-09T00:00:00Z',
    };
    expect(fieldsFromDraft(baseDraft).calendarInvite).toBeNull();

    const withInvite: MailDraft = {
      ...baseDraft,
      calendar_invite: {
        calendar_id: 'cal_1',
        start: '2026-12-15T14:00:00',
        end: '2026-12-15T15:00:00',
        all_day: false,
        timezone: 'America/Chicago',
        location: 'Boardroom',
        conference_url: 'https://meet.example/kickoff',
      },
    };
    expect(fieldsFromDraft(withInvite).calendarInvite).toEqual(withInvite.calendar_invite);
  });

  it('preserves inline image natural dimensions, content type, and animated flag in fieldsFromDraft', () => {
    const draftWithImages: MailDraft = {
      id: 'drf_img',
      account_id: 'acc_1',
      identity_id: '',
      to: [],
      cc: [],
      bcc: [],
      subject: 'Photos',
      body_html: '<img src="/api/v1/mail/drafts/drf_img/attachments/att_1" width="480" alt="">',
      quote_html: '',
      source_message_id: '',
      source_kind: '',
      attachments: [
        {
          id: 'att_1',
          filename: 'photo.jpg',
          content_type: 'image/jpeg',
          size_bytes: 250_000,
          inline: true,
          content_url: '/api/v1/mail/drafts/drf_img/attachments/att_1',
          width: 1600,
          height: 1200,
          animated: false,
        },
        {
          id: 'att_2',
          filename: 'loop.gif',
          content_type: 'image/gif',
          size_bytes: 90_000,
          inline: true,
          content_url: '/api/v1/mail/drafts/drf_img/attachments/att_2',
          width: 400,
          height: 300,
          animated: true,
        },
      ],
      plain_text: false,
      etag: '"drf_img-1"',
      created_at: '2026-12-09T00:00:00Z',
      updated_at: '2026-12-09T00:00:00Z',
    };
    expect(fieldsFromDraft(draftWithImages).inlineImages).toEqual([
      {
        url: '/api/v1/mail/drafts/drf_img/attachments/att_1',
        sizeBytes: 250_000,
        contentType: 'image/jpeg',
        width: 1600,
        height: 1200,
      },
      {
        url: '/api/v1/mail/drafts/drf_img/attachments/att_2',
        sizeBytes: 90_000,
        contentType: 'image/gif',
        width: 400,
        height: 300,
        animated: true,
      },
    ]);
  });

  it('round-trips follow_up spec in fieldsFromDraft, draftBody, and isBlank', () => {
    expect(draftBody(emptyFields({ followUp: null })).follow_up).toBeNull();
    expect(draftBody(emptyFields({ followUp: { preset: '3d' } })).follow_up).toEqual({ preset: '3d' });
    expect(isBlank(emptyFields({ followUp: { preset: '2d' } }))).toBe(false);

    const draftWithFollowUp: MailDraft = {
      id: 'drf_fu',
      account_id: 'mac_1',
      identity_id: '',
      to: [{ address: 'alex@partner.example' }],
      cc: [],
      bcc: [],
      subject: 'Proposal',
      body_html: '<p>Hello</p>',
      quote_html: '',
      source_message_id: '',
      source_kind: '',
      attachments: [],
      plain_text: false,
      follow_up: { remind_at: '2026-12-20T14:00:00Z' },
      etag: '"drf_fu-1"',
      created_at: '2026-12-15T00:00:00Z',
      updated_at: '2026-12-15T00:00:00Z',
    };
    expect(fieldsFromDraft(draftWithFollowUp).followUp).toEqual({
      remind_at: '2026-12-20T14:00:00Z',
    });
  });

  it('merges uncommitted recipient text into fields before Back auto-save without mutating original fields', () => {
    const base = emptyFields({ to: ['existing@example.com'] });
    expect(mergePendingRecipients(base, {})).toBe(base);
    expect(mergePendingRecipients(base, { to: '   ', cc: '', bcc: '\t' })).toBe(base);

    const merged = mergePendingRecipients(base, {
      to: 'alex@example.com, "Doe, Jane" <jane@example.com>',
      cc: 'cc@example.com',
      bcc: 'bcc@example.com',
    });
    expect(merged).not.toBe(base);
    expect(base.to).toEqual(['existing@example.com']);
    expect(merged.to).toEqual([
      'existing@example.com',
      'alex@example.com',
      '"Doe, Jane" <jane@example.com>',
    ]);
    expect(merged.cc).toEqual(['cc@example.com']);
    expect(merged.bcc).toEqual(['bcc@example.com']);
  });

  it('decides force-save on phone Back only for explicit persistOnClose drafts (mailto:), keeping desktop, untouched Contacts-prefilled, and reply drafts quiet', () => {
    expect(shouldForceSaveDraftOnClose({
      isPhone: true,
      isReopenedDraft: false,
      isReplyOrForward: false,
      persistOnClose: true,
      fields: emptyFields(),
    })).toBe(false);

    // Desktop closes never force-save untouched mailto: drafts.
    expect(shouldForceSaveDraftOnClose({
      isPhone: false,
      isReopenedDraft: false,
      isReplyOrForward: false,
      persistOnClose: true,
      fields: emptyFields({ to: ['alex@example.com'], subject: 'Hello' }),
    })).toBe(false);

    // Untouched Contacts "Email" prefilled draft (persistOnClose omitted/false) must NOT force-save.
    expect(shouldForceSaveDraftOnClose({
      isPhone: true,
      isReopenedDraft: false,
      isReplyOrForward: false,
      fields: emptyFields({ to: ['alex@example.com'] }),
    })).toBe(false);

    // Mailto-prefilled new draft (persistOnClose: true) is non-blank even before extra edits, so phone Back saves it.
    expect(shouldForceSaveDraftOnClose({
      isPhone: true,
      isReopenedDraft: false,
      isReplyOrForward: false,
      persistOnClose: true,
      fields: emptyFields({ to: ['alex@example.com'], subject: 'Hello' }),
    })).toBe(true);

    // Untouched reply must not force-save; edited replies already differ from openedWith.
    expect(shouldForceSaveDraftOnClose({
      isPhone: true,
      isReopenedDraft: false,
      isReplyOrForward: true,
      persistOnClose: true,
      fields: emptyFields({
        to: ['alex@example.com'],
        subject: 'Re: Hello',
        quoteHTML: '<blockquote>Earlier</blockquote>',
        source: { messageID: 'msg_1', kind: 'reply' },
      }),
    })).toBe(false);

    // Reopened drafts already have a server ref so force-save is unnecessary.
    expect(shouldForceSaveDraftOnClose({
      isPhone: true,
      isReopenedDraft: true,
      isReplyOrForward: false,
      persistOnClose: true,
      fields: emptyFields({ subject: 'Existing draft' }),
    })).toBe(false);
  });

  it('shows the phone Draft saved toast only when a non-blank draft was saved on phone', () => {
    expect(shouldShowPhoneDraftSavedToast({ isPhone: true, discarded: false, savedDraftID: 'drf_1' })).toBe(true);
    expect(shouldShowPhoneDraftSavedToast({ isPhone: false, discarded: false, savedDraftID: 'drf_1' })).toBe(false);
    expect(shouldShowPhoneDraftSavedToast({ isPhone: true, discarded: true, savedDraftID: 'drf_1' })).toBe(false);
    expect(shouldShowPhoneDraftSavedToast({ isPhone: true, discarded: false, savedDraftID: null })).toBe(false);
    expect(shouldShowPhoneDraftSavedToast({ isPhone: true, discarded: false, savedDraftID: '' })).toBe(false);
  });
});
