// Thin, explicit wrapper around android-fastboot.
// Every method mirrors one AOSP `fastboot` CLI operation, so the console can print
// the exact command a user could type on their own machine instead.

import { FastbootDevice, FastbootError } from "android-fastboot";

export type SlotChoice = "current" | "other" | "a" | "b" | "all";

export class Fastboot {
  private dev = new FastbootDevice();

  get connected(): boolean {
    return this.dev.isConnected;
  }

  get usbName(): string {
    const d = this.dev.device;
    return d ? `${d.manufacturerName ?? ""} ${d.productName ?? ""}`.trim() || "USB device" : "";
  }

  async connect(): Promise<void> {
    await this.dev.connect();
  }

  /**
   * Connect without a click, only if exactly one device is plugged in that this site may
   * already use and it is in fastboot mode. Returns false otherwise.
   */
  async connectPaired(): Promise<boolean> {
    const devices = await navigator.usb.getDevices();
    if (devices.length !== 1) return false;
    const isFastboot = devices[0].configurations.some((c) =>
      c.interfaces.some((i) =>
        i.alternates.some((a) => a.interfaceClass === 0xff && a.interfaceSubclass === 0x42 && a.interfaceProtocol === 0x03),
      ),
    );
    if (!isFastboot) return false;
    await this.dev.connect();
    return true;
  }

  async disconnect(): Promise<void> {
    try {
      await this.dev.device?.close();
    } catch {
      /* already closed */
    }
  }

  /**
   * Wait for the device to come back after a reboot into fastboot/fastbootd.
   * Resolves false after `timeoutMs` (e.g. the device came back under a USB id this
   * site has not been allowed to use yet, so it needs a click on Connect fastboot).
   */
  async waitForReconnect(onReconnectNeeded: () => void, timeoutMs = 45000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), timeoutMs)));
    try {
      return await Promise.race([this.dev.waitForConnect(onReconnectNeeded).then(() => true), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async raw(command: string): Promise<string> {
    const r = await this.dev.runCommand(command);
    return r.text;
  }

  async getvar(name: string): Promise<string | null> {
    return this.dev.getVariable(name);
  }

  /** `fastboot getvar all` → map of variables. */
  async getvarAll(): Promise<Map<string, string>> {
    const text = await this.raw("getvar:all");
    const vars = new Map<string, string>();
    for (const line of text.split("\n")) {
      // Lines look like "version-bootloader: lynx-17.0-1234" or "(bootloader) partition-size:boot_a: 0x...".
      const clean = line.replace(/^\(bootloader\)\s*/, "").trim();
      const idx = clean.lastIndexOf(": ");
      if (idx > 0) vars.set(clean.slice(0, idx).trim(), clean.slice(idx + 2).trim());
    }
    return vars;
  }

  /** Resolve the concrete partition names for a `--slot` choice. */
  async resolvePartitions(partition: string, slot: SlotChoice): Promise<string[]> {
    if (/_(a|b)$/.test(partition)) return [partition];
    const hasSlot = (await this.getvar(`has-slot:${partition}`)) === "yes";
    if (!hasSlot) return [partition];
    const cur = (await this.getvar("current-slot")) ?? "a";
    const other = cur === "a" ? "b" : "a";
    switch (slot) {
      case "current":
        return [`${partition}_${cur}`];
      case "other":
        return [`${partition}_${other}`];
      case "a":
      case "b":
        return [`${partition}_${slot}`];
      case "all":
        return [`${partition}_a`, `${partition}_b`];
    }
  }

  async flash(partition: string, image: Blob, onProgress: (p: number) => void): Promise<void> {
    await this.dev.flashBlob(partition, image, onProgress);
  }

  async erase(partition: string): Promise<void> {
    await this.raw(`erase:${partition}`);
  }

  async boot(image: Blob, onProgress: (p: number) => void): Promise<void> {
    await this.dev.bootBlob(image, onProgress);
  }

  async setActive(slot: "a" | "b"): Promise<void> {
    await this.raw(`set_active:${slot}`);
  }

  /** target: "" (system), "bootloader", "fastboot" (fastbootd), "recovery". */
  async reboot(target: string): Promise<void> {
    await this.dev.reboot(target, false);
  }
}

export function describeError(err: unknown): string {
  if (err instanceof FastbootError) return `FAILED (${err.status}): ${err.bootloaderMessage || err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}
