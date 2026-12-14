import { AppPasswords } from './app-passwords';
import { UserMCPSection } from './connected-apps-mcp';

export function ConnectedApps({ userID }: { userID: string }) {
  return (
    <>
      <UserMCPSection userID={userID} />
      <AppPasswords userID={userID} />
    </>
  );
}
