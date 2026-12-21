import { useLocalSearchParams } from 'expo-router';
import React from 'react';

import { parseDriveFolderParams } from '../../src/navigation';
import { DriveScreen } from '../../src/screens/drive';

export default function DriveTabScreen() {
  const params = useLocalSearchParams<{ folder?: string | string[]; select?: string | string[] }>();
  const { folderId, selectItemId } = parseDriveFolderParams(params);
  return <DriveScreen routeFolderId={folderId} routeSelectItemId={selectItemId} />;
}
