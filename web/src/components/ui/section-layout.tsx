/*
 * SectionLayout: a settings-style page with a grouped list of sections, each
 * at its own route.
 *
 * On desktop the list sits beside the open section. At phone width the list
 * is the first screen; choosing a section opens it full width with a back
 * link to the list.
 *
 *   <SectionLayout title="User Settings" home="/settings" current={sectionID}
 *     groups={[
 *       { label: 'Account', sections: [
 *         { id: 'profile', label: 'Profile', icon: User, to: '/settings/profile' },
 *         { id: 'security', label: 'Security', icon: Shield, to: '/settings/security' },
 *       ] },
 *     ]}>
 *     <Outlet />
 *   </SectionLayout>
 *
 * `current` is the id of the section being shown, or null on the list route
 * itself (`home`). On desktop, the list route shows `children` too, so
 * render a default section or a short prompt there, and name it in `fallback`
 * so the desktop list marks it. Links use `to` and
 * optional `params`/`search` as TanStack Router links do, and the current
 * section is marked with aria-current. `description` adds a second line to a
 * list entry.
 */
import { Link, type LinkProps } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import './section-layout.css';

export interface SectionEntry {
  id: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  to: LinkProps['to'];
  params?: LinkProps['params'];
  search?: LinkProps['search'];
}

export interface SectionGroup {
  label?: string;
  sections: SectionEntry[];
}

export function SectionLayout({ title, home, current, fallback, groups, children, testID = 'section-layout', fitViewport = false }: {
  title: string;
  home: LinkProps['to'];
  current: string | null;
  /** The section the list route shows on desktop. */
  fallback?: string;
  groups: SectionGroup[];
  children: ReactNode;
  testID?: string;
  /** Lock the layout to the viewport height so an inner pane owns vertical scrolling. */
  fitViewport?: boolean;
}) {
  const section = groups.flatMap((group) => group.sections).find((entry) => entry.id === current);
  return (
    <div className="section-layout" data-view={section ? 'section' : 'list'}
      data-fit-viewport={fitViewport ? 'true' : undefined} data-testid={testID}>
      <nav className="section-layout-nav" aria-label={title + ' sections'}>
        <div className="section-layout-nav-list">
          {groups.map((group, index) => (
            <section className="section-layout-group" key={group.label ?? index} aria-label={group.label}>
              {group.label && <h2 className="section-layout-group-label">{group.label}</h2>}
              <ul>
                {group.sections.map((entry) => {
                  const Icon = entry.icon;
                  return (
                    <li key={entry.id}>
                      <Link to={entry.to} params={entry.params} search={entry.search} className="section-layout-link"
                        aria-current={entry.id === current ? 'page' : undefined}
                        data-fallback={!current && entry.id === fallback ? 'true' : undefined}>
                        {Icon && <Icon size={17} aria-hidden="true" />}
                        <span className="section-layout-link-text">
                          <span>{entry.label}</span>
                          {entry.description && <small>{entry.description}</small>}
                        </span>
                        <ChevronRight className="section-layout-chevron" size={16} aria-hidden="true" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </nav>
      <div className="section-layout-content">
        {section && (
          <Link to={home} className="section-layout-back" data-testid="section-back">
            <ChevronLeft size={17} aria-hidden="true" />{title}
          </Link>
        )}
        {children}
      </div>
    </div>
  );
}
