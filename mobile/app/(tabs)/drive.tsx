import { FolderOpen } from 'lucide-react-native';
import React from 'react';

import { PlaceholderAppScreen } from '../../src/navigation';
import { syntheticDriveItems, syntheticSummary } from '../../src/synthetic';

export default function DriveTabScreen() {
  return (
    <PlaceholderAppScreen
      testID="drive-screen"
      icon={FolderOpen}
      title="Drive"
      badgeLabel={`${syntheticSummary.driveItemCount} items`}
      summary="Full Drive file browser and offline files arrive in Wave 3. Previewing synthetic workspace files in the active Surface style."
      sectionTitle="Recent files and folders"
      items={syntheticDriveItems.map((item) => ({
        id: item.id,
        title: item.name,
        subtitle: `${item.path} · ${item.display_updated}`,
        meta: item.display_size,
      }))}
    />
  );
}
