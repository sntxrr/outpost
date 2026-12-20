import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { capabilitiesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { toTaskWaitingOnInputs } from './api/links';
import type { Task, TaskWaitingOn } from './api/types';
import { TaskWaitingOnEditor, WaitingLine } from './waiting-picker';

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));

function makeTask(waitingOn: TaskWaitingOn[] = []): Task {
  return {
    id: 'tsk_01',
    ref: 'T-01',
    task_number: 1,
    column_id: 'col_inbox',
    position: 'a0',
    title: 'Follow up on contract',
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: '"tsk_01:1"',
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-20T10:00:00Z',
    is_blocked: waitingOn.length > 0,
    waiting_on: waitingOn,
  };
}

describe('Task Waiting On email blockers & contact photos', () => {
  it('preserves email blockers in toTaskWaitingOnInputs', () => {
    const inputs = toTaskWaitingOnInputs([
      { kind: 'email', target_id: 'msg_01', label: 'Signed MSA' },
      { kind: 'contact', target_id: 'cnt_01', label: 'Dana Rivera' },
      { kind: 'text', target_id: 'Legal review', label: 'Legal review' },
    ]);
    expect(inputs).toEqual([
      { kind: 'email', target_id: 'msg_01' },
      { kind: 'contact', target_id: 'cnt_01' },
      { kind: 'text', target_id: 'Legal review', label: 'Legal review' },
    ]);
  });

  it('renders live and deleted email blockers in WaitingLine', () => {
    const liveTask = makeTask([
      {
        kind: 'email',
        target_id: 'msg_111',
        status: 'live',
        label: 'Signed MSA attached',
        account_id: 'mac_1',
        folder_id: 'mfl_inbox',
        thread_id: 'thr_1',
      },
    ]);
    const liveHtml = renderToStaticMarkup(<WaitingLine task={liveTask} />);
    expect(liveHtml).toContain('Waiting on');
    expect(liveHtml).toContain('Signed MSA attached');
    expect(liveHtml).not.toContain('data-deleted-email="true"');

    const deletedTask = makeTask([
      {
        kind: 'email',
        target_id: 'msg_222',
        status: 'deleted',
        label: 'Old vendor quote',
      },
    ]);
    const deletedHtml = renderToStaticMarkup(<WaitingLine task={deletedTask} />);
    expect(deletedHtml).toContain('data-deleted-email="true"');
    expect(deletedHtml).toContain('data-testid="task-waiting-deleted-email-T-01"');
    expect(deletedHtml).toContain('Old vendor quote');
  });

  it('renders Email tab, clickable live email chip, non-clickable deleted email chip, and contact photos with initials fallback', () => {
    const client = new QueryClient();
    client.setQueryData(['tasks', 'user-1', 'waiting-picker-contacts-browse'], [
      {
        id: 'cnt_with_photo',
        name: 'Dana Rivera',
        subtitle: 'dana@example.test',
        photoURL: '/api/v1/contacts/cnt_with_photo/photo?v=1',
      },
      {
        id: 'cnt_no_photo',
        name: 'Alex Morgan',
        subtitle: 'alex@example.test',
      },
    ]);
    client.setQueryData(['tasks', 'user-1', 'waiting-picker-emails-browse'], [
      {
        id: 'msg_99',
        subject: 'Q4 budget approval',
        subtitle: 'Finance Team',
      },
    ]);

    const task = makeTask([
      {
        kind: 'email',
        target_id: 'msg_111',
        status: 'live',
        label: 'Signed MSA attached',
        account_id: 'mac_1',
        folder_id: 'mfl_inbox',
        thread_id: 'thr_1',
      },
      {
        kind: 'email',
        target_id: 'msg_222',
        status: 'deleted',
        label: 'Old vendor quote',
      },
    ]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TaskWaitingOnEditor
          userID="user-1"
          task={task}
          autoOpen
          onSaveWaitingOn={async () => {}}
          onDismissDeletedBlocker={async () => {}}
          onOpenBlocker={() => {}}
        />
      </QueryClientProvider>,
    );

    // Email kind tab is present.
    expect(html).toContain('data-testid="task-waiting-tab-email"');

    // Live email blocker chip renders clickable open button with accessible label; deleted email chip is non-clickable.
    expect(html).toContain('data-testid="task-waiting-chip-email-msg_111"');
    expect(html).toContain('data-testid="task-waiting-open-email-msg_111"');
    expect(html).toContain('aria-label="Open email: Signed MSA attached"');
    expect(html).toContain('Signed MSA attached');
    expect(html).toContain('data-testid="task-waiting-chip-email-msg_222"');
    expect(html).toContain('data-deleted="true"');
    expect(html).not.toContain('data-testid="task-waiting-open-email-msg_222"');

    // Email browse candidate appears in suggestions.
    expect(html).toContain('data-testid="task-waiting-option-email-msg_99"');
    expect(html).toContain('Q4 budget approval');

    // Contact with photo_url renders real photo <img>; contact without photo_url renders initials fallback.
    expect(html).toContain('src="/api/v1/contacts/cnt_with_photo/photo?v=1"');
    expect(html).toContain('data-avatar-source="photo"');
    expect(html).toContain('data-avatar-source="initials"');
    expect(html).toContain('>AM<');
  });

  it('hides Email tab and skips email suggestions when features.mail is false', () => {
    const client = new QueryClient();
    client.setQueryData(capabilitiesQuery('user-1').queryKey, {
      capabilities: ['task_waiting_on_email'],
      features: { mail: false },
    } as unknown as components['schemas']['CapabilityOutputBody']);
    client.setQueryData(['tasks', 'user-1', 'waiting-picker-emails-browse'], [
      { id: 'msg_99', subject: 'Hidden mail', subtitle: 'Sender' },
    ]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TaskWaitingOnEditor
          userID="user-1"
          task={makeTask()}
          autoOpen
          onSaveWaitingOn={async () => {}}
          onDismissDeletedBlocker={async () => {}}
        />
      </QueryClientProvider>,
    );

    expect(html).not.toContain('data-testid="task-waiting-tab-email"');
    expect(html).not.toContain('data-testid="task-waiting-option-email-msg_99"');
  });
});
