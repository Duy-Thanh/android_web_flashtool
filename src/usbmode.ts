// Work out what state a plugged-in phone is in from its USB descriptors alone,
// before any protocol is spoken: fastboot, ADB, or Android with USB debugging off.

export type UsbMode = "fastboot" | "adb" | "android-no-debugging" | "unknown";

function hasInterface(d: USBDevice, cls: number, sub?: number, proto?: number): boolean {
  return d.configurations.some((c) =>
    c.interfaces.some((i) =>
      i.alternates.some(
        (a) =>
          a.interfaceClass === cls &&
          (sub === undefined || a.interfaceSubclass === sub) &&
          (proto === undefined || a.interfaceProtocol === proto),
      ),
    ),
  );
}

// USB vendor IDs of common Android phone makers. Used only to recognise a phone that
// exposes no ADB/fastboot interface (USB debugging off, file transfer or charging mode).
const ANDROID_VENDORS = new Set([
  0x18d1, // Google
  0x04e8, // Samsung
  0x2717, // Xiaomi
  0x2a70, // OnePlus
  0x22d9, // OPPO / realme
  0x22b8, // Motorola
  0x0fce, // Sony
  0x1004, // LG
  0x12d1, // Huawei
  0x2ae5, // Fairphone
  0x0b05, // ASUS
  0x2b4c, // Nothing (USB vendor of record varies by model)
  0x05c6, // Qualcomm (some OEMs ship this ID)
  0x0e8d, // MediaTek
]);

export function modeOf(d: USBDevice): UsbMode {
  if (hasInterface(d, 0xff, 0x42, 0x03)) return "fastboot";
  if (hasInterface(d, 0xff, 0x42, 0x01)) return "adb";
  // MTP/PTP (still image class) or a known phone vendor without ADB: Android with debugging off.
  if (hasInterface(d, 0x06) || ANDROID_VENDORS.has(d.vendorId)) return "android-no-debugging";
  return "unknown";
}

/**
 * Find a phone and its mode. With `ask`, shows the browser's chooser with every USB device
 * (needed the first time, or when the phone has re-enumerated under a new USB id); this
 * must be called from a click.
 */
export async function detectPhone(ask: boolean): Promise<{ device: USBDevice; mode: UsbMode } | null> {
  if (!("usb" in navigator)) return null;
  const rank: UsbMode[] = ["fastboot", "adb", "android-no-debugging"];
  const pick = (list: USBDevice[]) =>
    list
      .map((device) => ({ device, mode: modeOf(device) }))
      .filter((x) => x.mode !== "unknown")
      .sort((a, b) => rank.indexOf(a.mode) - rank.indexOf(b.mode))[0] ?? null;

  const known = pick(await navigator.usb.getDevices());
  if (known || !ask) return known;
  try {
    const d = await navigator.usb.requestDevice({ filters: [] });
    return { device: d, mode: modeOf(d) };
  } catch {
    return null; // chooser closed
  }
}

export const MODE_TEXT: Record<UsbMode, string> = {
  fastboot: "in fastboot mode",
  adb: "connected with USB debugging",
  "android-no-debugging": "running Android with USB debugging off",
  unknown: "not recognised as an Android phone",
};
