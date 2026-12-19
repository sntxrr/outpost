/*
 * The interface kit page (/ui-kit): one working example of each shared piece
 * in this folder, so they can be seen and tested in the real shell. It is not
 * linked from the app. The browser tests in web/e2e/ui-kit.e2e.ts drive it.
 */
import { useParams } from '@tanstack/react-router';
import {
  Archive, Bell, CalendarDays, Check, Clock, Columns2, Inbox, Keyboard, List, Menu as MenuIcon, MessageSquare, PanelRight, Reply, ReplyAll, Rows2, Square, Trash2,
} from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ConfirmDialog } from './confirm-dialog';
import { ContextMenu } from './context-menu';
import { DatePicker } from './date-picker';
import { Dialog } from './dialog';
import './dialog.css';
import { EmptyState } from './empty-state';
import { IconButton, IconToolbar } from './icon-button';
import { KeyChips } from './key-chips';
import { Menu, MenuItem, MenuRadioGroup, MenuRadioIndicator, MenuRadioItem, MenuSeparator, MenuTrigger } from './menu';
import { Popover } from './popover';
import { RelativeTime } from './relative-time';
import { SectionLayout, type SectionGroup } from './section-layout';
import { Sheet } from './sheet';
import { SidebarSettingsLink } from './sidebar-settings-link';
import { TimeCombobox } from './time-combobox';
import { showToast } from './toast';
import { clockTimeToMinutes } from '../../lib/clock-time';
import type { TimeFormat } from '../../lib/date-time';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../../lib/overlay-history';
import { PillarBar, PillarSelectionBar, PillarViewSwitcher } from '../../shell/pillar-frame';

const groups: SectionGroup[] = [
  {
    label: 'Feedback',
    sections: [
      { id: 'toasts', label: 'Toasts', icon: Bell, to: '/ui-kit/$section', params: { section: 'toasts' } },
      { id: 'confirm', label: 'Confirm dialog', icon: Trash2, to: '/ui-kit/$section', params: { section: 'confirm' } },
      { id: 'empty', label: 'Empty state', icon: Inbox, to: '/ui-kit/$section', params: { section: 'empty' } },
    ],
  },
  {
    label: 'Surfaces',
    sections: [
      { id: 'menu', label: 'Menu', icon: MenuIcon, to: '/ui-kit/$section', params: { section: 'menu' } },
      { id: 'popover', label: 'Popover', icon: MessageSquare, to: '/ui-kit/$section', params: { section: 'popover' } },
      { id: 'sheet', label: 'Sheet', icon: PanelRight, to: '/ui-kit/$section', params: { section: 'sheet' } },
    ],
  },
  {
    label: 'Controls',
    sections: [
      { id: 'buttons', label: 'Icon buttons', description: 'With key chips', icon: Keyboard, to: '/ui-kit/$section', params: { section: 'buttons' } },
      { id: 'date-time', label: 'Date & time', description: 'DatePicker & TimeCombobox', icon: CalendarDays, to: '/ui-kit/$section', params: { section: 'date-time' } },
      { id: 'time', label: 'Relative time', icon: Clock, to: '/ui-kit/$section', params: { section: 'time' } },
    ],
  },
];

export function UIKit() {
  const section = useParams({ strict: false, select: (params) => (params as { section?: string }).section ?? null });
  return (
    <>
      <header className="workspace-heading"><h1>Interface kit</h1></header>
      <SectionLayout title="Interface kit" home="/ui-kit" current={section} groups={groups}>
        {section === 'toasts' && <ToastDemo />}
        {section === 'confirm' && <ConfirmDemo />}
        {section === 'empty' && <EmptyState icon={Inbox} message="Nothing here yet" detail="Things you add show up here."
          action={<button type="button" className="primary-button">Add something</button>} testID="kit-empty" />}
        {section === 'menu' && <MenuDemo />}
        {section === 'popover' && <PopoverDemo />}
        {section === 'sheet' && <SheetDemo />}
        {section === 'buttons' && <ButtonsDemo />}
        {section === 'date-time' && <DateTimeDemo />}
        {section === 'time' && <TimeDemo />}
        {section === null && <p className="muted">Choose a piece to try it.</p>}
      </SectionLayout>
    </>
  );
}

