import { resetComposerBus, subscribeComposerRequests, type ComposerSeed } from './composer-bus';
import {
  buildOutpostOpenUrl,
  closeAllOverlayDetails,
  getOverlayDetailStack,
  isWave1BuiltApp,
  openInAppLink,
  parseOutpostLink,
  popOverlayDetail,
  resetLinkRouter,
  updateOverlayDetailStatus,
} from './link-router';

describe('in-app link-router parser & dispatcher', () => {
  afterEach(() => {
    resetLinkRouter();
    resetComposerBus();
  });

  it('parses canonical com.tumbleweedlabs.outpost://open?path=... and .dev deep links and round-trips cleanly', () => {
    const emailThread = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
    );
    expect(emailThread).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl: 'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
      target: {
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_42',
        canonicalPath: '/mail/threads/thr_42',
      },
    });
    if (emailThread?.type === 'workspace-item') {
      expect(buildOutpostOpenUrl(emailThread.target)).toBe(
        'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_42',
      );
    }

    const devEmailMsg = parseOutpostLink(
      'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fmessages%2Fmsg_99%3Fmid%3Dabc%2540example.test%26account_id%3Dacc_1',
    );
    expect(devEmailMsg).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl:
        'com.tumbleweedlabs.outpost.dev://open?path=%2Fmail%2Fmessages%2Fmsg_99%3Fmid%3Dabc%2540example.test%26account_id%3Dacc_1',
      target: {
        kind: 'email-message',
        appId: 'email',
        id: 'msg_99',
        messageIdHeader: 'abc@example.test',
        accountId: 'acc_1',
        canonicalPath: '/mail/messages/msg_99?mid=abc%40example.test&account_id=acc_1',
      },
    });

    const contact = parseOutpostLink(
      'com.tumbleweedlabs.outpost://open?path=%2Fcontacts%2Fcnt_77%3Faddress_book_id%3Dab_2',
    );
    expect(contact).toEqual({
      type: 'workspace-item',
      built: true,
      rawUrl: 'com.tumbleweedlabs.outpost://open?path=%2Fcontacts%2Fcnt_77%3Faddress_book_id%3Dab_2',
      target: {
        kind: 'contact',
        appId: 'contacts',
        id: 'cnt_77',
        addressBookId: 'ab_2',
        canonicalPath: '/contacts/cnt_77?address_book_id=ab_2',
      },
    });
  });

  it('parses outpost-item:// Item Links and relative Workspace paths, classifying Wave 2/3 Apps as unbuilt', () => {
    expect(isWave1BuiltApp('email')).toBe(true);
    expect(isWave1BuiltApp('contacts')).toBe(true);
    expect(isWave1BuiltApp('tasks')).toBe(false);
    expect(isWave1BuiltApp('calendar')).toBe(false);
    expect(isWave1BuiltApp('notes')).toBe(false);
    expect(isWave1BuiltApp('drive')).toBe(false);

    const contactItem = parseOutpostLink('outpost-item://contact/cnt_42', { label: 'Alice Chen' });
    expect(contactItem).toMatchObject({
      type: 'workspace-item',
      built: true,
      target: {
        kind: 'contact',
        appId: 'contacts',
        id: 'cnt_42',
        label: 'Alice Chen',
      },
    });

    const unbuiltCases = [
      { uri: 'outpost-item://task/T-01', kind: 'task', appId: 'tasks', id: 'T-01' },
      {
        uri: 'outpost-item://event/evt_12?uid=standup%40example.test&date=2026-12-19',
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_12',
      },
      { uri: 'outpost-item://note/note_8', kind: 'note', appId: 'notes', id: 'note_8' },
      { uri: 'outpost-item://file/drv_5', kind: 'drive-file', appId: 'drive', id: 'drv_5' },
      {
        uri: 'com.tumbleweedlabs.outpost://open?path=%2Ftasks%2FT-99',
        kind: 'task',
        appId: 'tasks',
        id: 'T-99',
      },
      { uri: '/drive/files/file_33', kind: 'drive-file', appId: 'drive', id: 'file_33' },
    ] as const;

    for (const tc of unbuiltCases) {
      const parsed = parseOutpostLink(tc.uri);
      expect(parsed).toMatchObject({
        type: 'workspace-item',
        built: false,
        target: { kind: tc.kind, appId: tc.appId, id: tc.id },
      });
    }
  });

  it('rejects dangerous and unknown schemes safely without throwing', () => {
    for (const bad of [
      '',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'https://evil.example.test/phish',
      'com.tumbleweedlabs.outpost://open',
      'com.tumbleweedlabs.outpost://open?path=%2Funknown%2F123',
      'outpost-item://unknown/123',
      'outpost-item://contact/',
    ]) {
      expect(parseOutpostLink(bad)).toBeNull();
      expect(openInAppLink(bad)).toEqual({ handled: false, reason: 'invalid_link' });
    }
  });

  it('dispatches mailto: links directly to composer-bus without pushing an overlay', () => {
    const seeds: ComposerSeed[] = [];
    const unsubscribe = subscribeComposerRequests((req) => seeds.push(req.seed));

    const result = openInAppLink('mailto:team@example.test?subject=Hello');
    expect(result).toMatchObject({
      handled: true,
      action: 'composer',
      seed: {
        mode: 'new',
        to: [{ email: 'team@example.test' }],
        subject: 'Hello',
        source: 'mailto',
      },
    });
    expect(seeds).toHaveLength(1);
    expect(getOverlayDetailStack()).toHaveLength(0);

    unsubscribe();
  });

  it('stacks nested built item links, supports graceful status updates, unwinds one at a time, and refuses unbuilt targets', () => {
    const first = openInAppLink('com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_1');
    expect(first.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(1);

    const second = openInAppLink('outpost-item://contact/cnt_2', { label: 'Maya Lin' });
    expect(second.handled).toBe(true);
    expect(getOverlayDetailStack()).toHaveLength(2);

    // Unbuilt Wave 2/3 link does NOT push a broken overlay.
    const unbuilt = openInAppLink('outpost-item://task/T-05', { label: 'Ship Wave 1' });
    expect(unbuilt).toMatchObject({
      handled: false,
      reason: 'unbuilt_app',
      target: { kind: 'task', appId: 'tasks', id: 'T-05' },
    });
    expect(getOverlayDetailStack()).toHaveLength(2);

    // Update top entry status gracefully (e.g. moved / trashed / deleted / offline).
    const topId = getOverlayDetailStack()[1]!.entryId;
    updateOverlayDetailStatus(topId, { status: 'trashed', message: 'Moved to Trash' });
    expect(getOverlayDetailStack()[1]?.status).toBe('trashed');
    expect(getOverlayDetailStack()[1]?.statusMessage).toBe('Moved to Trash');

    // Unwind one at a time.
    const poppedSecond = popOverlayDetail();
    expect(poppedSecond?.target.id).toBe('cnt_2');
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target.id).toBe('thr_1');

    const poppedFirst = popOverlayDetail();
    expect(poppedFirst?.target.id).toBe('thr_1');
    expect(getOverlayDetailStack()).toHaveLength(0);

    // closeAll clears multi-item stack cleanly.
    openInAppLink('/mail/messages/msg_a');
    openInAppLink('/contacts/cnt_b');
    expect(getOverlayDetailStack()).toHaveLength(2);
    closeAllOverlayDetails();
    expect(getOverlayDetailStack()).toHaveLength(0);
  });
});
