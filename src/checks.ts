// Pre-flight checks: compare what a package is built for with what the connected device is.
// Used as warnings in manual mode and as hard stops in guided (automatic) mode.

import { buildDate, checkArb, packageAntiVersion } from "./devices";
import type { PackageInfo } from "./package";
import { indexAsDate } from "./vbmeta";

export interface DeviceInfo {
  via: "adb" | "fastboot";
  codename: string | null;
  /** Build date of the firmware/vendor image on the device, if known. */
  firmwareDate: string | null;
  securityPatch: string | null;
  /** Xiaomi-style anti-rollback level (`getvar anti`). */
  anti: number | null;
  unlocked: boolean | null;
  battery: number | null;
  /** ADB connection without a shell (recovery waiting for sideload). */
  sideloadOnly: boolean;
}

export interface PackageFacts {
  codenames: string[];
  firmwareDate: string | null;
  securityPatch: string | null;
  anti: number | null;
  /** Lowest AVB rollback index in the package, as a date, if it is a timestamp. */
  rollbackDate: string | null;
}

export type CheckLevel = "ok" | "warn" | "block";
export interface Check {
  level: CheckLevel;
  text: string;
}

export const MIN_BATTERY = 25;

export function packageFacts(info: PackageInfo): PackageFacts {
  const meta = info.otaMetadata;
  const codenames = [
    ...(meta.get("pre-device")?.split(",").map((s) => s.trim()) ?? []),
    ...info.requiredBoards,
  ].filter(Boolean);

  // Firmware date: OTA post-build fingerprint, else a build ID in the file name
  // (Google factory images: image-<device>-<build id>.zip).
  const firmwareDate = buildDate(meta.get("post-build")) ?? buildDate(info.name.toUpperCase());

  let anti: number | null = null;
  for (const t of info.texts) {
    if (/flash_all|flash-all/i.test(t.name)) anti ??= packageAntiVersion(t.content);
  }
  const indexes = info.vbmeta.map((v) => v.rollbackIndex).filter((n) => n > 0);
  const rollbackDate = indexes.length ? indexAsDate(Math.min(...indexes)) : null;
  return { codenames, firmwareDate, securityPatch: meta.get("post-security-patch-level") ?? null, anti, rollbackDate };
}

/**
 * @param includesFirmware whether the operation can write bootloader/firmware
 *   (always true for OTAs; true for fastboot only if critical partitions are selected).
 * @param needsFastbootUnlock whether the operation flashes over fastboot.
 */
export function evaluate(
  device: DeviceInfo,
  pkg: PackageFacts,
  opts: { includesFirmware: boolean; needsFastbootUnlock: boolean },
): Check[] {
  const checks: Check[] = [];

  // 1. Right device?
  if (!device.codename) {
    checks.push({ level: "block", text: "Could not read the device codename, so the package cannot be matched to it." });
  } else if (pkg.codenames.length === 0) {
    checks.push({ level: "warn", text: "The package does not state which device it is for." });
  } else if (!pkg.codenames.includes(device.codename)) {
    checks.push({
      level: "block",
      text: `The package is for ${pkg.codenames.join(", ")}, but this device is "${device.codename}".`,
    });
  } else {
    checks.push({ level: "ok", text: `Package matches the device (${device.codename}).` });
  }

  // 2. Anti-rollback.
  if (opts.includesFirmware && device.codename) {
    // The check that decides whether firmware in the package can brick the phone.
    const v = checkArb(device.codename, device.firmwareDate, pkg.firmwareDate);
    const dates = `device firmware ${device.firmwareDate ?? "unknown"}, package firmware ${pkg.firmwareDate ?? "unknown"}`;
    if (v.status === "blocked") checks.push({ level: "block", text: `Bootloader anti-rollback: ${v.detail}` });
    else if (v.status === "unknown") checks.push({ level: "block", text: `Bootloader anti-rollback: ${v.detail} Refusing to guess.` });
    else checks.push({ level: "ok", text: `Bootloader anti-rollback (${dates}): ${v.detail}` });
  }
  if (device.anti !== null && pkg.anti !== null) {
    if (device.anti > pkg.anti) {
      checks.push({
        level: "block",
        text: `Bootloader anti-rollback: device level is ${device.anti}, the package is built for ${pkg.anti}. Flashing it would brick the device.`,
      });
    } else {
      checks.push({ level: "ok", text: `Bootloader anti-rollback: level ${device.anti} ≤ package ${pkg.anti}.` });
    }
  }

  // 3. Bootloader must be unlocked to flash over fastboot.
  if (opts.needsFastbootUnlock) {
    if (device.unlocked === false) checks.push({ level: "block", text: "The bootloader is locked. Unlock it first (this wipes the device)." });
    else if (device.unlocked === null) checks.push({ level: "warn", text: "Could not tell whether the bootloader is unlocked." });
  }

  // 4. Battery: an install that dies halfway is the most common soft-brick.
  if (device.battery === null) {
    checks.push({ level: "warn", text: "Battery level is unknown. Make sure the phone is well charged before continuing." });
  } else if (device.battery < MIN_BATTERY) {
    checks.push({ level: "block", text: `Battery is at ${device.battery}%. Charge it to at least ${MIN_BATTERY}% first.` });
  } else {
    checks.push({ level: "ok", text: `Battery at ${device.battery}%.` });
  }

  // 5. AVB rollback index. Not a safety gate: it is not the bootloader's anti-rollback
  // (that is check 2), it is only enforced while LOCKED, and every lock-state change resets
  // the stored values (AVB spec). A locked phone given an older index just refuses that slot
  // and falls back to the other one; unlocking first avoids it. Reported for information.
  if (pkg.rollbackDate) {
    const older = device.unlocked === false && device.securityPatch && pkg.rollbackDate < device.securityPatch;
    checks.push({
      level: older ? "warn" : "ok",
      text: older
        ? `AVB rollback index ${pkg.rollbackDate} is older than the phone's patch level (${device.securityPatch}) while its bootloader is locked: a locked bootloader would not boot it. Unlocking first resets the stored indexes (the guided install does this; it erases data).`
        : `AVB rollback index ${pkg.rollbackDate} (informational: only enforced while locked, and reset by unlocking or relocking).`,
    });
  }
  return checks;
}

export const worst = (checks: Check[]): CheckLevel =>
  checks.some((c) => c.level === "block") ? "block" : checks.some((c) => c.level === "warn") ? "warn" : "ok";
