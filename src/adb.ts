// ADB over WebUSB: shell, properties, reboot, and `adb sideload`.
// Built on Tango (@yume-chan/adb). The sideload client is implemented here
// because Tango has no ready-made one.

import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";

const credentialStore = new AdbWebCredentialStore("Android Web Flash Tool");

// Same block size as the AOSP adb client.
const SIDELOAD_BLOCK_SIZE = 65536;

export class AdbClient {
  private adb: Adb | null = null;
  private usbDevice: AdbDaemonWebUsbDevice | null = null;

  get connected(): boolean {
    return this.adb !== null;
  }

  get name(): string {
    return this.usbDevice?.name ?? "";
  }

  /** Codename from the adb banner; available even in recovery sideload mode. */
  get bannerDevice(): string | null {
    return this.adb?.banner.device ?? null;
  }

  get bannerText(): string {
    const b = this.adb?.banner;
    if (!b) return "";
    return [b.product, b.model, b.device].filter(Boolean).join(" / ");
  }

  /**
   * Connect to an ADB device. Devices this site was already allowed to use are picked
   * without showing the browser's chooser. With `pairedOnly`, never show the chooser
   * (usable without a click) and return false when no such device is plugged in.
   */
  private connecting: Promise<boolean> | null = null;

  /** One attempt at a time: a background poll and a button press must not claim the USB interface together. */
  connect(onDisconnect: () => void, pairedOnly = false): Promise<boolean> {
    if (this.connecting) return pairedOnly ? Promise.resolve(false) : this.connecting;
    this.connecting = this.connectOnce(onDisconnect, pairedOnly).finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async connectOnce(onDisconnect: () => void, pairedOnly: boolean): Promise<boolean> {
    const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
    if (!manager) throw new Error("This browser has no WebUSB.");
    const paired = await manager.getDevices();
    let device: AdbDaemonWebUsbDevice | undefined = paired.length === 1 ? paired[0] : undefined;
    if (!device) {
      if (pairedOnly) return false;
      device = await manager.requestDevice();
    }
    if (!device) throw new Error("No device selected.");

    let connection;
    try {
      connection = await device.connect();
    } catch (e) {
      if (e instanceof AdbDaemonWebUsbDevice.DeviceBusyError) {
        throw new Error(
          "The device is in use by another program. On a computer with the adb tools installed, run `adb kill-server` and try again.",
        );
      }
      throw e;
    }

    // The phone shows "Allow USB debugging?" here the first time; authenticate waits for it.
    // A background attempt gives up quickly: a recovery menu whose adbd waits for an
    // authorization it can never show would otherwise hold the interface until the phone
    // re-enumerates, and the sideload screen would not be picked up. A button press waits
    // long enough for the user to tap Allow.
    const limitMs = pairedOnly ? 6000 : 60000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let transport: AdbDaemonTransport;
    try {
      transport = await Promise.race([
        AdbDaemonTransport.authenticate({ serial: device.serial, connection, credentialStore }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The device did not answer the ADB handshake (not authorized, or not ready yet).")), limitMs);
        }),
      ]);
    } catch (e) {
      try {
        await device.raw.close(); // release the interface so the next attempt can claim it
      } catch {
        /* already gone */
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
    this.adb = new Adb(transport);
    this.usbDevice = device;
    this.adb.disconnected.then(() => {
      this.adb = null;
      this.usbDevice = null;
      onDisconnect();
    });
    return true;
  }

  async disconnect(): Promise<void> {
    await this.adb?.close();
    this.adb = null;
    this.usbDevice = null;
  }

  private need(): Adb {
    if (!this.adb) throw new Error("No ADB device connected.");
    return this.adb;
  }

  /** Non-interactive `adb shell <command>`; returns combined output. */
  async shell(command: string): Promise<string> {
    return this.need().createSocketAndWait(`shell:${command}`);
  }

  async getprop(key: string): Promise<string> {
    return (await this.need().getProp(key)).trim();
  }

  async reboot(target: string): Promise<void> {
    const adb = this.need();
    await adb.power.reboot(target);
  }

  /**
   * `adb sideload <file>`: serve the file to recovery (minadbd) block by block.
   * The device asks for blocks by number with an 8-byte ASCII header and finishes
   * with "DONEDONE" (success) or "FAILFAIL".
   */
  async sideload(file: Blob, onProgress: (fraction: number) => void): Promise<void> {
    const adb = this.need();
    const socket = await adb.createSocket(`sideload-host:${file.size}:${SIDELOAD_BLOCK_SIZE}`);
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const totalBlocks = Math.ceil(file.size / SIDELOAD_BLOCK_SIZE);
    const served = new Set<number>();
    let pending = new Uint8Array(0);

    try {
      for (;;) {
        // Collect exactly 8 bytes of request header.
        while (pending.length < 8) {
          const { value, done } = await reader.read();
          if (done) throw new Error("The device closed the sideload connection before finishing.");
          const merged = new Uint8Array(pending.length + value.length);
          merged.set(pending);
          merged.set(value, pending.length);
          pending = merged;
        }
        const header = new TextDecoder().decode(pending.subarray(0, 8));
        pending = pending.slice(8);

        if (header === "DONEDONE") {
          onProgress(1);
          return;
        }
        if (header === "FAILFAIL") throw new Error("The device reported that the sideload failed.");

        const block = Number.parseInt(header, 10);
        if (!Number.isFinite(block) || block < 0 || block >= totalBlocks) {
          throw new Error(`The device requested an invalid block: "${header}".`);
        }
        const start = block * SIDELOAD_BLOCK_SIZE;
        const data = new Uint8Array(await file.slice(start, start + SIDELOAD_BLOCK_SIZE).arrayBuffer());
        await writer.write(data);

        served.add(block);
        onProgress(Math.min(0.99, served.size / totalBlocks));
      }
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      try {
        await socket.close();
      } catch {
        /* already closed */
      }
    }
  }
}
