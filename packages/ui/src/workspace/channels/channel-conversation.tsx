'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { errorToast } from '../../primitives/toast';
import { AgentWorkingStrip, TypingIndicator } from './agent-activity';
import type { ConversationState } from './channels-data';
import { type ChannelComposerHandle, ChannelComposer, type ComposerCandidates, type ComposerEditing } from './composer/channel-composer';
import { MessageList } from './message-list';
import type { MessageActions } from './message-row';
import { MentionResolverContext, type MentionResolver } from './message-text';
import { runsByTrigger } from './model/adapters';
import { draftKey } from './model/conversation';
import { lastOwnMessage } from './model/timeline';
import type { AttachmentView, ChannelAuthor, MessageView } from './model/types';
import type { ChannelDirectory } from './use-directory';

/** The link to one message: the page with `?message=`, and `?thread=` for a reply. */
export function messageLink(message: MessageView): string {
  const url = new URL(window.location.href);
  url.search = '';
  if (message.threadRootId) url.searchParams.set('thread', message.threadRootId);
  url.searchParams.set('message', message.id);
  return url.toString();
}

/** The `@`, `#` candidates of a conversation: its members first, then everyone else in the workspace. */
export function useComposerCandidates(directory: ChannelDirectory, memberIds: readonly string[] | null, agentMembers: readonly string[]): ComposerCandidates {
  return useMemo(() => {
    const members = memberIds ? new Set(memberIds) : null;
    const agentSet = new Set(agentMembers);
    return {
      people: directory.people
        .filter((person) => person.userId !== directory.viewerId)
        .map((person) => ({ kind: 'user' as const, id: person.userId, label: person.name, avatarUrl: person.avatarUrl, member: members ? members.has(person.userId) : true })),
      agents: directory.agents
        .filter((agent) => agent.status !== 'off')
        .map((agent) => ({ kind: 'agent' as const, id: agent.name, label: agent.label, member: agentSet.has(agent.name) })),
      channels: directory.spaces
        .filter((space) => space.kind === 'channel' && !space.archived_at)
        .map((space) => ({ kind: 'space' as const, id: space.space_id, label: space.slug ?? space.name, isPrivate: space.visibility === 'private', member: space.is_member !== false })),
    };
  }, [directory, memberIds, agentMembers]);
}

/** Message actions shared by the conversation and its thread panel. */
export function useMessageActions(
  conversation: ConversationState,
  handlers: {
    reply?: (message: MessageView) => void;
    edit?: (message: MessageView) => void;
    viewActivity?: (sessionId: string) => void;
    openAuthor?: (author: ChannelAuthor) => void;
    remove: (message: MessageView) => void;
  },
): MessageActions {
  return useMemo<MessageActions>(
    () => ({
      react: (message, emoji, add) => conversation.react(message, emoji, add),
      reply: handlers.reply,
      linkOf: messageLink,
      edit: handlers.edit,
      remove: handlers.remove,
      markUnread: (message) => conversation.markUnread(message),
      viewActivity: handlers.viewActivity,
      openAuthor: handlers.openAuthor,
      retrySend: (message) => conversation.retrySend(message),
      stopRun: conversation.stopRun,
      retryRun: conversation.retryRun,
    }),
    [conversation, handlers.reply, handlers.edit, handlers.viewActivity, handlers.openAuthor, handlers.remove],
  );
}

export interface ChannelConversationProps {
  spaceId: string;
  conversation: ConversationState;
  directory: ChannelDirectory;
  candidates: ComposerCandidates;
  placeholder: string;
  /** The open thread's root: its row reads as selected. */
  threadId: string | null;
  onOpenThread: (message: MessageView) => void;
  onViewActivity: (sessionId: string) => void;
  onOpenAuthor?: (author: ChannelAuthor) => void;
  onInviteAgents?: (names: string[]) => Promise<void>;
  onAttach?: (files: File[]) => Promise<AttachmentView[]>;
  /** The history's first row: the channel's intro. */
  intro: React.ReactNode;
  /** A message to scroll to and wash (`?message=`). */
  focusId: string | null;
  /** Why nobody can post here (an archived channel). */
  readOnlyReason?: string | null;
  /** Asks before deleting; shared with the thread panel. */
  onDelete: (message: MessageView) => void;
  /** Replaces the composer (a paused agent's Resume bar). */
  composerSlot?: React.ReactNode;
}

/**
 * The Conversation tab (Buzz §2): the message list, the working agents'
 * strip, who is typing, and the composer. Esc outside a field marks the
 * conversation read; ↑ in the empty composer edits the last message.
 */
