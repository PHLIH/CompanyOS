/**
 * `kortix_browser`: the Browser connector, the tools an agent calls on one
 * account (the account the gateway resolved: `--account`, the session's
 * binding, or the only one). The account and the caller come from the
 * per-call token (./call-token.ts), never from the arguments.
 *
 * Risk: `open` is a write (it acts as the person on the site): in a workspace
 * whose tool rules follow risk it asks a person first, and "allow for this
 * session" covers the rest of the session. The other tools manage only Kortix's
 * own lease and state, never the site, so they run as reads.
 *
 * The CDP URL goes back under `caller_only`: `kortix connectors call …
 * --secrets-to <file>` writes it to a 0600 file and the transcript keeps only
 * the path.
 */
import { CALLER_ONLY_KEY } from '../../args-preview';
import { type AgentTool, b, i, READ, s, schema, ToolInputError, WRITE } from '../tool';
import {
  BrowserAccountError,
  closeForCaller,
  openForCaller,
  reportSignedOut,
  statusForCaller,
  type BrowserCaller,
} from './accounts';

export interface BrowserToolState {
  projectId: string;
  connectionId: string;
  caller: BrowserCaller;
}

/** A refusal the agent can act on, as the tool error text. */
async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BrowserAccountError) {
      const held = typeof error.details.held_until === 'string' ? ` (held until ${error.details.held_until})` : '';
      const retry = typeof error.details.retry_after_seconds === 'number' ? ` (retry after ${error.details.retry_after_seconds} s)` : '';
      throw new ToolInputError(`${error.code}: ${error.message}${held}${retry}`);
    }
    throw error;
  }
}

type Ctx = Parameters<AgentTool['run']>[1];

function target(ctx: Ctx): BrowserToolState {
  const state = ctx.state as unknown as { projectId: string; connectionId: string };
  const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
  if (!caller || (!caller.sessionId && !caller.userId)) {
    throw new ToolInputError('browser_account_no_caller: call the Browser connector through the Kortix connector gateway (kortix connectors call).');
  }
  return { projectId: state.projectId, connectionId: state.connectionId, caller };
}

export const BROWSER_TOOLS: readonly AgentTool[] = [
  {
    name: 'open',
    title: 'Open the account’s browser',
    description:
      'Open a cloud browser signed in as this Browser account (pick it with --account). Run the call with --secrets-to <file>: the CDP URL is written there (caller_only.cdp_url), never print it. Connect with `agent-browser connect "$(jq -r .cdp_url <file>)"` or Playwright connectOverCDP, and use the first context: it holds the sign-in. One browser per account: calling open again from this session returns the same browser with a fresh URL and extends the lease; another session gets browser_account_busy. browser_account_starting means the browser is still starting: call open again after the given seconds. Call close when done so the account keeps what changed. Cookies cannot be read over this connection.',
    inputSchema: schema({ minutes: i('How long to hold the account, 5 to 240 minutes. Default 30. Calling open again extends it.') }),
    annotations: WRITE,
    async run(args, ctx) {
      const t = target(ctx);
      const opened = await run(() => openForCaller({ ...t, minutes: args.minutes }));
      const { cdp_url, cdp_url_expires_at, ...rest } = opened;
      return {
        ...rest,
        signed_in: rest.state === 'connected' ? 'expected' : 'no: the account is signed out; call close, then send the person status.person_url to connect it again',
        connect: 'agent-browser connect "$(jq -r .cdp_url <secrets file>)"',
        [CALLER_ONLY_KEY]: { cdp_url, cdp_url_expires_at },
      };
    },
  },
  {
    name: 'close',
    title: 'Close the account’s browser',
    description:
      'Save what changed (cookies and site storage) into the account and close its browser. Call it when the task is done. save: false closes without saving (use it after the site signed you out, or you broke the session by mistake).',
    inputSchema: schema({ save: b('false: close without saving. Default true.') }),
    annotations: READ,
    async run(args, ctx) {
      const t = target(ctx);
      return run(() => closeForCaller({ ...t, save: args.save !== false }));
    },
  },
  {
    name: 'status',
    title: 'Account status',
    description:
      'The account’s site and country, whether it is signed in (state: connected, signed_out, connecting), whether its browser is open and by whom, and person_url: the Kortix page where a person connects it again.',
    inputSchema: schema({}),
    annotations: READ,
    async run(_args, ctx) {
      return run(() => statusForCaller(target(ctx)));
    },
  },
  {
    name: 'report_signed_out',
    title: 'Report that the site signed the account out',
    description:
      'Call when the site shows its sign-in page instead of the account. The account is marked signed out and you get person_url: close the browser with save: false, then tell the person to connect the account again there. Never type a password for the account.',
    inputSchema: schema({ note: s('What you saw, e.g. "redirected to /login". At most 300 characters.') }),
    annotations: READ,
    async run(args, ctx) {
      const t = target(ctx);
      return run(() => reportSignedOut({ ...t, note: args.note }));
    },
  },
];
