// Extract partition images from a full A/B OTA (payload.bin) in the browser.
//
// Used to take the recovery-bearing boot images (boot, vendor_boot, dtbo, …) straight
// out of an OTA, so a first install needs only the OTA zip. Every operation's data is
// checked against its SHA-256 from the manifest, and the finished image against the
// partition hash, before anything is flashed.

import * as bz2Module from "bz2";

type Bz2 = { decompress(data: Uint8Array, checkCrc?: boolean): Uint8Array };
/** The bz2 package attaches itself to `window` in browsers and to module.exports elsewhere. */
function bz2(): Bz2 {
  const g = (globalThis as { bz2?: Bz2 }).bz2;
  if (g?.decompress) return g;
  const m = bz2Module as unknown as Partial<Bz2> & { default?: Bz2 };
  return (typeof m.decompress === "function" ? m : m.default) as Bz2;
}
import { createSHA256 } from "hash-wasm";
import { XzReadableStream } from "xz-decompress";

export interface Extent {
  startBlock: number;
  numBlocks: number;
}

export interface InstallOp {
  type: number;
  dataOffset: number;
  dataLength: number;
  dstExtents: Extent[];
  dataSha256: Uint8Array | null;
  hasSource: boolean;
}

export interface PartitionUpdate {
  name: string;
  size: number;
  hash: Uint8Array | null;
  ops: InstallOp[];
}

export interface Payload {
  blockSize: number;
  /** Absolute offset (in the zip) where operation data starts. */
  dataStart: number;
  partitions: Map<string, PartitionUpdate>;
}

const OP = { REPLACE: 0, REPLACE_BZ: 1, ZERO: 6, DISCARD: 7, REPLACE_XZ: 8 } as const;

export async function readPayload(zip: Blob, payloadStart: number): Promise<Payload> {
  const head = new DataView(await zip.slice(payloadStart, payloadStart + 24).arrayBuffer());
  if (head.getUint32(0) !== 0x43724155 /* "CrAU" */) throw new Error("payload.bin has no CrAU header");
  if (Number(head.getBigUint64(4)) !== 2) throw new Error("unsupported payload version");
  const manifestSize = Number(head.getBigUint64(12));
  const sigSize = head.getUint32(20);
  const manifestStart = payloadStart + 24;
  const manifest = new Uint8Array(await zip.slice(manifestStart, manifestStart + manifestSize).arrayBuffer());

  const payload: Payload = { blockSize: 4096, dataStart: manifestStart + manifestSize + sigSize, partitions: new Map() };
  for (const [field, value] of fields(manifest)) {
    if (field === 3 && typeof value === "number") payload.blockSize = value;
    if (field !== 13 || !(value instanceof Uint8Array)) continue;
    const p: PartitionUpdate = { name: "", size: 0, hash: null, ops: [] };
    for (const [f, v] of fields(value)) {
      if (f === 1 && v instanceof Uint8Array) p.name = new TextDecoder().decode(v);
      if (f === 7 && v instanceof Uint8Array) {
        for (const [pf, pv] of fields(v)) {
          if (pf === 1 && typeof pv === "number") p.size = pv;
          if (pf === 2 && pv instanceof Uint8Array) p.hash = pv.slice();
        }
      }
      if (f === 8 && v instanceof Uint8Array) p.ops.push(parseOp(v));
    }
    if (p.name) payload.partitions.set(p.name, p);
  }
  return payload;
}

function parseOp(b: Uint8Array): InstallOp {
  const op: InstallOp = { type: 0, dataOffset: 0, dataLength: 0, dstExtents: [], dataSha256: null, hasSource: false };
  for (const [f, v] of fields(b)) {
    if (f === 1 && typeof v === "number") op.type = v;
    if (f === 2 && typeof v === "number") op.dataOffset = v;
    if (f === 3 && typeof v === "number") op.dataLength = v;
    if (f === 4) op.hasSource = true; // src_extents: an incremental OTA, needs the old image
    if (f === 6 && v instanceof Uint8Array) {
      const e: Extent = { startBlock: 0, numBlocks: 0 };
      for (const [ef, ev] of fields(v)) {
        if (ef === 1 && typeof ev === "number") e.startBlock = ev;
        if (ef === 2 && typeof ev === "number") e.numBlocks = ev;
      }
      op.dstExtents.push(e);
    }
    if (f === 8 && v instanceof Uint8Array) op.dataSha256 = v.slice();
  }
  return op;
}

