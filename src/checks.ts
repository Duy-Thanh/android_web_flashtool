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

  // 5. Relocking. The bootloader compares vbmeta rollback indexes with the highest value it
  // stored while locked. That stored value cannot be read, so the device's stock security
  // patch is used as the estimate. Installing is fine while unlocked either way.
  if (device.securityPatch) {
    if (pkg.rollbackDate) {
      if (pkg.rollbackDate < device.securityPatch) {
        checks.push({
          level: "warn",
          text: `The package's AVB rollback index corresponds to ${pkg.rollbackDate}, older than the device's patch level (${device.securityPatch}). It will install and run unlocked, but relocking the bootloader would likely leave it unbootable. Wait for a build whose index is at least ${device.securityPatch} before relocking.`,
        });
      } else {
        checks.push({ level: "ok", text: `AVB rollback index (${pkg.rollbackDate}) is not older than the device's patch level; relocking is not blocked by rollback protection.` });
      }
    } else if (pkg.securityPatch && pkg.securityPatch < device.securityPatch) {
      checks.push({
        level: "warn",
        text: `Could not read the package's AVB rollback index. Its security patch (${pkg.securityPatch}) is older than the device's (${device.securityPatch}); if the index follows the patch, relocking would fail. Check before relocking.`,
      });
    }
  }
  return checks;
}

export const worst = (checks: Check[]): CheckLevel =>
  checks.some((c) => c.level === "block") ? "block" : checks.some((c) => c.level === "warn") ? "warn" : "ok";
