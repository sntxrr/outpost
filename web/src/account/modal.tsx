import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Dialog } from '../components/ui/dialog';

export function ConfirmButton({ children, title, description, confirm, disabled, tone, triggerTone }: {
  children: ReactNode;
  title: string;
  description: ReactNode;
  confirm: () => void;
  disabled?: boolean;
  tone?: 'danger';
  triggerTone?: 'danger';
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="secondary-button"
        data-tone={triggerTone}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {children}
      </button>
      {open && <Dialog title={title} variant="account" phoneForm="sheet" testID="account-confirmation" close={() => setOpen(false)}
        initialFocus={cancel} finalFocus={trigger}>
        <p>{description}</p>
        <div className="account-actions">
          <button ref={cancel} type="button" className="secondary-button" onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" className="primary-button" data-tone={tone} onClick={() => {
            setOpen(false);
            confirm();
          }}>{children}</button>
        </div>
      </Dialog>}
    </>
  );
}
