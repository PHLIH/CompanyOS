'use client';

import { ArrowUpIcon, AtIcon, PaperclipIcon, PencilSimpleIcon, SmileyIcon, XIcon } from '@phosphor-icons/react';
import type { Editor, Range } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import type { EditorView } from '@tiptap/pm/view';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import { EmojiPicker } from '../../../primitives/emoji-picker';
import Hint from '../../../primitives/hint';
import { Modal, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../../primitives/modal';
import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover';
import { baseExtensions } from '../../../session/composer/editor/extensions';
import { createSuggestionExtension } from '../../../session/composer/editor/suggestion';
import { readDraft, TYPING_THROTTLE_MS, writeDraft } from '../model/conversation';
import { type MentionNamer, mentionsIn } from '../model/mention-tokens';
import type { AttachmentView } from '../model/types';
import { completionSuggestion } from './completion-menu';
import { type CompletionItem, type EmojiEntry, rankEmoji, rankMentions } from './completions';
import { ChannelMentionNode } from './mention-node';
import { docToText, textToDoc } from './serialize';

/** The markdown a formatting shortcut wraps the selection in. */
const MARKS: Record<string, string> = { b: '**', i: '_', e: '`', 'shift+x': '~~' };

/** Draft saves wait this long after the last keystroke. */
const DRAFT_SAVE_MS = 400;

export interface ComposerCandidates {
  people: Extract<CompletionItem, { kind: 'user' }>[];
  agents: Extract<CompletionItem, { kind: 'agent' }>[];
  channels: Extract<CompletionItem, { kind: 'space' }>[];
}

export interface ComposerEditing {
  messageId: string;
  text: string;
}

export interface ChannelComposerHandle {
  focus: () => void;
  /** Puts text (with tokens) into the box, replacing the draft. */
  setText: (text: string) => void;
  insertText: (text: string) => void;
}

export interface ChannelComposerProps {
  /** "Message #general", "Reply in thread". */
  placeholder: string;
  /** Where the draft lives (`draftKey`). */
  draftKey: string;
  candidates: ComposerCandidates;
  /** Names a token for a chip restored from a draft or an edit. */
  name: MentionNamer;
  /** Sends the message. Resolve to clear the box; reject to keep it. */
  onSend: (text: string, attachments: AttachmentView[]) => Promise<void> | void;
  /** A person typed (sent at most every 3 s). */
  onTyping?: () => void;
  /** ↑ in an empty box: edit the viewer's last message. Returns whether it did. */
  onEditLast?: () => boolean;
  /** The message being edited: the box holds its text, Enter saves, Esc cancels. */
  editing?: ComposerEditing | null;
  onSaveEdit?: (messageId: string, text: string) => Promise<void> | void;
  onCancelEdit?: () => void;
  /** Agents mentioned that are not in the conversation: offered an invite before sending. */
  onInviteAgents?: (names: string[]) => Promise<void>;
  /** Uploads picked or pasted files. Absent: no attach button. */
  onAttach?: (files: File[]) => Promise<AttachmentView[]>;
  /** Esc in an empty box that is not editing (mark the conversation read). */
  onEscape?: () => void;
  disabled?: boolean;
  /** Why the box is disabled (an archived channel). */
  disabledReason?: string;
  autoFocus?: boolean;
  className?: string;
}

let emojiCache: Promise<EmojiEntry[]> | null = null;
/** The emojibase dataset the app serves for the emoji picker, loaded once on the first `:`. */
function loadEmoji(): Promise<EmojiEntry[]> {
  emojiCache ??= fetch('/emojibase/en/data.json')
    .then((response) => (response.ok ? response.json() : []))
    .then((rows: EmojiEntry[]) => rows.filter((row) => row.emoji && row.label))
    .catch(() => {
      emojiCache = null;
      return [];
    });
  return emojiCache;
}

/**
 * The channel composer (Buzz spec §4): a rounded card with the text on top,
 * the tools under it and a round Send at the right. `@` people and agents,
 * `#` channels, `:` emoji; Enter sends, Shift+Enter breaks the line; ↑ in an
 * empty box edits the last message; the draft is kept per conversation.
 */
export const ChannelComposer = forwardRef<ChannelComposerHandle, ChannelComposerProps>(function ChannelComposer(props, ref) {
  const t = useTranslations('channels.composer');
  const [empty, setEmpty] = useState(true);
  const [sending, setSending] = useState(false);
  const [attachments, setAttachments] = useState<AttachmentView[]>([]);
  const [uploading, setUploading] = useState(0);
  const [invite, setInvite] = useState<{ names: string[]; text: string } | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Every value the editor's frozen extensions and key handler read goes through a ref.
  const live = useRef(props);
  live.current = props;
  const placeholderRef = useRef(props.placeholder);
  placeholderRef.current = props.editing ? t('editPlaceholder') : props.placeholder;
  const ownsKeys = useRef({ current: 0 }).current;
  const emoji = useRef<EmojiEntry[]>([]);
  const lastTyping = useRef(0);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitRef = useRef<() => void>(() => undefined);

  const pickMention = useCallback((editor: Editor, range: Range, item: CompletionItem) => {
    if (item.kind === 'emoji') {
      editor.chain().focus().deleteRange(range).insertContent(`${item.emoji} `).run();
      return;
    }
    editor
      .chain()
      .focus()
      .deleteRange(range)
      .insertContent([
        { type: 'channelMention', attrs: { kind: item.kind, id: item.id, label: item.label } },
        { type: 'text', text: ' ' },
      ])
      .run();
  }, []);

  const labels = useMemo(
    () => ({ label: t('mentionMenu'), outsideLabel: t('notInConversation'), agentLabel: t('agent') }),
    [t],
  );
  const extensions = useMemo(
    () => [
      ...baseExtensions(() => placeholderRef.current),
      ChannelMentionNode,
      createSuggestionExtension(
        'channelAt',
        completionSuggestion(
          {
            char: '@',
            items: (query) => rankMentions(query, [...live.current.candidates.people, ...live.current.candidates.agents]),
            pick: pickMention,
            labels,
          },
          ownsKeys,
        ),
      ),
      createSuggestionExtension(
        'channelHash',
        completionSuggestion({ char: '#', items: (query) => rankMentions(query, live.current.candidates.channels), pick: pickMention, labels }, ownsKeys),
      ),
      createSuggestionExtension(
        'channelColon',
        completionSuggestion(
          {
            char: ':',
            items: (query) => {
              if (query.length >= 2 && emoji.current.length === 0) void loadEmoji().then((rows) => (emoji.current = rows));
              return rankEmoji(query, emoji.current);
            },
            pick: pickMention,
            labels,
          },
          ownsKeys,
        ),
      ),
    ],
    // Built once: TipTap never rebuilds extensions; everything they read is a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handleKeyDown = useCallback(
    (view: EditorView, event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return false;
      if (ownsKeys.current > 0 && ['Enter', 'Tab', 'ArrowUp', 'ArrowDown'].includes(event.key)) return false;
      // Markdown marks around the selection: ⌘B bold, ⌘I italic, ⌘E code, ⌘⇧X strikethrough.
      const mod = event.metaKey || event.ctrlKey;
      const mark = mod ? MARKS[`${event.shiftKey ? 'shift+' : ''}${event.key.toLowerCase()}`] : undefined;
      if (mark) {
        event.preventDefault();
        const { from, to } = view.state.selection;
        view.dispatch(view.state.tr.insertText(mark, to).insertText(mark, from));
        return true;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.repeat) {
        event.preventDefault();
        submitRef.current();
        return true;
      }
      if (event.key === 'ArrowUp' && view.state.doc.textContent.length === 0 && view.state.doc.childCount <= 1 && !live.current.editing) {
        if (live.current.onEditLast?.()) {
          event.preventDefault();
          return true;
        }
      }
      if (event.key === 'Escape') {
        if (live.current.editing) {
          event.preventDefault();
          live.current.onCancelEdit?.();
          return true;
        }
        if (view.state.doc.textContent.length === 0) live.current.onEscape?.();
      }
      return false;
    },
    [ownsKeys],
  );

  const editor = useEditor({
    immediatelyRender: false,
    autofocus: props.autoFocus ? 'end' : false,
    editable: !props.disabled,
    extensions,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': props.placeholder,
        'data-channel-composer': '',
        class: 'outline-none min-h-[1.7em] max-h-[40vh] overflow-y-auto text-sm leading-relaxed',
      },
      handleKeyDown,
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length === 0 || !live.current.onAttach) return false;
        void attach(files);
        return true;
      },
    },
    onUpdate: ({ editor: current }) => {
      setEmpty(current.isEmpty);
      if (live.current.editing) return;
      const text = docToText(current.getJSON());
      if (draftTimer.current) clearTimeout(draftTimer.current);
      const key = live.current.draftKey;
      draftTimer.current = setTimeout(() => writeDraft(key, text), DRAFT_SAVE_MS);
      const now = Date.now();
      if (text && live.current.onTyping && now - lastTyping.current >= TYPING_THROTTLE_MS) {
        lastTyping.current = now;
        live.current.onTyping();
      }
    },
  });

  useEffect(() => {
    editor?.setEditable(!props.disabled, false);
  }, [editor, props.disabled]);

  // The draft of this conversation, when the editor mounts or the conversation changes.
  useEffect(() => {
    if (!editor || props.editing) return;
    const draft = readDraft(props.draftKey);
    editor.commands.setContent(textToDoc(draft, live.current.name), { emitUpdate: false });
    setEmpty(editor.isEmpty);
    return () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
      if (!editor.isDestroyed) writeDraft(props.draftKey, docToText(editor.getJSON()));
    };
  }, [editor, props.draftKey, props.editing]);

  // Editing: the message's text in the box, caret at the end.
  const editingId = props.editing?.messageId;
  useEffect(() => {
    if (!editor || !props.editing) return;
    editor.commands.setContent(textToDoc(props.editing.text, live.current.name), { emitUpdate: false });
    editor.commands.focus('end');
    setEmpty(editor.isEmpty);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, editingId]);

  async function attach(files: File[]) {
    const upload = live.current.onAttach;
    if (!upload || files.length === 0) return;
    setUploading((count) => count + files.length);
    try {
      const uploaded = await upload(files);
      setAttachments((current) => [...current, ...uploaded]);
    } finally {
      setUploading((count) => count - files.length);
    }
  }

  const finishSend = useCallback(
    async (text: string) => {
      const current = live.current;
      setSending(true);
      try {
        await current.onSend(text, attachments);
        editor?.commands.clearContent(true);
        setAttachments([]);
        writeDraft(current.draftKey, '');
      } finally {
        setSending(false);
        editor?.commands.focus();
      }
    },
    [attachments, editor],
  );

  const submit = useCallback(() => {
    if (!editor || sending || uploading > 0) return;
    const current = live.current;
    const text = docToText(editor.getJSON()).trim();
    if (current.editing) {
      if (!text) return;
      void Promise.resolve(current.onSaveEdit?.(current.editing.messageId, text)).then(() => editor.commands.clearContent(true));
      return;
    }
    if (!text && attachments.length === 0) return;
    const members = new Set(current.candidates.agents.filter((agent) => agent.member).map((agent) => agent.id));
    const outside = mentionsIn(text)
      .filter((ref) => ref.kind === 'agent' && !members.has(ref.id))
      .map((ref) => ref.id);
    if (outside.length > 0 && current.onInviteAgents) {
      setInvite({ names: outside, text });
      return;
    }
    void finishSend(text);
  }, [editor, sending, uploading, attachments, finishSend]);
  submitRef.current = submit;

  useImperativeHandle(
    ref,
    () => ({
      focus: () => editor?.commands.focus('end'),
      setText: (text: string) => {
        editor?.commands.setContent(textToDoc(text, live.current.name));
        editor?.commands.focus('end');
      },
      insertText: (text: string) => {
        editor?.chain().focus().insertContent(text).run();
      },
    }),
    [editor],
  );

  const insertAt = () => editor?.chain().focus().insertContent('@').run();
  const canSend = !empty || attachments.length > 0;
  const agentName = (name: string) => props.candidates.agents.find((agent) => agent.id === name)?.label ?? name;

  return (
    <div className={cn('px-5 pb-4', props.className)}>
      {props.editing ? (
        <div className="text-muted-foreground flex items-center gap-1.5 pb-1.5 text-xs">
          <PencilSimpleIcon className="size-3.5" />
          <span className="flex-1">{t('editing')}</span>
          <Button variant="ghost" size="xs" onClick={props.onCancelEdit}>
            {t('cancelEdit')}
          </Button>
        </div>
      ) : null}
      <div
        className={cn(
          'bg-popover focus-within:border-foreground/25 rounded-xl border px-3 pt-2.5 pb-1.5 transition-colors duration-fast',
          props.disabled && 'opacity-60',
        )}
        onDragOver={(event) => {
          if (props.onAttach && event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!props.onAttach) return;
          const files = Array.from(event.dataTransfer.files);
          if (files.length === 0) return;
          event.preventDefault();
          void attach(files);
        }}
      >
        {props.disabled && props.disabledReason ? (
          <p className="text-muted-foreground py-1 text-sm">{props.disabledReason}</p>
        ) : (
          <EditorContent editor={editor} className="kortix-composer-editor w-full" />
        )}
        {attachments.length > 0 || uploading > 0 ? (
          <ul className="flex flex-wrap gap-1.5 pt-2">
            {attachments.map((file, index) => (
              <li key={`${file.name}-${index}`} className="bg-card flex h-7 max-w-60 items-center gap-1.5 rounded-md border pr-1 pl-2 text-xs">
                <span className="truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={t('removeAttachment', { name: file.name })}
                  onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              </li>
            ))}
            {uploading > 0 ? <li className="text-muted-foreground flex h-7 items-center text-xs">{t('uploading', { count: uploading })}</li> : null}
          </ul>
        ) : null}
        <div className="flex items-center gap-0.5 pt-1.5">
          <ToolButton label={t('mention')} onClick={insertAt} disabled={props.disabled}>
            <AtIcon />
          </ToolButton>
          {props.onAttach ? (
            <>
              <ToolButton label={t('attach')} onClick={() => fileInput.current?.click()} disabled={props.disabled || !!props.editing}>
                <PaperclipIcon />
              </ToolButton>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  void attach(Array.from(event.target.files ?? []));
                  event.target.value = '';
                }}
              />
            </>
          ) : null}
          <Popover open={emojiOpen} onOpenChange={setEmojiOpen}>
            <Hint label={t('emoji')} side="top">
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={t('emoji')} disabled={props.disabled} className="text-muted-foreground hover:text-foreground [&_svg]:size-4">
                  <SmileyIcon />
                </Button>
              </PopoverTrigger>
            </Hint>
            <PopoverContent align="start" side="top" className="w-auto p-0">
              <EmojiPicker
                onEmojiSelect={({ emoji: picked }) => {
                  editor?.chain().focus().insertContent(picked).run();
                  setEmojiOpen(false);
                }}
              />
            </PopoverContent>
          </Popover>
          <span className="text-muted-foreground ml-auto hidden pr-2 text-xs @lg:inline">{t('hint')}</span>
          <Hint label={props.editing ? t('save') : t('send')} side="top">
            <Button
              size="icon-sm"
              variant={canSend ? 'default' : 'ghost'}
              aria-label={props.editing ? t('save') : t('send')}
              disabled={!canSend || sending || uploading > 0 || props.disabled}
              onClick={submit}
              className={cn('rounded-full [&_svg]:size-4', !canSend && 'ml-auto')}
            >
              <ArrowUpIcon weight="bold" />
            </Button>
          </Hint>
        </div>
      </div>
      <Modal open={!!invite} onOpenChange={(open) => !open && setInvite(null)}>
        <ModalContent className="sm:max-w-md">
          <ModalHeader>
            <ModalTitle>{t('inviteTitle')}</ModalTitle>
            <ModalDescription>
              {t('inviteDescription', { names: (invite?.names ?? []).map(agentName).join(', '), count: invite?.names.length ?? 0 })}
            </ModalDescription>
          </ModalHeader>
          <ModalFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const pending = invite;
                setInvite(null);
                if (pending) void finishSend(pending.text);
              }}
            >
              {t('sendWithoutInvite')}
            </Button>
            <Button
              size="sm"
              autoFocus
              onClick={async () => {
                const pending = invite;
                if (!pending) return;
                await props.onInviteAgents?.(pending.names);
                setInvite(null);
                void finishSend(pending.text);
              }}
            >
              {t('invite')}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </div>
  );
});

function ToolButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <Hint label={label} side="top">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        className="text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        {children}
      </Button>
    </Hint>
  );
}
