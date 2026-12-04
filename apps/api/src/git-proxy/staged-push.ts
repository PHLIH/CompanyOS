import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_PUSH_BYTES = 128 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 30_000;

export class PushUploadError extends Error {
  constructor(message: string, readonly status: 408 | 413) { super(message); }
}

/** Finish the untrusted upload before the caller acquires any database lock. */
export async function withStagedPush<T>(body: ReadableStream<Uint8Array> | null,
  action: (body: ReadableStream<Uint8Array>) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'kortix-push-'));
  const path = join(dir, 'pack');
  const file = await open(path, 'wx', 0o600);
  const reader = body?.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PushUploadError('Git push upload exceeded 30 seconds; retry on a faster connection', 408)), UPLOAD_TIMEOUT_MS);
  });
  try {
    let size = 0;
    if (reader) while (true) {
      const chunk = await Promise.race([reader.read(), expired]);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_PUSH_BYTES) throw new PushUploadError('Git push exceeds the 128 MiB pack limit; push fewer commits at a time', 413);
      await Promise.race([file.writeFile(chunk.value), expired]);
    }
    clearTimeout(timer);
    await file.close();
    return await action(Bun.file(path).stream());
  } finally {
    clearTimeout(timer);
    // Do not await a hostile stream's cancellation callback.
    void reader?.cancel().catch(() => {});
    reader?.releaseLock();
    await file.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

/** Abort upstream upload and response consumption under one lock-occupancy deadline. */
export async function withPushDeadline<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Git upstream push exceeded 30 seconds')), 30_000);
  try { return await action(controller.signal); } finally { clearTimeout(timer); }
}
