import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { createMarkdownEditorState, createRawExtension, serializeEditorDoc } from './editor-buffer';
import {
  collectExternalLinkCandidates,
  collectRelativeLinkCandidates,
  ExternalLinkWidget,
  externalLinkWidgets,
  findBareExternalLinks,
  parseSafeExternalURL,
  parseSafeRelativeLinkDestination,
  relativeLinkDecorations,
} from './external-links';
import { insertLink } from './format-commands';
import { createStandaloneMarkdownState, type StandaloneEditorSurface } from './markdown-editor';
import { finishParse } from './test-parse';

function visibleExternalWidgets(state: EditorState): Array<{ from: number; to: number; widget: ExternalLinkWidget }> {
  const out: Array<{ from: number; to: number; widget: ExternalLinkWidget }> = [];
  const field = state.field(externalLinkWidgets, false);
  if (!field) return out;
  const cursor = field.visible.iter();
  while (cursor.value) {
    const widget = cursor.value.spec.widget;
    if (widget instanceof ExternalLinkWidget) {
      out.push({ from: cursor.from, to: cursor.to, widget });
    }
    cursor.next();
  }
  return out;
}

interface FakeNode {
  tag: string;
  textContent: string;
  className: string;
  href?: string;
  target?: string;
  rel?: string;
  title?: string;
  type?: string;
  isConnected: boolean;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<(event: unknown) => void>>;
  append: (...items: Array<FakeNode | string>) => void;
  addEventListener: (type: string, fn: (event: unknown) => void) => void;
  setAttribute: (name: string, value: string) => void;
  closest: (selector: string) => FakeNode | null;
}

function makeFakeElement(tag: string): FakeNode {
  const el: FakeNode = {
    tag,
    textContent: '',
    className: '',
    isConnected: true,
    dataset: {},
    attrs: {},
    children: [],
    listeners: new Map(),
    append(...items) {
      this.children.push(...items);
    },
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    closest(selector) {
      const tags = selector.split(',').map((s) => s.trim().toLowerCase());
      return tags.includes(this.tag.toLowerCase()) ? this : null;
    },
  };
  return el;
}

function fakeText(node: FakeNode | string): string {
  if (typeof node === 'string') return node;
  if (node.children.length === 0) return node.textContent;
  return node.children.map(fakeText).join('');
}

