import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MCPPermissionMatrix } from './permission-matrix';
import {
  cloneMCPPermissions,
  countMutedPermissions,
  emptyMCPPermissions,
  getPermissionCell,
  hasAnyMutationPermission,
  hasAnyPermittedRead,
  hasMailReadWithMutation,
  hasMutedPermissions,
  intersectPermissions,
  isAllZeroPermissions,
  isCellDisabledByAdmin,
  isCellMutedByAdmin,
  MCP_APPS,
  permissionsEqual,
  readOnlyMCPPermissions,
  setPermissionCell,
  summarizePermissions,
  tierAllowedByMaxTier,
  type MCPPermissions,
} from './permissions';

describe('MCP permission matrix pure helpers', () => {
  it('computes all-zero check accurately across all 6 Apps and Mail: Send', () => {
    const zero = emptyMCPPermissions();
    expect(isAllZeroPermissions(zero)).toBe(true);
    expect(summarizePermissions(zero)).toBe('No active permissions');

    for (const app of MCP_APPS) {
      expect(isAllZeroPermissions(setPermissionCell(zero, app.key, 'read', true))).toBe(false);
      expect(isAllZeroPermissions(setPermissionCell(zero, app.key, 'write', true))).toBe(false);
      expect(isAllZeroPermissions(setPermissionCell(zero, app.key, 'delete', true))).toBe(false);
    }
    expect(isAllZeroPermissions(setPermissionCell(zero, 'mail', 'send', true))).toBe(false);
    // Setting send on a non-Email app is a no-op and keeps the matrix all-zero.
    expect(isAllZeroPermissions(setPermissionCell(zero, 'notes', 'send', true))).toBe(true);
  });

  it('computes Admin ceiling ∩ connection grants and muted Disabled by Admin cells', () => {
    const ceiling: MCPPermissions = {
      mail: { read: true, write: false, delete: false, send: false },
      drive: { read: true, write: true, delete: false },
      notes: { read: true, write: true, delete: true },
      calendar: { read: true, write: false, delete: false },
      contacts: { read: false, write: false, delete: false },
      tasks: { read: true, write: true, delete: false },
    };

    const grants: MCPPermissions = {
      mail: { read: true, write: true, delete: false, send: true },
      drive: { read: true, write: true, delete: true },
      notes: { read: true, write: false, delete: true },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: true, write: false, delete: false },
      tasks: { read: true, write: true, delete: false },
    };

    const effective = intersectPermissions(ceiling, grants);
    expect(effective).toEqual({
      mail: { read: true, write: false, delete: false, send: false },
      drive: { read: true, write: true, delete: false },
      notes: { read: true, write: false, delete: true },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: false, write: false, delete: false },
      tasks: { read: true, write: true, delete: false },
    });

    // Disabled by Admin cells reflect ceiling=false regardless of grant;
    // muted cells reflect granted=true while ceiling=false.
    expect(isCellDisabledByAdmin(ceiling, 'mail', 'send')).toBe(true);
    expect(isCellMutedByAdmin(ceiling, grants, 'mail', 'send')).toBe(true);
    expect(isCellDisabledByAdmin(ceiling, 'mail', 'delete')).toBe(true);
    expect(isCellMutedByAdmin(ceiling, grants, 'mail', 'delete')).toBe(false);
    expect(isCellMutedByAdmin(ceiling, grants, 'mail', 'write')).toBe(true);
    expect(isCellMutedByAdmin(ceiling, grants, 'drive', 'delete')).toBe(true);
    expect(isCellMutedByAdmin(ceiling, grants, 'contacts', 'read')).toBe(true);

    expect(hasMutedPermissions(ceiling, grants)).toBe(true);
    expect(countMutedPermissions(ceiling, grants)).toBe(4);
    expect(summarizePermissions(grants, ceiling)).toBe(
      'Email: Read · Drive: Read/Write · Notes: Read/Delete · Tasks: Read/Write',
    );
  });

  it('computes one-click Allow Read-only respecting Admin ceiling, max_tier, and locked Mail: Send', () => {
    const allRead = readOnlyMCPPermissions();
    for (const app of MCP_APPS) {
      expect(getPermissionCell(allRead, app.key, 'read')).toBe(true);
      expect(getPermissionCell(allRead, app.key, 'write')).toBe(false);
      expect(getPermissionCell(allRead, app.key, 'delete')).toBe(false);
    }
    expect(allRead.mail.send).toBe(false);

    // Respects Admin ceiling in connection/consent mode.
    const partialCeiling: MCPPermissions = {
      mail: { read: true, write: true, delete: false, send: false },
      drive: { read: false, write: false, delete: false },
      notes: { read: true, write: true, delete: false },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: true, write: false, delete: false },
      tasks: { read: false, write: false, delete: false },
    };
    const scopedRead = readOnlyMCPPermissions({ ceiling: partialCeiling });
    expect(scopedRead).toEqual({
      mail: { read: true, write: false, delete: false, send: false },
      drive: { read: false, write: false, delete: false },
      notes: { read: true, write: false, delete: false },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: true, write: false, delete: false },
      tasks: { read: false, write: false, delete: false },
    });
    expect(hasAnyPermittedRead(partialCeiling)).toBe(true);
    expect(hasAnyPermittedRead(emptyMCPPermissions())).toBe(false);

    // Respects max_tier = "none".
    expect(isAllZeroPermissions(readOnlyMCPPermissions({ maxTier: 'none' }))).toBe(true);
    expect(hasAnyPermittedRead(undefined, 'none')).toBe(false);

    // Preserves config-locked Mail: Send = true unless max_tier blocks send.
    expect(readOnlyMCPPermissions({ lockedMailSend: true }).mail.send).toBe(true);
    expect(readOnlyMCPPermissions({ lockedMailSend: true, maxTier: 'read' }).mail.send).toBe(false);
    expect(readOnlyMCPPermissions({ lockedMailSend: true, maxTier: 'send' }).mail.send).toBe(true);
  });

  it('enforces max_tier rank ordering consistently with backend config', () => {
    expect(tierAllowedByMaxTier('send', '')).toBe(true);
    expect(tierAllowedByMaxTier('read', 'none')).toBe(false);
    expect(tierAllowedByMaxTier('read', 'read')).toBe(true);
    expect(tierAllowedByMaxTier('write', 'read')).toBe(false);
    expect(tierAllowedByMaxTier('write', 'write')).toBe(true);
    expect(tierAllowedByMaxTier('delete', 'write')).toBe(false);
    expect(tierAllowedByMaxTier('delete', 'delete')).toBe(true);
    expect(tierAllowedByMaxTier('send', 'delete')).toBe(false);
    expect(tierAllowedByMaxTier('send', 'send')).toBe(true);
    expect(tierAllowedByMaxTier('read', 'invalid')).toBe(false);
  });

  it('detects Mail: Read + mutation prompt-injection risk on effective permissions', () => {
    const readOnly = readOnlyMCPPermissions();
    expect(hasAnyMutationPermission(readOnly)).toBe(false);
    expect(hasMailReadWithMutation(readOnly)).toBe(false);

    // Write/Delete/Send without Mail: Read does NOT trigger the Mail: Read warning.
    const writeWithoutMailRead = setPermissionCell(emptyMCPPermissions(), 'notes', 'write', true);
    expect(hasAnyMutationPermission(writeWithoutMailRead)).toBe(true);
    expect(hasMailReadWithMutation(writeWithoutMailRead)).toBe(false);

    // Mail: Read + any Write, Delete, or Send DOES trigger the warning.
    const mailReadAndNotesWrite = setPermissionCell(readOnly, 'notes', 'write', true);
    expect(hasMailReadWithMutation(mailReadAndNotesWrite)).toBe(true);

    const mailReadAndTasksDelete = setPermissionCell(readOnly, 'tasks', 'delete', true);
    expect(hasMailReadWithMutation(mailReadAndTasksDelete)).toBe(true);

    const mailReadAndMailSend = setPermissionCell(readOnly, 'mail', 'send', true);
    expect(hasMailReadWithMutation(mailReadAndMailSend)).toBe(true);

    // When evaluated with an Admin ceiling that disables notes.write, effective has no mutation -> false.
    expect(hasMailReadWithMutation(mailReadAndNotesWrite, readOnly)).toBe(false);

    // When Admin ceiling disables mail.read, effective has no mail.read -> false.
    const noMailReadCeiling = setPermissionCell(mailReadAndNotesWrite, 'mail', 'read', false);
    expect(hasMailReadWithMutation(mailReadAndNotesWrite, noMailReadCeiling)).toBe(false);
  });

  it('keeps setPermissionCell and cloneMCPPermissions immutable and compares matrices accurately', () => {
    const base = emptyMCPPermissions();
    const updated = setPermissionCell(base, 'drive', 'write', true);
    expect(base.drive.write).toBe(false);
    expect(updated.drive.write).toBe(true);
    expect(permissionsEqual(base, updated)).toBe(false);
    expect(permissionsEqual(updated, cloneMCPPermissions(updated))).toBe(true);
  });
});

