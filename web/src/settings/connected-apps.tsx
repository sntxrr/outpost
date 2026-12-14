import { AppPasswords } from './app-passwords';

export function ConnectedApps({ userID }: { userID: string }) {
  return (
    <>
      {/* Conditional AI assistants (MCP) section slots above App passwords. */}
      <AppPasswords userID={userID} />
    </>
  );
}
