import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, Copy, Ellipsis, Mail, Pencil, Phone } from 'lucide-react';
import { useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { apiClient } from '../api/client';
import { useExternalLookupsAllowed } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuLinkItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { showToast } from '../components/ui/toast';
import {
  formatLongDate,
  resolveDateTimePrefs,
  useDateTimePreferences,
  type DateTimePrefsInput,
} from '../lib/date-time';
import { formatRecipient } from '../mail/compose/recipient-suggestions';
import { openCompose } from '../mail/compose/store';
import { PillarBar } from '../shell/pillar-frame';
import { AddToTasksMenu } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { ContactGroupChips } from './contact-groups';
import { RecentMail } from './contact-mail';
import { ContactMailVIPToggle } from './contact-mail-vip';
import { avatarLook, displayName } from './contact-list';
import { ContactAvatar } from './contact-photo';

type Card = components['schemas']['ContactOutputBody'];
type Detail = components['schemas']['Detail'];
type DetailChoice = Detail['kind'] | 'X-ABDATE';

export const detailNames: Record<DetailChoice, string> = {
  EMAIL: 'Email', TEL: 'Phone', ADR: 'Address', URL: 'Website', BDAY: 'Birthday',
  ANNIVERSARY: 'Anniversary', 'X-ABDATE': 'Other important date', IMPP: 'Instant messaging', 'X-SOCIALPROFILE': 'Social profile',
  NOTE: 'Note', TITLE: 'Job title', NICKNAME: 'Nickname',
};

const fieldOrder: Detail['kind'][] = ['EMAIL', 'TEL', 'ADR', 'URL'];

export function detailName(detail: Detail) {
  return detailNames[detail.other_date ? 'X-ABDATE' : detail.kind];
}

export const addressFields = [
  ['street', 'Street address'],
  ['extended', 'Apartment or suite'],
  ['po_box', 'PO box'],
  ['locality', 'City'],
  ['region', 'State or region'],
  ['postal_code', 'Postal code'],
  ['country', 'Country'],
] as const;

function addressText(detail: Detail) {
  return addressFields.map(([field]) => detail.address?.[field]).filter(Boolean).join('\n');
}

function validAddress(value: string) {
  const address = value.trim();
  return address.includes('@') && !/[\u0000-\u001f\u007f]/.test(address) ? address : '';
}

function phoneHref(value: string) {
  const number = value.replace(/^tel:/i, '').replace(/[^\d+*#,;a-z]/gi, '');
  return number ? 'tel:' + number : '';
}

function webHref(value: string) {
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(value) ? value : 'https://' + value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
  } catch {
    return '';
  }
}

// Dates come as 1815-12-10, 18151210 or --1210 (no year).
function dateText(value: string, prefs?: DateTimePrefsInput) {
  const match = /^(\d{4}|--)-?(\d{2})-?(\d{2})$/.exec(value.trim());
  if (!match) return value;
  const [, year, month, day] = match;
  const numericYear = year === '--' ? 2000 : Number(year);
  const numericMonth = Number(month);
  const numericDay = Number(day);
  const date = new Date(Date.UTC(numericYear, numericMonth - 1, numericDay));
  if (
    Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== numericYear
    || date.getUTCMonth() !== numericMonth - 1
    || date.getUTCDate() !== numericDay
  ) {
    return value;
  }
  if (year !== '--') {
    return formatLongDate(`${year}-${month}-${day}`, prefs) || value;
  }
  const resolved = resolveDateTimePrefs(prefs);
  if (resolved.dateFormat === 'ymd') {
    return `${month}-${day}`;
  }
  if (resolved.dateFormat === 'auto') {
    return new Intl.DateTimeFormat(resolved.locale, { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(date);
  }
  const monthLabel = new Intl.DateTimeFormat(resolved.locale, { month: 'long', timeZone: 'UTC' }).format(date);
  return resolved.dateFormat === 'dmy' ? `${numericDay} ${monthLabel}` : `${monthLabel} ${numericDay}`;
}

function compose(address: string, name: string) {
  openCompose({ to: [formatRecipient({ name, address })] });
}

// What a field shows, and what its copy button copies.
export function formatContactFieldValue(
  detail: Detail,
  name: string,
  dateTimePrefs?: DateTimePrefsInput,
  externalLookupsAllowed = true,
): { node: ReactNode; text: string } {
  if (detail.address) {
    const text = addressText(detail);
    return {
      text,
      node: externalLookupsAllowed
        ? <a className="contact-link" href={'https://www.openstreetmap.org/search?query=' + encodeURIComponent(text.replaceAll('\n', ', '))}
            target="_blank" rel="noreferrer">{text}</a>
        : text,
    };
  }
  const text = detail.value;
  switch (detail.kind) {
    case 'EMAIL': {
      const address = validAddress(text);
      return {
        text,
        node: address
          ? <button type="button" className="contact-link" title={'Write to ' + address} onClick={() => compose(address, name)}>{text}</button>
          : text,
      };
    }
    case 'TEL': {
      const display = text.replace(/^tel:/i, '');
      const href = phoneHref(text);
      return { text: display, node: href ? <a className="contact-link" href={href}>{display}</a> : display };
    }
    case 'URL':
    case 'X-SOCIALPROFILE': {
      const href = webHref(text);
      return { text, node: href ? <a className="contact-link" href={href} target="_blank" rel="noreferrer">{text}</a> : text };
    }
    case 'BDAY':
    case 'ANNIVERSARY':
      return { text, node: dateText(text, dateTimePrefs) };
    default:
      return { text, node: text };
  }
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    showToast({ message: `Copied ${what.toLowerCase()}` });
  } catch {
    showToast({ message: 'Could not copy', detail: 'The browser did not allow it.', tone: 'error' });
  }
}

// QuickAction reaches a person in one click. With several addresses or
// numbers it asks which.
function QuickAction({ icon: Icon, label, choices, act }: {
  icon: typeof Mail; label: string;
  choices: { label: string; value: string; href?: string }[];
  act: (value: string) => void;
}) {
  const content = <><Icon size={16} strokeWidth={1.5} aria-hidden="true" /><span>{label}</span></>;
  const only = choices.length === 1 ? choices[0] : undefined;
  if (only) {
    return only.href
      ? <Tip side="bottom" label={only.value}><a className="contact-quick-action" href={only.href}>{content}</a></Tip>
      : <Tip side="bottom" label={only.value}><button type="button" className="contact-quick-action" onClick={() => act(only.value)}>{content}</button></Tip>;
  }
  return (
    <Menu side="bottom" align="start" trigger={<Tip side="bottom" label={label}><MenuTrigger className="contact-quick-action">{content}</MenuTrigger></Tip>}>
      {choices.map((choice, index) => choice.href
        ? <MenuLinkItem key={index} className="menu-item" href={choice.href}>{choice.label}</MenuLinkItem>
        : <MenuItem key={index} className="menu-item" onClick={() => act(choice.value)}>{choice.label}</MenuItem>)}
    </Menu>
  );
}

export function ContactCard({ userID, card, readOnly, busy, trashed = false, back, editShortcut, barReplaced, detailRef, staleNotice, edit, remove, move }: {
  userID: string;
  card: Card;
  readOnly: boolean;
  busy: boolean;
  trashed?: boolean;
  back?: () => void;
  editShortcut?: string;
  barReplaced?: boolean;
  detailRef?: Ref<HTMLDivElement>;
  staleNotice?: ReactNode;
  edit: () => void;
  remove: () => void;
  /** Moves the Contact to another Address Book; absent when there is none. */
  move?: () => void;
}) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const externalLookupsAllowed = useExternalLookupsAllowed(userID);
  const name = displayName(card);
  const more = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<'vcard' | 'groups'>();
  const details = card.details ?? [];
  const choice = (detail: Detail, value: string) => detail.label ? `${value} · ${detail.label}` : value;
  const emails = details.flatMap((detail) => {
    const address = detail.kind === 'EMAIL' ? validAddress(detail.value) : '';
    return address ? [{ label: choice(detail, address), value: address }] : [];
  });
  const phones = details.flatMap((detail) => {
    const href = detail.kind === 'TEL' ? phoneHref(detail.value) : '';
    const display = detail.value.replace(/^tel:/i, '');
    return href ? [{ label: choice(detail, display), value: display, href }] : [];
  });
  // Fields group by type: every email, then phones, addresses and websites, then the rest as entered.
  const fields = details.filter(({ kind }) => kind !== 'NOTE')
    .map((detail, index) => ({ detail, index, rank: fieldOrder.indexOf(detail.kind) }))
    .sort((a, b) => (a.rank < 0 ? fieldOrder.length : a.rank) - (b.rank < 0 ? fieldOrder.length : b.rank) || a.index - b.index)
    .map(({ detail }) => detail);
  const notes = details.filter(({ kind, value }) => kind === 'NOTE' && value);
  const subtitle = [card.organization !== name && card.organization, card.department].filter(Boolean).join(' · ');
  return (
    <article className="contact-card-pane" aria-labelledby="contact-card-name">
      <PillarBar className="contacts-detail-bar" replaced={barReplaced}>
        {back && <IconButton icon={ChevronLeft} label="Back to Contacts" className="contacts-back" disabled={busy} onClick={back} />}
        <div className="pillar-bar-actions">
          {!readOnly && <IconButton icon={Pencil} label="Edit" shortcut={editShortcut} disabled={busy} onClick={edit} />}
          <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton ref={more} icon={Ellipsis} label="Actions for this contact" />} />}>
            <MenuLinkItem className="menu-item" href={`/api/v1/contacts/${card.id}/export`} download>Export vCard</MenuLinkItem>
            <MenuItem className="menu-item" onClick={() => setDialog('vcard')}>View raw vCard</MenuItem>
            {!readOnly && <MenuItem className="menu-item" disabled={busy} onClick={() => setDialog('groups')}>Add to group…</MenuItem>}
            {move && <MenuItem className="menu-item" disabled={busy} onClick={move}>Move to address book…</MenuItem>}
            {!readOnly && <>
              <MenuSeparator className="menu-separator" />
              <MenuItem className="menu-item" data-tone="danger" disabled={busy} onClick={remove}>Move to Trash</MenuItem>
            </>}
          </Menu>
        </div>
      </PillarBar>
      <div className="contacts-detail-body" ref={detailRef}>
        {staleNotice}
        <div className="contact-card">
          <header className="contact-card-head">
            <ContactAvatar src={card.photo_url} size={88} label="Contact photo" {...avatarLook(card.id, name)} />
            <div className="contact-card-title">
              <h2 id="contact-card-name">{name}</h2>
              {subtitle && <p>{subtitle}</p>}
            </div>
          </header>
          <div className="contact-quick-actions">
            {emails.length > 0 && <QuickAction icon={Mail} label="Email" choices={emails} act={(address) => compose(address, name)} />}
            {phones.length > 0 && <QuickAction icon={Phone} label="Call" choices={phones} act={() => undefined} />}
            <AddToTasksMenu
              userID={userID}
              target={{ kind: 'contact', id: card.id, title: name }}
              variant="contact-action"
              side="bottom"
              align="start"
              testID="contact-add-to-tasks"
            />
            {!trashed && (
              <ContactMailVIPToggle
                key={'vip:' + card.id}
                userID={userID}
                contactID={card.id}
                contactName={name}
                disabled={busy}
              />
            )}
          </div>
          <ContactGroupChips key={card.id} scope={{ userID, bookID: card.address_book_id }} contactID={card.id} readOnly={readOnly}
            assigning={dialog === 'groups'} doneAssigning={() => setDialog(undefined)} finalFocus={more} />
          {fields.length > 0 && <dl className="contact-fields">{fields.map((detail) => {
            const label = detailName(detail);
            const { node, text } = formatContactFieldValue(detail, name, dateTimePrefs, externalLookupsAllowed);
            return (
              <div key={detail.line} className="contact-field">
                <dt>{label}{detail.label && <span> · {detail.label}</span>}</dt>
                <dd>
                  <span className="contact-field-value">{node}</span>
                  <IconButton icon={Copy} className="contact-copy" label={'Copy ' + label.toLowerCase()} onClick={() => void copy(text, label)} />
                </dd>
              </div>
            );
          })}</dl>}
          {notes.length > 0 && (
            <section className="contact-notes" aria-label="Notes">
              <h3>Notes</h3>
              {notes.map((note) => <p key={note.line}>{note.value}</p>)}
            </section>
          )}
          <LinkedTasksList
            key={'tasks:' + card.id}
            userID={userID}
            kind="contact"
            targetID={card.id}
            contactName={name}
            hideWhenEmpty={false}
            emptyText="No linked tasks."
            testID="contact-linked-tasks"
            headerAction={
              <AddToTasksMenu
                userID={userID}
                target={{ kind: 'contact', id: card.id, title: name }}
                variant="compact"
                testID="contact-tasks-add-to-tasks"
              />
            }
          />
          <RecentMail key={'mail:' + card.id} userID={userID} name={name}
            emails={details.flatMap(({ kind, value }) => kind === 'EMAIL' ? [value.replace(/^mailto:/i, '')] : [])} />
        </div>
      </div>
      {dialog === 'vcard' && <RawVCardDialog userID={userID} contactID={card.id} finalFocus={more} close={() => setDialog(undefined)} />}
    </article>
  );
}

export function RawVCardDialog({ userID, contactID, finalFocus, close }: {
  userID: string; contactID: string; finalFocus?: RefObject<HTMLElement | null>; close: () => void;
}) {
  const source = useQuery({
    queryKey: ['contacts', userID, 'vcard', contactID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/contacts/{id}/vcard', {
      params: { path: { id: contactID } }, signal,
    })),
    gcTime: 0,
  });
  return (
    <Dialog title="Raw vCard" testID="contact-vcard-dialog" finalFocus={finalFocus} close={close}>
      <div className="contact-vcard-body">
        {source.isPending && <p role="status">Loading vCard…</p>}
        {source.isError && <p role="alert">{source.error.message}</p>}
        {source.isSuccess && <pre role="region" aria-label="vCard source" tabIndex={0}><code>{source.data.vcard}</code></pre>}
      </div>
    </Dialog>
  );
}
