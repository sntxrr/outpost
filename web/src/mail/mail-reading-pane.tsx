import { ListPlus, Mail, Plus } from 'lucide-react';
import { useEffect, useMemo, type MutableRefObject } from 'react';
import { MenuItem } from '../components/ui/menu';
import { PillarBar, PillarBarLead } from '../shell/pillar-frame';
import { AddToTasksMenu, type AddToTasksTarget, type useAddToTasksController } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { useAddMailToCalendar } from './add-to-calendar';
import { useMailConversation } from './api';
import { MailAttachments } from './attachments';
import { MailBackButton } from './back-button';
import { InlineReply, MessageReplyButtons, ReplyShortcuts, type ReplySource } from './compose/reply';
import { ConversationReader, ThreadDraftCards } from './conversation-reader';
import { MailFollowUpControl, type FollowUpControlHandle } from './follow-up-control';
import { isSentMessageEligibleForFollowUp } from './follow-ups-api';
import { senderInitial } from './format';
import { MailHTMLBody } from './html-body';
import { useMailIdentities } from './identities';
import { messageRow } from './mail-list-rows';
import { MessageRecipients, MessageSender } from './message-header';
import type { CreateRuleFromMessageRequest } from './rule-prefill';
import { MailThreadBar, printReader, type ShortcutBindings } from './thread-bar';
import type { MailMessageAction } from './triage-api';
import { MailUnsubscribeControl, MailUnsubscribedBanner } from './unsubscribe';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';
import { isMailViewOverrideTarget } from './views-api';
import {
  isAddressVIP,
  resolveReadingPaneVIPAddress,
  useToggleMailVIP,
} from './vips-api';

interface MailReadingPaneProps {
  userID: string;
  phone: boolean;
  readerSolePane: boolean;
  selecting: boolean;
  readerBarReplaced: boolean;
  shortcutBindings: ShortcutBindings;
  mailTasks: ReturnType<typeof useAddToTasksController>;
  conversationToggleReadRef: MutableRefObject<(() => void) | null>;
  followUpControlRef: MutableRefObject<FollowUpControlHandle | null>;
  view: MailViewData;
  reading: MailReadingController;
  triage: MailTriageController;
  pendingPrintRowID?: string | null;
  onPrintHandled?: () => void;
  onCreateRule: (request: CreateRuleFromMessageRequest) => void;
}

