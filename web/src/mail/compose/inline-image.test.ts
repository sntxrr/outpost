import { QueryClient } from '@tanstack/react-query';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preferencesQuery } from '../../api/queries';
import type { components } from '../../api/schema';
import { encodedSize } from './attachments';
import { messageFormatting } from './editor';
import {
  activePresetForWidth,
  enabledPresetsForWidth,
  estimateComposeMessageBytes,
  estimatedInlineImageBytes,
  InlineImage,
  inlineImageWidthTargetsFromHTML,
  isInsideSignature,
  isPresetDisabled,
  parseInlineImageStyleWidth,
  parseInlineImageWidthAttr,
  pinPosition,
  resolveDefaultInlineImageWidth,
  stepEnabledPreset,
  targetImageDimensions,
} from './inline-image';
import { persistInlineImageSize, resetInlineImagePreferenceQueues } from './inline-image-pref';
import { Signature } from './signature-node';

type Preferences = components['schemas']['Preferences'];

const schema = getSchema([messageFormatting(), InlineImage, Signature]);

function docOf(...lines: string[]) {
  return schema.node('doc', null, lines.map((line) => schema.node('paragraph', null, line ? [schema.text(line)] : [])));
}

// typeOn presses Enter at the end of the first line and types a second one,
// and returns where a place pinned at `pinned` ends up.
function typeOn(pinned: number) {
  const doc = docOf('Before');
  let at = pinPosition(doc, pinned);
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, 7) });
  for (const tr of [state.tr.split(7), null]) {
    const next = tr ?? state.tr.insertText('After', state.selection.from);
    at = next.mapping.map(at, -1);
    state = state.apply(next);
  }
  return { at, doc: state.doc };
}

function makePreferences(overrides: Partial<Preferences> = {}): Preferences {
  return {
    theme: 'graphite',
    mode: 'system',
    surface: 'inset',
    badge_mode: 'dot',
    drive_layout: 'list',
    drive_root_layout: 'default',
    notes_layout: 'compact',
    notes_sort: 'modified',
    notes_editor_width: 'standard',
    notes_attachment_destination: { location: 'note_folder' },
    notes_auto_update_links: true,
    notes_attachment_syntax: 'wiki',
    calendar_week_start: 'sunday',
    calendar_time_format: '12h',
    calendar_timezone: '',
    date_format: 'auto',
    calendar_birthdays_enabled: true,
    calendar_birthdays_visible: true,
    calendar_birthdays_dav_exposed: true,
    calendar_tasks_enabled: true,
    calendar_tasks_visible: true,
    calendar_tasks_dav_exposed: true,
    calendar_desktop_notifications: false,
    calendar_auto_apply_trusted_mail_updates: false,
    mail_layout: 'right_split',
    mail_density: 'compact',
    mail_conversation_grouping: true,
    mail_mark_read_delay: 'short_pause',
    mail_mark_read_on_trash: true,
    mail_mark_read_on_archive: true,
    mail_mark_read_on_move: false,
    mail_undo_send_seconds: 5,
    mail_inline_image_size: 'large',
    mail_send_checks_enabled: true,
    mail_suggest_follow_up: true,
    mail_badge_mode: 'dot',
    mail_tab_title_count: false,
    mail_desktop_notifications: false,
    mail_followup_desktop_notifications: false,
    mail_hidden_views: [],
    mail_purchases_include_shipping: true,
    tasks_auto_archive: '2w',
    tasks_default_timed_reminder: 'at_time',
    tasks_default_date_reminder: 'none',
    tasks_date_reminder_time: '09:00',
    tasks_float_shown: true,
    tasks_float_source: 'today',
    tasks_desktop_notifications: false,
    tasks_badge_mode: 'dot',
    workbench_task_scope: 'columns',
    workbench_task_columns: [],
    workbench_task_tags: [],
    show_hidden_files: false,
    external_lookups_enabled: true,
    shortcuts: {},
    etag: '"prefs-1"',
    ...overrides,
  };
}

afterEach(() => {
  resetInlineImagePreferenceQueues();
});

