/**
 * The session browser: `kortix` as an agent-browser browser provider
 * (`browser.provider`), and `kortix browser status`.
 *
 * With the workspace flag `platinum_browser` on, the API boots the box with
 * `AGENT_BROWSER_PROVIDER=kortix` (apps/api/src/projects/lib/feature-flag-env.ts).
 * Every agent-browser command then launches through this plugin instead of
 * starting the Chromium baked into the image:
 *
 *   browser.launch  asks the API for this session's cloud browser
 *                   (`POST /workspaces/:id/session-browser/launch`): the one the
 *                   Browser connector opened (a Browser account this session
 *                   holds, or the session's own fresh browser), else a new own
 *                   browser, with a fresh CDP URL. agent-browser connects to it.
 *   browser.close   `agent-browser close`: the API deletes the session's cloud
 *                   browser (an account's browser is saved and closed).
 *
 * When the API says the cloud browser cannot be used (the flag went off,
 * Platinum is not configured, out of capacity, a failed create), or the API
 * does not answer, the plugin launches the in-sandbox Chromium instead, through
 * agent-browser itself in a private namespace, so it starts with the image's
 * executable, args and display exactly as without the flag, and hands its CDP
 * URL back. A browser that is still starting is not a failure: the plugin
 * answers `success: false` and the next command picks the same browser up.
 *
 * agent-browser hides a provider's error text, so every refusal and every
 * fallback is kept in a file that `kortix browser status` shows. The CDP URL
 * goes only to agent-browser, never to stdout of a command or a log.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configFilePath } from '../api/config.ts';
import { ApiError, createApiClient } from '../api/client.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError, takeFlagBool, type CtxOpts } from '../command-helpers.ts';
import { splitHelp } from '../command-argv.ts';
import { C, help, status } from '../style.ts';

/** agent-browser stops waiting for a launch after ~30 s; the API answers `starting` before that. */
const LAUNCH_DEADLINE_MS = 27_000;
/** A note older than this is about another attempt. */
const NOTE_FRESH_MS = 15 * 60_000;
/** The private agent-browser namespace of the in-sandbox fallback browser. */
export const LOCAL_NAMESPACE = 'kortix-local-browser';

export interface PluginReply {
  success: boolean;
  browser?: { cdpUrl: string; directPage: boolean; metadata: Record<string, string>; cleanup: Record<string, string> };
  error?: string;
}

/** What the API answers a launch. `cdp_url` is a credential: it goes only into the plugin reply. */
export type LaunchAnswer =
  | { kind: 'cloud'; cdp_url: string; run_id: string; browser: 'session' | 'account'; account?: string | null; headful: boolean }
  | { kind: 'local'; reason: string; message: string };

interface LaunchNote {
  at: string;
  outcome: 'cloud' | 'local' | 'starting' | 'refused';
  reason: string | null;
  message: string;
}

function notePath(): string {
  return join(dirname(configFilePath()), 'session-browser-last-launch.json');
}

/** Why the last launch went where it went. No URL, no token. */
function recordNote(note: Omit<LaunchNote, 'at'>): void {
  try {
    const path = notePath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ ...note, at: new Date().toISOString() }), { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {
    // Diagnostics only: a read-only home must not change the plugin's answer.
  }
}

function readNote(now: number): LaunchNote | null {
  try {
    const note = JSON.parse(readFileSync(notePath(), 'utf8')) as LaunchNote;
    const at = Date.parse(note.at);
    return Number.isFinite(at) && now - at < NOTE_FRESH_MS ? note : null;
  } catch {
    return null;
  }
}

type Runner = (args: string[], env: NodeJS.ProcessEnv) => { code: number; stdout: string };

const runAgentBrowser: Runner = (args, env) => {
  const r = spawnSync('agent-browser', args, { env, encoding: 'utf8', timeout: 25_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '' };
};

/** Tests replace the agent-browser runner and the clock-free API call. */
export const deps: {
  runAgentBrowser: Runner;
  launch: (opts: CtxOpts, body: Record<string, unknown>) => Promise<LaunchAnswer>;
  close: (opts: CtxOpts, body: Record<string, unknown>) => Promise<void>;
} = {
  runAgentBrowser,
  launch: apiLaunch,
  close: apiClose,
};

/** The fallback's agent-browser: no provider, its own namespace, the image's own launch settings. */
function localEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AGENT_BROWSER_PROVIDER;
  delete env.AGENT_BROWSER_CDP;
  delete env.AGENT_BROWSER_AUTO_CONNECT;
  // The daemon that runs this plugin sets these for itself: a nested CLI that inherits
  // AGENT_BROWSER_DAEMON starts as a second daemon instead of a client and never answers
  // (the fallback hung 30 s on every command, found in the live E2E).
  delete env.AGENT_BROWSER_DAEMON;
  delete env.AGENT_BROWSER_SESSION;
  env.AGENT_BROWSER_NAMESPACE = LOCAL_NAMESPACE;
  return env;
}