function ToastDemo() {
  const [count, setCount] = useState(3);
  return (
    <div className="account-actions">
      <p data-testid="kit-count">Items: {count}</p>
      <button type="button" className="secondary-button" onClick={() => {
        setCount((value) => value - 1);
        showToast({ message: 'Item removed', action: { label: 'Undo', run: () => setCount((value) => value + 1) } });
      }}>Remove an item</button>
      <button type="button" className="secondary-button" onClick={() => showToast({ message: 'Saved' })}>Show a notice</button>
      <button type="button" className="secondary-button" onClick={() => showToast({ message: 'Could not save', detail: 'Check your connection and try again.', tone: 'error' })}>
        Show an error
      </button>
    </div>
  );
}

function ConfirmDemo() {
  const [open, setOpen] = useState<'plain' | 'typed' | 'busy' | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  return (
    <div className="account-actions">
      <button type="button" className="secondary-button" onClick={() => setOpen('plain')}>Archive all</button>
      <button type="button" className="secondary-button" onClick={() => setOpen('typed')}>Delete account</button>
      <button type="button" className="secondary-button" onClick={() => { setBusy(true); setOpen('busy'); }}>Busy delete</button>
      <p role="status">{result}</p>
      {open === 'plain' && <ConfirmDialog title="Archive all messages?" message="They stay searchable in Archive." confirmLabel="Archive all"
        onConfirm={() => { setResult('Archived'); setOpen(null); }} close={() => setOpen(null)} />}
      {open === 'typed' && <ConfirmDialog title="Delete this account?" message="Its mail, notes and files are deleted for good." confirmLabel="Delete account"
        destructive typeToConfirm="work" onConfirm={async () => { setResult('Deleted'); }} close={() => setOpen(null)} />}
      {open === 'busy' && (
        <ConfirmDialog
          title="Deleting workspace…"
          message={
            <div className="grid gap-2">
              <p>Please wait until deletion finishes.</p>
              {busy && (
                <button type="button" className="secondary-button w-fit" onClick={() => setBusy(false)}>
                  Finish busy
                </button>
              )}
            </div>
          }
          confirmLabel="Delete workspace"
          destructive
          pending={busy}
          onConfirm={() => { setResult('Finished'); setOpen(null); }}
          close={() => setOpen(null)}
        />
      )}
    </div>
  );
}

function MenuDemo() {
  const [last, setLast] = useState('');
  const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
  const [controlledOpen, setControlledOpen] = useState(false);

  return (
    <div className="grid gap-4">
      <div className="account-actions">
        <Menu
          side="bottom"
          align="start"
          label="Item actions"
          popupProps={{ 'data-testid': 'kit-menu' }}
          trigger={<MenuTrigger className="secondary-button">Open menu</MenuTrigger>}
        >
          <MenuItem className="menu-item" onClick={() => setLast('Rename')}>Rename</MenuItem>
          <MenuItem className="menu-item" onClick={() => setLast('Duplicate')}>Duplicate</MenuItem>
          <MenuSeparator className="menu-separator" />
          <MenuRadioGroup value={density} onValueChange={(next) => setDensity(next as 'comfortable' | 'compact')} aria-label="Density">
            <MenuRadioItem value="comfortable" className="menu-item" closeOnClick>
              <span className="menu-check"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
              Comfortable
            </MenuRadioItem>
            <MenuRadioItem value="compact" className="menu-item" closeOnClick>
              <span className="menu-check"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
              Compact
            </MenuRadioItem>
          </MenuRadioGroup>
          <MenuSeparator className="menu-separator" />
          <MenuItem className="menu-item" data-tone="danger" onClick={() => setLast('Delete')}>Delete</MenuItem>
        </Menu>

        <Menu
          side="bottom"
          align="start"
          label="Controlled menu"
          open={controlledOpen}
          onOpenChange={setControlledOpen}
          popupProps={{ 'data-testid': 'kit-controlled-menu' }}
          trigger={<MenuTrigger className="secondary-button">Controlled menu</MenuTrigger>}
        >
          <MenuItem className="menu-item" onClick={() => setLast('Pin')}>Pin</MenuItem>
          <MenuItem className="menu-item" onClick={() => setLast('Archive')}>Archive</MenuItem>
        </Menu>

        <button type="button" className="secondary-button" onClick={() => setControlledOpen(true)}>
          Open controlled programmatically
        </button>
      </div>

      <ContextMenu
        label="Context actions"
        ignoreTouchEvents={false}
        resolveTarget={(event) => {
          const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-kit-context-item]') : null;
          return target ? { id: 'demo-item', element: target, target: 'demo-item' } : null;
        }}
        actions={[
          { id: 'open', label: 'Open item', onSelect: () => setLast('Context open') },
          { id: 'share', label: 'Share item', onSelect: () => setLast('Context share') },
        ]}
      >
        <div
          data-kit-context-item=""
          data-testid="kit-context-target"
          className="secondary-button inline-flex w-fit"
        >
          Right-click item
        </div>
      </ContextMenu>

      <p role="status" data-testid="kit-menu-status">{last} ({density})</p>
    </div>
  );
}