describe('MCPPermissionMatrix component rendering', () => {
  it('renders 6 App rows, 4 Tier columns, em-dashes for non-Email Send, and Allow Read-only helper', () => {
    const html = renderToStaticMarkup(
      createElement(MCPPermissionMatrix, { value: emptyMCPPermissions(), onChange: () => {} }),
    );
    expect(html).toContain('data-testid="mcp-permission-matrix"');
    expect(html).toContain('data-testid="mcp-allow-readonly"');
    expect(html).toContain('Allow Read-only');
    for (const label of ['Email', 'Drive', 'Notes', 'Calendar', 'Contacts', 'Tasks']) {
      expect(html).toContain(label);
    }
    for (const tier of ['Read', 'Write', 'Delete', 'Send']) {
      expect(html).toContain(tier);
    }
    expect(html).toContain('data-testid="mcp-cell-mail-send"');
    expect(html).not.toContain('data-testid="mcp-cell-notes-send"');
    expect(html.match(/<span class="sr-only">Not applicable<\/span>/g)).toHaveLength(5);
    expect(html).not.toContain('data-testid="mcp-mail-mutation-warning"');
  });

  it('renders muted Disabled by Admin cells and Mail: Read + mutation warning in connection mode', () => {
    const ceiling: MCPPermissions = {
      mail: { read: true, write: false, delete: false, send: false },
      drive: { read: true, write: true, delete: false },
      notes: { read: true, write: true, delete: false },
      calendar: { read: true, write: false, delete: false },
      contacts: { read: true, write: false, delete: false },
      tasks: { read: true, write: false, delete: false },
    };
    const grants: MCPPermissions = {
      mail: { read: true, write: false, delete: false, send: true },
      drive: { read: true, write: true, delete: false },
      notes: { read: true, write: false, delete: false },
      calendar: { read: false, write: false, delete: false },
      contacts: { read: false, write: false, delete: false },
      tasks: { read: false, write: false, delete: false },
    };

    const html = renderToStaticMarkup(
      createElement(MCPPermissionMatrix, { value: grants, ceiling, onChange: () => {} }),
    );
    expect(html).toContain('Disabled by Admin');
    expect(html).toContain('data-disabled-by-admin="true"');
    expect(html).toContain('data-muted-grant="true"');
    expect(html).toContain('data-testid="mcp-muted-summary"');
    expect(html).toContain('data-testid="mcp-mail-mutation-warning"');
    expect(html).toContain('Prompt-injection caution:');
    // Mail: Send was granted by user but disabled by Admin -> checkbox stays checked + disabled.
    const mailSendInput = html.match(/<input[^>]*data-testid="mcp-cell-mail-send"[^>]*>/);
    expect(mailSendInput?.[0]).toContain('checked=""');
    expect(mailSendInput?.[0]).toContain('disabled=""');
  });

  it('locks capped tiers and allow_mail_send in Admin mode', () => {
    const html = renderToStaticMarkup(
      createElement(MCPPermissionMatrix, {
        value: readOnlyMCPPermissions(),
        maxTier: 'read',
        maxTierLocked: true,
        allowMailSendLocked: true,
        onChange: () => {},
      }),
    );
    const notesRead = html.match(/<input[^>]*data-testid="mcp-cell-notes-read"[^>]*>/);
    const notesWrite = html.match(/<input[^>]*data-testid="mcp-cell-notes-write"[^>]*>/);
    const mailSend = html.match(/<input[^>]*data-testid="mcp-cell-mail-send"[^>]*>/);

    expect(notesRead?.[0]).not.toContain('disabled=""');
    expect(notesWrite?.[0]).toContain('disabled=""');
    expect(notesWrite?.[0]).toContain('(Managed by config)');
    expect(mailSend?.[0]).toContain('disabled=""');

    // When max_tier is stored in DB (not config-locked), capped cells say "Capped by max tier", not "Managed by config".
    const unlockedCapHtml = renderToStaticMarkup(
      createElement(MCPPermissionMatrix, {
        value: readOnlyMCPPermissions(),
        maxTier: 'read',
        maxTierLocked: false,
        allowMailSendLocked: false,
        onChange: () => {},
      }),
    );
    const unlockedNotesWrite = unlockedCapHtml.match(/<input[^>]*data-testid="mcp-cell-notes-write"[^>]*>/);
    expect(unlockedNotesWrite?.[0]).toContain('disabled=""');
    expect(unlockedNotesWrite?.[0]).toContain('(Capped by max tier)');
    expect(unlockedNotesWrite?.[0]).not.toContain('(Managed by config)');
  });
});