function agentBrowserSession(request: Record<string, unknown>): string {
  const name = typeof request.session === 'string' ? request.session : '';
  return /^[\p{L}\p{N}_-]{1,64}$/u.test(name) ? name : 'default';
}

/**
 * The fallback's own agent-browser session. It must differ from the session this
 * plugin runs for: agent-browser names a session's socket and daemon by session name
 * alone, so a nested `--session work` finds the outer daemon of `work` (the one
 * running this plugin), asks it to restart with other settings and kills it
 * (live E2E: the outer command died with "Invalid response: EOF").
 */
export function localSession(session: string): string {
  return `kb-${session}`.slice(0, 40);
}

/** Start (or reuse) the in-sandbox Chromium and answer its CDP URL. */
export function launchLocal(session: string): PluginReply {
  const env = localEnv();
  const nested = localSession(session);
  const opened = deps.runAgentBrowser(['--session', nested, 'open', 'about:blank'], env);
  if (opened.code !== 0) return { success: false, error: 'the in-sandbox browser did not start' };
  const got = deps.runAgentBrowser(['--session', nested, '--json', 'get', 'cdp-url'], env);
  let cdpUrl = '';
  try {
    cdpUrl = String((JSON.parse(got.stdout) as { data?: { cdpUrl?: unknown } }).data?.cdpUrl ?? '');
  } catch {
    cdpUrl = '';
  }
  if (!cdpUrl.startsWith('ws://127.0.0.1:') && !cdpUrl.startsWith('ws://localhost:')) {
    return { success: false, error: 'the in-sandbox browser has no CDP URL' };
  }
  return {
    success: true,
    browser: { cdpUrl, directPage: false, metadata: { kortix_browser: 'local' }, cleanup: { kind: 'local', session } },
  };
}

async function apiLaunch(opts: CtxOpts, body: Record<string, unknown>): Promise<LaunchAnswer> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) throw new Error('The kortix CLI has no session credential in this sandbox.');
  const client = createApiClient({ apiBase: ctx.client.apiBase, token: ctx.auth.token, signal: AbortSignal.timeout(LAUNCH_DEADLINE_MS) });
  return client.post<LaunchAnswer>(`/workspaces/${ctx.projectId}/session-browser/launch`, body);
}

async function apiClose(opts: CtxOpts, body: Record<string, unknown>): Promise<void> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) throw new Error('The kortix CLI has no session credential in this sandbox.');
  await ctx.client.post(`/workspaces/${ctx.projectId}/session-browser/close`, body);
}

/** `browser.launch`: this session's cloud browser, or the in-sandbox one when the cloud browser cannot be used. */
export async function browserProviderLaunch(request: Record<string, unknown>, opts: CtxOpts): Promise<PluginReply> {
  const session = agentBrowserSession(request);
  const launchOptions = (request.launchOptions ?? {}) as { headed?: unknown };
  let answer: LaunchAnswer;
  try {
    answer = await deps.launch(opts, { agent_browser_session: session, headed: launchOptions.headed === true });
  } catch (err) {
    const body = (err instanceof ApiError ? err.body : null) as { code?: unknown; error?: unknown; retry_after_seconds?: unknown } | null;
    const code = typeof body?.code === 'string' ? body.code : null;
    const message = typeof body?.error === 'string' ? body.error : err instanceof Error ? err.message : String(err);
    if (code === 'session_browser_starting') {
      recordNote({ outcome: 'starting', reason: code, message });
      process.stderr.write(`kortix: ${message}\n`);
      return { success: false, error: message };
    }
    if (err instanceof ApiError && err.status < 500 && err.status !== 429 && err.status !== 408) {
      // A refusal (a person holds the account, the session is gone): no silent switch to another browser.
      recordNote({ outcome: 'refused', reason: code ?? `http_${err.status}`, message });
      process.stderr.write(`kortix: ${message}\n`);
      return { success: false, error: message };
    }
    // The API did not answer: the agent keeps a browser, the one in the sandbox.
    recordNote({ outcome: 'local', reason: code ?? 'api_unreachable', message: `The cloud browser could not be reached (${message}). Using the browser inside the sandbox.` });
    return launchLocal(session);
  }
  if (answer.kind === 'local') {
    recordNote({ outcome: 'local', reason: answer.reason, message: answer.message });
    return launchLocal(session);
  }
  recordNote({
    outcome: 'cloud',
    reason: null,
    message: answer.browser === 'account' ? `The cloud browser of the Browser account ${answer.account ?? ''}`.trim() : 'This session’s cloud browser',
  });
  return {
    success: true,
    browser: {
      cdpUrl: answer.cdp_url,
      directPage: false,
      metadata: { kortix_browser: answer.browser },
      cleanup: { kind: 'cloud', run_id: answer.run_id },
    },
  };
}