describe('parseSafeExternalURL', () => {
  it('accepts valid http, https, and mailto URLs', () => {
    expect(parseSafeExternalURL('https://example.com')).toBe('https://example.com/');
    expect(parseSafeExternalURL('http://example.com/path?a=1&b=2#sec')).toBe('http://example.com/path?a=1&b=2#sec');
    expect(parseSafeExternalURL('HTTPS://EXAMPLE.COM/Docs')).toBe('https://example.com/Docs');
    expect(parseSafeExternalURL('Http://localhost:3000/dev')).toBe('http://localhost:3000/dev');
    expect(parseSafeExternalURL('https://[::1]:8080/ipv6')).toBe('https://[::1]:8080/ipv6');
    expect(parseSafeExternalURL('mailto:alice@example.com')).toBe('mailto:alice@example.com');
    expect(parseSafeExternalURL('MAILTO:Alice+notes@example.com?subject=Hello%20World')).toBe(
      'mailto:Alice+notes@example.com?subject=Hello%20World',
    );
    expect(parseSafeExternalURL('mailto:a@example.test,b@example.test')).toBe(
      'mailto:a@example.test,b@example.test',
    );
    expect(parseSafeExternalURL('webcal://calendar.example.com/team.ics')).toBe(
      'webcal://calendar.example.com/team.ics',
    );
    expect(parseSafeExternalURL('WEBCALS://CALENDAR.EXAMPLE.COM:8443/feed.ics?token=1')).toBe(
      'webcals://calendar.example.com:8443/feed.ics?token=1',
    );
    expect(parseSafeExternalURL('webcal://')).toBeNull();
    expect(parseSafeExternalURL('webcal:///etc/passwd')).toBeNull();
  });

  it('handles angle-bracket Markdown destinations, escaped punctuation, and CommonMark entities', () => {
    expect(parseSafeExternalURL('<https://example.com/my docs>', { unescapeMarkdown: true })).toBe(
      'https://example.com/my%20docs',
    );
    expect(parseSafeExternalURL('https://example.com/a\\(b\\)', { unescapeMarkdown: true })).toBe(
      'https://example.com/a(b)',
    );
    expect(parseSafeExternalURL('  https://example.com/trim  ', { unescapeMarkdown: true })).toBe(
      'https://example.com/trim',
    );
    expect(parseSafeExternalURL('https://example.com/?a=1&amp;b=2', { unescapeMarkdown: true })).toBe(
      'https://example.com/?a=1&b=2',
    );
    // Entity decoding still blocks control characters and entity-encoded schemes.
    expect(parseSafeExternalURL('https://example.com/a&#10;b', { unescapeMarkdown: true })).toBeNull();
    expect(parseSafeExternalURL('&#104;ttps://example.com', { unescapeMarkdown: true })).toBeNull();
  });

  it('rejects dangerous schemes and control-char or entity obfuscations', () => {
    const dangerous = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'JaVaScRiPt:alert(1)',
      '  javascript:alert(1)  ',
      '<javascript:alert(1)>',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'java\rscript:alert(1)',
      '\u0000javascript:alert(1)',
      '\u0001javascript:alert(1)',
      'javascript\\:alert(1)',
      '&#106;avascript:alert(1)',
      'javascript&#58;alert(1)',
      'java\u200bscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'DATA:text/html;base64,PHNjcmlwdD4=',
      '  data:image/svg+xml,<svg onload=alert(1)>',
      'vbscript:msgbox(1)',
      'VBSCRIPT:MsgBox(1)',
      'vb\tscript:msgbox(1)',
      'ht\ttps://example.com',
      'ht\ntps://example.com',
    ];
    for (const raw of dangerous) {
      expect(parseSafeExternalURL(raw), `bare: ${JSON.stringify(raw)}`).toBeNull();
      expect(parseSafeExternalURL(raw, { unescapeMarkdown: true }), `md: ${JSON.stringify(raw)}`).toBeNull();
    }
  });

  it('rejects internal schemes, relative targets, and incomplete stubs', () => {
    const disallowed = [
      'outpost-item://task/T-01',
      'outpost-item://email/msg_1?mid=abc',
      'outpost://notes/123',
      'file:///etc/passwd',
      'ftp://files.example.com/archive.zip',
      'blob:https://example.com/uuid',
      'tel:+15551234567',
      'https://',
      'http://',
      'https:///no-host',
      'http:example.com',
      'mailto:',
      'mailto:?subject=Hi',
      'mailto:not-an-email',
      'mailto:alice@',
      'mailto:@example.com',
      'Target.md',
      './attachment.pdf',
      '/notes/123',
      '#heading',
      '//example.com',
      '',
    ];
    for (const raw of disallowed) {
      expect(parseSafeExternalURL(raw, { unescapeMarkdown: true }), JSON.stringify(raw)).toBeNull();
    }
  });
});