describe('pinPosition', () => {
  it('keeps a cursor that is in the text where it is', () => {
    expect(pinPosition(docOf('Before'), 7)).toBe(7);
    expect(pinPosition(docOf('Before'), 3)).toBe(3);
  });

  it('moves a cursor left between blocks to the end of the block before it', () => {
    expect(pinPosition(docOf('Before'), 8)).toBe(7);
    expect(pinPosition(docOf('Before', 'Next'), 8)).toBe(7);
  });

  it('stays at the end of the first line while a second line is typed', () => {
    for (const pinned of [7, 8]) {
      const { at, doc } = typeOn(pinned);
      expect(doc.textBetween(0, at, '\n')).toBe('Before');
      expect(doc.textBetween(at, doc.content.size, '\n').trim()).toBe('After');
    }
  });
});

describe('inline image width parsing and schema rendering', () => {
  it('parses bounded HTML width attributes and rejects invalid or percentage values', () => {
    expect(parseInlineImageWidthAttr('240')).toBe(240);
    expect(parseInlineImageWidthAttr(' 480px ')).toBe(480);
    expect(parseInlineImageWidthAttr('350')).toBe(350);
    expect(parseInlineImageWidthAttr('4096')).toBe(4096);
    expect(parseInlineImageWidthAttr('0')).toBeNull();
    expect(parseInlineImageWidthAttr('-240')).toBeNull();
    expect(parseInlineImageWidthAttr('4097')).toBeNull();
    expect(parseInlineImageWidthAttr('50%')).toBeNull();
    expect(parseInlineImageWidthAttr('auto')).toBeNull();
  });

  it('parses inline style pixel widths and lets later non-pixel width clear them', () => {
    expect(parseInlineImageStyleWidth('display:block;width:350px;max-width:100%;height:auto')).toBe(350);
    expect(parseInlineImageStyleWidth('width: 480.4px !important')).toBe(480);
    expect(parseInlineImageStyleWidth('width: 320px; width: 100%')).toBeNull();
    expect(parseInlineImageStyleWidth('width: 320px; width: auto')).toBeNull();
    expect(parseInlineImageStyleWidth('max-width: 640px')).toBeNull();
    expect(parseInlineImageStyleWidth('width: -100px')).toBeNull();
  });

  it('renders width only when set and always emits alt attribute', () => {
    const src = '/api/v1/mail/drafts/drf_abc/attachments/att_1';
    const resized = schema.nodes.inlineImage!.create({ src, alt: 'Diagram', width: 350 });
    const original = schema.nodes.inlineImage!.create({ src, alt: '', width: null });

    const resizedSpec = InlineImage.config.renderHTML!.call(InlineImage as never, {
      node: resized,
      HTMLAttributes: {},
    });
    expect(resizedSpec).toEqual([
      'img',
      { class: 'compose-inline-image', src, alt: 'Diagram', width: '350' },
    ]);

    const originalSpec = InlineImage.config.renderHTML!.call(InlineImage as never, {
      node: original,
      HTMLAttributes: {},
    });
    expect(originalSpec).toEqual([
      'img',
      { class: 'compose-inline-image', src, alt: '' },
    ]);
  });
});

