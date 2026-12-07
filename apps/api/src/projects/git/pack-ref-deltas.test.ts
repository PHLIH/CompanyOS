// The walk of a pushed pack's REF_DELTA bases, on packs built byte by byte.
// It runs in the API process on client bytes, so its work has bounds: past a
// bound it stops and names the bases found so far. An entry that inflates
// past its declared size makes the pack one the check cannot decide. Every
// inflate the walk makes is recorded: none may read or write past its bounds.
// The clock is fake: a walk only runs out of time when a test moves it.
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { constants, deflateSync } from 'node:zlib';

type Inflate = { maxOutputLength: number | undefined; input: number; written: number | null };
/** The bound, input size and output size of every inflate the walk made. */
let inflates: Inflate[] = [];
const realZlib = await import('node:zlib');
// Kept before the mock: the mock replaces the export on the module itself.
const realInflateSync = realZlib.inflateSync;
mock.module('node:zlib', () => ({
  ...realZlib,
  inflateSync: (data: Buffer, opts: { maxOutputLength?: number; info?: boolean }) => {
    const call: Inflate = { maxOutputLength: opts?.maxOutputLength, input: data.length, written: null };
    inflates.push(call);
    const result = realInflateSync(data, opts as never) as unknown as { buffer?: Uint8Array; length?: number };
    call.written = result.buffer ? result.buffer.length : (result.length ?? null);
    return result;
  },
}));
const {
  MAX_WALK_ENTRIES,
  MAX_WALK_ENTRY_BYTES,
  MAX_WALK_ENTRY_INPUT_BYTES,
  MAX_WALK_MILLIS,
  MAX_WALK_OFS_OFFSET_BYTES,
  MAX_WALK_TOTAL_BYTES,
  refDeltaBases,
} = await import('./pack-ref-deltas');

const MiB = 1024 * 1024;
const BLOB = 3;
const OFS_DELTA = 6;
const REF_DELTA = 7;
const BASE = 'ab'.repeat(20);
const OTHER_BASE = 'cd'.repeat(20);
/** The input bounds the recorded inflates are held to, stated here as numbers: one inflate, and the probe at a chunk edge. */
const ENTRY_INPUT_CAP = 1024 * 1024;
const PROBE_CAP = 64 * 1024;

/** A pack entry header: type and declared size, in git's variable-length form. */
function header(type: number, size: number): Buffer {
  const bytes = [(type << 4) | (size % 16)];
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes[bytes.length - 1]! |= 0x80;
    bytes.push(rest % 128);
    rest = Math.floor(rest / 128);
  }
  return Buffer.from(bytes);
}

/** `zlib` replaces the deflated `data`; `declared` replaces its length; `ofs` is an OFS_DELTA offset's length in bytes. */
type Entry = { type: number; data: Buffer; declared?: number; base?: string; ofs?: number; zlib?: Buffer };

function pack(entries: Entry[]): Uint8Array {
  const head = Buffer.alloc(12);
  head.write('PACK', 0, 'latin1');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);
  const parts: Buffer[] = [head];
  for (const entry of entries) {
    parts.push(header(entry.type, entry.declared ?? entry.data.length));
    if (entry.type === REF_DELTA) parts.push(Buffer.from(entry.base!, 'hex'));
    // An offset of 1 in `ofs` bytes: every byte but the last carries the continuation bit.
    if (entry.type === OFS_DELTA) parts.push(Buffer.concat([Buffer.alloc((entry.ofs ?? 1) - 1, 0x80), Buffer.from([0x01])]));
    parts.push(entry.zlib ?? deflateSync(entry.data));
  }
  parts.push(Buffer.alloc(20)); // the trailing checksum; the walk does not read it
  return new Uint8Array(Buffer.concat(parts));
}

/** A zlib stream of about `bytes` that inflates to nothing: empty stored blocks, then a final empty block. */
function emptyBlocks(bytes: number): Buffer {
  const blocks = Math.ceil(bytes / 5);
  const body = Buffer.alloc(blocks * 5);
  for (let i = 0; i < blocks; i += 1) body.writeUInt16LE(0xffff, i * 5 + 3); // not final, stored, LEN 0, NLEN ~0
  return Buffer.concat([Buffer.from([0x78, 0x9c]), body, Buffer.from([0x03, 0x00, 0, 0, 0, 1])]);
}

