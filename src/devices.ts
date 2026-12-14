// Per-device knowledge that cannot be read from the device itself.
//
// The main entry is bootloader anti-rollback (ARB): some releases raise a counter
// in the bootloader, after which any firmware built before that release can leave
// the device unbootable. The counter cannot be queried over fastboot on Pixels, so
// the only safe approach is a table of releases known to have raised it.
//
// Dates are build dates as encoded in Android build IDs (e.g. TP1A.220624.014 → 2022-06-24),
// which is what we can read from both a device fingerprint and a package's metadata.
// When the exact build of a bump is not known, the date is set EARLIER than the real
// release: that may block a safe install, but never allows an unsafe one.

export interface ArbBump {
  /** First build date (YYYY-MM-DD) that carries the raised counter. */
  since: string;
  note: string;
  source: string;
}

export interface DeviceNotes {
  name: string;
  arb: ArbBump[];
}

const PIXEL6_A13: ArbBump = {
  since: "2022-06-24",
  note: "Android 13 bootloader raised the anti-rollback counter; Android 12 firmware can no longer boot.",
  source: "https://developers.google.com/android/images",
};
const PIXEL_MAY_2025: ArbBump = {
  since: "2025-05-05",
  note: "May 2025 bootloader raised the anti-rollback counter; older firmware can no longer boot.",
  source: "https://developers.google.com/android/images",
};
const PIXEL10_MAY_2026: ArbBump = {
  since: "2026-04-01", // exact build not recorded here; set early on purpose
  note: "May 2026 bootloader raised the anti-rollback counter; older Android 16 firmware can no longer boot.",
  source: "https://developers.google.com/android/images",
};

/** Keyed by the device codename (`getvar product`, `ro.product.device`, OTA `pre-device`). */
export const DEVICES: Record<string, DeviceNotes> = {
  oriole: { name: "Pixel 6", arb: [PIXEL6_A13, PIXEL_MAY_2025] },
  raven: { name: "Pixel 6 Pro", arb: [PIXEL6_A13, PIXEL_MAY_2025] },
  bluejay: { name: "Pixel 6a", arb: [PIXEL6_A13, PIXEL_MAY_2025] },
  shiba: { name: "Pixel 8", arb: [PIXEL_MAY_2025] },
  husky: { name: "Pixel 8 Pro", arb: [PIXEL_MAY_2025] },
  akita: { name: "Pixel 8a", arb: [PIXEL_MAY_2025] },
  frankel: { name: "Pixel 10", arb: [PIXEL10_MAY_2026] },
  blazer: { name: "Pixel 10 Pro", arb: [PIXEL10_MAY_2026] },
  mustang: { name: "Pixel 10 Pro XL", arb: [PIXEL10_MAY_2026] },
  rango: { name: "Pixel 10 Pro Fold", arb: [PIXEL10_MAY_2026] },
};

/** Build date from an Android build ID or fingerprint, e.g. "…/CP3A.261005.002.A1/…" → "2026-10-05". */
export function buildDate(idOrFingerprint: string | null | undefined): string | null {
  if (!idOrFingerprint) return null;
  const m = idOrFingerprint.match(/(?:^|[^A-Z0-9])[A-Z0-9]{4}\.(\d{2})(\d{2})(\d{2})\.\d{3}/);
  if (!m) return null;
  return `20${m[1]}-${m[2]}-${m[3]}`;
}

export type ArbVerdict =
  | { status: "ok"; detail: string }
  | { status: "unknown"; detail: string }
  | { status: "blocked"; detail: string; bump: ArbBump };

/**
 * Would installing firmware built on `packageDate` onto a device whose firmware is from
 * `deviceDate` cross a known anti-rollback bump backwards?
 */
export function checkArb(codename: string, deviceDate: string | null, packageDate: string | null): ArbVerdict {
  const notes = DEVICES[codename];
  if (!notes || notes.arb.length === 0) {
    return {
      status: "ok",
      detail: `No anti-rollback bumps are recorded for "${codename}". This table may be incomplete; check the vendor's release notes.`,
    };
  }
  if (!deviceDate || !packageDate) {
    return {
      status: "unknown",
      detail: `${notes.name} has had anti-rollback bumps, but the ${!deviceDate ? "device" : "package"} firmware date could not be determined.`,
    };
  }
  for (const bump of notes.arb) {
    if (deviceDate >= bump.since && packageDate < bump.since) {
      return {
        status: "blocked",
        bump,
        detail: `${notes.name}: the device runs firmware from ${deviceDate}, after an anti-rollback bump (${bump.since}). The package's firmware is from ${packageDate}, before it. ${bump.note}`,
      };
    }
  }
  return { status: "ok", detail: `${notes.name}: no known anti-rollback bump lies between ${packageDate} and ${deviceDate}.` };
}

/**
 * Xiaomi-style ARB: the bootloader reports `getvar anti`, and fastboot ROMs state the
 * minimum in flash_all.sh (CURRENT_ANTI_VER=N). Flashing a ROM below the device's level bricks.
 */
export function packageAntiVersion(scriptText: string): number | null {
  const m = scriptText.match(/CURRENT_ANTI_VER\s*=\s*(\d+)/);
  return m ? Number(m[1]) : null;
}
