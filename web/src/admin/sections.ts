import { Archive, CalendarSync, Gauge, HardDrive, ListChecks, Logs, Mail, ScrollText, Settings2, ShieldCheck, Sparkles, UsersRound, type LucideIcon } from 'lucide-react';

/*
 * The Admin sections, in the order the section list shows them. `wide` pages
 * (tables and dashboards) use the full width; settings pages sit in a ~720px
 * column.
 */

export type AdminPath =
  | '/admin/users'
  | '/admin/system'
  | '/admin/jobs'
  | '/admin/logs'
  | '/admin/backups'
  | '/admin/audit'
  | '/admin/general'
  | '/admin/sign-in'
  | '/admin/connected-accounts'
  | '/admin/storage'
  | '/admin/email'
  | '/admin/ai';

export interface AdminSection {
  id: string;
  label: string;
  icon: LucideIcon;
  to: AdminPath;
  wide?: boolean;
}

export const adminGroups: { label: string; sections: AdminSection[] }[] = [
  {
    label: 'People',
    sections: [
      { id: 'users', label: 'Users & invites', icon: UsersRound, to: '/admin/users', wide: true },
    ],
  },
  {
    label: 'Server',
    sections: [
      { id: 'system', label: 'Overview', icon: Gauge, to: '/admin/system', wide: true },
      { id: 'jobs', label: 'Background jobs', icon: ListChecks, to: '/admin/jobs', wide: true },
      { id: 'logs', label: 'Logs', icon: Logs, to: '/admin/logs', wide: true },
      { id: 'backups', label: 'Backups', icon: Archive, to: '/admin/backups', wide: true },
      { id: 'audit', label: 'Audit log', icon: ScrollText, to: '/admin/audit', wide: true },
    ],
  },
  {
    label: 'Settings',
    sections: [
      { id: 'general', label: 'General', icon: Settings2, to: '/admin/general' },
      { id: 'sign-in', label: 'Sign-in & security', icon: ShieldCheck, to: '/admin/sign-in' },
      { id: 'connected-accounts', label: 'Connected accounts', icon: CalendarSync, to: '/admin/connected-accounts' },
      { id: 'storage', label: 'Storage', icon: HardDrive, to: '/admin/storage' },
      { id: 'email', label: 'Email delivery', icon: Mail, to: '/admin/email' },
      { id: 'ai', label: 'AI', icon: Sparkles, to: '/admin/ai' },
    ],
  },
];

export const adminSections = adminGroups.flatMap((group) => group.sections);

/** The section an Admin path belongs to, or null for the section list. */
export function adminSectionFor(pathname: string) {
  const path = pathname.replace(/\/+$/, '');
  if (path === '/admin') return null;
  return adminSections.find((section) => path === section.to || path.startsWith(section.to + '/')) ?? null;
}

/** Addresses from before the sections were grouped, and where they open now. */
export const adminRedirects: Record<string, AdminPath> = {
  '/admin/invites': '/admin/users',
  '/admin/oidc': '/admin/sign-in',
  '/admin/smtp': '/admin/email',
};