function PopoverDemo() {
  const slot = useRef<HTMLDivElement>(null);
  const [slotOpen, setSlotOpen] = useState(false);
  return (
    <div className="grid gap-4">
      <Popover label="Snooze until" title="Snooze until" testID="kit-popover"
        trigger={<button type="button" className="secondary-button">Snooze</button>}>
        {(close) => (
          <>
            <button type="button" className="secondary-button" onClick={close}>Tomorrow morning</button>
            <button type="button" className="secondary-button" onClick={close}>Next week</button>
          </>
        )}
      </Popover>
      <div ref={slot} className="secondary-button inline-flex w-fit items-center gap-2" tabIndex={0} role="button" data-testid="kit-slot"
        onClick={() => setSlotOpen(true)} onKeyDown={(event) => { if (event.key === 'Enter') setSlotOpen(true); }}>
        <CalendarDays size={16} aria-hidden="true" /> 10:00 – 11:00, open slot
      </div>
      <Popover label="New event" testID="kit-slot-popover" open={slotOpen} onOpenChange={setSlotOpen}
        anchor={() => slot.current?.getBoundingClientRect()} side="right">
        <label className="account-field">Title<input /></label>
      </Popover>
    </div>
  );
}

function SheetDemo() {
  const [open, setOpen] = useState(false);
  const [pageOpen, setPageOpen] = useState(false);
  const [nativeOpen, setNativeOpen] = useState(false);
  const [nestedOpen, setNestedOpen] = useState(false);
  const [nestedNote, setNestedNote] = useState('');
  const nativeDialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = nativeDialogRef.current;
    if (!dialog) return;
    if (nativeOpen && !dialog.open) {
      dialog.showModal();
    } else if (!nativeOpen && dialog.open) {
      dialog.close();
    }
  }, [nativeOpen]);

  useOverlayHistory({
    open: nativeOpen,
    onClose: () => {
      setNestedOpen(false);
      setNativeOpen(false);
    },
    nativeDialog: true,
  });

  return (
    <div className="grid gap-4">
      <div className="account-actions">
        <button type="button" className="secondary-button" onClick={() => setOpen(true)}>Edit details</button>
        <button type="button" className="secondary-button" onClick={() => setPageOpen(true)}>Open full-screen page</button>
        <button type="button" className="secondary-button" onClick={() => setNativeOpen(true)}>Open modal dialog</button>
      </div>
      {open && (
        <Sheet
          title="Edit details"
          testID="kit-sheet"
          close={() => setOpen(false)}
          footer={(
            <>
              <button type="button" className="secondary-button" onClick={() => setOpen(false)}>Cancel</button>
              <button type="button" className="primary-button" onClick={() => setOpen(false)}>Done</button>
            </>
          )}
        >
          <label className="account-field">Name<input defaultValue="Example" /></label>
          <label className="account-field">Notes<textarea rows={4} /></label>
        </Sheet>
      )}
      {pageOpen && (
        <Dialog
          title="Full-screen page"
          testID="kit-phone-page"
          variant="account"
          phoneForm="page"
          primaryAction={<button type="button" className="primary-button" onClick={() => setPageOpen(false)}>Save</button>}
          close={() => setPageOpen(false)}
        >
          <label className="account-field">Title<input defaultValue="Draft" /></label>
          <label className="account-field">Body<textarea rows={4} /></label>
        </Dialog>
      )}
      {nativeOpen && (
        <dialog
          ref={nativeDialogRef}
          className={`dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
          data-testid="kit-native-modal"
          aria-label="Native modal"
          onCancel={(event) => {
            event.preventDefault();
            setNestedOpen(false);
            setNativeOpen(false);
          }}
        >
          <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
          <header className="dialog-heading">
            <h2>Native modal</h2>
            <button type="button" className="secondary-button" onClick={() => { setNestedOpen(false); setNativeOpen(false); }}>
              Close
            </button>
          </header>
          <div className="account-dialog-content">
            <button type="button" className="secondary-button" onClick={() => setNestedOpen(true)}>
              Open nested sheet
            </button>
            {nestedNote && <p data-testid="kit-nested-note">Saved: {nestedNote}</p>}
          </div>
          {nestedOpen && (
            <Sheet
              title="Nested sheet"
              testID="kit-nested-sheet"
              close={() => setNestedOpen(false)}
              footer={<button type="button" className="primary-button" onClick={() => setNestedOpen(false)}>Apply</button>}
            >
              <label className="account-field">
                Nested note
                <input value={nestedNote} onChange={(event) => setNestedNote(event.target.value)} />
              </label>
            </Sheet>
          )}
        </dialog>
      )}
    </div>
  );
}

function ButtonsDemo() {
  const [last, setLast] = useState('');
  const [view, setView] = useState<'list' | 'split' | 'rows'>('split');
  const [selecting, setSelecting] = useState(false);
  return (
    <div className="grid gap-4">
      <div className="flex" data-testid="kit-toolbar-row">
        <IconToolbar label="Message actions">
          <IconButton icon={Reply} label="Reply" shortcut="r" onClick={() => setLast('Reply')} />
          <IconButton icon={ReplyAll} label="Reply all" shortcut="a" onClick={() => setLast('Reply all')} />
          <IconButton icon={Archive} label="Archive" shortcut="e" onClick={() => setLast('Archive')} />
          <IconButton icon={Trash2} label="Delete" shortcut="#" tone="danger" onClick={() => setLast('Delete')} />
        </IconToolbar>
      </div>
      <div className="flex items-center gap-2">
        <IconButton icon={Square} label="Select" shortcut="g e" onClick={() => setLast('Select')} />
        <span>Search: <KeyChips binding="mod+k" /></span>
      </div>
      <div className="flex flex-wrap items-center gap-2" data-testid="kit-compact-buttons">
        <button type="button" className="primary-button" onClick={() => setLast('Primary')}>Primary</button>
        <button type="button" className="secondary-button" onClick={() => setSelecting((v) => !v)}>
          {selecting ? 'Exit selection' : 'Toggle selection'}
        </button>
      </div>
      <div className="relative rounded-md border border-[var(--border-hairline)]" data-testid="kit-pillar-bar-demo">
        <PillarBar selecting={selecting} data-testid="kit-pillar-bar">
          {selecting ? (
            <PillarSelectionBar count={2} onClear={() => setSelecting(false)} testID="kit-selection-bar">
              <IconButton icon={Archive} label="Archive selected" onClick={() => setLast('Archive selected')} />
            </PillarSelectionBar>
          ) : (
            <>
              <span className="pillar-bar-title">Sample bar</span>
              <div className="pillar-bar-actions">
                <PillarViewSwitcher
                  label="Sample view"
                  mode="icons"
                  value={view}
                  onChange={(next) => { setView(next); setLast(next); }}
                  options={[
                    { id: 'split', label: 'Right split', icon: Columns2 },
                    { id: 'rows', label: 'Bottom split', icon: Rows2 },
                    { id: 'list', label: 'Full list', icon: List },
                  ]}
                />
              </div>
            </>
          )}
        </PillarBar>
      </div>
      <div className="max-w-56" data-testid="kit-sidebar-footer">
        <SidebarSettingsLink to="/settings/mail" label="Mail settings" testID="kit-settings-link" />
      </div>
      <p role="status">{last}</p>
    </div>
  );
}

function DateTimeDemo() {
  const dateLabelId = useId();
  const startId = useId();
  const endId = useId();
  const popoverTimeId = useId();
  const dialogTimeId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [clockFormat, setClockFormat] = useState<TimeFormat>('12h');
  const [date, setDate] = useState('2026-12-15');
  const [startTime, setStartTime] = useState('14:00');
  const [endTime, setEndTime] = useState('15:00');
  const [popoverTime, setPopoverTime] = useState('09:30:15');
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [dialogTime, setDialogTime] = useState('11:00');
  const [dialogOpen, setDialogOpen] = useState(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (dialogOpen && !dialog.open) {
      dialog.showModal();
    } else if (!dialogOpen && dialog.open) {
      dialog.close();
    }
  }, [dialogOpen]);

  const startMinutes = clockTimeToMinutes(startTime);
  const endMinutes = clockTimeToMinutes(endTime, { allowMidnightEnd: true });
  const endOrderError =
    startMinutes !== undefined && endMinutes !== undefined && endMinutes <= startMinutes
      ? 'End time must be after start time.'
      : '';

  return (
    <div className="grid max-w-md gap-4">
      <div className="account-actions" role="group" aria-label="Clock format">
        <button
          type="button"
          className="secondary-button"
          aria-pressed={clockFormat === '12h'}
          data-testid="kit-clock-12h"
          onClick={() => setClockFormat('12h')}
        >
          12-hour
        </button>
        <button
          type="button"
          className="secondary-button"
          aria-pressed={clockFormat === '24h'}
          data-testid="kit-clock-24h"
          onClick={() => setClockFormat('24h')}
        >
          24-hour
        </button>
      </div>

      <div className="account-field">
        <span id={dateLabelId}>Date</span>
        <DatePicker
          value={date}
          onChange={setDate}
          labelledBy={dateLabelId}
          today="2026-12-12"
          presets
          allowClear
          testID="kit-date-picker"
          clearTestID="kit-date-picker-clear"
        />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="account-field">
          <label htmlFor={startId}>Start time</label>
          <TimeCombobox
            id={startId}
            popupLabel="Start time options"
            value={startTime}
            onChange={setStartTime}
            timeFormat={clockFormat}
            stepMinutes={30}
            required
            testID="kit-time-start"
          />
        </div>
        <div className="account-field">
          <label htmlFor={endId}>End time</label>
          <TimeCombobox
            id={endId}
            popupLabel="End time options"
            value={endTime}
            onChange={setEndTime}
            timeFormat={clockFormat}
            stepMinutes={15}
            referenceMinutes={startMinutes}
            showDuration
            allowMidnightEnd
            error={endOrderError || undefined}
            required
            testID="kit-time-end"
          />
        </div>
      </div>

      <div className="account-actions">
        <Popover
          label="Quick schedule"
          title="Quick schedule"
          open={popoverOpen}
          onOpenChange={setPopoverOpen}
          testID="kit-time-popover"
          trigger={
            <button type="button" className="secondary-button w-fit" data-testid="kit-time-popover-trigger">
              Time inside popover
            </button>
          }
        >
          <div className="account-field">
            <label htmlFor={popoverTimeId}>Exact time</label>
            <TimeCombobox
              id={popoverTimeId}
              popupLabel="Exact time options"
              value={popoverTime}
              onChange={setPopoverTime}
              timeFormat={clockFormat}
              allowClear
              size="compact"
              testID="kit-time-popover-input"
            />
          </div>
        </Popover>

        <button
          type="button"
          className="secondary-button w-fit"
          data-testid="kit-time-dialog-trigger"
          onClick={() => setDialogOpen(true)}
        >
          Time inside modal dialog
        </button>
      </div>

      {dialogOpen && (
        <dialog
          ref={dialogRef}
          className="dialog"
          data-testid="kit-time-dialog"
          aria-label="Schedule time"
          onCancel={(event) => {
            event.preventDefault();
            setDialogOpen(false);
          }}
        >
          <header className="dialog-heading">
            <h2>Schedule time</h2>
            <button type="button" className="secondary-button" onClick={() => setDialogOpen(false)}>
              Close
            </button>
          </header>
          <div className="account-dialog-content">
            <div className="account-field">
              <label htmlFor={dialogTimeId}>Dialog time</label>
              <TimeCombobox
                id={dialogTimeId}
                popupLabel="Dialog time options"
                value={dialogTime}
                onChange={setDialogTime}
                timeFormat={clockFormat}
                size="compact"
                testID="kit-time-dialog-input"
              />
            </div>
          </div>
        </dialog>
      )}

      <p role="status" className="muted" data-testid="kit-date-time-summary">
        {date || 'none'} | {startTime || 'none'} | {endTime || 'none'} | {popoverTime || 'none'} | {dialogTime || 'none'}
      </p>
    </div>
  );
}

function TimeDemo() {
  const [mounted] = useState(() => Date.now());
  return (
    <ul className="grid gap-2">
      <li>Just now: <RelativeTime value={mounted} /></li>
      <li>Earlier: <RelativeTime value={mounted - 5 * 60_000} /></li>
      <li>Last year: <RelativeTime value="2025-01-04T09:30:00Z" /></li>
    </ul>
  );
}