/** Rebuild one partition image from a full OTA and verify it. */
export async function extractPartition(
  zip: Blob,
  payload: Payload,
  name: string,
  onProgress: (f: number) => void,
): Promise<Uint8Array> {
  const part = payload.partitions.get(name);
  if (!part) throw new Error(`The OTA has no "${name}" partition.`);
  if (!part.hash) throw new Error(`The OTA has no checksum for "${name}"; refusing to use it.`);
  const out = new Uint8Array(part.size);
  const bs = payload.blockSize;

  for (const [n, op] of part.ops.entries()) {
    if (op.hasSource) throw new Error(`"${name}" in this OTA is incremental (needs the old image). Use a full OTA.`);
    let data: Uint8Array | null = null;
    if (op.type === OP.REPLACE || op.type === OP.REPLACE_BZ || op.type === OP.REPLACE_XZ) {
      const start = payload.dataStart + op.dataOffset;
      const raw = new Uint8Array(await zip.slice(start, start + op.dataLength).arrayBuffer());
      if (op.dataSha256 && !equal(await sha256(raw), op.dataSha256)) {
        throw new Error(`Corrupted data for "${name}" (operation ${n}). The OTA file is damaged.`);
      }
      const want = op.dstExtents.reduce((s, e) => s + e.numBlocks * bs, 0);
      if (op.type === OP.REPLACE) data = raw;
      else if (op.type === OP.REPLACE_XZ) data = await collect(new XzReadableStream(new Blob([raw]).stream()), want);
      else data = bz2().decompress(raw);
    } else if (op.type === OP.ZERO || op.type === OP.DISCARD) {
      data = null; // the buffer is already zero-filled
    } else {
      throw new Error(`"${name}" uses an install operation (${op.type}) this tool cannot apply.`);
    }

    if (data) {
      let off = 0;
      for (const e of op.dstExtents) {
        const len = e.numBlocks * bs;
        out.set(data.subarray(off, off + len), e.startBlock * bs);
        off += len;
      }
    }
    onProgress((n + 1) / part.ops.length);
  }

  if (!equal(await sha256(out), part.hash)) {
    throw new Error(`The rebuilt "${name}" image does not match the OTA's checksum. Nothing was flashed.`);
  }
  return out;
}

async function sha256(b: Uint8Array): Promise<Uint8Array> {
  const h = await createSHA256();
  h.init();
  const CHUNK = 16 * 1024 * 1024;
  for (let i = 0; i < b.length; i += CHUNK) h.update(b.subarray(i, i + CHUNK));
  return h.digest("binary");
}

async function collect(stream: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let off = 0;
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out.set(value.subarray(0, Math.max(0, size - off)), off);
    off += value.length;
  }
  return out;
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---- minimal protobuf reader ----

type FieldValue = number | Uint8Array | null;

export function* fields(b: Uint8Array): Generator<[number, FieldValue]> {
  let i = 0;
  const varint = (): number => {
    let result = 0;
    let mul = 1;
    for (;;) {
      const c = b[i++];
      result += (c & 0x7f) * mul;
      if (c < 0x80) return result;
      mul *= 128;
    }
  };
  while (i < b.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) yield [field, varint()];
    else if (wire === 2) {
      const len = varint();
      yield [field, b.subarray(i, i + len)];
      i += len;
    } else if (wire === 1) {
      i += 8;
      yield [field, null];
    } else if (wire === 5) {
      i += 4;
      yield [field, null];
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
}
