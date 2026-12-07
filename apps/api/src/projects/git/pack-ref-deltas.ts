// Pure pack reading for the push gate (push-manifest-check.ts): no I/O.

import { inflateSync } from 'node:zlib';
import { byteChunks, ChunkCursor, type ByteChunks } from '../../shared/byte-chunks';

/**
 * The most one entry may inflate to in the walk: 8 MiB. Source files, config
 * and their deltas are far smaller. A larger entry stops the walk.
 */
export const MAX_WALK_ENTRY_BYTES = 8 * 1024 * 1024;
/**
 * The most the walk may inflate, all entries together: 128 MiB. A pack of
 * real files stays below it (the last 300 commits of this repository: a
 * 28 MiB pack, 86 MiB inflated). An entry that declares more than is left
 * stops the walk.
 */
export const MAX_WALK_TOTAL_BYTES = 128 * 1024 * 1024;
/**
 * The most compressed bytes one entry's inflate may read: 1 MiB. A zlib
 * stream can cost inflate work without any output, so no output bound limits
 * it, and one synchronous inflate cannot be stopped by the clock. The worst
 * 1 MiB stream measured costs 94 ms of CPU (Bun 1.4.4, Linux arm64, one core
 * of an Apple M5 Max), so there a walk holds the event loop for at most
 * ~150 ms: MAX_WALK_MILLIS, then one entry (at most MAX_WALK_PROBE_BYTES of
 * input more than this bound, below). A slower core takes longer. A longer
 * stream stops the walk: an incompressible file over ~1 MiB, such as a large
 * image.
 */
export const MAX_WALK_ENTRY_INPUT_BYTES = 1024 * 1024;
/**
 * The most compressed bytes the first inflate of an entry reads when its
 * input bound crosses a chunk edge: 64 KiB, from a view of the chunk. Most
 * streams end within it. A longer one is inflated once more, from one copy of
 * the whole input bound, so an entry costs at most this much inflate input
 * past MAX_WALK_ENTRY_INPUT_BYTES, never twice that bound.
 */
export const MAX_WALK_PROBE_BYTES = 64 * 1024;
/** The most entries a pack may declare and still be walked. */
export const MAX_WALK_ENTRIES = 10_000;
/**
 * The most bytes an OFS_DELTA entry's base offset may take: 10, the most a
 * 64-bit offset takes in 7-bit groups. A longer one stops the walk.
 */
export const MAX_WALK_OFS_OFFSET_BYTES = 10;
/** The walk's time budget, read before each entry. */
export const MAX_WALK_MILLIS = 50;

/**
 * The base object ids of a pack's REF_DELTA entries: what a thin pack expects
 * the receiver to already hold. Walking needs each entry's compressed length,
 * which only inflating it reveals, so the walk runs in the API process and is
 * bounded: each inflate reads at most MAX_WALK_ENTRY_INPUT_BYTES and writes at
 * most the entry's declared size, no entry declares more than
 * MAX_WALK_ENTRY_BYTES or more than is left of MAX_WALK_TOTAL_BYTES, an entry
 * header reads at most 8 bytes of type and size then MAX_WALK_OFS_OFFSET_BYTES
 * of offset or 20 of base, and no entry starts after MAX_WALK_MILLIS.
 *
 * The pack may be held as chunks (the push gate's blocks): nothing is joined.
 * An entry whose input bound lies in the chunk it starts in is inflated once,
 * from a view of that chunk. Otherwise it is first inflated from at most
 * MAX_WALK_PROBE_BYTES of that view, and only a longer stream is inflated
 * again, from one copy of the whole input bound.
 *
 * Past one of those bounds, or at an entry it cannot read (truncated, or
 * inflating to less than its declared size), the walk stops and returns the
 * bases it found before that entry. The caller fetches those by id. A later
 * delta whose base the mirror does not hold yet (a partial store holds a file
 * only once it was read) then cannot be resolved: `git index-pack` fails and
 * names no object, so the push check cannot decide that push. The
 * config-volume rule then refuses it, and the manifest check forwards it.
 * Null (no base known, with the same outcome) for bytes that are not a pack,
 * an unknown version, or a pack that declares more than MAX_WALK_ENTRIES
 * entries (nothing is inflated).
 *
 * 'over-cap': an entry inflates past its declared size. `git index-pack`
 * refuses such a pack too, so the push check does not index it.
 */
