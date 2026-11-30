/**
 * `kortix messages` — post and read in Kortix's own channels (Channels v2).
 *
 * Inside a session a channel message started (`KORTIX_SESSION_ID`), the agent
 * answers with it exactly as a Slack agent answers with `slack send`: `send`
 * posts in the thread that woke the session, and the reads cover the channels
 * and threads that session answers in (`/sessions/:sessionId/channel/…`, the
 * session's own token). Outside a session, a person's token posts and reads
 * where that person may (`/spaces/:spaceId/messages`, …) and names the channel
 * with `--channel`.
 *
 * Every verb prints JSON.
 */
import { readFileSync } from 'node:fs';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, missing, resolveProjectContext, surfaceApiError, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import type { ApiClient } from '../api/client.ts';
import { help } from '../style.ts';

const HELP = help`Usage: kortix messages <verb> [args] [options]

Post and read in the workspace's channels, threads and direct messages. Every
verb prints JSON.

Inside a session a channel message started, you answer that message with
these verbs: \`send\` posts in the thread that woke you (in a direct message, in
the conversation), and the reads cover the channels and threads you answer in.
Your assistant text is never shown to anyone: post your answer with \`send\`.

Outside a session you act as yourself: name the channel with --channel.

Verbs:
  send "<text>"                   Post. In a session: in your thread by default.
       [--to-channel]             Post at the top level of the channel instead.
       [--thread <message id>]    Post in another thread.
       [--channel <channel>]      The channel (outside a session: required).
       [--text-file <path>]       Read the text from a file ("-" reads stdin).
  step "<what you are doing>"     In a session: the working line people see under
                                  the message ("Reading the logs").
  react <message id> <emoji>      React to a message.
  unreact <message id> <emoji>    Take your reaction back.
  edit <message id> "<text>"      Edit your own message.
  delete <message id>             Delete your own message.
  read [--channel <channel>]      The newest messages of the channel.
       [--limit <n>] [--before <seq>]
  thread [<message id>]           A thread: its first message and the replies.
                                  In a session: your thread by default.
  search "<words>" [--limit <n>]  Messages whose text holds the words.
  channels                        In a session: the channels and threads you answer
                                  in. Outside: the channels you may see.

<channel> is a channel id, #slug (or slug), or dm:<agent>.

Mentions: write <@user:USER_ID> for a person and <@agent:NAME> for an agent.
Mention an agent only to hand it work: a mention wakes it.

Options:
  --workspace <id>  Workspace id (default: the linked or session workspace).
  --host <name>     Operate against a non-default Kortix host.
  -h, --help        Show this help.

Examples:
  kortix messages send "2 + 2 = 4."
  kortix messages step "Reading the incident logs"
  kortix messages send --text-file /tmp/answer.md
  kortix messages react 3f2a1b9c-… 👍
  kortix messages thread
  kortix messages send "Ready for review" --channel '#launch'
`;

const VERBS = ['send', 'step', 'react', 'unreact', 'edit', 'delete', 'read', 'thread', 'search', 'channels'] as const;
type Verb = (typeof VERBS)[number];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface SpaceRow {
  space_id: string;
  kind: string;
  slug: string | null;
  name: string;
  dm_agent_name?: string | null;
}

/** A channel in a listing by id, `#slug`/slug or `dm:<agent>` (pure). */
export function findChannel(spaces: readonly SpaceRow[], ref: string): SpaceRow | null {
  const clean = ref.trim();
  if (UUID.test(clean)) return spaces.find((s) => s.space_id.toLowerCase() === clean.toLowerCase()) ?? null;
  if (clean.toLowerCase().startsWith('dm:')) {
    const agent = clean.slice(3).toLowerCase();
    return spaces.find((s) => s.kind === 'dm' && s.dm_agent_name?.toLowerCase() === agent) ?? null;
  }
  const slug = clean.replace(/^#/, '').toLowerCase();
  return spaces.find((s) => s.kind === 'channel' && s.slug === slug) ?? null;
}

/** The message text: the positional words, else `--text-file` (`-` = stdin). */
function readText(words: readonly string[], textFile: string | undefined): string | null {
  if (textFile) return textFile === '-' ? readFileSync(0, 'utf8') : readFileSync(textFile, 'utf8');
  const text = words.join(' ');
  return text.trim() ? text : null;
}

function intFlag(value: string | undefined, name: string): number | undefined | string {
  if (value === undefined) return undefined;
  return /^\d{1,9}$/.test(value) ? Number(value) : `${name} needs a whole number.`;
}

function query(params: Record<string, string | number | undefined>): string {
  const entries = Object.entries(params).filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== '');
  return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : '';
}