describe('findBareExternalLinks and collectExternalLinkCandidates', () => {
  it('detects bare http, https, and mailto URLs while stripping trailing punctuation and preserving balanced parens', () => {
    const line = 'Visit https://example.com/path, (https://en.wikipedia.org/wiki/Markdown_(markup)), http://localhost:3000/dev; and mailto:alice@example.com?subject=Hi!';
    const found = findBareExternalLinks(line, 0);
    expect(found.map((item) => ({ text: line.slice(item.from, item.to), href: item.href }))).toEqual([
      { text: 'https://example.com/path', href: 'https://example.com/path' },
      {
        text: 'https://en.wikipedia.org/wiki/Markdown_(markup)',
        href: 'https://en.wikipedia.org/wiki/Markdown_(markup)',
      },
      { text: 'http://localhost:3000/dev', href: 'http://localhost:3000/dev' },
      { text: 'mailto:alice@example.com?subject=Hi', href: 'mailto:alice@example.com?subject=Hi' },
    ]);
  });

  it('does not match bare URLs embedded in dangerous prefixes, identifiers, or schemeless addresses', () => {
    const line = 'javascript:https://evil.test data:text/plain,https://evil.test foohttps://evil.test alice@example.com www.example.com';
    expect(findBareExternalLinks(line, 0)).toEqual([]);
  });

  it('collects Markdown links, angle autolinks, and bare URLs while ignoring excluded syntax contexts', () => {
    const doc = [
      '---',
      'url: https://frontmatter.example',
      '---',
      '',
      'See [Outpost &amp; Co](https://outpost.example/?a=1&amp;b=2 "Home &amp; Docs") and [Mail](mailto:team@outpost.example).',
      'Auto <https://auto.example> and <mailto:ops@outpost.example>.',
      'Bare **https://bold.example** and > https://quote.example',
      'Skip `https://inline-code.example` and %% https://comment.example %% and [[https://wiki.example]].',
      'Skip <!-- https://html-comment.example --> and <?xml https://pi.example ?>.',
      '<!--',
      'https://multiline-html-comment.example',
      '-->',
      'Skip ![Pic](https://img.example/a.png) and [![Pic](a.png)](https://wrapped-img.example).',
      'Skip [Item](outpost-item://task/T-01) and [Rel](Other.md) and [Bad](javascript:alert(1)) and [Bad2](data:text/html,hi) and [Bad3](vbscript:msgbox(1)).',
      'Skip [https://nested.example](javascript:alert(1)) and <javascript:alert(1)>.',
      '',
      '```',
      'https://fenced.example',
      '```',
      '',
      '| Col |',
      '| --- |',
      '| https://table.example |',
      '',
      '[ref]: https://ref.example',
    ].join('\n');

    const mode = new Compartment();
    const state = finishParse(createMarkdownEditorState({ doc, mode: 'styled', modeCompartment: mode }));
    const found = collectExternalLinkCandidates(state);

    expect(found.map((item) => ({ kind: item.kind, label: item.plainLabel, href: item.href }))).toEqual([
      { kind: 'markdown', label: 'Outpost & Co', href: 'https://outpost.example/?a=1&b=2' },
      { kind: 'markdown', label: 'Mail', href: 'mailto:team@outpost.example' },
      { kind: 'autolink', label: 'https://auto.example', href: 'https://auto.example/' },
      { kind: 'autolink', label: 'mailto:ops@outpost.example', href: 'mailto:ops@outpost.example' },
      { kind: 'bare', label: 'https://bold.example', href: 'https://bold.example/' },
      { kind: 'bare', label: 'https://quote.example', href: 'https://quote.example/' },
    ]);
    expect(found[0]?.tooltip).toBe('Home & Docs — https://outpost.example/?a=1&b=2');
    // Bare and angle autolinks expose the normalized canonical href as tooltip (exposing IDN punycode).
    expect(found[2]?.tooltip).toBe('https://auto.example/');
    expect(found[4]?.tooltip).toBe('https://bold.example/');
  });
});

