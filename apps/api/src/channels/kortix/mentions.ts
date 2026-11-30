/**
 * Mention tokens in a channel message's text (Channels v2):
 *
 *   <@user:UUID>   a person
 *   <@agent:NAME>  an agent of kortix.yaml
 *   <#space:UUID>  a channel or DM
 *
 * Clients render them as chips. The server parses them into `mentions` and
 * never trusts a client-sent list.
 */
import type { ChannelMentions } from '@kortix/api-contract';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const USER_TOKEN = new RegExp(`<@user:(${UUID})>`, 'g');
const AGENT_TOKEN = /<@agent:([A-Za-z0-9][A-Za-z0-9_.-]{0,127})>/g;
const SPACE_TOKEN = new RegExp(`<#space:(${UUID})>`, 'g');

/** At most this many ids of one kind are kept: a pasted wall of tokens notifies nobody extra. */
export const MENTIONS_PER_KIND_MAX = 50;

function collect(text: string, pattern: RegExp, normalize: (value: string) => string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const value = normalize(match[1]!);
    if (!out.includes(value)) out.push(value);
    if (out.length >= MENTIONS_PER_KIND_MAX) break;
  }
  return out;
}

/** The distinct mentions of `text`, in order of first appearance. */
export function parseMentions(text: string): ChannelMentions {
  return {
    users: collect(text, USER_TOKEN, (id) => id.toLowerCase()),
    agents: collect(text, AGENT_TOKEN, (name) => name),
    spaces: collect(text, SPACE_TOKEN, (id) => id.toLowerCase()),
  };
}

export const EMPTY_MENTIONS: ChannelMentions = { users: [], agents: [], spaces: [] };