interface Parsed {
  verb: Verb;
  args: string[];
  channel?: string;
  thread?: string;
  textFile?: string;
  toChannel: boolean;
  limit?: number;
  before?: number;
  project?: string;
  host?: string;
}

function parse(argv: string[]): Parsed | string {
  const rest = [...argv];
  let parsed: Omit<Parsed, 'verb' | 'args' | 'limit' | 'before'> & { limit?: string; before?: string };
  try {
    parsed = {
      channel: takeFlagValue(rest, ['--channel', '--space']),
      thread: takeFlagValue(rest, ['--thread']),
      textFile: takeFlagValue(rest, ['--text-file']),
      limit: takeFlagValue(rest, ['--limit']),
      before: takeFlagValue(rest, ['--before']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
      toChannel: takeFlagBool(rest, ['--to-channel']),
    };
    takeFlagBool(rest, ['--json']);
  } catch (err) {
    return (err as Error).message;
  }
  const verb = rest.shift() ?? '';
  if (!(VERBS as readonly string[]).includes(verb)) return `Unknown verb "${verb}". Run \`kortix messages --help\`.`;
  const limit = intFlag(parsed.limit, '--limit');
  const before = intFlag(parsed.before, '--before');
  if (typeof limit === 'string') return limit;
  if (typeof before === 'string') return before;
  return { ...parsed, verb: verb as Verb, args: rest, limit, before };
}

/** In a session: the session's own channel routes. */
async function runInSession(client: ApiClient, projectId: string, sessionId: string, p: Parsed): Promise<number> {
  const at = `/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/channel`;
  const channelId = async (): Promise<string | undefined | null> => {
    if (!p.channel) return undefined;
    if (UUID.test(p.channel)) return p.channel;
    const binding = await client.get<{ conversations: Array<{ space_id: string; name: string }> }>(at);
    const name = p.channel.startsWith('#') ? p.channel : `#${p.channel}`;
    return binding.conversations.find((c) => c.name.toLowerCase() === name.toLowerCase())?.space_id ?? null;
  };
  switch (p.verb) {
    case 'send': {
      const text = readText(p.args, p.textFile);
      if (!text) return missing('the message, e.g. kortix messages send "2 + 2 = 4."');
      const space = await channelId();
      if (space === null) return fail(`You do not answer in ${p.channel}. Run \`kortix messages channels\`.`);
      emitJson(await client.post(`${at}/messages`, { text, ...(p.toChannel ? { to_channel: true } : {}), ...(p.thread ? { thread_root_id: p.thread } : {}), ...(space ? { space_id: space } : {}) }));
      return 0;
    }
    case 'step': {
      const step = p.args.join(' ').trim();
      if (!step) return missing('what you are doing, e.g. kortix messages step "Reading the logs"');
      emitJson(await client.put(`${at}/step`, { step }));
      return 0;
    }
    case 'react':
    case 'unreact': {
      const [messageId, emoji] = p.args;
      if (!messageId || !emoji) return missing(`<message id> <emoji>, e.g. kortix messages ${p.verb} 3f2a… 👍`);
      emitJson(await client.put(`${at}/reactions`, { message_id: messageId, emoji, ...(p.verb === 'unreact' ? { remove: true } : {}) }));
      return 0;
    }
    case 'edit': {
      const [messageId, ...words] = p.args;
      const text = readText(words, p.textFile);
      if (!messageId || !text) return missing('<message id> "<text>"');
      emitJson(await client.patch(`${at}/messages/${encodeURIComponent(messageId)}`, { text }));
      return 0;
    }
    case 'delete': {
      const [messageId] = p.args;
      if (!messageId) return missing('<message id>');
      emitJson(await client.delete(`${at}/messages/${encodeURIComponent(messageId)}`));
      return 0;
    }
    case 'read': {
      const space = await channelId();
      if (space === null) return fail(`You do not answer in ${p.channel}. Run \`kortix messages channels\`.`);
      emitJson(await client.get(`${at}/history${query({ space_id: space, limit: p.limit, before_seq: p.before })}`));
      return 0;
    }
    case 'thread':
      emitJson(await client.get(`${at}/thread${query({ thread_root_id: p.args[0] ?? p.thread })}`));
      return 0;
    case 'search': {
      const words = p.args.join(' ').trim();
      if (!words) return missing('the words, e.g. kortix messages search "launch date"');
      emitJson(await client.get(`${at}/search${query({ q: words, limit: p.limit })}`));
      return 0;
    }
    case 'channels':
      emitJson(await client.get(at));
      return 0;
  }
}

/** Outside a session: a person's routes. */
async function runAsPerson(client: ApiClient, projectId: string, p: Parsed): Promise<number> {
  const ws = `/workspaces/${encodeURIComponent(projectId)}`;
  const listSpaces = async () => (await client.get<{ spaces: SpaceRow[] }>(`${ws}/spaces`)).spaces;
  const space = async (): Promise<SpaceRow | string> => {
    if (!p.channel) return 'Name the channel: --channel <id|#slug|dm:agent>.';
    return findChannel(await listSpaces(), p.channel) ?? `No channel "${p.channel}" you may see. Run \`kortix messages channels\`.`;
  };
  const enc = encodeURIComponent;
  switch (p.verb) {
    case 'send': {
      const text = readText(p.args, p.textFile);
      if (!text) return missing('the message, e.g. kortix messages send "Ready for review" --channel #launch');
      const target = await space();
      if (typeof target === 'string') return fail(target);
      emitJson(
        await client.post(`${ws}/spaces/${enc(target.space_id)}/messages`, {
          text,
          ...(p.thread ? { thread_root_id: p.thread } : {}),
          client_id: `cli-${crypto.randomUUID()}`,
        }),
      );
      return 0;
    }
    case 'step':
      return fail('`step` runs inside a session a channel message started.');
    case 'react':
    case 'unreact': {
      const [messageId, emoji] = p.args;
      if (!messageId || !emoji) return missing('<message id> <emoji>');
      const path = `${ws}/channel-messages/${enc(messageId)}/reactions/${enc(emoji)}`;
      emitJson(p.verb === 'react' ? await client.put(path) : await client.delete(path));
      return 0;
    }
    case 'edit': {
      const [messageId, ...words] = p.args;
      const text = readText(words, p.textFile);
      if (!messageId || !text) return missing('<message id> "<text>"');
      emitJson(await client.patch(`${ws}/channel-messages/${enc(messageId)}`, { text }));
      return 0;
    }
    case 'delete': {
      const [messageId] = p.args;
      if (!messageId) return missing('<message id>');
      emitJson(await client.delete(`${ws}/channel-messages/${enc(messageId)}`));
      return 0;
    }
    case 'read': {
      const target = await space();
      if (typeof target === 'string') return fail(target);
      emitJson(await client.get(`${ws}/spaces/${enc(target.space_id)}/messages${query({ limit: p.limit, before_seq: p.before })}`));
      return 0;
    }
    case 'thread': {
      const root = p.args[0] ?? p.thread;
      if (!root) return missing('<message id> of the thread');
      const target = await space();
      if (typeof target === 'string') return fail(target);
      emitJson(await client.get(`${ws}/spaces/${enc(target.space_id)}/messages/${enc(root)}/thread`));
      return 0;
    }
    case 'search': {
      const words = p.args.join(' ').trim();
      if (!words) return missing('the words');
      emitJson(await client.get(`${ws}/channels/search${query({ q: words })}`));
      return 0;
    }
    case 'channels':
      emitJson({ spaces: await listSpaces() });
      return 0;
  }
}

export async function runMessages(argv: string[]): Promise<number> {
  const helpExit = splitHelp(argv, HELP);
  if (helpExit !== null) return helpExit;
  const p = parse(argv);
  if (typeof p === 'string') return fail(p);
  const ctx = await resolveProjectContext({ projectArg: p.project, hostArg: p.host });
  if (!ctx) return 1;
  const sessionId = process.env.KORTIX_SESSION_ID?.trim();
  try {
    return sessionId ? await runInSession(ctx.client, ctx.projectId, sessionId, p) : await runAsPerson(ctx.client, ctx.projectId, p);
  } catch (err) {
    return surfaceApiError(err);
  }
}