/** A zlib stream that inflates to `bytes` zeros and then breaks: an inflate that reads past them fails. */
function zerosThenBroken(bytes: number): Buffer {
  const flushed = deflateSync(Buffer.alloc(bytes), { finishFlush: constants.Z_SYNC_FLUSH });
  return Buffer.concat([flushed, Buffer.from([0xff, 0xff, 0xff, 0xff])]); // a block of the reserved type
}

const blob = (): Entry => ({ type: BLOB, data: Buffer.from('a new file\n') });
const delta = (base: string): Entry => ({ type: REF_DELTA, data: Buffer.from('a delta of a few bytes'), base });
const zeros = (bytes: number) => Buffer.alloc(bytes);
const writtenTotal = () => inflates.reduce((sum, call) => sum + (call.written ?? 0), 0);
/** `bytes` held as chunks cut at `cuts` (offsets), the way the push gate holds a pack: never joined. */
const chunked = (bytes: Uint8Array, cuts: number[]) => {
  const edges = [0, ...cuts, bytes.length];
  return { chunks: edges.slice(1).map((end, i) => bytes.subarray(edges[i]!, end)), length: bytes.length };
};
/** `bytes` cut every `size` bytes. */
const every = (bytes: Uint8Array, size: number) => chunked(bytes, Array.from({ length: Math.ceil(bytes.length / size) - 1 }, (_, i) => (i + 1) * size));

/** Run `walk` with a clock that stands still: no time budget stops it. */
function withStillClock<T>(walk: () => T): T {
  const now = spyOn(performance, 'now').mockReturnValue(0);
  try {
    return walk();
  } finally {
    now.mockRestore();
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  inflates = [];
});

afterEach(() => {
  jest.useRealTimers();
});

