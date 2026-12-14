// Reading flashable packages (zip files) in the browser.
//
// Nothing here is tied to a particular ROM. A package is inspected and described:
// which images it contains, which partition each one most likely targets, which
// text files explain how it is meant to be flashed, and whether it is an OTA meant
// for `adb sideload` instead. The person decides what actually gets flashed.

import { BlobReader, BlobWriter, TextWriter, ZipReader, type Entry, type FileEntry } from "@zip.js/zip.js";
import { entryDataOffset, isAvbPublicKey, parseVbmetaHeader, readOtaVbmeta, type VbmetaInfo } from "./vbmeta";
import { createSHA256 } from "hash-wasm";
import { isCriticalPartition } from "./safety";

export interface PackageImage {
  /** Path inside the zip. */
  entryName: string;
  /** Best guess at the target partition; the user can change it. */
  partition: string;
  size: number;
  critical: boolean;
  entry: FileEntry;
}

export interface PackageText {
  name: string;
  content: string;
}

export interface NestedZip {
  entryName: string;
  size: number;
  entry: FileEntry;
}

export interface PackageInfo {
  name: string;
  /** "ota": has payload.bin, meant for recovery sideload. "images": has .img files. */
  kind: "ota" | "images" | "other";
  images: PackageImage[];
  nestedZips: NestedZip[];
  texts: PackageText[];
  /** key=value pairs from META-INF/com/android/metadata, for OTAs. */
  otaMetadata: Map<string, string>;
  /** "require board=..." values from android-info.txt, if any. */
  requiredBoards: string[];
  /** Other "require key=value" lines from android-info.txt. */
  requirements: [string, string[]][];
  /** AVB vbmeta headers found in the package (rollback indexes). */
  vbmeta: VbmetaInfo[];
  /** avb_pkmd.bin shipped inside the package, if any. */
  avbKey: Uint8Array | null;
  /** Offset of payload.bin's data inside the zip (stored OTAs only). */
  payloadStart: number | null;
}

// Files worth showing to the user as-is: they describe how the package is meant to be flashed.
const TEXT_FILES = /(^|\/)(android-info\.txt|fastboot-info\.txt|flash-all\.(sh|bat)|flash-base\.sh|[^/]*\.sha256|metadata|payload_properties\.txt|README[^/]*)$/i;
const MAX_TEXT = 256 * 1024;

const isFile = (e: Entry): e is FileEntry => !e.directory;

/** Guess the partition from an image file name (handles Google factory names too). */
export function guessPartition(entryName: string): string {
  const base = entryName.split("/").pop()!.replace(/\.img$/i, "");
  // Google factory images: bootloader-<device>-<version>.img, radio-<device>-<version>.img
  if (/^bootloader-/i.test(base)) return "bootloader";
  if (/^radio-/i.test(base)) return "radio";
  return base;
}

export async function openPackage(file: Blob, name: string): Promise<PackageInfo> {
  const reader = new ZipReader(new BlobReader(file));
  const entries = (await reader.getEntries()).filter(isFile);

  const info: PackageInfo = {
    name,
    kind: "other",
    images: [],
    nestedZips: [],
    texts: [],
    otaMetadata: new Map(),
    requiredBoards: [],
    requirements: [],
    vbmeta: [],
    avbKey: null,
    payloadStart: null,
  };

  for (const e of entries) {
    const size = e.uncompressedSize ?? 0;
    if (/\.img$/i.test(e.filename)) {
      const partition = guessPartition(e.filename);
      info.images.push({ entryName: e.filename, partition, size, critical: isCriticalPartition(partition), entry: e });
    } else if (/(^|\/)avb_pkmd\.bin$/i.test(e.filename) && size <= 4096) {
      const key = new Uint8Array(await (await e.getData(new BlobWriter())).arrayBuffer());
      if (isAvbPublicKey(key)) info.avbKey = key;
    } else if (/\.zip$/i.test(e.filename)) {
      info.nestedZips.push({ entryName: e.filename, size, entry: e });
    } else if (TEXT_FILES.test(e.filename) && size <= MAX_TEXT) {
      const content = await e.getData(new TextWriter());
      info.texts.push({ name: e.filename, content });
      if (/(^|\/)META-INF\/com\/android\/metadata$/.test(e.filename)) parseKeyValues(content, info.otaMetadata);
      if (/(^|\/)android-info\.txt$/i.test(e.filename)) parseAndroidInfo(content, info);
    }
  }

  const payload = entries.find((e) => e.filename === "payload.bin");
  if (payload) info.kind = "ota";
  else if (info.images.length > 0) info.kind = "images";

  // Rollback indexes. Best effort: a package we cannot read them from is still usable.
  try {
    if (payload && payload.compressionMethod === 0) {
      info.payloadStart = await entryDataOffset(file, payload.offset);
      info.vbmeta = await readOtaVbmeta(file, info.payloadStart);
    } else {
      for (const img of info.images) {
        if (!/^vbmeta(_\w+)?$/.test(img.partition)) continue;
        const blob = await img.entry.getData(new BlobWriter());
        const v = parseVbmetaHeader(img.partition, new Uint8Array(await blob.slice(0, 65536).arrayBuffer()));
        if (v) info.vbmeta.push(v);
      }
    }
  } catch {
    info.vbmeta = [];
  }

  await reader.close();
  return info;
}

/** Extract a nested zip (e.g. the image-*.zip inside a Google factory package) so it can be opened. */
export async function extractEntry(entry: FileEntry, onProgress: (f: number) => void): Promise<Blob> {
  return entry.getData(new BlobWriter(), {
    onprogress: async (done: number, total: number) => onProgress(total ? done / total : 0),
  });
}

function parseKeyValues(text: string, out: Map<string, string>) {
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
}

function parseAndroidInfo(text: string, info: PackageInfo) {
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^require\s+([\w.-]+)=(.+)$/);
    if (!m) continue;
    const values = m[2].split("|").map((v) => v.trim());
    if (m[1] === "board" || m[1] === "product") info.requiredBoards.push(...values);
    else info.requirements.push([m[1], values]);
  }
}

/** Streaming SHA-256 of a (possibly multi-GB) file without loading it into memory. */
export async function sha256(file: Blob, onProgress: (f: number) => void): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();
  const CHUNK = 8 * 1024 * 1024;
  for (let off = 0; off < file.size; off += CHUNK) {
    hasher.update(new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer()));
    onProgress(Math.min(1, (off + CHUNK) / file.size));
  }
  return hasher.digest("hex");
}

/**
 * Find the expected hash for `fileName` in a sha256sum-style text
 * ("<hex>  <name>" per line), or accept a bare 64-hex string.
 */
export function findExpectedHash(text: string, fileName: string): string | null {
  const trimmed = text.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(trimmed)) return trimmed;
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2].split("/").pop() === fileName) return m[1].toLowerCase();
  }
  return null;
}

export function formatSize(bytes: number): string {
  if (bytes >= 1 << 30) return `${(bytes / (1 << 30)).toFixed(2)} GiB`;
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MiB`;
  if (bytes >= 1 << 10) return `${(bytes / (1 << 10)).toFixed(0)} KiB`;
  return `${bytes} B`;
}
