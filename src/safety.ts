// Risk classification for fastboot operations.
//
// This tool is universal: it does not know which images belong to which ROM.
// Instead, every operation is classified by how badly it can go wrong, and the
// riskier ones need an explicit, typed confirmation from the person at the keyboard.

export type Risk = "safe" | "data-loss" | "critical";

export interface RiskAssessment {
  risk: Risk;
  /** Plain-language reason shown in the confirmation dialog. */
  reason: string;
  /** For critical operations: the exact text the user must type to proceed. */
  confirmText?: string;
}

// Partitions that hold bootloaders, firmware, modem calibration or device identity.
// Flashing or erasing a wrong/older image here can hard-brick a device (no fastboot
// left to recover with) or trip anti-rollback protection. Matched after stripping
// any _a/_b slot suffix. Deliberately broad: a false positive costs one extra
// confirmation; a false negative can cost the device.
const CRITICAL_PATTERNS: RegExp[] = [
  // Google Tensor / Exynos-style boot chain
  /^(abl|bl1|bl2|bl31|pbl|gsa|ldfw|tzsw|gcf|ufs|ufsfw|efs|efs_backup|efs_clear)$/,
  // Qualcomm boot chain and TrustZone images
  /^(xbl|xbl_config|xbl_ramdump|aop|aop_config|tz|hyp|keymaster|km4|km41|devcfg|rpm|sbl\d?|qupfw|cpucp|shrm|uefi|uefisecapp|imagefv|featenabler|multiimgoem|apdp|msadp|storsec|cmnlib\w*|tzsc|secdata|toolsfv|logfs)$/,
  // MediaTek boot chain and calibration
  /^(preloader\w*|lk\d?|tee\d?|sspm\w*|spmfw|scp\d?|mcupm\w*|gz\d?|md1img|md1dsp|nvram|nvdata|nvcfg|protect\w*|seccfg|proinfo|otp)$/,
  // Generic names used by many vendors
  /^(bootloader|radio|modem|modemst\d|fsg|fsc|dsp|bluetooth|persist|devinfo|frp|keystore|oem_misc\w*|ddr|limits\w*)$/,
];

const DATA_LOSS_PARTITIONS = /^(userdata|metadata|cache|super|data)$/;

export function stripSlot(partition: string): string {
  return partition.replace(/_(a|b)$/, "");
}

export function isCriticalPartition(partition: string): boolean {
  const base = stripSlot(partition.toLowerCase());
  return CRITICAL_PATTERNS.some((re) => re.test(base));
}

export function assessFlash(partition: string): RiskAssessment {
  if (isCriticalPartition(partition)) {
    return {
      risk: "critical",
      reason:
        `"${partition}" holds bootloader, firmware or device-identity data. ` +
        "Flashing the wrong image, or one older than what the device runs, can make the " +
        "device unbootable with no way back to fastboot (hard brick), or trip anti-rollback protection.",
      confirmText: partition,
    };
  }
  if (DATA_LOSS_PARTITIONS.test(stripSlot(partition))) {
    return { risk: "data-loss", reason: `Flashing "${partition}" replaces everything stored on it.` };
  }
  return { risk: "safe", reason: "" };
}

export function assessErase(partition: string): RiskAssessment {
  if (isCriticalPartition(partition)) {
    return {
      risk: "critical",
      reason:
        `Erasing "${partition}" removes bootloader, firmware or device-identity data. ` +
        "The device may not boot again, and calibration data can be impossible to restore.",
      confirmText: `erase ${partition}`,
    };
  }
  return { risk: "data-loss", reason: `Erasing "${partition}" permanently deletes its contents.` };
}

/** Assess a raw protocol command (e.g. "flashing lock", "oem unlock"). */
export function assessRaw(command: string): RiskAssessment {
  const c = command.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^(flashing:lock|flashing lock|oem:lock|oem lock)$/.test(c)) {
    return {
      risk: "critical",
      reason:
        "Locking the bootloader with an OS that is not signed by a key the bootloader trusts " +
        "(stock key or a custom AVB key already flashed to avb_custom_key) leaves the device unbootable. " +
        "Locking also wipes all user data.",
      confirmText: "lock",
    };
  }
  if (/^(flashing[: ]lock_critical|flashing[: ]unlock_critical)$/.test(c)) {
    return {
      risk: "critical",
      reason: "Changes the lock state of critical (bootloader) partitions.",
      confirmText: c.replace(":", " "),
    };
  }
  if (/^(flashing[: ]unlock|oem[: ]unlock)$/.test(c)) {
    return { risk: "data-loss", reason: "Unlocking the bootloader wipes all user data on the device." };
  }
  const m = c.match(/^(flash|erase):(\S+)$/);
  if (m) return m[1] === "flash" ? assessFlash(m[2]) : assessErase(m[2]);
  if (/^oem[: ]/.test(c)) {
    return {
      risk: "data-loss",
      reason: "OEM commands are vendor-specific and can do anything, including wiping or relocking the device.",
    };
  }
  return { risk: "safe", reason: "" };
}
