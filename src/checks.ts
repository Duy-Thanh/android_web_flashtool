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
    const v = checkArb(device.codename, device.firmwareDate, pkg.firmwareDate);
    if (v.status === "blocked") checks.push({ level: "block", text: v.detail });
    else if (v.status === "unknown") checks.push({ level: "block", text: `${v.detail} Refusing to guess.` });
    else checks.push({ level: "ok", text: v.detail });
  }
  if (device.anti !== null && pkg.anti !== null) {
    if (device.anti > pkg.anti) {
      checks.push({
        level: "block",
        text: `Device anti-rollback level is ${device.anti}, the package is built for ${pkg.anti}. Flashing it would brick the device.`,
      });
    } else {
      checks.push({ level: "ok", text: `Anti-rollback level ${device.anti} ≤ package ${pkg.anti}.` });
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

  // 5. AVB rollback protection. The bootloader refuses an image whose vbmeta rollback index
  // is lower than the value it stored, but only while LOCKED: unlocked it neither checks nor
  // updates them, and every lock-state change (unlock or relock) resets the stored values to
  // zero (AVB spec). So only a phone that is locked now and stays locked can be refused.
  // The stored value cannot be read; the phone's security patch is the estimate.
  if (device.unlocked === false && device.securityPatch) {
    const idx = pkg.rollbackDate;
    if (idx && idx < device.securityPatch) {
      checks.push({
        level: "block",
        text: `The phone's bootloader is locked and the package's AVB rollback index (${idx}) is older than the phone's patch level (${device.securityPatch}); a locked bootloader would refuse to boot it.`,
      });
    } else if (!idx && pkg.securityPatch && pkg.securityPatch < device.securityPatch) {
      checks.push({
        level: "warn",
        text: `The phone's bootloader is locked, the package's rollback index could not be read, and its security patch (${pkg.securityPatch}) is older than the phone's (${device.securityPatch}). A locked bootloader may refuse it.`,
      });
    }
  } else if (device.unlocked !== false && pkg.rollbackDate) {
    checks.push({
      level: "ok",
      text: `AVB rollback index ${pkg.rollbackDate}. The bootloader is unlocked, so it is not checked now, and relocking later resets the stored indexes.`,
    });
  }
  return checks;
}

export const worst = (checks: Check[]): CheckLevel =>
  checks.some((c) => c.level === "block") ? "block" : checks.some((c) => c.level === "warn") ? "warn" : "ok";
