import type { JSONContent } from '@tiptap/core';

import { type MentionNamer, mentionToken, splitMentions } from '../model/mention-tokens';

/**
 * The composer's document ↔ the message text. Paragraphs and line breaks are
 * newlines; a mention chip is its token. Pure, so a draft, an edit and a
 * failed send all round-trip through one pair of functions.
 */
export function docToText(doc: JSONContent): string {
  const paragraphs = (doc.content ?? []).map((block) =>
    (block.content ?? [])
      .map((inline) => {
        if (inline.type === 'text') return inline.text ?? '';
        if (inline.type === 'hardBreak') return '\n';
        if (inline.type === 'channelMention') {
          const attrs = inline.attrs as { kind: 'user' | 'agent' | 'space'; id: string };
          return mentionToken({ kind: attrs.kind, id: attrs.id });
        }
        return '';
      })
      .join(''),
  );
  return paragraphs.join('\n').replace(/\s+$/u, '').replace(/^\n+/u, '');
}

/** The document for `text`: one paragraph per line, every token a chip named by `name`. */
export function textToDoc(text: string, name: MentionNamer): JSONContent {
  const lines = text.split('\n');
  return {
    type: 'doc',
    content: lines.map((line) => {
      const content: JSONContent[] = [];
      for (const segment of splitMentions(line)) {
        if (segment.type === 'text') {
          if (segment.text) content.push({ type: 'text', text: segment.text });
          continue;
        }
        const ref = segment.mention;
        const known = name(ref);
        content.push({
          type: 'channelMention',
          attrs: { kind: ref.kind, id: ref.id, label: known ?? (ref.kind === 'agent' ? ref.id : 'someone') },
        });
      }
      return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' };
    }),
  };
}
