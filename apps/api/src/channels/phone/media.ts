import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { resolvePreviewWsUpstream } from '../../sandbox-proxy/forward/ws-upstream';
import { db } from '../../shared/db';
import { verifyChannelState } from '../core/signed-state';
import { findChatThread } from '../core/threads';
import { appendToPhoneCall, loadPhoneCallByControlId, updatePhoneCall } from './store';
import { telnyxAccountForConnection } from './numbers';
import { telnyxCallAction } from './telnyx-api';
import { fromTelnyx, resample, toTelnyx } from './audio';
import type { PhoneClientState } from './calls';
import { phoneChannelOnForProject } from './session';

/**
 * The live audio of a call. Telnyx opens one WebSocket per call to
 * `/v1/phone/media?token=…` (a signed `PhoneClientState`), and this replica
 * opens the other leg itself, so both legs of a call live in one process:
 *
 *   agent   → the session's voice relay in its sandbox (port 6902,
 *             `/stream?session=<id>`, `@kortix/voice`): the session's own
 *             agent hears the caller and talks back.
 *   stream  → a WebSocket server the agent runs in its sandbox
 *             (`sp`/`sh` of the state). Kortix's format, below.
 *
 * Telnyx sends and takes L16 at 16 kHz, base64 in JSON `media` events. The
 * relay and the agent's server take raw PCM16 little-endian frames.
 *
 * The stream format a `stream` call's server speaks:
 *   → text  {"type":"start","call_id","direction","number","counterpart","rate":16000,"encoding":"pcm_s16le"}
 *   → bin   caller audio, PCM16LE mono 16 kHz
 *   → text  {"type":"dtmf","digit":"5"} · {"type":"stop"}
 *   ← bin   audio to play to the caller, PCM16LE mono 16 kHz
 *   ← text  {"type":"clear"} (drop queued audio) · {"type":"hangup"} ·
 *           {"type":"dtmf","digits":"123#"} · {"type":"transcript","who":"agent"|"caller","text":"…"}
 */

const TELNYX_RATE = 16_000;
const VOICE_RELAY_PORT = 6902;
/** How long an inbound agent call waits for its conversation's session and box. */
const SESSION_WAIT_MS = 90_000;

export interface PhoneMediaWsData {
  type: 'phone-media';
  state: PhoneClientState;
  callControlId?: string;
  upstream?: WebSocket;
  upstreamReady?: boolean;
  /** The relay's rates, from its `ready` message. */
  inRate?: number;
  outRate?: number;
  closed?: boolean;
}

