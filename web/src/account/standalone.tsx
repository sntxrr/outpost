import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { OutpostMark } from '../shell/outpost-mark';

type StandaloneProps =
  | { title: string; loading: true; children?: never; wide?: never }
  | { title: string; loading?: false; children?: ReactNode; wide?: boolean };

// A page outside the signed-in shell. With `loading` it is one centred line,
// the logo beside the title, announced as a status. Otherwise it is a panel
// holding a form, a message or an error.
export function Standalone({ title, children, wide = false, loading = false }: StandaloneProps) {
  useEffect(() => { document.title = title + ' | Outpost'; }, [title]);
  if (loading) {
    return (
      <main className="standalone" data-testid="standalone-shell">
        <div className="standalone-loading" role="status" data-testid="standalone-loading">
          <span className="brand-mark"><OutpostMark size={24} /></span>
          <h1>{title}</h1>
        </div>
      </main>
    );
  }
  return (
    <main className="standalone" data-testid="standalone-shell">
      <section className="standalone-panel" data-wide={wide || undefined} aria-labelledby="standalone-title">
        <span className="brand-mark"><OutpostMark size={38} /></span>
        <h1 id="standalone-title">{title}</h1>
        {children}
      </section>
    </main>
  );
}
