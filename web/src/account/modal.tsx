import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Dialog } from '../components/ui/dialog';

export function ConfirmButton({ children, title, description, confirm, disabled }: {
  children: ReactNode; title: string; description: ReactNode; confirm: () => void; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={trigger} type="button" className="secondary-button" disabled={disabled} onClick={() => setOpen(true)}>{children}</button>
      {open && <Dialog title={title} variant="account" phoneForm="sheet" testID="account-confirmation" close={() => setOpen(false)}
        initialFocus={cancel} finalFocus={trigger}>
        <p>{description}</p>
        <div className="account-actions">
          <button ref={cancel} type="button" className="secondary-button" onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" className="primary-button" onClick={() => {
            setOpen(false);
            confirm();
          }}>{children}</button>
        </div>
      </Dialog>}
    </>
  );
}