export function refDeltaBases(pack: Uint8Array | ByteChunks): string[] | null | 'over-cap' {
  const bytes = pack instanceof Uint8Array ? byteChunks(pack) : pack;
  const at = new ChunkCursor(bytes);
  const total = bytes.length;
  if (total < 12) return null;
  const head = asBuffer(at.range(0, 12));
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'PACK') return null;
  const version = head.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = head.readUInt32BE(8);
  if (count > MAX_WALK_ENTRIES) return null;
  const bases = new Set<string>();
  const found = () => [...bases];
  const started = performance.now();
  let offset = 12;
  let inflatedLeft = MAX_WALK_TOTAL_BYTES;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset >= total || performance.now() - started >= MAX_WALK_MILLIS) return found();
    let byte = at.byteAt(offset++);
    if (byte === undefined) return found();
    const type = (byte >> 4) & 7;
    // The declared size: the inflated size of the object, or of the delta.
    let size = byte & 0x0f;
    for (let shift = 4; byte & 0x80; shift += 7) {
      if (shift > 49) return found();
      byte = at.byteAt(offset++);
      if (byte === undefined) return found();
      size += (byte & 0x7f) * 2 ** shift;
    }
    // The entry bound first, then what is left of the total: past either, the walk stops.
    if (size > MAX_WALK_ENTRY_BYTES) return found();
    if (size > inflatedLeft) return found();
    if (type === 6) {
      // OFS_DELTA: a variable-length offset back into this pack, at most MAX_WALK_OFS_OFFSET_BYTES long.
      let offsetBytes = 0;
      do {
        if (offsetBytes === MAX_WALK_OFS_OFFSET_BYTES) return found();
        offsetBytes += 1;
        byte = at.byteAt(offset++);
        if (byte === undefined) return found();
      } while (byte & 0x80);
    } else if (type === 7) {
      if (offset + 20 > total) return found();
      const base = asBuffer(at.range(offset, offset + 20));
      if (base.length < 20) return found();
      bases.add(base.toString('hex'));
      offset += 20;
    }
    const read = inflateEntry(at, offset, Math.min(total, offset + MAX_WALK_ENTRY_INPUT_BYTES), size);
    if (read === 'over-cap') return 'over-cap';
    if (read === null) return found();
    offset += read;
    inflatedLeft -= size;
  }
  return found();
}

/** What one inflate of an entry's stream found: the compressed bytes it read, or why it did not. */
type Inflated = number | null | 'over-cap' | 'truncated';

/**
 * Inflate the entry whose zlib stream starts at `offset` and may run to
 * `end` (at most MAX_WALK_ENTRY_INPUT_BYTES on): the compressed bytes it
 * read; 'over-cap' when it inflates past `size`; or null (a bad stream, one
 * that inflates to less than `size`, or one longer than the input bound).
 */
function inflateEntry(at: ChunkCursor, offset: number, end: number, size: number): Exclude<Inflated, 'truncated'> {
  const view = at.viewAt(offset, end - offset);
  // The whole input bound lies in this chunk: one inflate of a view.
  if (offset + view.length >= end) return whole(inflateOne(view, size));
  // The bound crosses a chunk edge: a first inflate of at most MAX_WALK_PROBE_BYTES of the view.
  const probe = inflateOne(view.subarray(0, MAX_WALK_PROBE_BYTES), size);
  if (probe !== 'truncated') return probe;
  // A longer stream: one more inflate, of one copy of the whole bound.
  return whole(inflateOne(at.range(offset, end), size));
}

/** The answer of an inflate that had the whole input bound: a stream cut short by it is longer than the walk reads. */
function whole(read: Inflated): Exclude<Inflated, 'truncated'> {
  return read === 'truncated' ? null : read;
}

/**
 * One bounded inflate of `input`: the compressed bytes it read; 'over-cap'
 * when it inflates past `size`; null for a bad stream or one that inflates to
 * less than `size`; 'truncated' when the stream runs past `input`.
 */
function inflateOne(input: Uint8Array, size: number): Inflated {
  let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    // Past `maxOutputLength` the inflate stops and throws.
    inflated = inflateSync(asBuffer(input), { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') return 'over-cap';
    // zlib names a stream cut short by its input Z_BUF_ERROR.
    return code === 'Z_BUF_ERROR' ? 'truncated' : null;
  }
  if (inflated.buffer.length > size) return 'over-cap';
  return inflated.buffer.length === size ? inflated.engine.bytesWritten : null;
}

/** A Buffer over the same memory as `bytes`: no copy. */
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
