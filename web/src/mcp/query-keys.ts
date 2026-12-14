/** React Query cache key for the authenticated User's MCP status and credentials. */
export const userMCPKey = (userID: string) => ['settings', 'mcp', userID] as const;
