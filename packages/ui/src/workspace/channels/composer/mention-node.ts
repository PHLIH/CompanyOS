import { mergeAttributes, Node } from '@tiptap/core';

import { mentionToken, type MentionKind } from '../model/mention-tokens';

export interface ChannelMentionAttrs {
  kind: MentionKind;
  /** A user id, an agent name, or a space id. */
  id: string;
  /** What the chip shows, without `@` or `#`. */
  label: string;
}

/** The chip's text: `@Ana`, `@Scout`, `#general`. */
export function chipText(attrs: ChannelMentionAttrs): string {
  return attrs.kind === 'space' ? `#${attrs.label}` : `@${attrs.label}`;
}

const CHIP = 'rounded-sm bg-primary/[0.08] px-1 font-medium text-foreground whitespace-nowrap align-baseline';

/**
 * An atomic mention chip in the channel composer: the caret never lands in
 * it, one Backspace removes it. It serializes to the message's mention token
 * (`<@user:ID>`, `<@agent:NAME>`, `<#space:ID>`), so the text on the wire is
 * exactly what the server parses.
 */
export const ChannelMentionNode = Node.create({
  name: 'channelMention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return {
      kind: {
        default: 'user',
        parseHTML: (element) => element.getAttribute('data-kind'),
        renderHTML: (attrs) => ({ 'data-kind': attrs.kind }),
      },
      id: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-id'),
        renderHTML: (attrs) => ({ 'data-id': attrs.id }),
      },
      label: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-label'),
        renderHTML: (attrs) => ({ 'data-label': attrs.label }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-channel-mention]' }];
  },

  renderHTML({ HTMLAttributes, node }) {
    const attrs = node.attrs as ChannelMentionAttrs;
    return ['span', mergeAttributes(HTMLAttributes, { 'data-channel-mention': '', class: CHIP }), chipText(attrs)];
  },

  renderText({ node }) {
    const attrs = node.attrs as ChannelMentionAttrs;
    return mentionToken({ kind: attrs.kind, id: attrs.id });
  },
});