/** `browser.close`: `agent-browser close` ends the browser it launched. */
export async function browserProviderClose(request: Record<string, unknown>, opts: CtxOpts): Promise<PluginReply> {
  if (request.kind === 'local') {
    const session = typeof request.session === 'string' ? request.session : 'default';
    deps.runAgentBrowser(['--session', localSession(session), 'close'], localEnv());
    return { success: true };
  }
  if (request.kind === 'cloud' && typeof request.run_id === 'string') {
    try {
      await deps.close(opts, { run_id: request.run_id });
    } catch (err) {
      // The API's sweep deletes the browser when the session idles; a failed close costs minutes, not the browser.
      process.stderr.write(`kortix: the cloud browser was not closed now: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  return { success: true };
}

const HELP = help`Usage: kortix browser status [--json]

This session's browser. With the workspace's cloud browser on, every
agent-browser command drives a cloud browser that the person can watch and
take over in the session's Cloud browser panel.

Subcommands:
  status    Where the browser runs (cloud or in this sandbox), and why the
            last launch went there.

Options:
  --json    Machine-readable output.
  -h, --help
`;

interface StatusAnswer {
  enabled: boolean;
  browser: null | {
    kind: 'session' | 'account';
    state: string;
    account?: string | null;
    headful: boolean;
    country: string | null;
    proxy: string;
    takeover: null | { active: boolean; instructions?: string | null };
    /** While starting: when the start began and how long one typically takes (an older API omits it). */
    starting?: null | { since: string; typical_seconds: number };
    /** The agent asked for the person and waits (an older API omits it). */
    request?: null | { reason: string; expires_at: string };
    /** CAPTCHA solving in the browser, and Platinum's latest challenge (an older API omits it). */
    captcha?: null | { mode: string; solved: number; last: { type: string; status: string; code: string | null } | null };
  };
}

/** "starting (~N s)" while a start is younger than a typical one; the state as it is otherwise. */
export function browserStateLine(state: string, starting: { since: string; typical_seconds: number } | null | undefined, now: number): string {
  if (state !== 'starting' || !starting) return state;
  const left = Math.ceil((Date.parse(starting.since) + starting.typical_seconds * 1_000 - now) / 1_000);
  return Number.isFinite(left) && left > 0 ? `starting (~${left} s)` : state;
}

export async function runBrowser(argv: string[]): Promise<number> {
  const h = splitHelp(argv, HELP);
  if (h !== null) return h;
  const rest = [...argv];
  let json: boolean;
  try {
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const sub = rest.shift() ?? 'status';
  if (sub !== 'status') return fail(`Unknown subcommand "${sub}". Run \`kortix browser --help\`.`);
  const ctx = await resolveProjectContext({});
  if (!ctx) return 1;
  let answer: StatusAnswer;
  try {
    answer = await ctx.client.get<StatusAnswer>(`/workspaces/${ctx.projectId}/session-browser`);
  } catch (err) {
    return surfaceApiError(err);
  }
  const note = readNote(Date.now());
  if (json) {
    emitJson({ ...answer, ...(note ? { last_launch: note } : {}) });
    return 0;
  }
  if (!answer.enabled) {
    process.stdout.write(`${status.info('The cloud browser is off for this workspace: agent-browser uses the browser inside this sandbox.')}\n`);
  } else if (!answer.browser) {
    process.stdout.write(`${status.info('No cloud browser yet. The first agent-browser command starts one.')}\n`);
  } else {
    const b = answer.browser;
    const what = b.kind === 'account' ? `Browser account ${b.account ?? ''}`.trim() : 'Session cloud browser';
    process.stdout.write(`${status.ok(`${what}: ${browserStateLine(b.state, b.starting, Date.now())}`)}\n`);
    process.stdout.write(`     ${C.dim}Network:${C.reset} ${b.proxy}${b.country ? ` (${b.country})` : ''} · ${b.headful ? 'headful' : 'headless'}\n`);
    if (b.captcha) {
      const last = b.captcha.last ? ` · last: ${b.captcha.last.type} ${b.captcha.last.status}${b.captcha.last.code ? ` (${b.captcha.last.code})` : ''}` : '';
      process.stdout.write(`     ${C.dim}Captcha:${C.reset} ${b.captcha.mode} · ${b.captcha.solved} solved${last}\n`);
    }
    if (b.request) {
      process.stdout.write(`     ${C.yellow}Waiting for the person: ${b.request.reason}. Your input is held until they press Done.${C.reset}\n`);
    } else if (b.takeover?.active) {
      process.stdout.write(`     ${C.yellow}A person has control. Your input is held until they release it.${C.reset}\n`);
    }
  }
  if (note) {
    const line = `Last launch (${note.at}): ${note.outcome}${note.reason ? ` · ${note.reason}` : ''}`;
    process.stdout.write(`\n${note.outcome === 'cloud' ? status.info(line) : status.warn(line)}\n  ${C.dim}${note.message}${C.reset}\n`);
  }
  return 0;
}
