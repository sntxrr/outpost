import { syntheticMailThreads } from './mail';
import type {
  SyntheticContact,
  SyntheticUserProfile,
  SyntheticWorkspaceSummary,
} from './types';

export const syntheticUser: SyntheticUserProfile = {
  id: 'usr_0192a4c0-0000-7000-8000-000000000001',
  workspace_id: 'wsp_northstar_studio',
  display_name: 'Maya Lin',
  username: 'maya',
  email: 'maya@northstar.studio',
  is_admin: true,
  status: 'active',
  instance_label: 'outpost.northstar.studio',
};

export const syntheticContacts: readonly SyntheticContact[] = [
  {
    id: 'cnt_0192a900-0001-7000-8000-000000000001',
    display_name: 'Devon Brooks',
    first_name: 'Devon',
    last_name: 'Brooks',
    email: 'devon@northstar.studio',
    phone: '+1 (206) 555-0142',
    organization: 'Northstar Studio',
    department: 'Product Design',
  },
  {
    id: 'cnt_0192a900-0002-7000-8000-000000000002',
    display_name: 'Hannah Cho',
    first_name: 'Hannah',
    last_name: 'Cho',
    email: 'hannah@northstar.studio',
    phone: '+1 (206) 555-0188',
    organization: 'Northstar Studio',
    department: 'Print & Production',
  },
  {
    id: 'cnt_0192a900-0003-7000-8000-000000000003',
    display_name: 'Sam Patel',
    first_name: 'Sam',
    last_name: 'Patel',
    email: 'sam@northstar.studio',
    phone: '+1 (206) 555-0194',
    organization: 'Northstar Studio',
    department: 'Infrastructure',
  },
  {
    id: 'cnt_0192a900-0004-7000-8000-000000000004',
    display_name: 'Claire Moreau',
    first_name: 'Claire',
    last_name: 'Moreau',
    email: 'claire@atelier-nord.eu',
    phone: '+33 1 42 68 53 00',
    organization: 'Atelier Nord',
    department: 'Curatorial',
  },
  {
    id: 'cnt_0192a900-0005-7000-8000-000000000005',
    display_name: 'Marcus Vega',
    first_name: 'Marcus',
    last_name: 'Vega',
    email: 'marcus@pinecrestprint.co',
    phone: '+1 (206) 555-0123',
    organization: 'Pinecrest Print',
    department: 'Press Room',
  },
  {
    id: 'cnt_0192a900-0006-7000-8000-000000000006',
    display_name: 'Priya Nair',
    first_name: 'Priya',
    last_name: 'Nair',
    email: 'priya@civicmaps.org',
    phone: '+1 (206) 555-0177',
    organization: 'Civic Maps',
    department: 'Cartography',
  },
];

export const syntheticSummary: SyntheticWorkspaceSummary = {
  unreadEmailCount: syntheticMailThreads.reduce((sum, t) => sum + t.unread_count, 0),
  todayEventCount: 0,
  contactCount: syntheticContacts.length,
  openTaskCount: 0,
  driveItemCount: 0,
  noteCount: 0,
};
