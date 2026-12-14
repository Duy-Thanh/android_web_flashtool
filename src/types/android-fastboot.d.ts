// Minimal typings for android-fastboot (the package ships none).
declare module "android-fastboot" {
  export interface CommandResponse {
    text: string;
    dataSize?: string;
  }
  export class FastbootError extends Error {
    status: string;
    bootloaderMessage: string;
  }
  export class UsbError extends Error {}
  export class TimeoutError extends Error {}
  export class FastbootDevice {
    device: USBDevice | null;
    readonly isConnected: boolean;
    connect(): Promise<void>;
    waitForConnect(onReconnect?: () => void): Promise<void>;
    runCommand(command: string): Promise<CommandResponse>;
    getVariable(name: string): Promise<string | null>;
    reboot(target?: string, wait?: boolean, onReconnect?: () => void): Promise<void>;
    flashBlob(partition: string, blob: Blob, onProgress?: (p: number) => void): Promise<void>;
    bootBlob(blob: Blob, onProgress?: (p: number) => void): Promise<void>;
  }
  export function setDebugLevel(level: number): void;
}
