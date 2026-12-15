import type { MailFolder, MailRuleAction, MailRuleCondition } from './api';

function operatorPhrase(op: MailRuleCondition['operator']): string {
  switch (op) {
    case 'contains':
      return 'contains';
    case 'not_contains':
      return 'does not contain';
    case 'equals':
      return 'equals';
    case 'starts_with':
      return 'starts with';
    case 'ends_with':
      return 'ends with';
    case 'is_true':
      return 'is yes';
    case 'is_false':
      return 'is no';
  }
}

export function summarizeMailRuleCondition(cond: MailRuleCondition): string {
  switch (cond.field) {
    case 'has_attachment':
      return cond.operator === 'is_true' ? 'Has attachment' : 'Has no attachment';
    case 'mailing_list':
      if (cond.operator === 'is_true') return 'Is a mailing list';
      if (cond.operator === 'is_false') return 'Is not a mailing list';
      return `Mailing list ${operatorPhrase(cond.operator)} "${cond.value ?? ''}"`;
    case 'from':
      return `From ${operatorPhrase(cond.operator)} "${cond.value ?? ''}"`;
    case 'to_cc':
      return `To/Cc ${operatorPhrase(cond.operator)} "${cond.value ?? ''}"`;
    case 'subject':
      return `Subject ${operatorPhrase(cond.operator)} "${cond.value ?? ''}"`;
    case 'body':
      return `Body ${operatorPhrase(cond.operator)} "${cond.value ?? ''}"`;
  }
}

export function summarizeMailRuleAction(
  action: MailRuleAction,
  foldersByID: ReadonlyMap<string, Pick<MailFolder, 'display_name' | 'imap_name'>>,
): string {
  switch (action.type) {
    case 'move_to_folder': {
      const folder = action.folder_id ? foldersByID.get(action.folder_id) : undefined;
      return folder ? `Move to ${folder.display_name || folder.imap_name}` : 'Move to missing folder';
    }
    case 'archive':
      return 'Archive';
    case 'trash':
      return 'Move to Trash';
    case 'mark_read':
      return 'Mark as read';
    case 'star':
      return 'Star';
    case 'pin':
      return 'Pin to Inbox';
  }
}

export function summarizeMailRuleActions(
  actions: readonly MailRuleAction[],
  foldersByID: ReadonlyMap<string, Pick<MailFolder, 'display_name' | 'imap_name'>>,
): string {
  return actions.map((action) => summarizeMailRuleAction(action, foldersByID)).join(', ');
}
