/**
 * The light half of the memory turn hook, on the forward path of every prompt:
 * which route carries the memory `system`, the body edits, and the flag read.
 * It imports no memory or drives service, so a project with `chat`
 * off never loads them (`turn-context.ts` holds the rest).
 */
import { MEMORY_TURN_SYSTEM_MAX_CHARS } from '@kortix/api-contract';
import { eq } from 'drizzle-orm';
import { driveStorageAvailable } from '../drives/volumes';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { classifyRuntimeRequest } from '../sandbox-proxy/runtime-request';
import { db } from '../shared/db';
import { ttlMemo } from '../shared/ttl-memo';
import { projectsView } from '../workspaces/rows';

/**
 * `chat` of a project, read at most once per 30 s per replica: a
 * project with the flag off costs no thread query on its prompts.
 */
export const memoryChannelsOn = ttlMemo({
  ttlMs: 30_000,
  keyFn: (projectId: string) => projectId,
  loader: async (projectId: string) => {
    const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
    return driveStorageAvailable() && resolveFeatureFlag(row?.metadata, 'chat');
  },
});


/** Only the Kortix prompt route carries the memory `system`: not `/steer`, not the box's OpenCode-shaped `prompt_async`. */
export function isMemoryTurnRoute(method: string, path: string): boolean {
  const request = classifyRuntimeRequest(method, path);
  return request.kind === 'turn-start' && request.verb === 'prompt';
}

/** A JSON object body, or null for any other body. */
function jsonObject(body: ArrayBuffer | undefined): Record<string, unknown> | null {
  if (!body?.byteLength) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Prompt body keys kortixd reads that a client must never send: the old
 * channel router's space agents and thread files (`harness/pi/front.ts`).
 * The API no longer sets them; `withoutClientSystem` drops them.
 */
const SPACE_AGENTS_BODY_KEY = 'space_agents';
const THREAD_FILES_BODY_KEY = 'thread_files';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;

/**
 * The body without a `system` (or `thread_files`, `space_agents`, `author`) a
 * client sent: only the API sets a turn's system text, so a member who may
 * prompt a thread cannot add to its agent's system prompt, and only the API
 * names who wrote a prompt, so a member cannot write as another person. A body
 * without any of them is returned as it is (byte for byte).
 */
export function withoutClientSystem(body: ArrayBuffer | undefined): ArrayBuffer | undefined {
  const parsed = jsonObject(body);
  if (!parsed || ![
    'system', THREAD_FILES_BODY_KEY, SPACE_AGENTS_BODY_KEY, PROMPT_AUTHOR_BODY_KEY,
  ].some((key) => key in parsed)) return body;
  const { system: _client, [THREAD_FILES_BODY_KEY]: _files, [SPACE_AGENTS_BODY_KEY]: _agents, [PROMPT_AUTHOR_BODY_KEY]: _author, ...rest } = parsed;
  return encode(rest);
}

/**
 * The prompt body key of the person who wrote the prompt (`{ name }`,
 * KRTX-5121); only the API sets it. kortixd puts the name above the message
 * for the model (`harness/pi/prompt-author.ts`).
 */
export const PROMPT_AUTHOR_BODY_KEY = 'author';

/** The JSON object body with `author` set to `name`; any other body is returned as it is. */
export function withPromptAuthor(body: ArrayBuffer | undefined, name: string): ArrayBuffer | undefined {
  const parsed = jsonObject(body);
  if (!parsed) return body;
  return encode({ ...parsed, [PROMPT_AUTHOR_BODY_KEY]: { name } });
}

/** The JSON object body with the memory `system` set (any `system` in it is replaced); any other body is returned as it is. */
export function withMemoryTurn(body: ArrayBuffer | undefined, turn: { system: string }): ArrayBuffer | undefined {
  const parsed = jsonObject(body);
  if (!parsed) return body;
  const { system: _client, ...rest } = parsed;
  return encode({ ...rest, ...(turn.system.length <= MEMORY_TURN_SYSTEM_MAX_CHARS ? { system: turn.system } : {}) });
}

/**
 * A turn's `system` text: the origin block first and whole, then the other
 * parts (the memory list) in order, cut so the total stays within
 * `MEMORY_TURN_SYSTEM_MAX_CHARS` (`withMemoryTurn` drops a longer one whole).
 * What gets cut is the end: the memory list, never the origin block.
 */
export function turnSystemText(where: string | null, parts: readonly (string | null | undefined)[]): string {
  const head = where ?? '';
  const rest = parts.filter(Boolean).join('\n\n');
  if (!rest) return head.slice(0, MEMORY_TURN_SYSTEM_MAX_CHARS);
  if (!head) return rest.slice(0, MEMORY_TURN_SYSTEM_MAX_CHARS);
  return `${head}\n\n${rest}`.slice(0, MEMORY_TURN_SYSTEM_MAX_CHARS);
}
