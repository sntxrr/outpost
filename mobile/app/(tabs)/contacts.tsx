import { ContactRound } from 'lucide-react-native';
import React from 'react';

import { PlaceholderAppScreen } from '../../src/navigation';
import { syntheticContacts, syntheticSummary } from '../../src/synthetic';

export default function ContactsTabScreen() {
  return (
    <PlaceholderAppScreen
      testID="contacts-screen"
      icon={ContactRound}
      title="Contacts"
      badgeLabel={`${syntheticSummary.contactCount} people`}
      summary="Full Contacts directory arrives in Wave 1. Previewing synthetic workspace contacts in the active Surface style."
      sectionTitle="Workspace directory"
      items={syntheticContacts.map((contact) => ({
        id: contact.id,
        title: contact.display_name,
        subtitle: contact.organization
          ? `${contact.organization}${contact.department ? ` · ${contact.department}` : ''}`
          : contact.email,
        meta: contact.email,
      }))}
    />
  );
}