export function MailReadingPane({
  userID,
  phone,
  readerSolePane,
  selecting,
  readerBarReplaced,
  shortcutBindings,
  mailTasks,
  conversationToggleReadRef,
  followUpControlRef,
  view,
  reading,
  triage,
  pendingPrintRowID,
  onPrintHandled,
  onCreateRule,
}: MailReadingPaneProps) {
  const { accountsByID, showMultipleAccounts, backTo, markReadDelay } = view;
  const {
    selectedSummary,
    readingConversation,
    activeMessageQuery,
    activeMessage,
    activeFocusMessageID,
    focusMessageInTrash,
    selectionSeq,
    readArmed,
    updateReadPending,
  } = reading;
  const { selectedRow, readerActions, mailActionPending } = triage;
  const addMailToCalendar = useAddMailToCalendar();
  const toggleVIP = useToggleMailVIP(userID);
  const identities = useMailIdentities(userID).data;
  const ownAddresses = useMemo(() => {
    const own = new Set<string>();
    for (const account of view.accounts) if (account.email) own.add(account.email.trim().toLowerCase());
    for (const identity of identities ?? []) if (identity.email) own.add(identity.email.trim().toLowerCase());
    return own;
  }, [view.accounts, identities]);
  const activeAccount = activeMessage ? accountsByID.get(activeMessage.account_id) : undefined;
  const activeFolderRole = activeMessage
    ? (view.folders.find((f) => f.id === activeMessage.folder_id)?.role ?? '')
    : undefined;
  const canFollowUpActiveMessage = Boolean(
    activeMessage &&
      isSentMessageEligibleForFollowUp({
        isDraft: activeMessage.is_draft,
        folderRole: activeFolderRole,
        fromAddress: activeMessage.from?.address,
        ownAddresses,
      }),
  );
  const flatDraftThreadID =
    !readingConversation &&
    activeMessage &&
    !activeMessage.is_draft &&
    activeMessage.thread_id &&
    (activeMessage.has_draft || selectedRow?.hasDraft)
      ? activeMessage.thread_id
      : null;
  const flatConversationQuery = useMailConversation(userID, flatDraftThreadID, view.includeTrash);
  const flatDrafts = flatConversationQuery.data?.drafts ?? [];
  const phoneBar = (messages: readonly ReplySource[]) =>
    phone && selectedSummary ? { userID, threadID: selectedSummary.id, messages } : undefined;
  const printPendingForSelection = Boolean(pendingPrintRowID && selectedSummary?.id === pendingPrintRowID);
  const inSentView =
    (!view.search.active || view.filtersOnList) &&
    !activeFocusMessageID &&
    (view.selectedFolderRole === 'sent' || (view.selection.kind === 'unified' && view.selection.id === 'sent'));

  useEffect(() => {
    if (!printPendingForSelection || readingConversation || activeMessageQuery.isPending || !activeMessage) return;
    const frame = requestAnimationFrame(() => {
      onPrintHandled?.();
      printReader();
    });
    return () => cancelAnimationFrame(frame);
  }, [printPendingForSelection, readingConversation, activeMessageQuery.isPending, activeMessage, onPrintHandled]);

  function renderAddToTasksPhoneItems(target: AddToTasksTarget) {
    return (
      <>
        <MenuItem className="menu-item" onClick={() => mailTasks.startNewTask(target)}>
          <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
          Add to Tasks: New task
        </MenuItem>
        <MenuItem className="menu-item" onClick={() => mailTasks.openExistingPicker(target)}>
          <ListPlus size={16} strokeWidth={1.5} aria-hidden="true" />
          Add to a task…
        </MenuItem>
      </>
    );
  }

  return (
    <section
      className="mail-reading-pane"
      tabIndex={-1}
      aria-label="Reading pane"
      data-testid="mail-reading-pane"
      onPointerDown={reading.armRead}
      onWheel={reading.armRead}
      onScrollCapture={reading.armRead}
    >
      {selectedSummary && readingConversation ? (
        <ConversationReader
          key={selectedSummary.id}
          userID={userID}
          threadID={selectedSummary.id}
          focusMessageID={activeFocusMessageID}
          includeTrash={view.includeTrash || focusMessageInTrash}
          inSentView={inSentView}
          selectionSeq={selectionSeq}
          markReadDelay={markReadDelay}
          readArmed={readArmed}
          accountsByID={accountsByID}
          folders={view.folders}
          zone={view.zone}
          showAccount={showMultipleAccounts}
          followUpShortcut={shortcutBindings['mail.followUp']}
          followUpControlRef={followUpControlRef}
          backTo={backTo}
          lead={readerSolePane && !selecting ? <PillarBarLead hideOnPhone /> : undefined}
          barReplaced={readerBarReplaced}
          bar={(reader) => {
            const taskTarget: AddToTasksTarget | null = reader.targetMessage
              ? {
                  kind: 'email',
                  id: reader.targetMessage.id,
                  title: reader.targetMessage.subject || '(No subject)',
                }
              : null;
            const calendarTarget =
              reader.targetMessage && !reader.targetMessage.is_draft ? reader.targetMessage : null;
            let conversationAvailable: ReadonlySet<MailMessageAction> = selectedRow ? readerActions : new Set();
            if (selectedRow && triage.actionScopeRole === undefined && reader.messages.length > 0 && conversationAvailable.has('move_to_inbox')) {
              const isStarredView = !view.search.active && view.selection.kind === 'unified' && view.selection.id === 'flagged';
              const isAllMailView =
                !view.search.active &&
                (view.selection.kind === 'mail_view' || (view.selection.kind === 'unified' && view.selection.id === 'all_mail'));
              const hasMovableNonInbox = reader.messages.some((msg) => {
                const folder = view.folders.find((f) => f.id === msg.folder_id);
                if (!folder) return false;
                const role = folder.role ?? '';
                if (isStarredView) {
                  return msg.is_flagged && (role === 'archive' || role === '');
                }
                if (isAllMailView) {
                  return role === 'archive' || role === '';
                }
                return role === 'trash' || role === 'archive' || role === '';
              });
              if (!hasMovableNonInbox) {
                const next = new Set(conversationAvailable);
                next.delete('move_to_inbox');
                conversationAvailable = next;
              }
            }
            const convVIPAddress = resolveReadingPaneVIPAddress(
              reader.messages,
              reader.targetMessage?.from ?? selectedRow?.primarySender,
              ownAddresses,
              view.vipEmailSet,
            );
            const convIsVIP = isAddressVIP(view.vipEmailSet, convVIPAddress);
            return (
              <MailThreadBar
                phone={phoneBar(reader.messages)}
                label="Conversation actions"
                available={conversationAvailable}
                pinned={reader.pinned ?? selectedRow?.isPinned ?? false}
                flagged={selectedRow?.isFlagged ?? false}
                unread={reader.unread}
                pending={mailActionPending || toggleVIP.isPending}
                shortcuts={shortcutBindings}
                onAction={(action) => selectedRow && triage.runAction(action, [selectedRow], conversationAvailable)}
                onToggleRead={reader.onToggleRead}
                onMove={selectedRow ? () => triage.setMoveRows([selectedRow]) : undefined}
                snooze={selectedRow ? triage.snoozeMenu('toolbar', [selectedRow]) : undefined}
                addToTasks={
                  taskTarget ? (
                    <AddToTasksMenu
                      userID={userID}
                      target={taskTarget}
                      variant="icon"
                      testID="mail-add-to-tasks"
                    />
                  ) : undefined
                }
                addToTasksPhoneItems={taskTarget ? renderAddToTasksPhoneItems(taskTarget) : undefined}
                onAddToCalendar={calendarTarget ? () => addMailToCalendar(calendarTarget) : undefined}
                onMailViews={
                  selectedRow && triage.canEditMailViews([selectedRow])
                    ? () => triage.setViewsPickerRows([selectedRow])
                    : undefined
                }
                vipAction={
                  convVIPAddress
                    ? {
                        isVIP: convIsVIP,
                        onToggle: () => toggleVIP.mutate({ addresses: [convVIPAddress], remove: convIsVIP }),
                      }
                    : undefined
                }
                removeFromView={
                  !view.search.active &&
                  view.activeMailView &&
                  isMailViewOverrideTarget(view.activeMailView) &&
                  selectedRow &&
                  triage.canEditMailViews([selectedRow])
                    ? {
                        name: view.activeMailView.name,
                        onRemove: () => triage.runMailViewOverride(view.activeMailView!, 'manual_remove', [selectedRow]),
                      }
                    : undefined
                }
                onCreateRule={
                  calendarTarget
                    ? () =>
                        onCreateRule({
                          messageID: calendarTarget.id,
                          accountID: calendarTarget.account_id,
                          from: calendarTarget.from,
                        })
                    : undefined
                }
                onViewSource={reader.onViewSource}
                onPrint={reader.onPrint}
              />
            );
          }}
          toggleReadRef={conversationToggleReadRef}
          onBack={() => reading.closeReader()}
          onOpenSource={reading.openSource}
          printWhenReady={printPendingForSelection}
          onPrintHandled={onPrintHandled}
        />
      ) : selectedSummary ? (
        <article className="mail-reader">
          <PillarBar className="mail-reader-toolbar" replaced={readerBarReplaced}>
            {readerSolePane && !selecting && <PillarBarLead hideOnPhone />}
            <MailBackButton to={backTo} onClick={() => reading.closeReader()} />
            <MailThreadBar
              phone={phoneBar(activeMessage ? [activeMessage] : [])}
              label="Message actions"
              available={selectedRow || activeMessage ? readerActions : new Set()}
              pinned={activeMessage?.is_pinned ?? selectedRow?.isPinned ?? false}
              flagged={activeMessage?.is_flagged ?? selectedRow?.isFlagged ?? false}
              unread={activeMessage ? !activeMessage.is_read : false}
              pending={mailActionPending || updateReadPending || toggleVIP.isPending}
              shortcuts={shortcutBindings}
              onAction={(action) => {
                const target = selectedRow ?? (activeMessage ? messageRow(activeMessage) : null);
                if (target) triage.runAction(action, [target], readerActions);
              }}
              onToggleRead={reading.handleToggleRead}
              onMove={() => {
                const target = selectedRow ?? (activeMessage ? messageRow(activeMessage) : null);
                if (target) triage.setMoveRows([target]);
              }}
              snooze={triage.snoozeMenu('toolbar', selectedRow ? [selectedRow] : activeMessage ? [messageRow(activeMessage)] : [])}
              addToTasks={
                activeMessage && !activeMessage.is_draft ? (
                  <AddToTasksMenu
                    userID={userID}
                    target={{
                      kind: 'email',
                      id: activeMessage.id,
                      title: activeMessage.subject || '(No subject)',
                    }}
                    variant="icon"
                    testID="mail-add-to-tasks"
                  />
                ) : undefined
              }
              addToTasksPhoneItems={
                activeMessage && !activeMessage.is_draft
                  ? renderAddToTasksPhoneItems({
                      kind: 'email',
                      id: activeMessage.id,
                      title: activeMessage.subject || '(No subject)',
                    })
                  : undefined
              }
              onAddToCalendar={
                activeMessage && !activeMessage.is_draft ? () => addMailToCalendar(activeMessage) : undefined
              }
              onMailViews={(() => {
                const target = selectedRow ?? (activeMessage ? messageRow(activeMessage) : null);
                return target && triage.canEditMailViews([target])
                  ? () => triage.setViewsPickerRows([target])
                  : undefined;
              })()}
              vipAction={(() => {
                if (!activeMessage || activeMessage.is_draft || activeFolderRole === 'drafts' || activeFolderRole === 'sent') {
                  return undefined;
                }
                const addr = resolveReadingPaneVIPAddress([activeMessage], activeMessage.from, ownAddresses, view.vipEmailSet);
                if (!addr) return undefined;
                const isVIP = isAddressVIP(view.vipEmailSet, addr);
                return {
                  isVIP,
                  onToggle: () => toggleVIP.mutate({ addresses: [addr], remove: isVIP }),
                };
              })()}
              removeFromView={(() => {
                const target = selectedRow ?? (activeMessage ? messageRow(activeMessage) : null);
                if (
                  view.search.active ||
                  !view.activeMailView ||
                  !isMailViewOverrideTarget(view.activeMailView) ||
                  !target ||
                  !triage.canEditMailViews([target])
                ) {
                  return undefined;
                }
                const currentView = view.activeMailView;
                return {
                  name: currentView.name,
                  onRemove: () => triage.runMailViewOverride(currentView, 'manual_remove', [target]),
                };
              })()}
              onCreateRule={
                activeMessage && !activeMessage.is_draft
                  ? () =>
                      onCreateRule({
                        messageID: activeMessage.id,
                        accountID: activeMessage.account_id,
                        from: activeMessage.from,
                        listID: activeMessage.list_id ?? '',
                      })
                  : undefined
              }
              onViewSource={
                activeMessage
                  ? () => reading.openSource({ messageID: activeMessage.id, subject: activeMessage.subject })
                  : undefined
              }
              onPrint={activeMessage ? printReader : undefined}
            />
            <ReplyShortcuts
              userID={userID}
              threadID={selectedSummary.id}
              messages={activeMessage ? [activeMessage] : []}
            />
          </PillarBar>

          {activeMessageQuery.isPending ? (
            <div className="mail-reader-empty" role="status">
              <p className="muted">Loading message…</p>
            </div>
          ) : activeMessageQuery.isError || !activeMessage ? (
            <div className="mail-reader-empty" role="alert">
              <p className="inline-error">Could not load this message.</p>
            </div>
          ) : (
            <div className="mail-reader-body">
              {flatDraftThreadID && flatDrafts.length > 0 && (
                <ThreadDraftCards
                  userID={userID}
                  threadID={flatDraftThreadID}
                  inlineHostID={selectedSummary.id}
                  activeMessageID={activeMessage.id}
                  drafts={flatDrafts}
                />
              )}
              <header className="mail-message-header">
                <h2 className="mail-message-subject">{activeMessage.subject || '(No subject)'}</h2>
                <div className="mail-sender-bar">
                  <span className="mail-sender-avatar" aria-hidden="true">
                    {senderInitial(activeMessage.from)}
                  </span>
                  <div className="mail-sender-details">
                    <MessageSender userID={userID} message={activeMessage} />
                    <MessageRecipients
                      userID={userID}
                      message={activeMessage}
                      account={showMultipleAccounts ? activeAccount : null}
                      trailing={<MailUnsubscribeControl userID={userID} message={activeMessage} />}
                    />
                  </div>
                  <div className="mail-message-head-actions">
                    {canFollowUpActiveMessage && (
                      <MailFollowUpControl
                        ref={followUpControlRef}
                        userID={userID}
                        messageID={activeMessage.id}
                        followUp={activeMessage.follow_up ?? null}
                        zone={view.zone}
                        shortcut={shortcutBindings['mail.followUp']}
                      />
                    )}
                    <MessageReplyButtons userID={userID} threadID={selectedSummary.id} message={activeMessage} />
                  </div>
                </div>
                {!activeMessage.is_draft && (
                  <LinkedTasksList
                    userID={userID}
                    kind="email"
                    targetID={activeMessage.id}
                    compact
                    testID="mail-linked-tasks"
                  />
                )}
              </header>

              <MailUnsubscribedBanner userID={userID} message={activeMessage} />

              {activeMessage.has_html ? (
                <MailHTMLBody
                  userID={userID}
                  messageID={activeMessage.id}
                  subject={activeMessage.subject}
                  textBody={activeMessage.text_body}
                />
              ) : activeMessage.text_body ? (
                <div className="mail-message-prose" data-testid="mail-message-body">
                  {activeMessage.text_body}
                </div>
              ) : (
                <div className="mail-message-prose muted" data-testid="mail-message-body">
                  (Empty message body)
                </div>
              )}
              <MailAttachments userID={userID} messageID={activeMessage.id} attachments={activeMessage.attachments} />
              <InlineReply userID={userID} threadID={selectedSummary.id} />
            </div>
          )}
        </article>
      ) : (
        <>
          <PillarBar
            className="mail-reader-toolbar mail-reader-toolbar-empty"
            aria-hidden="true"
            replaced={readerBarReplaced}
          />
          <div className="mail-reader-empty">
            <div className="empty-state">
              <span className="empty-icon">
                <Mail size={24} strokeWidth={1.5} aria-hidden="true" />
              </span>
              <h2>Select a message</h2>
              <p>Choose a message from the list to read it here.</p>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