describe('preset selection, non-upscaling, and keyboard stepping', () => {
  it('maps preset widths and leaves non-preset custom widths unhighlighted', () => {
    expect(activePresetForWidth(240)).toBe('small');
    expect(activePresetForWidth(480)).toBe('medium');
    expect(activePresetForWidth(640)).toBe('large');
    expect(activePresetForWidth(null)).toBe('original');
    expect(activePresetForWidth(350)).toBeNull();
    expect(activePresetForWidth(800)).toBeNull();
  });

  it('disables presets wider than naturalWidth and never disables Original', () => {
    expect(enabledPresetsForWidth(1200).map((p) => p.key)).toEqual(['small', 'medium', 'large', 'original']);
    expect(enabledPresetsForWidth(640).map((p) => p.key)).toEqual(['small', 'medium', 'large', 'original']);
    expect(enabledPresetsForWidth(500).map((p) => p.key)).toEqual(['small', 'medium', 'original']);
    expect(enabledPresetsForWidth(300).map((p) => p.key)).toEqual(['small', 'original']);
    expect(enabledPresetsForWidth(200).map((p) => p.key)).toEqual(['original']);
    expect(isPresetDisabled('original', 1)).toBe(false);
    expect(isPresetDisabled('small', 239)).toBe(true);
    expect(isPresetDisabled('small', 240)).toBe(false);
  });

  it('steps only enabled presets live and wraps cleanly', () => {
    // 500 px image: enabled presets are small -> medium -> original
    expect(stepEnabledPreset('small', 'next', 500).key).toBe('medium');
    expect(stepEnabledPreset('medium', 'next', 500).key).toBe('original');
    expect(stepEnabledPreset('original', 'next', 500).key).toBe('small');
    expect(stepEnabledPreset('small', 'prev', 500).key).toBe('original');
    expect(stepEnabledPreset(null, 'next', 500).key).toBe('small');
    expect(stepEnabledPreset(null, 'prev', 500).key).toBe('original');
    expect(stepEnabledPreset('medium', 'first', 500).key).toBe('small');
    expect(stepEnabledPreset('small', 'last', 500).key).toBe('original');
  });

  it('resolves initial width from mail_inline_image_size capped at natural width', () => {
    expect(resolveDefaultInlineImageWidth(undefined, 1200)).toBe(640);
    expect(resolveDefaultInlineImageWidth('large', 1200)).toBe(640);
    expect(resolveDefaultInlineImageWidth('large', 640)).toBeNull();
    expect(resolveDefaultInlineImageWidth('large', 400)).toBeNull();
    expect(resolveDefaultInlineImageWidth('medium', 1200)).toBe(480);
    expect(resolveDefaultInlineImageWidth('medium', 480)).toBeNull();
    expect(resolveDefaultInlineImageWidth('small', 480)).toBe(240);
    expect(resolveDefaultInlineImageWidth('small', 200)).toBeNull();
    expect(resolveDefaultInlineImageWidth('original', 2000)).toBeNull();
    expect(resolveDefaultInlineImageWidth('large', undefined)).toBeNull();
  });

  it('detects inline images inside Signature blocks', () => {
    const src = '/api/v1/mail/drafts/drf_1/attachments/att_1';
    const bodyImg = schema.nodes.inlineImage!.create({ src, alt: '', width: 640 });
    const sigImg = schema.nodes.inlineImage!.create({ src, alt: 'Logo', width: null });
    const doc = schema.node('doc', null, [
      bodyImg,
      schema.node('signature', null, [sigImg]),
    ]);
    // pos 0 is bodyImg (size 1); pos 1 opens signature, pos 2 is sigImg.
    expect(isInsideSignature(doc, 0)).toBe(false);
    expect(isInsideSignature(doc, 2)).toBe(true);
  });
});