describe('refDeltaBases', () => {
  test('a pack of blobs and REF_DELTA entries: every base is named', () => {
    expect(refDeltaBases(pack([blob(), delta(BASE), blob(), delta(OTHER_BASE)]))).toEqual([BASE, OTHER_BASE]);
  });

  test('each inflate is bounded by its entry declared size', () => {
    expect(refDeltaBases(pack([blob(), delta(BASE)]))).toEqual([BASE]);
    expect(inflates.map((call) => call.maxOutputLength)).toEqual([11, 22]);
  });

  test('an entry that declares more than the walk total stops the walk like any entry past the entry bound: the bases before it are named', () => {
    // A large file (a database dump of 150 MiB, say) is one the walk does not read, not one the check refuses.
    const declaredPastTotal: Entry = { type: BLOB, data: Buffer.alloc(0), declared: MAX_WALK_TOTAL_BYTES + 1, zlib: Buffer.from('not zlib') };
    expect(refDeltaBases(pack([delta(BASE), declaredPastTotal, delta(OTHER_BASE)]))).toEqual([BASE]);
  });

  test('an entry that inflates past its declared size cannot be checked: its inflate stops at that size', () => {
    // The stream breaks after 64 KiB of output: an inflate that read past the declared size would fail there instead.
    const lying: Entry = { type: BLOB, data: Buffer.alloc(0), declared: 100, zlib: zerosThenBroken(64 * 1024) };
    expect(refDeltaBases(pack([delta(BASE), lying, delta(OTHER_BASE)]))).toBe('over-cap');
    // One byte past a declared size of zero is past it too.
    expect(refDeltaBases(pack([{ type: BLOB, data: Buffer.from('x'), declared: 0 }]))).toBe('over-cap');
  });

  test('a zlib bomb entry that declares 100 bytes: its one inflate stops at 100 bytes with no output, and the pack is over-cap', () => {
    const bomb = pack([{ type: BLOB, data: zeros(16 * MiB), declared: 100 }, delta(BASE)]);
    expect(refDeltaBases(bomb)).toBe('over-cap');
    expect(inflates).toHaveLength(1);
    expect(inflates[0]!.maxOutputLength).toBe(100);
    expect(inflates[0]!.written).toBeNull();
  });

  test('a zlib bomb entry that declares its size (16 MiB of zeros in a few KiB): the walk stops before it inflates and names no base', () => {
    const bomb = pack([{ type: BLOB, data: zeros(16 * MiB) }, delta(BASE)]);
    expect(bomb.length).toBeLessThan(32 * 1024);
    expect(refDeltaBases(bomb)).toEqual([]);
    expect(writtenTotal()).toBe(0);
  });

  test('the entry that takes the walk past its total stops it: the bases before that entry are named; below the total every entry is walked', () => {
    const data = Buffer.alloc(MAX_WALK_ENTRY_BYTES);
    const full: Entry = { type: BLOB, data, zlib: deflateSync(data) };
    const fill = (count: number) => Array.from({ length: count }, () => full);
    // `toTotal` full entries fill the total exactly, so with the first delta the last of them passes it.
    const toTotal = MAX_WALK_TOTAL_BYTES / MAX_WALK_ENTRY_BYTES;
    expect(withStillClock(() => refDeltaBases(pack([delta(OTHER_BASE), ...fill(toTotal - 1), delta(BASE)])))).toEqual([OTHER_BASE, BASE]);
    expect(withStillClock(() => refDeltaBases(pack([delta(OTHER_BASE), ...fill(toTotal), delta(BASE)])))).toEqual([OTHER_BASE]);
  });

  test('an entry that declares more than the entry bound stops the walk: the bases before it are named', () => {
    const large: Entry = { type: BLOB, data: Buffer.alloc(MAX_WALK_ENTRY_BYTES + 1) };
    expect(refDeltaBases(pack([delta(BASE), large, delta(OTHER_BASE)]))).toEqual([BASE]);
  });

  test('an entry whose zlib stream runs past the input bound stops the walk; a shorter stream does not', () => {
    const past: Entry = { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(MAX_WALK_ENTRY_INPUT_BYTES + 64 * 1024) };
    expect(refDeltaBases(pack([delta(BASE), past, delta(OTHER_BASE)]))).toEqual([BASE]);
    const within: Entry = { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(MAX_WALK_ENTRY_INPUT_BYTES - 64 * 1024) };
    expect(refDeltaBases(pack([delta(BASE), within, delta(OTHER_BASE)]))).toEqual([BASE, OTHER_BASE]);
  });

  test('no inflate reads more than 1 MiB of compressed input, even for a stream that runs past it', () => {
    const past: Entry = { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(ENTRY_INPUT_CAP + 64 * 1024) };
    expect(refDeltaBases(pack([delta(BASE), past, delta(OTHER_BASE)]))).toEqual([BASE]);
    expect(inflates).toHaveLength(2);
    for (const call of inflates) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
  });

  test(`a pack that declares more than ${MAX_WALK_ENTRIES} entries is not walked; one with ${MAX_WALK_ENTRIES} is`, () => {
    const empty: Entry = { type: BLOB, data: Buffer.alloc(0) };
    const filler = (count: number) => Array.from({ length: count }, () => empty);
    expect(withStillClock(() => refDeltaBases(pack([...filler(MAX_WALK_ENTRIES - 1), delta(BASE)])))).toEqual([BASE]);
    expect(withStillClock(() => refDeltaBases(pack([...filler(MAX_WALK_ENTRIES), delta(BASE)])))).toBeNull();
  });

  test(`no entry starts once the walk's ${MAX_WALK_MILLIS} ms budget has passed: the bases found before are named`, () => {
    let reads = 0;
    // The walk reads the clock when it starts and before each entry: the third entry is read at the budget.
    const now = spyOn(performance, 'now').mockImplementation(() => (reads++ < 3 ? 0 : MAX_WALK_MILLIS));
    try {
      expect(refDeltaBases(pack([delta(BASE), blob(), delta(OTHER_BASE)]))).toEqual([BASE]);
    } finally {
      now.mockRestore();
    }
  });

  test(`an OFS_DELTA offset longer than ${MAX_WALK_OFS_OFFSET_BYTES} bytes stops the walk; one of that length does not`, () => {
    const ofs = (bytes: number): Entry => ({ type: OFS_DELTA, data: Buffer.from('a delta'), ofs: bytes });
    expect(refDeltaBases(pack([delta(BASE), ofs(MAX_WALK_OFS_OFFSET_BYTES), delta(OTHER_BASE)]))).toEqual([BASE, OTHER_BASE]);
    expect(refDeltaBases(pack([delta(BASE), ofs(MAX_WALK_OFS_OFFSET_BYTES + 1), delta(OTHER_BASE)]))).toEqual([BASE]);
  });

  test('an entry that inflates to less than its declared size stops the walk', () => {
    expect(refDeltaBases(pack([delta(BASE), { type: BLOB, data: Buffer.from('short'), declared: 50 }, delta(OTHER_BASE)]))).toEqual([BASE]);
  });

  describe('a pack held as chunks (the push gate never joins one)', () => {
    test('cut at any one offset, or into 1-byte chunks: the same bases as the whole pack', () => {
      const whole = pack([blob(), delta(BASE), blob(), delta(OTHER_BASE)]);
      for (let cut = 1; cut < whole.length; cut += 1) expect(refDeltaBases(chunked(whole, [cut]))).toEqual([BASE, OTHER_BASE]);
      expect(refDeltaBases(every(whole, 1))).toEqual([BASE, OTHER_BASE]);
    });

    test('an entry whose stream crosses a chunk edge reads at most 64 KiB more inflate input than the 1 MiB bound, wherever the edge falls', () => {
      const stream = emptyBlocks(ENTRY_INPUT_CAP - 64 * 1024);
      const whole = pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: stream }, delta(OTHER_BASE)]);
      const start = Buffer.from(whole).indexOf(stream.subarray(0, 64));
      for (const into of [1, PROBE_CAP - 1, PROBE_CAP + 1, 512 * 1024, stream.length - 1]) {
        inflates = [];
        expect(refDeltaBases(chunked(whole, [start + into]))).toEqual([BASE, OTHER_BASE]);
        // The first and last inflates are the two deltas; the rest read the stream.
        const ofStream = inflates.slice(1, -1);
        expect(ofStream.length).toBeLessThanOrEqual(2);
        for (const call of ofStream) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
        expect(ofStream.reduce((sum, call) => sum + call.input, 0)).toBeLessThanOrEqual(ENTRY_INPUT_CAP + PROBE_CAP);
      }
    });

    test('a stream past the 1 MiB bound still stops the walk over 64 KiB chunks; one under it does not', () => {
      const under = pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(ENTRY_INPUT_CAP - 64 * 1024) }, delta(OTHER_BASE)]);
      expect(refDeltaBases(every(under, 64 * 1024))).toEqual([BASE, OTHER_BASE]);
      for (const call of inflates) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
      inflates = [];
      const over = pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(ENTRY_INPUT_CAP + 64 * 1024) }, delta(OTHER_BASE)]);
      expect(refDeltaBases(every(over, 64 * 1024))).toEqual([BASE]);
      for (const call of inflates) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
    });

    test('the size bound holds on chunks: a bomb that declares its size, cut into 100-byte chunks, is never inflated', () => {
      const bomb = pack([{ type: BLOB, data: zeros(16 * MiB) }, delta(BASE)]);
      expect(refDeltaBases(every(bomb, 100))).toEqual([]);
      expect(writtenTotal()).toBe(0);
    });

    test('an entry that inflates past its declared size is over-cap however the pack is cut', () => {
      const bomb = pack([{ type: BLOB, data: zeros(16 * MiB), declared: 100 }, delta(BASE)]);
      for (const size of [1, 7, 100, 4096]) {
        inflates = [];
        expect(refDeltaBases(every(bomb, size))).toBe('over-cap');
        for (const call of inflates) expect(call.maxOutputLength).toBe(100);
      }
    });
  });
});
