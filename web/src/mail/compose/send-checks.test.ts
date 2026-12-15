import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecipientSuggestion } from './recipient-suggestions';
import {
  candidateDismissKey,
  clearAllSessionDismissals,
  clearSessionDismissals,
  detectEmptySubject,
  detectForgottenAttachment,
  detectRelativeDaySchedule,
  evaluateSendChecks,
  extractComposeAnalysis,
  extractNamedRecipientCandidates,
  filterMissingRecipientSuggestions,
  getSessionDismissals,
  isCandidateAlreadyCovered,
  recordSessionDismissal,
  type EvaluateSendChecksInput,
} from './send-checks';

const VOID_TAGS = new Set(['BR', 'HR', 'IMG']);

class FakeNode {
  static readonly TEXT_NODE = 3;
  static readonly ELEMENT_NODE = 1;
  nodeType: number;
  parentNode: FakeElement | null = null;
  childNodes: FakeNode[] = [];
  private _textContent: string | null = null;

  constructor(nodeType: number, textContent: string | null = null) {
    this.nodeType = nodeType;
    this._textContent = textContent;
  }

  get textContent(): string | null {
    if (this.nodeType === FakeNode.TEXT_NODE) return this._textContent;
    return this.childNodes.map((child) => child.textContent ?? '').join('');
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
  attributes: Map<string, string>;

  constructor(tagName: string, attributes = new Map<string, string>()) {
    super(FakeNode.ELEMENT_NODE);
    this.tagName = tagName.toUpperCase();
    this.attributes = attributes;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  append(node: FakeNode) {
    node.parentNode = this;
    this.childNodes.push(node);
  }

  private matchesSimple(selector: string): boolean {
    const s = selector.trim();
    if (s === '[data-signature]') return this.attributes.has('data-signature');
    if (s === '.gmail_quote') return (this.attributes.get('class') ?? '').split(/\s+/u).includes('gmail_quote');
    if (s === 'a[href]') return this.tagName === 'A' && this.attributes.has('href');
    return this.tagName === s.toUpperCase();
  }

  private matchesSelector(selector: string): boolean {
    return selector.split(',').some((part) => this.matchesSimple(part));
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matchesSelector(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function decodeEntities(text: string): string {
  return text
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&');
}

function parseHTML(html: string): { body: FakeElement } {
  const body = new FakeElement('body');
  const stack: FakeElement[] = [body];
  const tokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>|([^<]+)/gu;
  for (const match of html.matchAll(tokenRe)) {
    const [, closing, tagName, rawAttrs, selfClosing, text] = match;
    const parent = stack[stack.length - 1]!;
    if (text !== undefined) {
      parent.append(new FakeNode(FakeNode.TEXT_NODE, decodeEntities(text)));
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
      attrs.set(attrMatch[1]!.toLowerCase(), attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '');
    }
    const el = new FakeElement(upper, attrs);
    parent.append(el);
    if (!selfClosing && !VOID_TAGS.has(upper)) stack.push(el);
  }
  return { body };
}

class FakeDOMParser {
  parseFromString(html: string) {
    return parseHTML(html);
  }
}

beforeEach(() => {
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('DOMParser', FakeDOMParser);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sarah: RecipientSuggestion = {
  name: 'Sarah Chen',
  address: 'sarah@studio.example',
  source: 'contact',
  address_book: 'Personal',
};

const sarahJones: RecipientSuggestion = {
  name: 'Sarah Jones',
  address: 'sjones@company.example',
  source: 'correspondent',
};

const david: RecipientSuggestion = {
  name: 'David Morales',
  address: 'david@workshop.example',
  source: 'contact',
  address_book: 'Work',
};

const ownAlice: RecipientSuggestion = {
  name: 'Alice Rivera',
  address: 'alice@example.test',
  source: 'contact',
};

function baseEvalInput(overrides: Partial<EvaluateSendChecksInput> = {}): EvaluateSendChecksInput {
  return {
    enabled: true,
    phase: 'live',
    plain: false,
    bodyHTML: '<p>Hello team,</p>',
    bodyText: '',
    subject: 'Weekly sync',
    existingRecipients: ['bob@example.test'],
    ownIdentities: [{ email: 'alice@example.test', display_name: 'Alice Rivera' }],
    ownName: 'Alice Rivera',
    accountEmail: 'alice@example.test',
    hasRegularAttachments: false,
    hasPendingUploads: false,
    hasFilledCalendarInvite: false,
    suggestionsByCandidate: new Map(),
    dismissedKeys: new Set(),
    zone: 'America/New_York',
    now: new Date('2026-12-15T15:00:00Z'), // 10:00 AM EST on Dec 15
    ...overrides,
  };
}

describe('extractComposeAnalysis (signature & quote stripping)', () => {
  it('strips rich-text signatures, inline reply quotes, attribution lines, and forwarded blocks', () => {
    const html = [
      '<p>Sounds great, let us review the agenda.</p>',
      '<div data-signature=""><p>Best, Alice — please see attached disclaimer, adding Sarah today.</p><img src="/sig-logo.png" alt=""></div>',
      '<p>On Mon, Dec 14, 2026 at 9:00 AM, Bob wrote:</p>',
      '<blockquote><p>I attached the spreadsheet and am looping in David tomorrow.</p><img src="/quoted.png" alt=""></blockquote>',
      '<p>---------- Forwarded message ---------<br>From: Carol</p>',
      '<p>Please find attached the old deck.</p>',
    ].join('');

    const res = extractComposeAnalysis({ plain: false, bodyHTML: html, bodyText: '' });
    expect(res.text).toBe('Sounds great, let us review the agenda.');
    expect(res.hasInlineImage).toBe(false);
    expect(res.hasDriveShareLink).toBe(false);

    // Entity-encoded "> ..." lines (as saved by the editor after plain-text round-trip) are stripped too.
    const convertedQuote = '<p>Looks good.</p><p>On Mon, Bob wrote:</p><p>&gt; Please find attached the old file.</p>';
    expect(extractComposeAnalysis({ plain: false, bodyHTML: convertedQuote, bodyText: '' }).text).toBe('Looks good.');
  });

  it('strips plain-text "-- " signatures, inline ">" quotes, attribution lines, and forwarded headers', () => {
    const text = [
      'Thanks for the note!',
      '',
      '-- ',
      'Alice Rivera',
      'See attached legal footer — adding Sarah today.',
      '',
      'On Mon, Dec 14, 2026, Bob wrote:',
      '> Please find attached the report and loop in David tomorrow.',
      '> > Older quote with attachment',
    ].join('\n');

    const res = extractComposeAnalysis({ plain: true, bodyHTML: '', bodyText: text });
    expect(res.text).toBe('Thanks for the note!');

    const forwarded = [
      'FYI below.',
      '',
      '---------- Forwarded message ---------',
      'From: Carol <carol@example.test>',
      'See attached invoice.',
    ].join('\n');
    expect(extractComposeAnalysis({ plain: true, bodyHTML: '', bodyText: forwarded }).text).toBe('FYI below.');
  });

  it('detects inline images and same-origin Drive Share Links only inside newly written content', () => {
    const withInline = extractComposeAnalysis({
      plain: false,
      bodyHTML: '<p>See attached screenshot:</p><p><img src="/api/v1/mail/drafts/drf_1/attachments/att_1" alt=""></p>',
      bodyText: '',
      appOrigin: 'https://outpost.example',
    });
    expect(withInline.hasInlineImage).toBe(true);

    const withShareHTML = extractComposeAnalysis({
      plain: false,
      bodyHTML: '<p>See attached <a href="https://outpost.example/s/abc123XY">Budget.pdf</a></p>',
      bodyText: '',
      appOrigin: 'https://outpost.example',
    });
    expect(withShareHTML.hasDriveShareLink).toBe(true);

    const withSharePlain = extractComposeAnalysis({
      plain: true,
      bodyHTML: '',
      bodyText: 'See attached Budget.pdf <https://outpost.example/s/abc123XY>',
      appOrigin: 'https://outpost.example',
    });
    expect(withSharePlain.hasDriveShareLink).toBe(true);

    // Third-party /s/ links (e.g. Dropbox or Reddit) do NOT count as Outpost Drive Share Links.
    const dropboxLink = extractComposeAnalysis({
      plain: false,
      bodyHTML: '<p>See attached <a href="https://www.dropbox.com/s/abc123XY">Dropbox</a></p>',
      bodyText: '',
      appOrigin: 'https://outpost.example',
    });
    expect(dropboxLink.hasDriveShareLink).toBe(false);

    const redditLink = extractComposeAnalysis({
      plain: true,
      bodyHTML: '',
      bodyText: 'See attached https://www.reddit.com/r/selfhosted/s/abc123XY',
      appOrigin: 'https://outpost.example',
    });
    expect(redditLink.hasDriveShareLink).toBe(false);

    // A Drive Share Link inside a quoted block does NOT count as newly inserted.
    const quotedShareOnly = extractComposeAnalysis({
      plain: false,
      bodyHTML: '<p>See attached updated copy.</p><blockquote><p><a href="https://outpost.example/s/abc123XY">Old.pdf</a></p></blockquote>',
      bodyText: '',
      appOrigin: 'https://outpost.example',
    });
    expect(quotedShareOnly.hasDriveShareLink).toBe(false);
  });
});

describe('Check 1: detectForgottenAttachment', () => {
  it.each([
    'Please find attached the Q4 report.',
    'See attached!',
    "I've attached the invoice for review.",
    'Attaching the slide deck now.',
    'Here is the attachment we discussed.',
    'Please find enclosed the signed form.',
    'Enclosing the contract.',
    "I'll attach the PDF right here.",
    'No, I attached the file.',
  ])('triggers on positive English attachment phrasing: %j', (text) => {
    expect(detectForgottenAttachment(text, false)).toBe(true);
  });

  it.each([
    'No attachment needed for this one.',
    'There is no file attached.',
    'I did not attach the slides yet.',
    "I didn't attach anything.",
    "Haven't attached the file yet.",
    'Sending without any attachment.',
    'Nothing is attached here.',
    'Never attached the draft.',
    'Attachment is not required.',
    'The attached file is not needed anymore.',
    'The attachment is no longer needed.',
    'Please attach your receipt when you reply.',
    'Could you attach the signed PDF?',
    'There are no strings attached to this offer.',
    'I am not emotionally attached to the idea.',
    'Do not get too attached to this plan.',
  ])('skips negated mentions, recipient requests, and non-file idioms: %j', (text) => {
    expect(detectForgottenAttachment(text, false)).toBe(false);
  });

  it('respects the ~3-word negation window while firing when negation is far away or in another clause', () => {
    // Negation within 3 words: suppressed
    expect(detectForgottenAttachment('I did not include an attachment.', false)).toBe(false);
    // Negation more than 3 words earlier: triggers
    expect(detectForgottenAttachment('I did not finish the memo earlier and now the file is attached.', false)).toBe(true);
    // Negation in a separate sentence does not suppress a later positive mention
    expect(detectForgottenAttachment('No attachment needed for part one. I attached part two.', false)).toBe(true);
  });

  it('is satisfied by regular/Drive attachments, pending uploads, inline images, Drive Share Links, or filled Calendar invites', () => {
    const text = '<p>Please find attached the design doc.</p>';
    expect(evaluateSendChecks(baseEvalInput({ bodyHTML: text, hasRegularAttachments: true }))).toEqual([]);
    expect(evaluateSendChecks(baseEvalInput({ bodyHTML: text, hasPendingUploads: true }))).toEqual([]);
    expect(evaluateSendChecks(baseEvalInput({ bodyHTML: text, hasFilledCalendarInvite: true }))).toEqual([]);
    expect(
      evaluateSendChecks(
        baseEvalInput({
          bodyHTML: '<p>Please find attached:</p><img src="/api/v1/mail/drafts/drf_1/attachments/att_1" alt="">',
        }),
      ),
    ).toEqual([]);
    expect(
      evaluateSendChecks(
        baseEvalInput({
          bodyHTML: '<p>Please find attached <a href="https://outpost.example/s/shareTok1">deck.pdf</a></p>',
          appOrigin: 'https://outpost.example',
        }),
      ),
    ).toEqual([]);
  });
});

describe('Check 2: Named-but-missing recipient', () => {
  it('extracts names from explicit add/CC intent phrases and lists', () => {
    expect(extractNamedRecipientCandidates('Adding Sarah to this thread.')).toEqual(['Sarah']);
    expect(extractNamedRecipientCandidates('Looping in David Morales and Alex.')).toEqual(['David Morales', 'Alex']);
    expect(extractNamedRecipientCandidates("I'm looping Sarah in on the rollout.")).toEqual(['Sarah']);
    expect(extractNamedRecipientCandidates("CC'ing Alex for visibility.")).toEqual(['Alex']);
    expect(extractNamedRecipientCandidates('Copying in Maya and Sam.')).toEqual(['Maya', 'Sam']);
    expect(extractNamedRecipientCandidates('+Sarah for context')).toEqual(['Sarah']);
    expect(extractNamedRecipientCandidates('Including David on this thread.')).toEqual(['David']);
    expect(extractNamedRecipientCandidates('adding sarah to cc')).toEqual(['Sarah']);
  });

  it('skips greetings, casual mentions, possessives, negations, and stopwords', () => {
    expect(extractNamedRecipientCandidates('Hi Sarah,\n\nI talked to David yesterday and Alex said hello.')).toEqual([]);
    expect(extractNamedRecipientCandidates('Dear Maya,\nThanks for asking Sam.')).toEqual([]);
    expect(extractNamedRecipientCandidates('Adding a few more notes and copying the link.')).toEqual([]);
    expect(extractNamedRecipientCandidates("Adding Sarah's slides to the folder.")).toEqual([]);
    expect(extractNamedRecipientCandidates('Not adding Sarah yet.')).toEqual([]);
    expect(extractNamedRecipientCandidates('Including Tuesday and Wednesday in the schedule.')).toEqual([]);
    // Ordinary lowercase nouns after general verbs must never fire as recipient names.
    expect(extractNamedRecipientCandidates("I've added sales tax to the invoice.")).toEqual([]);
    expect(extractNamedRecipientCandidates('We added support for SSO.')).toEqual([]);
    expect(extractNamedRecipientCandidates('I added billing details.')).toEqual([]);
    expect(extractNamedRecipientCandidates('Pulling in changes from main.')).toEqual([]);
    expect(extractNamedRecipientCandidates('Bringing in revenue was hard.')).toEqual([]);
  });

  it('skips existing recipients and own Sending Identities', () => {
    expect(
      isCandidateAlreadyCovered(
        'Sarah',
        ['Sarah Chen <sarah@studio.example>'],
        [{ email: 'alice@example.test', display_name: 'Alice Rivera' }],
        'Alice Rivera',
      ),
    ).toBe(true);

    expect(
      isCandidateAlreadyCovered(
        'Alice',
        ['bob@example.test'],
        [{ email: 'alice@example.test', display_name: 'Alice Rivera' }],
        'Alice Rivera',
      ),
    ).toBe(true);

    const filtered = filterMissingRecipientSuggestions(
      'Sarah',
      [sarah, sarahJones, ownAlice],
      ['sarah@studio.example'],
      [{ email: 'alice@example.test', display_name: 'Alice Rivera' }],
    );
    expect(filtered).toEqual([sarahJones]);
  });

  it('fails open when recipient suggestions are in-flight, missing, or empty, and fires when >=1 real match exists', () => {
    // Missing from map (in-flight or errored) -> fails open (no check)
    expect(
      evaluateSendChecks(
        baseEvalInput({
          phase: 'send',
          bodyHTML: '<p>Looping in Sarah for design feedback.</p>',
          suggestionsByCandidate: new Map(),
        }),
      ),
    ).toEqual([]);

    // Empty suggestions array -> does not fire
    expect(
      evaluateSendChecks(
        baseEvalInput({
          phase: 'send',
          bodyHTML: '<p>Looping in Sarah for design feedback.</p>',
          suggestionsByCandidate: new Map([['sarah', []]]),
        }),
      ),
    ).toEqual([]);

    // Resolved with 1 match -> fires with candidate & match
    const single = evaluateSendChecks(
      baseEvalInput({
        phase: 'live',
        bodyHTML: '<p>Looping in Sarah for design feedback.</p>',
        suggestionsByCandidate: new Map([['sarah', [sarah]]]),
      }),
    );
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({
      kind: 'missing_recipient',
      candidateName: 'Sarah',
      dismissKey: 'missing_recipient:sarah',
      matches: [sarah],
    });

    // Resolved with multiple matches -> returns all real matches for picker
    const multi = evaluateSendChecks(
      baseEvalInput({
        phase: 'live',
        bodyHTML: '<p>Adding Sarah here.</p>',
        suggestionsByCandidate: new Map([['sarah', [sarah, sarahJones]]]),
      }),
    );
    expect(multi[0]?.kind === 'missing_recipient' ? multi[0].matches : []).toEqual([sarah, sarahJones]);
  });
});

describe('Check 3: Empty subject', () => {
  it('never fires live on a blank draft, and fires only at send or schedule time', () => {
    expect(detectEmptySubject('   ')).toBe(true);
    expect(detectEmptySubject('Hello')).toBe(false);

    expect(evaluateSendChecks(baseEvalInput({ phase: 'live', subject: '' }))).toEqual([]);

    const atSend = evaluateSendChecks(baseEvalInput({ phase: 'send', subject: '   ' }));
    expect(atSend.map((c) => c.kind)).toEqual(['empty_subject']);

    const atSchedule = evaluateSendChecks(
      baseEvalInput({
        phase: 'schedule',
        subject: '',
        deliverAt: new Date('2026-12-15T18:00:00Z'), // same day in NY
      }),
    );
    expect(atSchedule.map((c) => c.kind)).toEqual(['empty_subject']);
  });
});

describe('Check 4: Relative-day scheduled send & timezone comparison', () => {
  it.each([
    ['See you today!', 'today'],
    ['Let us catch up tonight.', 'tonight'],
    ['I sent the update this morning.', 'this morning'],
    ['Are you free this afternoon?', 'this afternoon'],
    ['We can review this evening.', 'this evening'],
    ['Deadline is tomorrow.', 'tomorrow'],
    ['As mentioned yesterday, it is ready.', 'yesterday'],
  ])('matches %j as %j when scheduled for a different calendar day', (text, expected) => {
    const res = detectRelativeDaySchedule({
      text,
      now: new Date('2026-12-15T15:00:00Z'), // Dec 15 10:00 EST
      deliverAt: new Date('2026-12-16T14:00:00Z'), // Dec 16 09:00 EST
      zone: 'America/New_York',
    });
    expect(res?.matchedPhrase).toBe(expected);
  });

  it('compares calendar days in the User preferred timezone (crossing UTC midnight cleanly)', () => {
    // 2026-12-15T22:00:00Z is:
    //   - America/Los_Angeles: Dec 15, 2:00 PM
    //   - UTC: Dec 15, 10:00 PM
    // 2026-12-16T04:00:00Z is:
    //   - America/Los_Angeles: Dec 15, 8:00 PM (SAME calendar day in LA!)
    //   - UTC: Dec 16, 4:00 AM (DIFFERENT calendar day in UTC!)
    const now = new Date('2026-12-15T22:00:00Z');
    const deliverAt = new Date('2026-12-16T04:00:00Z');

    expect(
      detectRelativeDaySchedule({
        text: 'Let us meet today.',
        now,
        deliverAt,
        zone: 'America/Los_Angeles',
      }),
    ).toBeNull();

    expect(
      detectRelativeDaySchedule({
        text: 'Let us meet today.',
        now,
        deliverAt,
        zone: 'UTC',
      }),
    ).toMatchObject({ matchedPhrase: 'today', nowDate: '2026-12-15', deliverDate: '2026-12-16' });
  });

  it('never fires on normal Send or when relative word only appears in signature/quoted text', () => {
    expect(
      evaluateSendChecks(
        baseEvalInput({
          phase: 'send',
          bodyHTML: '<p>See you today!</p>',
          deliverAt: new Date('2026-12-16T14:00:00Z'),
        }),
      ),
    ).toEqual([]);

    expect(
      evaluateSendChecks(
        baseEvalInput({
          phase: 'schedule',
          bodyHTML: '<p>Sounds good!</p><blockquote><p>Can we meet today?</p></blockquote><div data-signature=""><p>Sent today</p></div>',
          deliverAt: new Date('2026-12-16T14:00:00Z'),
        }),
      ),
    ).toEqual([]);
  });
});

describe('Preference gating & session dismissal memory', () => {
  it('returns no checks when mail_send_checks_enabled is false', () => {
    const checks = evaluateSendChecks(
      baseEvalInput({
        enabled: false,
        phase: 'schedule',
        subject: '',
        bodyHTML: '<p>See attached today, adding Sarah.</p>',
        suggestionsByCandidate: new Map([['sarah', [sarah]]]),
        deliverAt: new Date('2026-12-16T14:00:00Z'),
      }),
    );
    expect(checks).toEqual([]);
  });

  it('remembers dismissals per Compose session, scoped per check and per candidate name', () => {
    clearAllSessionDismissals();
    const sessionA = 101;
    const sessionB = 102;

    recordSessionDismissal(sessionA, 'forgotten_attachment');
    recordSessionDismissal(sessionA, candidateDismissKey('Sarah'));

    const dismissedA = getSessionDismissals(sessionA);
    const checksA = evaluateSendChecks(
      baseEvalInput({
        phase: 'live',
        bodyHTML: '<p>See attached. Adding Sarah and David.</p>',
        suggestionsByCandidate: new Map([
          ['sarah', [sarah]],
          ['david', [david]],
        ]),
        dismissedKeys: dismissedA,
      }),
    );
    // Forgotten attachment and Sarah are dismissed; David still fires!
    expect(checksA).toHaveLength(1);
    expect(checksA[0]).toMatchObject({ kind: 'missing_recipient', candidateName: 'David' });

    // A different Compose session starts fresh with no dismissals.
    expect(getSessionDismissals(sessionB).size).toBe(0);

    clearSessionDismissals(sessionA);
    expect(getSessionDismissals(sessionA).size).toBe(0);
  });
});
