'use client';

import { XIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Checkbox } from '../../primitives/checkbox';
import Hint from '../../primitives/hint';
import { isWorking, RunLine, TypingIndicator, useTick, type RunControls } from './agent-activity';
import { type ChannelComposerHandle, ChannelComposer, type ComposerCandidates, type ComposerEditing } from './composer/channel-composer';
import { MessageList } from './message-list';
import { type MessageActions, MessageRow } from './message-row';
import { draftKey } from './model/conversation';
import type { MentionNamer } from './model/mention-tokens';
import { lastOwnMessage } from './model/timeline';
import type { AgentRunView, AttachmentView, MessageView, TypingView } from './model/types';

export interface ThreadPanelProps {
  spaceId: string;
  /** "#general", or a DM's name. */
  place: string;
  root: MessageView | null;
  replies: readonly MessageView[];
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  /** The viewer's thread position when it opened: places its "New" line. */
  newAfterSeq: number | null;
  viewerId: string | null;
  locale: string;
  actions: MessageActions;
  runs: readonly AgentRunView[];
  runControls: RunControls;
  typing: readonly TypingView[];
  candidates: ComposerCandidates;
  name: MentionNamer;
  onSend: (text: string, attachments: AttachmentView[], alsoInChannel: boolean) => Promise<void>;
  onTyping?: () => void;
  onSaveEdit: (messageId: string, text: string) => Promise<void>;
  onInviteAgents?: (names: string[]) => Promise<void>;
  onAttach?: (files: File[]) => Promise<AttachmentView[]>;
  onRead?: (seq: number) => void;
  onClose: () => void;
  /** A channel offers "Also send to #channel"; a DM does not. */
  canAlsoSend: boolean;
  focusId?: string | null;
}

/**
 * The thread beside the conversation (Buzz §3.2): the parent first, then the
 * replies with their own "New" line, the working agent's line, people typing
 * and the reply box. Focus goes to the reply box; Esc closes from anywhere
 * outside a field.
 */
export function ThreadPanel(props: ThreadPanelProps) {
  const t = useTranslations('channels.thread');
  const composer = useRef<ChannelComposerHandle>(null);
  const [editing, setEditing] = useState<ComposerEditing | null>(null);
  const [alsoInChannel, setAlsoInChannel] = useState(false);
  const rootId = props.root?.id ?? null;
  const threadRuns = useMemo(() => props.runs.filter((run) => run.threadRootId === rootId || run.triggerMessageId === rootId), [props.runs, rootId]);
  const working = threadRuns.filter(isWorking);
  const now = useTick(working.length > 0);
  const runsByReply = useMemo(
    () => new Map(props.replies.map((reply) => [reply.id, threadRuns.filter((run) => run.triggerMessageId === reply.id)])),
    [props.replies, threadRuns],
  );

  const actions = useMemo<MessageActions>(
    () => ({
      ...props.actions,
      edit: (message) => setEditing({ messageId: message.id, text: message.text }),
    }),
    [props.actions],
  );

  useEffect(() => {
    const timer = setTimeout(() => composer.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [rootId]);

  const own = props.root?.author.kind === 'person' && props.root.author.id === props.viewerId;
  const placeholder = own || !props.root ? t('replyPlaceholder') : t('replyTo', { name: props.root.author.name });

  return (
    <aside aria-label={t('title')} className="bg-background flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-5">
        <h2 className="text-foreground text-sm font-medium">{t('title')}</h2>
        <span className="text-muted-foreground min-w-0 truncate text-xs">{props.place}</span>
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon-sm" className="ml-auto [&_svg]:size-4" aria-label={t('close')} onClick={props.onClose}>
            <XIcon />
          </Button>
        </Hint>
      </header>
      <MessageList
        messages={props.replies}
        viewerId={props.viewerId}
        locale={props.locale}
        actions={actions}
        newAfterSeq={props.newAfterSeq}
        isLoading={props.isLoading}
        error={props.error}
        onRetry={props.onRetry}
        hasOlder={false}
        loadingOlder={false}
        onLoadOlder={() => undefined}
        editingId={editing?.messageId}
        runsByMessage={runsByReply}
        onRead={props.onRead}
        inThread
        focusId={props.focusId}
        intro={
          props.root ? (
            <div className="pt-3">
              <MessageRow
                message={props.root}
                continued={false}
                viewerId={props.viewerId}
                locale={props.locale}
                actions={actions}
                inThread
                editing={editing?.messageId === props.root.id}
                runs={threadRuns.filter((run) => run.triggerMessageId === props.root?.id)}
              />
              <div className="flex items-center gap-3 px-5 py-2">
                <span className="text-muted-foreground shrink-0 text-xs">
                  {props.root.replyCount > 0 ? t('replies', { count: props.root.replyCount }) : t('noReplies')}
                </span>
                <span aria-hidden className="bg-border h-px flex-1" />
              </div>
            </div>
          ) : null
        }
        footer={
          working.length > 0 ? (
            <div className="flex flex-col gap-1 px-5 pb-2">
              {working.map((run) => (
                <RunLine key={run.id} run={run} controls={props.runControls} now={now} />
              ))}
            </div>
          ) : null
        }
      />
      <TypingIndicator entries={props.typing} threadRootId={rootId} viewerId={props.viewerId} />
      <ChannelComposer
        ref={composer}
        placeholder={placeholder}
        draftKey={draftKey(props.spaceId, rootId)}
        candidates={props.candidates}
        name={props.name}
        onSend={(text, attachments) => props.onSend(text, attachments, alsoInChannel).then(() => setAlsoInChannel(false))}
        onTyping={props.onTyping}
        onInviteAgents={props.onInviteAgents}
        onAttach={props.onAttach}
        editing={editing}
        onSaveEdit={(id, text) => props.onSaveEdit(id, text).then(() => setEditing(null))}
        onCancelEdit={() => setEditing(null)}
        onEditLast={() => {
          const last = lastOwnMessage(props.replies, props.viewerId);
          if (!last) return false;
          setEditing({ messageId: last.id, text: last.text });
          return true;
        }}
        onEscape={props.onClose}
        disabled={!props.root}
        className="pb-2"
      />
      {props.canAlsoSend ? (
        <label className="text-muted-foreground flex items-center gap-2 px-5 pb-3 text-xs">
          <Checkbox checked={alsoInChannel} onCheckedChange={(value) => setAlsoInChannel(value === true)} />
          {t('alsoSend', { place: props.place })}
        </label>
      ) : null}
    </aside>
  );
}
