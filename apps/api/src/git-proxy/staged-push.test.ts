import { expect, test, spyOn } from 'bun:test';
import { withStagedPush, withPushDeadline } from './staged-push';

test('real transport upload completes before lock callback receives identical bytes', async () => {
  let entered = false;
  let complete = false;
  const server = Bun.serve({ port: 0, async fetch(request) {
    return withStagedPush(request.body, async body => {
      entered = true;
      expect(complete).toBe(true);
      return new Response(await new Response(body).arrayBuffer());
    });
  } });
  try {
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('pack-first'));
      queueMicrotask(() => { expect(entered).toBe(false); complete = true; controller.enqueue(new TextEncoder().encode('-last')); controller.close(); });
    } });
    const response = await fetch(`http://localhost:${server.port}`, { method: 'POST', body: stream });
    expect(await response.text()).toBe('pack-first-last');
    expect(entered).toBe(true);
  } finally { server.stop(true); }
});

test('stalled client times out before acquiring lock and cancels upload', async () => {
  let entered = false;
  let cancelled = false;
  const realSetTimeout = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, delay?: number) =>
    realSetTimeout(fn, delay === 30_000 ? 1 : delay)) as typeof setTimeout);
  try {
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    await expect(withStagedPush(stream, async () => { entered = true; })).rejects.toThrow('exceeded 30 seconds');
    expect(entered).toBe(false);
    expect(cancelled).toBe(true);
  } finally { timer.mockRestore(); }
});

test('oversized pack refuses before lock callback', async () => {
  let entered = false;
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(128 * 1024 * 1024 + 1)); controller.close();
  } });
  await expect(withStagedPush(stream, async () => { entered = true; })).rejects.toThrow('128 MiB');
  expect(entered).toBe(false);
});


test('stalled real upstream response aborts and releases the guarded operation', async () => {
  let released = false;
  const server = Bun.serve({ port: 0, fetch() {
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); } }));
  } });
  const realSetTimeout = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, delay?: number) =>
    realSetTimeout(fn, delay === 30_000 ? 50 : delay)) as typeof setTimeout);
  try {
    await expect(withPushDeadline(async signal => {
      try {
        const response = await fetch(`http://localhost:${server.port}`, { signal });
        return await response.arrayBuffer();
      } finally { released = true; }
    })).rejects.toThrow();
    expect(released).toBe(true);
  } finally { timer.mockRestore(); server.stop(true); }
});