describe('Styled mode external link decorations and widget DOM', () => {
  it('conceals Markdown URL syntax when unfocused, reveals on cursor entry, and preserves lossless source', () => {
    const doc = 'Intro\n\nRead [**Outpost** Docs](https://outpost.example/docs) and https://bare.example/page.\n';
    const mode = new Compartment();
    let state = finishParse(createMarkdownEditorState({ doc, mode: 'styled', modeCompartment: mode }));

    // Caret starts at 0 ("Intro"), so line 3's links are unfocused and replaced by ExternalLinkWidget.
    const initial = visibleExternalWidgets(state);
    expect(initial).toHaveLength(2);
    expect(initial[0]!.widget.plainLabel).toBe('Outpost Docs');
    expect(initial[0]!.widget.href).toBe('https://outpost.example/docs');
    expect(initial[0]!.widget.kind).toBe('markdown');
    expect(initial[1]!.widget.plainLabel).toBe('https://bare.example/page');
    expect(initial[1]!.widget.href).toBe('https://bare.example/page');
    expect(initial[1]!.widget.kind).toBe('bare');

    // Moving cursor to the start boundary of the pretty link reveals raw Markdown source.
    state = state.update({ selection: EditorSelection.cursor(initial[0]!.from) }).state;
    const whileEditingFirst = visibleExternalWidgets(state);
    expect(whileEditingFirst).toHaveLength(1);
    expect(whileEditingFirst[0]!.widget.kind).toBe('bare');

    // Moving cursor to the end boundary of the pretty link also keeps it revealed.
    state = state.update({ selection: EditorSelection.cursor(initial[0]!.to) }).state;
    expect(visibleExternalWidgets(state)).toHaveLength(1);

    // Moving cursor off re-conceals the pretty link.
    state = state.update({ selection: EditorSelection.cursor(0) }).state;
    expect(visibleExternalWidgets(state)).toHaveLength(2);

    // Moving cursor onto the bare URL boundary reveals its raw text.
    state = state.update({ selection: EditorSelection.cursor(initial[1]!.from) }).state;
    const whileEditingBare = visibleExternalWidgets(state);
    expect(whileEditingBare).toHaveLength(1);
    expect(whileEditingBare[0]!.widget.plainLabel).toBe('Outpost Docs');

    expect(serializeEditorDoc(state)).toBe(doc);
  });

  it('builds safe new-tab anchor and accessible Edit button in ExternalLinkWidget.toDOM', () => {
    const doc = 'Intro\n\nRead [**Outpost** Docs](https://outpost.example/docs).\n';
    const mode = new Compartment();
    let state = finishParse(createMarkdownEditorState({ doc, mode: 'styled', modeCompartment: mode }));
    const [entry] = visibleExternalWidgets(state);
    expect(entry).toBeDefined();

    let focused = false;
    const fakeView = {
      dom: {
        ownerDocument: {
          createElement: makeFakeElement,
          createTextNode: (text: string) => text,
        },
      },
      get state() { return state; },
      posAtDOM: () => entry!.from,
      dispatch(spec: Parameters<EditorState['update']>[0]) {
        state = state.update(spec).state;
      },
      focus() { focused = true; },
    } as unknown as EditorView;

    const wrapper = entry!.widget.toDOM(fakeView) as unknown as FakeNode;
    expect(wrapper.tag).toBe('span');
    expect(wrapper.className).toBe('cm-styled-external-link');
    expect(wrapper.dataset.linkKind).toBe('markdown');
    expect(wrapper.children).toHaveLength(2);

    const anchor = wrapper.children[0] as FakeNode;
    expect(anchor.tag).toBe('a');
    expect(anchor.className).toBe('cm-styled-external-link-anchor');
    expect(anchor.href).toBe('https://outpost.example/docs');
    expect(anchor.target).toBe('_blank');
    expect(anchor.rel).toBe('noopener noreferrer');
    expect(anchor.title).toBe('https://outpost.example/docs');
    expect(fakeText(anchor)).toBe('Outpost Docs');
    expect((anchor.children[0] as FakeNode).tag).toBe('strong');
    expect((anchor.children[0] as FakeNode).className).toBe('cm-styled-bold');

    const editBtn = wrapper.children[1] as FakeNode;
    expect(editBtn.tag).toBe('button');
    expect(editBtn.type).toBe('button');
    expect(editBtn.className).toBe('cm-styled-external-link-edit');
    expect(editBtn.textContent).toBe('Edit');
    expect(editBtn.attrs['aria-label']).toBe('Edit link source: Outpost Docs');

    // Clicking Edit reveals the raw Markdown source and focuses the editor.
    let prevented = false;
    let stopped = false;
    for (const fn of editBtn.listeners.get('click') ?? []) {
      fn({
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
      });
    }
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(focused).toBe(true);
    expect(state.selection.main.head).toBe(entry!.from);
    expect(visibleExternalWidgets(state)).toHaveLength(0);
  });

  it('keeps Formatting Bar Link insertion raw while editing the URL and collapses once cursor moves away', () => {
    const mode = new Compartment();
    let state = finishParse(createMarkdownEditorState({ doc: 'Intro\n\nOutpost', mode: 'styled', modeCompartment: mode }));

    const start = state.doc.toString().indexOf('Outpost');
    state = state.update({ selection: EditorSelection.range(start, start + 'Outpost'.length) }).state;
    insertLink({
      state,
      dispatch: (tr) => { state = finishParse(tr.state); },
    });

    // URL placeholder is selected and link stays raw.
    expect(serializeEditorDoc(state)).toBe('Intro\n\n[Outpost](https://)');
    const sel = state.selection.main;
    expect(state.sliceDoc(sel.from, sel.to)).toBe('https://');
    expect(visibleExternalWidgets(state)).toHaveLength(0);

    // Replace selected placeholder with a real URL; cursor stays inside link -> still raw.
    state = finishParse(state.update({
      changes: { from: sel.from, to: sel.to, insert: 'https://outpost.example' },
      selection: EditorSelection.cursor(sel.from + 'https://outpost.example'.length),
    }).state);
    expect(visibleExternalWidgets(state)).toHaveLength(0);

    // Move cursor to line 1 -> URL syntax hides and pretty clickable link widget appears.
    state = state.update({ selection: EditorSelection.cursor(0) }).state;
    const widgets = visibleExternalWidgets(state);
    expect(widgets).toHaveLength(1);
    expect(widgets[0]!.widget.plainLabel).toBe('Outpost');
    expect(widgets[0]!.widget.href).toBe('https://outpost.example/');
  });

  it('never produces external link widgets for dangerous schemes or outpost-item://', () => {
    const doc = [
      'Top',
      '',
      '[JS](javascript:alert(1))',
      '[JS2](JaVaScRiPt:alert(1))',
      '[Data](data:text/html,<script>alert(1)</script>)',
      '[VB](vbscript:msgbox(1))',
      '[Item](outpost-item://task/T-01)',
      '<javascript:alert(1)>',
    ].join('\n');
    const mode = new Compartment();
    const state = finishParse(createMarkdownEditorState({ doc, mode: 'styled', modeCompartment: mode }));

    expect(visibleExternalWidgets(state)).toHaveLength(0);
  });

  it('stays literal in Raw mode and omits the Edit button in read-only mode', () => {
    const doc = 'Top\n\n[Docs](https://outpost.example)\n';
    const mode = new Compartment();
    let state = finishParse(createMarkdownEditorState({ doc, mode: 'styled', modeCompartment: mode }));

    expect(visibleExternalWidgets(state)).toHaveLength(1);

    // Switch to Raw mode: externalLinkWidgets extension is not active.
    state = state.update({ effects: mode.reconfigure(createRawExtension()) }).state;
    expect(visibleExternalWidgets(state)).toHaveLength(0);

    // Read-only mode: anchor stays clickable, Edit button is omitted, toggling readOnly updates widget.
    const readOnlyCompartment = new Compartment();
    let roState = finishParse(createStandaloneMarkdownState({
      doc,
      surface: 'scratchpad',
      readOnly: true,
      readOnlyCompartment,
    }));
    const [roEntry] = visibleExternalWidgets(roState);
    expect(roEntry).toBeDefined();
    expect(roEntry!.widget.readOnly).toBe(true);

    const fakeView = {
      dom: {
        ownerDocument: {
          createElement: makeFakeElement,
          createTextNode: (text: string) => text,
        },
      },
      get state() { return roState; },
      posAtDOM: () => roEntry!.from,
      dispatch: () => {},
      focus: () => {},
    } as unknown as EditorView;

    const roDom = roEntry!.widget.toDOM(fakeView) as unknown as FakeNode;
    expect(roDom.children).toHaveLength(1);
    expect((roDom.children[0] as FakeNode).tag).toBe('a');

    roState = roState.update({
      effects: readOnlyCompartment.reconfigure([
        EditorState.readOnly.of(false),
        EditorView.editable.of(true),
      ]),
    }).state;
    const [rwEntry] = visibleExternalWidgets(roState);
    expect(rwEntry!.widget.readOnly).toBe(false);
    const rwDom = rwEntry!.widget.toDOM(fakeView) as unknown as FakeNode;
    expect(rwDom.children).toHaveLength(2);
    expect((rwDom.children[1] as FakeNode).tag).toBe('button');
  });

  it.each<StandaloneEditorSurface>(['scratchpad', 'workbench', 'task'])(
    'renders pretty clickable external links in standalone %s surface',
    (surface) => {
      const doc = 'Top\n\n[Site](https://outpost.example) and https://status.outpost.example\n';
      const state = finishParse(createStandaloneMarkdownState({ doc, surface }));

      const widgets = visibleExternalWidgets(state);
      expect(widgets).toHaveLength(2);
      expect(widgets[0]!.widget.plainLabel).toBe('Site');
      expect(widgets[0]!.widget.href).toBe('https://outpost.example/');
      expect(widgets[1]!.widget.plainLabel).toBe('https://status.outpost.example');
      expect(widgets[1]!.widget.href).toBe('https://status.outpost.example/');
    },
  );
});

