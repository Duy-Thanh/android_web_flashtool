// Parser for the console. Accepts the same syntax as the AOSP `fastboot` CLI
// (minus file paths: files are chosen with the browser's file picker), so anything
// a guide tells you to type in a terminal can be typed here unchanged.

import type { SlotChoice } from "./fastboot";

export type Command =
  | { kind: "help" }
  | { kind: "clear" }
  | { kind: "getvar"; name: string }
  | { kind: "flash"; partition: string; slot: SlotChoice; fileHint?: string; preconfirmed?: boolean }
  | { kind: "erase"; partition: string; slot: SlotChoice; preconfirmed?: boolean }
  | { kind: "boot"; fileHint?: string }
  | { kind: "set_active"; slot: "a" | "b" }
  | { kind: "reboot"; target: string }
  | { kind: "wipe" }
  | { kind: "raw"; command: string }
  | { kind: "adb-devices" }
  | { kind: "adb-shell"; command: string }
  | { kind: "adb-getprop"; key?: string }
  | { kind: "adb-reboot"; target: string }
  | { kind: "adb-sideload"; fileHint?: string; preconfirmed?: boolean };

export class ParseError extends Error {}

const SLOTS = ["current", "other", "a", "b", "all"];

export function parse(line: string): Command | null {
  let tokens = line.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens[0] === "adb") return parseAdb(tokens.slice(1), line);
  // Allow pasting commands that start with "fastboot".
  if (tokens[0] === "fastboot") tokens = tokens.slice(1);
  if (tokens.length === 0) return null;

  // Global options: --slot=X / --slot X / -w
  let slot: SlotChoice = "current";
  let wipeAfter = false;
  const rest: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith("--slot=")) slot = checkSlot(t.slice(7));
    else if (t === "--slot") slot = checkSlot(tokens[++i] ?? "");
    else if (t === "-w") wipeAfter = true;
    else rest.push(t);
  }
  if (wipeAfter) {
    if (rest.length === 0) return { kind: "wipe" };
    throw new ParseError("Run -w on its own line, after the other command has finished.");
  }

  const [cmd, ...args] = rest;
  switch (cmd) {
    case "help":
    case "?":
      return { kind: "help" };
    case "clear":
      return { kind: "clear" };
    case "devices":
      return { kind: "getvar", name: "serialno" };
    case "getvar":
      need(args, 1, "getvar <variable|all>");
      return { kind: "getvar", name: args[0] };
    case "flash":
      need(args, 1, "flash [--slot=a|b|all|other] <partition> [file]");
      return { kind: "flash", partition: args[0], slot, fileHint: args[1] };
    case "erase":
      need(args, 1, "erase <partition>");
      return { kind: "erase", partition: args[0], slot };
    case "boot":
      return { kind: "boot", fileHint: args[0] };
    case "set_active":
    case "--set-active":
      need(args, 1, "set_active <a|b>");
      if (args[0] !== "a" && args[0] !== "b") throw new ParseError("set_active takes a or b");
      return { kind: "set_active", slot: args[0] };
    case "reboot": {
      const target = args[0] ?? "";
      if (!["", "bootloader", "fastboot", "recovery"].includes(target))
        throw new ParseError("reboot [bootloader|fastboot|recovery]");
      return { kind: "reboot", target };
    }
    case "reboot-bootloader":
      return { kind: "reboot", target: "bootloader" };
    case "flashing":
    case "oem":
      need(args, 1, `${cmd} <subcommand>`);
      return { kind: "raw", command: `${cmd} ${args.join(" ")}` };
    case "raw":
      need(args, 1, "raw <protocol command>, e.g. raw getvar:product");
      return { kind: "raw", command: args.join(" ") };
    default:
      throw new ParseError(`Unknown command "${cmd}". Type help for the list.`);
  }
}

const ADB_REBOOT_TARGETS = ["", "bootloader", "fastboot", "recovery", "sideload", "sideload-auto-reboot"];

function parseAdb(tokens: string[], line: string): Command {
  const [cmd, ...args] = tokens;
  switch (cmd) {
    case undefined:
      throw new ParseError("Usage: adb <devices|shell|getprop|reboot|sideload>");
    case "devices":
      return { kind: "adb-devices" };
    case "shell": {
      // Keep the user's spacing and quoting: send everything after "shell" verbatim.
      const m = line.match(/^\s*adb\s+shell\s+([\s\S]+)$/);
      if (!m) throw new ParseError("Usage: adb shell <command> (interactive shells are not supported)");
      return { kind: "adb-shell", command: m[1].trim() };
    }
    case "getprop":
      return { kind: "adb-getprop", key: args[0] };
    case "reboot": {
      const target = args[0] ?? "";
      if (!ADB_REBOOT_TARGETS.includes(target))
        throw new ParseError(`adb reboot [${ADB_REBOOT_TARGETS.filter(Boolean).join("|")}]`);
      return { kind: "adb-reboot", target };
    }
    case "reboot-bootloader":
      return { kind: "adb-reboot", target: "bootloader" };
    case "sideload":
      return { kind: "adb-sideload", fileHint: args[0] };
    default:
      throw new ParseError(`Unsupported adb command "${cmd}". Supported: devices, shell, getprop, reboot, sideload.`);
  }
}

function need(args: string[], n: number, usage: string) {
  if (args.length < n) throw new ParseError(`Usage: ${usage}`);
}

function checkSlot(s: string): SlotChoice {
  if (!SLOTS.includes(s)) throw new ParseError(`--slot must be one of ${SLOTS.join(", ")}`);
  return s as SlotChoice;
}

export const HELP = `Commands use the same syntax as the fastboot CLI. Files are picked in a dialog.

  getvar <name|all>                 read a bootloader variable
  flash [--slot=S] <partition>      flash an image (S: current, other, a, b, all)
  erase <partition>                 erase a partition
  boot                              boot an image without flashing it
  set_active <a|b>                  switch the active slot
  reboot [bootloader|fastboot|recovery]
  -w                                wipe userdata and metadata
  flashing <unlock|lock|get_unlock_ability|...>
  oem <anything>                    vendor command, sent as-is
  raw <protocol command>            send a raw protocol string, e.g. raw getvar:product
  clear                             clear the console

ADB (connect with "Connect ADB" first; the phone asks to allow USB debugging):

  adb devices                       show the connected device
  adb shell <command>               run a command (non-interactive)
  adb getprop [name]                read one or all system properties
  adb reboot [bootloader|fastboot|recovery|sideload]
  adb sideload                      send an OTA zip to recovery ("Apply update from ADB")

A leading "fastboot" is ignored, so commands copied from a guide work as-is.`;