export function ChannelConversation(props: ChannelConversationProps) {
  const t = useTranslations('channels.conversation');
  const locale = useLocale();
  const { conversation, directory } = props;
  const composer = useRef<ChannelComposerHandle>(null);
  const [editing, setEditing] = useState<ComposerEditing | null>(null);

  const actions = useMessageActions(conversation, {
    reply: props.onOpenThread,
    edit: (message) => setEditing({ messageId: message.id, text: message.text }),
    viewActivity: props.onViewActivity,
    openAuthor: props.onOpenAuthor,
    remove: props.onDelete,
  });
  const runs = useMemo(() => runsByTrigger(conversation.runs), [conversation.runs]);
  // The strip shows runs answering top-level messages; a thread's runs show in its summary and panel.
  const stripRuns = useMemo(() => conversation.runs.filter((run) => !run.threadRootId || run.threadRootId === run.triggerMessageId), [conversation.runs]);

  // Esc outside a field, a menu or a dialog: the conversation is read.
  const { markAllRead } = conversation;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || props.threadId) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;
      markAllRead();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [markAllRead, props.threadId]);

  const send = useCallback(
    async (text: string, attachments: AttachmentView[]) => {
      try {
        await conversation.send({ text, attachments });
      } catch (error) {
        errorToast(t('sendFailed'));
        throw error;
      }
    },
    [conversation, t],
  );

  const resolver = useMemo<MentionResolver>(() => ({ name: directory.name, viewerId: directory.viewerId }), [directory.name, directory.viewerId]);

  return (
    <MentionResolverContext.Provider value={resolver}>
      <div className="flex min-h-0 flex-1 flex-col">
        <MessageList
          messages={conversation.messages}
          viewerId={directory.viewerId}
          locale={locale}
          actions={actions}
          newAfterSeq={conversation.lastReadSeq}
          isLoading={conversation.isLoading}
          error={conversation.error}
          onRetry={conversation.retry}
          hasOlder={conversation.hasOlder}
          loadingOlder={conversation.loadingOlder}
          onLoadOlder={conversation.loadOlder}
          selectedId={props.threadId}
          editingId={editing?.messageId}
          runsByMessage={runs}
          unreadThreads={conversation.unreadThreads}
          onRead={conversation.markRead}
          intro={props.intro}
          focusId={props.threadId ? null : props.focusId}
        />
        <AgentWorkingStrip runs={stripRuns} controls={{ stop: conversation.stopRun, viewActivity: props.onViewActivity }} />
        <TypingIndicator entries={conversation.typing} threadRootId={null} viewerId={directory.viewerId} />
        {props.composerSlot ?? (
        <ChannelComposer
            ref={composer}
            placeholder={props.placeholder}
            draftKey={draftKey(props.spaceId)}
            candidates={props.candidates}
            name={directory.name}
            onSend={send}
            onTyping={() => conversation.typingPing(null)}
            onInviteAgents={props.onInviteAgents}
            onAttach={props.onAttach}
            editing={editing}
            onSaveEdit={async (id, text) => {
              await conversation.edit(id, text);
              setEditing(null);
            }}
            onCancelEdit={() => setEditing(null)}
            onEditLast={() => {
              const last = lastOwnMessage(conversation.messages, directory.viewerId);
              if (!last) return false;
              setEditing({ messageId: last.id, text: last.text });
              return true;
            }}
            onEscape={markAllRead}
            disabled={!!props.readOnlyReason}
            disabledReason={props.readOnlyReason ?? undefined}
            autoFocus
          />
        )}
      </div>
    </MentionResolverContext.Provider>
  );
}

/** "Delete message?": one dialog per view, Cancel focused. */
export function DeleteMessageDialog({ message, onClose, onConfirm }: { message: MessageView | null; onClose: () => void; onConfirm: (message: MessageView) => Promise<void> }) {
  const t = useTranslations('channels.message');
  const [pending, setPending] = useState(false);
  return (
    <ConfirmDialog
      open={!!message}
      onOpenChange={(open) => !open && onClose()}
      title={t('deleteTitle')}
      description={t('deleteDescription')}
      confirmLabel={t('delete')}
      confirmVariant="destructive"
      isPending={pending}
      onConfirm={async () => {
        if (!message) return;
        setPending(true);
        try {
          await onConfirm(message);
          onClose();
        } catch {
          errorToast(t('deleteFailed'));
        } finally {
          setPending(false);
        }
      }}
    />
  );
}