describe('relativeLinkDecorations', () => {
  it('accepts safe relative and fragment destinations and rejects schemes and protocol-relative URLs', () => {
    expect(parseSafeRelativeLinkDestination('docs/adr/0025-migration.md', { unescapeMarkdown: true })).toBe(
      'docs/adr/0025-migration.md',
    );
    expect(parseSafeRelativeLinkDestination('./local.md', { unescapeMarkdown: true })).toBe('./local.md');
    expect(parseSafeRelativeLinkDestination('../parent.md', { unescapeMarkdown: true })).toBe('../parent.md');
    expect(parseSafeRelativeLinkDestination('#section-heading', { unescapeMarkdown: true })).toBe('#section-heading');
    expect(parseSafeRelativeLinkDestination('<docs/with spaces.md>', { unescapeMarkdown: true })).toBe(
      'docs/with spaces.md',
    );

    expect(parseSafeRelativeLinkDestination('https://outpost.example', { unescapeMarkdown: true })).toBeNull();
    expect(parseSafeRelativeLinkDestination('outpost-item://note/1', { unescapeMarkdown: true })).toBeNull();
    expect(parseSafeRelativeLinkDestination('javascript:alert(1)', { unescapeMarkdown: true })).toBeNull();
    expect(parseSafeRelativeLinkDestination('data:text/html,hi', { unescapeMarkdown: true })).toBeNull();
    expect(parseSafeRelativeLinkDestination('//evil.example/path', { unescapeMarkdown: true })).toBeNull();
  });

  it('collapses relative link paths when cursor is away and reveals full syntax when clicked into', () => {
    const doc = 'Intro\n\nchange before it lands ([ADR-0025](docs/adr/0025-migration.md)) and [Bad](javascript:alert(1)).\n';
    let state = finishParse(createMarkdownEditorState({ doc, mode: 'styled', modeCompartment: new Compartment() }));

    const candidates = collectRelativeLinkCandidates(state);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.destination).toBe('docs/adr/0025-migration.md');
    expect(state.sliceDoc(candidates[0]!.labelFrom, candidates[0]!.labelTo)).toBe('ADR-0025');

    // Cursor at start (outside link): `[` and `](docs/adr/0025-migration.md)` are hidden, label is marked.
    const countVisible = (s: EditorState) => {
      const items: { from: number; to: number; cls?: string }[] = [];
      const set = s.field(relativeLinkDecorations).visible;
      for (let iter = set.iter(); iter.value; iter.next()) {
        items.push({ from: iter.from, to: iter.to, cls: iter.value.spec.class as string | undefined });
      }
      return items;
    };

    const collapsed = countVisible(state);
    expect(collapsed).toHaveLength(3);
    expect(state.sliceDoc(collapsed[0]!.from, collapsed[0]!.to)).toBe('[');
    expect(state.sliceDoc(collapsed[1]!.from, collapsed[1]!.to)).toBe('ADR-0025');
    expect(collapsed[1]!.cls).toBe('cm-styled-relative-link');
    expect(state.sliceDoc(collapsed[2]!.from, collapsed[2]!.to)).toBe('](docs/adr/0025-migration.md)');

    // Move cursor into the link label -> decorations drop and full raw source is revealed.
    state = state.update({ selection: EditorSelection.cursor(candidates[0]!.labelFrom + 2) }).state;
    expect(countVisible(state)).toHaveLength(0);

    // Move cursor back out -> link collapses again.
    state = state.update({ selection: EditorSelection.cursor(0) }).state;
    expect(countVisible(state)).toHaveLength(3);
  });
});