interface PhoneMediaSocket {
  data: PhoneMediaWsData;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

/** Open media sockets by call control id, so a hangup event closes its bridge. */
// replica-local: a socket lives in the replica Telnyx connected to; a hangup on another replica ends the call and Telnyx closes this socket.
const live = new Map<string, PhoneMediaSocket>();

/** Upgrade Telnyx's media WebSocket. The token names the call; anything else is refused. */
export function upgradePhoneMediaWs(req: Request, url: URL, server: { upgrade: (req: Request, opts: { data: PhoneMediaWsData }) => boolean }): Response | undefined {
  const state = verifyChannelState('phone-media', url.searchParams.get('token')) as (PhoneClientState & Record<string, unknown>) | null;
  if (!state || typeof state.p !== 'string' || typeof state.c !== 'string') {
    logger.warn('[phone-media] upgrade refused: bad token');
    return new Response('unauthorized', { status: 401 });
  }
  const data: PhoneMediaWsData = { type: 'phone-media', state: { p: state.p, c: state.c, m: state.m, s: state.s, sp: state.sp, sh: state.sh } };
  return server.upgrade(req, { data }) ? undefined : new Response('websocket only', { status: 426 });
}

export function closePhoneMedia(callControlId: string, reason: string): void {
  const ws = live.get(callControlId);
  if (!ws) return;
  live.delete(callControlId);
  ws.data.closed = true;
  try {
    ws.data.upstream?.close(1000, reason);
  } catch {}
  try {
    ws.close(1000, reason);
  } catch {}
}

export const phoneMediaWsHandlers = {
  open(ws: PhoneMediaSocket) {
    // The call is named by Telnyx's `start` event.
    logger.info('[phone-media] socket open', { mode: ws.data.state.m });
  },

  message(ws: PhoneMediaSocket, message: string | Buffer) {
    let event: any;
    try {
      event = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    } catch {
      return;
    }
    switch (event?.event) {
      case 'start': {
        const cc = String(event.start?.call_control_id ?? '');
        if (!cc) return;
        void (async () => {
          if (!(await streamIsTokens(ws, cc))) {
            logger.warn('[phone-media] stream refused: not a live call of the token\'s number, or the phone channel is off', { cc });
            ws.data.closed = true;
            ws.close(1008, 'not this call');
            return;
          }
          ws.data.callControlId = cc;
          live.set(cc, ws);
          logger.info('[phone-media] stream started', { cc, mode: ws.data.state.m, format: event.start?.media_format });
          await connectUpstream(ws);
        })().catch((err) => {
          logger.warn('[phone-media] upstream failed', { cc, error: err instanceof Error ? err.message : String(err) });
          void command(ws, 'speak', {
            payload: 'Sorry, the agent cannot take this call right now. Please try again later.',
            voice: 'female',
            language: 'en-US',
          }).catch(() => undefined);
          setTimeout(() => void command(ws, 'hangup').catch(() => undefined), 6_000);
        });
        return;
      }
      case 'media': {
        // Only the caller's side reaches the agent.
        if (event.media?.track && event.media.track !== 'inbound') return;
        const up = ws.data.upstream;
        if (!up || !ws.data.upstreamReady || up.readyState !== WebSocket.OPEN) return;
        const pcm = fromTelnyx(Buffer.from(String(event.media?.payload ?? ''), 'base64'));
        const out = resample(pcm, TELNYX_RATE, ws.data.inRate ?? TELNYX_RATE);
        up.send(new Uint8Array(out.buffer as ArrayBuffer, out.byteOffset, out.byteLength));
        return;
      }
      case 'dtmf': {
        const digit = String(event.dtmf?.digit ?? '');
        if (ws.data.state.m === 'stream' && ws.data.upstream?.readyState === WebSocket.OPEN) {
          ws.data.upstream.send(JSON.stringify({ type: 'dtmf', digit }));
        }
        return;
      }
      case 'stop':
        closePhoneMedia(ws.data.callControlId ?? '', 'stream stopped');
        return;
      default:
        return;
    }
  },

  close(ws: PhoneMediaSocket) {
    if (ws.data.callControlId) live.delete(ws.data.callControlId);
    try {
      ws.data.upstream?.close(1000, 'call ended');
    } catch {}
  },
};

/**
 * Whether the stream Telnyx opened is a call of the number its token names,
 * in a workspace whose phone channel is on. A token seen once (a workspace's
 * own Telnyx account shows its calls' stream URLs) never joins another call.
 * An outbound call's row is written right after the dial returns, which a
 * stream can beat: wait up to 3 s for it.
 */
async function streamIsTokens(ws: PhoneMediaSocket, cc: string): Promise<boolean> {
  let call = await loadPhoneCallByControlId(cc);
  for (let i = 0; !call && i < 6; i++) {
    await new Promise((r) => setTimeout(r, 500));
    call = await loadPhoneCallByControlId(cc);
  }
  if (!call || call.status === 'ended' || call.projectId !== ws.data.state.p || call.connectionId !== ws.data.state.c) return false;
  return phoneChannelOnForProject(call.projectId);
}

/** The session the call talks from: the placing session, else the conversation's (an inbound call). */
async function callSession(ws: PhoneMediaSocket): Promise<string> {
  if (ws.data.state.s) return ws.data.state.s;
  const cc = ws.data.callControlId!;
  const deadline = Date.now() + SESSION_WAIT_MS;
  while (Date.now() < deadline) {
    const call = await loadPhoneCallByControlId(cc);
    if (!call || call.status === 'ended') throw new Error('the call ended');
    if (call.sessionId) return call.sessionId;
    const thread = await findChatThread({ platform: 'phone', workspaceId: call.number, threadId: call.counterpart }, call.projectId);
    if (thread) {
      await updatePhoneCall(cc, { sessionId: thread.sessionId });
      return thread.sessionId;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error('no session took the call in time');
}

async function connectUpstream(ws: PhoneMediaSocket): Promise<void> {
  const cc = ws.data.callControlId!;
  const sessionId = await callSession(ws);
  const [session] = await db
    .select({ createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!session) throw new Error('the call session is gone');
  const agent = ws.data.state.m !== 'stream';
  const port = agent ? VOICE_RELAY_PORT : (ws.data.state.sp ?? 8090);
  const path = agent ? '/stream' : (ws.data.state.sh ?? '/');
  // The box may still be starting (an inbound call's new session), and a stream's server may not run yet (the
  // session hears of the call and starts it): resolve and open again every 2 s until a socket opens.
  // Read before the socket opens: from open to the handlers below nothing may wait, or the relay's first
  // message (`ready`, sent on open) arrives with no handler and the caller's audio is never forwarded.
  const call = await loadPhoneCallByControlId(cc);
  const deadline = Date.now() + SESSION_WAIT_MS;
  let socket: WebSocket | null = null;
  let early: MessageEvent[] = [];
  let failure = 'the call ended';
  while (!socket && Date.now() < deadline && !ws.data.closed) {
    const upstream = await resolvePreviewWsUpstream({
      sandboxId: sessionId,
      upstreamPort: port,
      userId: session.createdBy ?? '',
      remainingPath: path,
      // `placed`: the session's agent placed this call from its own turn, which the hang-up must not stop.
      queryString: agent ? `?session=${encodeURIComponent(sessionId)}${ws.data.state.s ? '&placed=1' : ''}` : '',
      callerSessionId: sessionId,
      boundCredentialSessionId: sessionId,
      wakeRequested: true,
    });
    if (upstream.ok) {
      const opened = await openSocket(upstream.url, upstream.headers).catch((err: Error) => ((failure = err.message), null));
      if (opened) ({ socket, early } = opened);
    } else {
      failure = `${upstream.status} ${upstream.message}`;
      // 404/502/503: the box is not up yet. The call's own message is what wakes it (an inbound call's session).
      if (![404, 502, 503].includes(upstream.status)) break;
    }
    if (!socket) await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  if (!socket) throw new Error(failure);
  if (ws.data.closed) return void socket.close(1000, 'call ended');
  logger.info('[phone-media] upstream open', { cc, sessionId, port });
  ws.data.upstream = socket;
  // The relay speaks first (`ready`); a stream's server hears `start`.
  if (!agent) {
    ws.data.upstreamReady = true;
    socket.send(
      JSON.stringify({
        type: 'start',
        call_id: call?.callId,
        direction: call?.direction,
        number: call?.number,
        counterpart: call?.counterpart,
        rate: TELNYX_RATE,
        encoding: 'pcm_s16le',
      }),
    );
  }
  socket.onmessage = (msg) => {
    if (typeof msg.data !== 'string') {
      const pcm = new Int16Array(msg.data as ArrayBuffer);
      const at16k = resample(pcm, ws.data.outRate ?? TELNYX_RATE, TELNYX_RATE);
      ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.from(toTelnyx(at16k)).toString('base64') } }));
      return;
    }
    let m: any;
    try {
      m = JSON.parse(msg.data);
    } catch {
      return;
    }
    if (m.type === 'ready') {
      ws.data.inRate = Number(m.inRate) || TELNYX_RATE;
      ws.data.outRate = Number(m.outRate) || TELNYX_RATE;
      ws.data.upstreamReady = true;
      logger.info('[phone-media] relay ready', { cc, inRate: ws.data.inRate, outRate: ws.data.outRate });
      return;
    }
    if (m.type === 'clear') {
      ws.send(JSON.stringify({ event: 'clear' }));
      return;
    }
    if (m.type === 'text' && typeof m.text === 'string' && m.text.trim()) {
      void appendToPhoneCall(cc, 'transcript', { who: m.role === 'user' ? 'caller' : 'agent', text: m.text.trim().slice(0, 4000), at: new Date().toISOString() });
      return;
    }
    if (m.type === 'transcript' && typeof m.text === 'string') {
      void appendToPhoneCall(cc, 'transcript', { who: m.who === 'caller' ? 'caller' : 'agent', text: m.text.slice(0, 4000), at: new Date().toISOString() });
      return;
    }
    if (m.type === 'dtmf' && typeof m.digits === 'string') {
      void command(ws, 'send_dtmf', { digits: m.digits.slice(0, 64) }).catch(() => undefined);
      return;
    }
    if (m.type === 'hangup' || m.type === 'closed') {
      void command(ws, 'hangup').catch(() => undefined);
    }
  };
  socket.onerror = (e) => logger.warn('[phone-media] upstream error', { cc, error: String((e as ErrorEvent).message ?? e) });
  socket.onclose = (e) => {
    logger.info('[phone-media] upstream closed', { cc, code: e.code, reason: e.reason });
    if (!ws.data.closed) void command(ws, 'hangup').catch(() => undefined);
  };
  // What the server sent before these handlers existed (`ready`), in order.
  for (const msg of early) socket.onmessage(msg);
}

/**
 * A WebSocket to `url` once it is open, with the messages that arrived before
 * the caller's handler: a warm voice relay sends `ready` in the same tick as
 * the open, and a message with no handler is gone (dev, 2026-12-03: the agent
 * talked and never heard the caller). Refused, or no answer in 10 s, rejects.
 */
function openSocket(url: string, headers: Record<string, string>): Promise<{ socket: WebSocket; early: MessageEvent[] }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers } as unknown as string[]);
    socket.binaryType = 'arraybuffer';
    const early: MessageEvent[] = [];
    socket.onmessage = (msg) => void early.push(msg);
    const timer = setTimeout(() => (socket.close(), reject(new Error('the server did not answer in 10 s'))), 10_000);
    socket.onopen = () => (clearTimeout(timer), resolve({ socket, early }));
    socket.onerror = () => (clearTimeout(timer), reject(new Error('the server refused the connection')));
  });
}

/** A Call Control command on the call of this socket, through its number's Telnyx account. */
async function command(ws: PhoneMediaSocket, action: string, body: Record<string, unknown> = {}): Promise<void> {
  const cc = ws.data.callControlId;
  if (!cc) return;
  const telnyx = await telnyxAccountForConnection(ws.data.state.p, ws.data.state.c);
  await telnyxCallAction(telnyx, cc, action, body);
}
