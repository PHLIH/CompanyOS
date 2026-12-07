// Pure pack reading for the push gate (push-manifest-check.ts): no I/O.

import { inflateSync } from 'node:zlib';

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
 * ~140 ms: MAX_WALK_MILLIS, then one entry. A slower core takes longer. A
 * longer stream stops the walk: an incompressible file over ~1 MiB, such as
 * a large image.
 */
export const MAX_WALK_ENTRY_INPUT_BYTES = 1024 * 1024;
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
export function refDeltaBases(pack: Uint8Array): string[] | null | 'over-cap' {
  const buf = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'PACK') return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = buf.readUInt32BE(8);
  if (count > MAX_WALK_ENTRIES) return null;
  const bases = new Set<string>();
  const found = () => [...bases];
  const started = performance.now();
  let offset = 12;
  let inflatedLeft = MAX_WALK_TOTAL_BYTES;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset >= buf.length || performance.now() - started >= MAX_WALK_MILLIS) return found();
    let byte = buf[offset++]!;
    const type = (byte >> 4) & 7;
    // The declared size: the inflated size of the object, or of the delta.
    let size = byte & 0x0f;
    for (let shift = 4; byte & 0x80; shift += 7) {
      if (shift > 49 || offset >= buf.length) return found();
      byte = buf[offset++]!;
      size += (byte & 0x7f) * 2 ** shift;
    }
    // The entry bound first, then what is left of the total: past either, the walk stops.
    if (size > MAX_WALK_ENTRY_BYTES) return found();
    if (size > inflatedLeft) return found();
    if (type === 6) {
      // OFS_DELTA: a variable-length offset back into this pack.
      let offsetBytes = 0;
      do {
        if (offsetBytes === MAX_WALK_OFS_OFFSET_BYTES || offset >= buf.length) return found();
        offsetBytes += 1;
        byte = buf[offset++]!;
      } while (byte & 0x80);
    } else if (type === 7) {
      if (offset + 20 > buf.length) return found();
      bases.add(buf.toString('hex', offset, offset + 20));
      offset += 20;
    }
    let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      // Past `maxOutputLength` the inflate stops and throws; past the input bound it runs out of input.
      inflated = inflateSync(buf.subarray(offset, offset + MAX_WALK_ENTRY_INPUT_BYTES), {
        info: true,
        maxOutputLength: Math.max(size, 1),
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') return 'over-cap';
      return found();
    }
    if (inflated.buffer.length > size) return 'over-cap';
    if (inflated.buffer.length < size) return found();
    offset += inflated.engine.bytesWritten;
    inflatedLeft -= size;
  }
  return found();
}
