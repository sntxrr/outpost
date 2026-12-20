import { describe, expect, it } from 'vitest';
import { settingsControls, settingsGroups, settingsHashes, settingsSearchText, settingsSection } from './sections';

describe('settings search index', () => {
  it('assigns unique ids, unique hashes, and valid sections to every control', () => {
    const ids = new Set<string>();
    const hashes = new Set<string>();
    for (const control of settingsControls) {
      expect(ids.has(control.id), `duplicate control id ${control.id}`).toBe(false);
      expect(hashes.has(control.hash), `duplicate control hash ${control.hash}`).toBe(false);
      expect(settingsSection(control.section), `unknown section ${control.section}`).toBeDefined();
      expect(settingsHashes.has(control.hash)).toBe(true);
      ids.add(control.id);
      hashes.add(control.hash);
    }
  });

  it('places Connected apps directly below Security under Account and resolves #app-passwords to it', () => {
    const account = settingsGroups.find((group) => group.label === 'Account');
    expect(account?.sections.map((section) => section.id)).toEqual(['profile', 'security', 'connected-apps']);

    const connectedApps = settingsSection('connected-apps');
    expect(connectedApps?.label).toBe('Connected apps');
    expect(connectedApps?.to).toBe('/settings/connected-apps');

    const appPasswords = settingsControls.find((entry) => entry.hash === 'app-passwords');
    expect(appPasswords).toBeDefined();
    expect(appPasswords?.section).toBe('connected-apps');
    expect(settingsSection(appPasswords!.section)?.to).toBe('/settings/connected-apps');
    expect(settingsSearchText(appPasswords!)).toContain('app password');
    expect(settingsSearchText(appPasswords!)).toContain('dav password');
  });

  it.each([
    ['calendar-tasks', 'tasks'],
    ['calendar-birthdays-dav', 'birthdays'],
    ['calendar-birthdays-dav', 'caldav'],
    ['calendar-tasks-dav', 'tasks'],
    ['calendar-tasks-dav', 'other devices'],
    ['calendar-auto-apply-trusted-mail-updates', 'auto-apply'],
    ['calendar-auto-apply-trusted-mail-updates', 'invites'],
    ['calendar-import', 'ics'],
    ['webcal-handler', 'webcal'],
  ])('indexes Calendar control #%s for query %j', (hash, query) => {
    const control = settingsControls.find((entry) => entry.hash === hash);
    expect(control).toBeDefined();
    expect(control?.section).toBe('calendar');
    expect(settingsSearchText(control!)).toContain(query);
  });

  it.each([
    ['mail-views', 'mail views'],
    ['mail-views', 'invites'],
    ['mail-views', 'notifications'],
    ['mail-views', 'newsletters'],
    ['mail-views', 'purchases'],
    ['mail-purchases-shipping', 'shipping'],
    ['mail-purchases-shipping', 'delivery'],
    ['mail-purchases-shipping', 'purchases'],
    ['mail-purchases-reset', 'reset purchases learning'],
    ['mail-purchases-reset', 'purchases'],
    ['mail-vips', 'vip'],
    ['mail-vips', 'manage vips'],
    ['mail-vips', 'vip senders'],
    ['mail-send-checks', 'send checks'],
    ['mail-send-checks', 'forgotten attachment'],
    ['mail-send-checks', 'empty subject'],
    ['mail-suggest-follow-up', 'follow-up'],
    ['mail-suggest-follow-up', 'suggest follow-up'],
    ['remote-images', 'images'],
    ['remote-images', 'senders'],
    ['unsubscribed-lists', 'unsubscribe'],
    ['unsubscribed-lists', 'mailing lists'],
    ['unsubscribed-lists', 'resubscribe'],
  ])('indexes Mail control #%s for query %j', (hash, query) => {
    const control = settingsControls.find((entry) => entry.hash === hash);
    expect(control).toBeDefined();
    expect(control?.section).toBe('mail');
    expect(settingsSearchText(control!)).toContain(query);
  });

  it.each([
    ['mail-followup-notifications', 'follow-up'],
    ['mail-followup-notifications', 'reminders'],
    ['mail-followup-notifications', 'desktop notifications'],
  ])('indexes Notifications control #%s for query %j', (hash, query) => {
    const control = settingsControls.find((entry) => entry.hash === hash);
    expect(control).toBeDefined();
    expect(control?.section).toBe('notifications');
    expect(settingsSearchText(control!)).toContain(query);
  });

  it('indexes Tasks settings section with Stage wording', () => {
    const tasks = settingsSection('tasks');
    expect(tasks?.keywords).toContain('stages');
    expect(tasks?.keywords).not.toContain('columns');
  });

  it('indexes Allow optional external lookups under Security', () => {
    const control = settingsControls.find((entry) => entry.hash === 'external-lookups');
    expect(control).toBeDefined();
    expect(control?.section).toBe('security');
    expect(settingsSearchText(control!)).toContain('external lookups');
    expect(settingsSearchText(control!)).toContain('privacy');
  });
});