describe('target dimensions and pixel-area payload estimation', () => {
  it('computes proportional target pixel dimensions for resized and Original images', () => {
    expect(targetImageDimensions(640, 1280, 960)).toEqual({ width: 640, height: 480 });
    expect(targetImageDimensions(350, 1000, 500)).toEqual({ width: 350, height: 175 });
    expect(targetImageDimensions(null, 1280, 960)).toEqual({ width: 1280, height: 960 });
    expect(targetImageDimensions(240, undefined, undefined)).toEqual({ width: 240, height: null });
    expect(targetImageDimensions(null, undefined, undefined)).toBeNull();
  });

  it('estimates resized static images by 2x HiDPI pixel-area ratio while keeping Original, GIFs, and animated images exact', () => {
    const photo = { sizeBytes: 1_000_000, contentType: 'image/jpeg', width: 2000, animated: false };
    // Small (240) -> 2x HiDPI 480 px -> (480/2000)^2 = 0.0576 -> 57,600 bytes
    expect(estimatedInlineImageBytes(photo, 240)).toEqual({ bytes: 57_600, estimated: true });
    // Medium (480) -> 2x HiDPI 960 px -> (960/2000)^2 = 0.2304 -> 230,400 bytes
    expect(estimatedInlineImageBytes(photo, 480)).toEqual({ bytes: 230_400, estimated: true });
    // Large (640) -> 2x HiDPI 1280 px -> (1280/2000)^2 = 0.4096 -> 409,600 bytes
    expect(estimatedInlineImageBytes(photo, 640)).toEqual({ bytes: 409_600, estimated: true });
    // Original -> exact
    expect(estimatedInlineImageBytes(photo, null)).toEqual({ bytes: 1_000_000, estimated: false });

    // Natural width <= 2x display width -> backend does not downscale -> exact
    const midPhoto = { sizeBytes: 500_000, contentType: 'image/png', width: 1000, animated: false };
    expect(estimatedInlineImageBytes(midPhoto, 640)).toEqual({ bytes: 500_000, estimated: false });
    expect(estimatedInlineImageBytes(midPhoto, 480)).toEqual({ bytes: 460_800, estimated: true });

    // GIFs and animated WebP/PNG stay exact even when resized
    const gif = { sizeBytes: 800_000, contentType: 'image/gif', width: 2000, height: 1500, animated: false };
    expect(estimatedInlineImageBytes(gif, 240)).toEqual({ bytes: 800_000, estimated: false });
    const animatedWebP = { sizeBytes: 800_000, contentType: 'image/webp', width: 2000, height: 1500, animated: true };
    expect(estimatedInlineImageBytes(animatedWebP, 240)).toEqual({ bytes: 800_000, estimated: false });

    // Images above the server's 50 MP decode cap are not downscaled and stay exact
    const hugePhoto = { sizeBytes: 15_000_000, contentType: 'image/jpeg', width: 8000, height: 7000, animated: false };
    expect(estimatedInlineImageBytes(hugePhoto, 240)).toEqual({ bytes: 15_000_000, estimated: false });
  });

  it('resolves effective width targets from HTML with largest-width and Original-wins rules', () => {
    const u1 = '/api/v1/mail/drafts/drf_1/attachments/att_1';
    const u2 = '/api/v1/mail/drafts/drf_1/attachments/att_2';
    const u3 = '/api/v1/mail/drafts/drf_1/attachments/att_3';
    const html = [
      `<img class="compose-inline-image" src="${u1}" width="240" alt="">`,
      `<img class="compose-inline-image" src="${u1}" width="480" alt="">`,
      `<img class="compose-inline-image" src="${u2}" style="width: 350px" alt="">`,
      `<img class="compose-inline-image" src="${u2}" alt="">`,
    ].join('');
    const targets = inlineImageWidthTargetsFromHTML(html, new Set([u1, u2, u3]));
    expect(targets.get(u1)).toBe(480);
    expect(targets.get(u2)).toBeNull();
    expect(targets.has(u3)).toBe(false);
  });

  it('computes total messageBytes plus regularEncodedBytes and inlineRawBytes for the 2x raw draft cap', () => {
    const staticURL = '/api/v1/mail/drafts/drf_1/attachments/att_static';
    const gifURL = '/api/v1/mail/drafts/drf_1/attachments/att_gif';
    const html = `<p>Hi</p><img src="${staticURL}" width="240" alt=""><img src="${gifURL}" width="240" alt="">`;
    const result = estimateComposeMessageBytes({
      attachments: [{ sizeBytes: 1000 }],
      inlineImages: [
        { url: staticURL, sizeBytes: 1_000_000, contentType: 'image/jpeg', width: 2000, height: 1500, animated: false },
        { url: gifURL, sizeBytes: 200_000, contentType: 'image/gif', width: 2000, height: 1500, animated: true },
      ],
      uploads: [],
      plain: false,
      bodyHTML: html,
      bodyText: '',
      quoteHTML: '',
    });
    expect(result.hasEstimatedInlineImages).toBe(true);
    expect(result.regularEncodedBytes).toBe(encodedSize(1000) + html.length * 2);
    expect(result.inlineRawBytes).toBe(1_200_000);
    expect(result.messageBytes).toBe(
      encodedSize(1000) + encodedSize(57_600) + encodedSize(200_000) + html.length * 2,
    );

    const plainResult = estimateComposeMessageBytes({
      attachments: [{ sizeBytes: 1000 }],
      inlineImages: [
        { url: staticURL, sizeBytes: 1_000_000, contentType: 'image/jpeg', width: 2000, height: 1500, animated: false },
      ],
      uploads: [],
      plain: true,
      bodyHTML: html,
      bodyText: 'Hi',
      quoteHTML: '',
    });
    expect(plainResult.hasEstimatedInlineImages).toBe(false);
    expect(plainResult.regularEncodedBytes).toBe(encodedSize(1000) + 2);
    expect(plainResult.inlineRawBytes).toBe(0);
    expect(plainResult.messageBytes).toBe(encodedSize(1000) + 2);
  });
});

