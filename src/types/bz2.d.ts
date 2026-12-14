// Typings for bz2 (SheetJS, pure JavaScript bzip2 decoder).
declare module "bz2" {
  export function decompress(data: Uint8Array, checkCrc?: boolean): Uint8Array;
}
