import { describe, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import { retryChannelAgentRun, stopChannelAgentRun } from './channel-agent-runs';
import type { ChannelAgentRun } from './channel-messages';

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const RUN: ChannelAgentRun = {
  run_id: 'r1',
  space_id: 's1',
  thread_root_id: 'm1',
  agent_name: 'helper',
  session_id: 'ses1',
  trigger_message_id: 'm1',
  state: 'stopped',
  step: null,
  error: null,
  started_at: '2026-11-30T14:00:00.000Z',
  ended_at: '2026-11-30T14:01:00.000Z',
  created_at: '2026-11-30T14:00:00.000Z',
  updated_at: '2026-11-30T14:01:00.000Z',
};

function serve(status: number, body: unknown, calls: string[]) {
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    calls.push(`${(init.method ?? request?.method ?? 'GET').toUpperCase()} ${url.pathname}`);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

describe('channel agent runs: Stop and Retry', () => {
  test('stopChannelAgentRun posts the run’s stop route and returns the stopped run', async () => {
    const calls: string[] = [];
    serve(200, { run: RUN }, calls);
    expect(await stopChannelAgentRun('p1', 'r1')).toEqual(RUN);
    expect(calls).toEqual(['POST /workspaces/p1/channel-agent-runs/r1/stop']);
  });

  test('retryChannelAgentRun posts the retry route and returns the new run', async () => {
    const calls: string[] = [];
    const next = { ...RUN, run_id: 'r2', state: 'queued' as const, ended_at: null };
    serve(201, { run: next }, calls);
    expect(await retryChannelAgentRun('p1', 'r1')).toEqual(next);
    expect(calls).toEqual(['POST /workspaces/p1/channel-agent-runs/r1/retry']);
  });

  test('a refusal is an ApiError with the server’s status', async () => {
    serve(409, { error: 'This run already ended.', code: 'run_finished' }, []);
    const error = await stopChannelAgentRun('p1', 'r1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
  });
});
