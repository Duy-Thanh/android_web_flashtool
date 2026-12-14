// Read AVB rollback indexes from a package, without extracting large files.
//
// The bootloader compares these indexes (not the security patch shown in Settings) with
// the values it stored the last time it booted while locked. If a package's index is lower,
// the device installs and runs it fine while unlocked, but refuses to boot once relocked.
// ROMs pick the index themselves: LineageOS uses its own patch date, CalyxOS uses the
// newest stock patch date, which is why their relock behaviour differs.

import { XzReadableStream } from "xz-decompress";

export interface VbmetaInfo {
  partition: string;
  /** Rollback index; on Pixels and most AOSP-based ROMs a Unix timestamp of a patch date. */
  rollbackIndex: number;
  rollbackIndexLocation: number;
  flags: number;
  /** AVB public key that signed this vbmeta (same format as avb_pkmd.bin), if present. */
  publicKey: Uint8Array | null;
}

/** Parse the AvbVBMetaImageHeader at the start of a vbmeta image. */
export function parseVbmetaHeader(partition: string, bytes: Uint8Array): VbmetaInfo | null {
  if (bytes.length < 128) return null;
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== "AVB0") return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Public key lives in the auxiliary block, which follows the 256-byte header and the
  // authentication block. Offsets in the header are relative to the auxiliary block.
  const authSize = Number(v.getBigUint64(12));
  const keyOffset = Number(v.getBigUint64(64));
  const keySize = Number(v.getBigUint64(72));
  const keyStart = 256 + authSize + keyOffset;
  const publicKey = keySize > 0 && keyStart + keySize <= bytes.length ? bytes.slice(keyStart, keyStart + keySize) : null;
  // magic(4) + version(4+4) + auth/aux block sizes(8+8) + algorithm(4) + ten u64 offset/size
  // fields = 112, then rollback_index (u64), flags (u32), rollback_index_location (u32). Big-endian.
  return {
    partition,
    rollbackIndex: Number(v.getBigUint64(112)),
    flags: v.getUint32(120),
    rollbackIndexLocation: v.getUint32(124),
    publicKey,
  };
}

/** Rollback index as a date, when it is a plausible Unix timestamp. */
export function indexAsDate(index: number): string | null {
  if (index < 946684800 || index > 4102444800) return null; // 2000-01-01 .. 2100-01-01
  return new Date(index * 1000).toISOString().slice(0, 10);
}

// ---- OTA payload.bin (update_engine format) ----

const enum OpType {
  REPLACE = 0,
  REPLACE_BZ = 1,
  REPLACE_XZ = 8,
}

interface Op {
  type: number;
  dataOffset: number;
  dataLength: number;
}

/**
 * Read the vbmeta headers out of an OTA without unpacking it.
 * `payloadStart` is the byte offset of payload.bin inside the zip (it must be stored,
 * not deflated, which is always the case for A/B OTAs).
 */
export async function readOtaVbmeta(zip: Blob, payloadStart: number): Promise<VbmetaInfo[]> {
  const head = new DataView(await zip.slice(payloadStart, payloadStart + 24).arrayBuffer());
  if (head.getUint32(0) !== 0x43724155 /* "CrAU" */) throw new Error("payload.bin has no CrAU header");
  if (Number(head.getBigUint64(4)) !== 2) throw new Error("unsupported payload version");
  const manifestSize = Number(head.getBigUint64(12));
  const sigSize = head.getUint32(20);
  const manifestStart = payloadStart + 24;
  const manifest = new Uint8Array(await zip.slice(manifestStart, manifestStart + manifestSize).arrayBuffer());
  const dataStart = manifestStart + manifestSize + sigSize;

  const out: VbmetaInfo[] = [];
  for (const [field, , value] of fields(manifest)) {
    if (field !== 13 || !(value instanceof Uint8Array)) continue; // PartitionUpdate
    let name = "";
    const ops: Op[] = [];
    for (const [f, , v] of fields(value)) {
      if (f === 1 && v instanceof Uint8Array) name = new TextDecoder().decode(v);
      if (f === 8 && v instanceof Uint8Array) {
        const op: Op = { type: 0, dataOffset: 0, dataLength: 0 };
        for (const [of, , ov] of fields(v)) {
          if (typeof ov !== "number") continue;
          if (of === 1) op.type = ov;
          if (of === 2) op.dataOffset = ov;
          if (of === 3) op.dataLength = ov;
        }
        ops.push(op);
      }
    }
    if (!/^vbmeta/.test(name) || ops.length === 0) continue;
    const first = ops[0];
    const raw = zip.slice(dataStart + first.dataOffset, dataStart + first.dataOffset + first.dataLength);
    let bytes: Uint8Array | null = null;
    // vbmeta images are a few KB; read up to 64 KiB so the public key is included.
    if (first.type === OpType.REPLACE) bytes = new Uint8Array(await raw.slice(0, 65536).arrayBuffer());
    else if (first.type === OpType.REPLACE_XZ) bytes = await firstBytes(new XzReadableStream(raw.stream()), 65536);
    // REPLACE_BZ and others: not supported, skip rather than guess.
    const info = bytes && parseVbmetaHeader(name, bytes);
    if (info) out.push(info);
  }
  return out;
}

async function firstBytes(stream: ReadableStream<Uint8Array>, n: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const buf = new Uint8Array(n);
  let got = 0;
  try {
    while (got < n) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(n - got, value.length);
      buf.set(value.subarray(0, take), got);
      got += take;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return buf.subarray(0, got);
}

/** Offset of a zip entry's data, read from its local file header. */
export async function entryDataOffset(zip: Blob, localHeaderOffset: number): Promise<number> {
  const h = new DataView(await zip.slice(localHeaderOffset, localHeaderOffset + 30).arrayBuffer());
  if (h.getUint32(0, true) !== 0x04034b50) throw new Error("bad zip local header");
  return localHeaderOffset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
}

// ---- minimal protobuf reader (only what the manifest needs) ----

type FieldValue = number | Uint8Array;

function* fields(b: Uint8Array): Generator<[number, number, FieldValue]> {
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
    if (wire === 0) yield [field, wire, varint()];
    else if (wire === 2) {
      const len = varint();
      yield [field, wire, b.subarray(i, i + len)];
      i += len;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`unsupported protobuf wire type ${wire}`);
  }
}

/**
 * Validate an AVB public key blob (avb_pkmd.bin, as written by `avbtool extract_public_key`
 * or `avbroot key extract-avb`): u32 key bits, u32 n0inv, modulus, r^2 mod n, all big-endian.
 */
export function isAvbPublicKey(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const bits = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  return [2048, 4096, 8192].includes(bits) && bytes.length === 8 + 2 * (bits / 8);
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