describe('persistInlineImageSize', () => {
  it('optimistically updates cached preference, coalesces rapid picks, and retries once on 412', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const { queryKey } = preferencesQuery(userID);
    queryClient.setQueryData(queryKey, makePreferences({ mail_inline_image_size: 'large', etag: '"prefs-1"' }));

    let resolveFirst!: (res: { response: Response; data?: Preferences }) => void;
    const calls: { ifMatch?: string; size: string }[] = [];
    const patchPreferences = vi.fn(({ ifMatch, size }: { ifMatch?: string; size: 'small' | 'medium' | 'large' | 'original' }) => {
      calls.push({ ifMatch, size });
      if (calls.length === 1) {
        return new Promise<{ response: Response; data?: Preferences }>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (calls.length === 2) {
        return Promise.resolve({ response: new Response(null, { status: 412 }) });
      }
      // During the 412 retry, the cache must keep the optimistic 'small' pick rather than reverting to 'medium'.
      expect(queryClient.getQueryData<Preferences>(queryKey)?.mail_inline_image_size).toBe('small');
      return Promise.resolve({
        response: new Response(null, { status: 200 }),
        data: makePreferences({ mail_inline_image_size: size, etag: '"prefs-3"' }),
      });
    });
    const getPreferences = vi.fn(async () => ({
      response: new Response(null, { status: 200 }),
      data: makePreferences({ mail_inline_image_size: 'medium', etag: '"prefs-2b"' }),
    }));

    const firstPromise = persistInlineImageSize(queryClient, userID, 'medium', { getPreferences, patchPreferences });
    // Two more rapid picks while the first PATCH is still in flight -> coalesces to 'small'.
    void persistInlineImageSize(queryClient, userID, 'original', { getPreferences, patchPreferences });
    void persistInlineImageSize(queryClient, userID, 'small', { getPreferences, patchPreferences });

    expect(queryClient.getQueryData<Preferences>(queryKey)?.mail_inline_image_size).toBe('small');

    resolveFirst({
      response: new Response(null, { status: 200 }),
      data: makePreferences({ mail_inline_image_size: 'medium', etag: '"prefs-2"' }),
    });
    await firstPromise;

    expect(calls).toEqual([
      { ifMatch: '"prefs-1"', size: 'medium' },
      { ifMatch: '"prefs-2"', size: 'small' },
      { ifMatch: '"prefs-2b"', size: 'small' },
    ]);
    expect(queryClient.getQueryData<Preferences>(queryKey)?.mail_inline_image_size).toBe('small');
    expect(queryClient.getQueryData<Preferences>(queryKey)?.etag).toBe('"prefs-3"');
  });

  it('swallows network failures silently', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_2';
    queryClient.setQueryData(preferencesQuery(userID).queryKey, makePreferences());
    await expect(
      persistInlineImageSize(queryClient, userID, 'small', {
        getPreferences: async () => { throw new Error('offline'); },
        patchPreferences: async () => { throw new Error('offline'); },
      }),
    ).resolves.toBeUndefined();
  });
});
