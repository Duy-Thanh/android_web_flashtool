import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";

import { Fastboot, describeError, type SlotChoice } from "./fastboot";
import { parse, ParseError, HELP, type Command } from "./commands";
import { assessErase, assessFlash, assessRaw, type RiskAssessment } from "./safety";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const fb = new Fastboot();
let busy = false;

// ---------- console ----------

type LogKind = "cmd" | "out" | "ok" | "err" | "info";
const logEl = $<HTMLDivElement>("log");

function log(kind: LogKind, text: string) {
  const line = document.createElement("div");
  line.className = `line ${kind}`;
  line.textContent = kind === "cmd" ? `$ fastboot ${text}` : text;
  logEl.append(line);
  logEl.scrollTop = logEl.scrollHeight;
}

/** The exact CLI equivalent of a command, so users can reproduce it in a terminal. */
function cli(cmd: Command, fileName?: string): string {
  const slot = (s: string) => (s === "current" ? "" : `--slot=${s} `);
  switch (cmd.kind) {
    case "getvar":
      return `getvar ${cmd.name}`;
    case "flash":
      return `${slot(cmd.slot)}flash ${cmd.partition} ${fileName ?? cmd.fileHint ?? "<file>"}`;
    case "erase":
      return `${slot(cmd.slot)}erase ${cmd.partition}`;
    case "boot":
      return `boot ${fileName ?? cmd.fileHint ?? "<file>"}`;
    case "set_active":
      return `set_active ${cmd.slot}`;
    case "reboot":
      return cmd.target ? `reboot ${cmd.target}` : "reboot";
    case "wipe":
      return "-w";
    case "raw":
      return cmd.command.startsWith("flashing ") || cmd.command.startsWith("oem ")
        ? cmd.command
        : `raw ${cmd.command}`;
    default:
      return cmd.kind;
  }
}

// ---------- confirmation dialog ----------

const dlg = $<HTMLDialogElement>("confirm");

function confirmRisk(a: RiskAssessment, cliLine: string): Promise<boolean> {
  if (a.risk === "safe") return Promise.resolve(true);
  $("confirm-title").textContent = a.risk === "critical" ? "This can brick the device" : "This deletes data";
  $("confirm-reason").textContent = a.reason;
  $("confirm-cmd").textContent = `fastboot ${cliLine}`;
  const wrap = $("confirm-type-wrap");
  const input = $<HTMLInputElement>("confirm-input");
  const ok = $<HTMLButtonElement>("confirm-ok");
  input.value = "";
  if (a.confirmText) {
    wrap.hidden = false;
    $("confirm-expected").textContent = a.confirmText;
    ok.disabled = true;
    input.oninput = () => (ok.disabled = input.value.trim() !== a.confirmText);
  } else {
    wrap.hidden = true;
    ok.disabled = false;
    input.oninput = null;
  }
  ok.textContent = a.risk === "critical" ? "I understand, continue" : "Continue";
  dlg.returnValue = "cancel";
  dlg.showModal();
  if (a.confirmText) input.focus();
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
  });
}

// ---------- file picking (must start inside the user's click/keypress) ----------

const hiddenFile = $<HTMLInputElement>("hidden-file");

function pickFile(): Promise<File | null> {
  return new Promise((resolve) => {
    hiddenFile.value = "";
    const done = () => resolve(hiddenFile.files?.[0] ?? null);
    hiddenFile.addEventListener("change", done, { once: true });
    hiddenFile.addEventListener("cancel", () => resolve(null), { once: true });
    hiddenFile.click();
  });
}

// ---------- progress ----------

function progress(label: string | null, fraction = 0) {
  const box = $("progress");
  if (label === null) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  $("progress-bar").style.width = `${Math.round(fraction * 100)}%`;
  $("progress-text").textContent = `${label} ${Math.round(fraction * 100)}%`;
}

// ---------- device facts ----------

const FACTS: [string, string][] = [
  ["product", "Product"],
  ["serialno", "Serial"],
  ["unlocked", "Bootloader unlocked"],
  ["secure", "Secure boot"],
  ["current-slot", "Current slot"],
  ["slot-count", "Slots"],
  ["version-bootloader", "Bootloader"],
  ["version-baseband", "Baseband"],
  ["is-userspace", "fastbootd (userspace)"],
];

async function refreshFacts() {
  const dl = $<HTMLDListElement>("device-facts");
  dl.replaceChildren();
  const vals = new Map<string, string | null>();
  for (const [key] of FACTS) {
    try {
      vals.set(key, await fb.getvar(key));
    } catch {
      vals.set(key, null);
    }
  }
  for (const [key, label] of FACTS) {
    const v = vals.get(key);
    if (v === null || v === undefined || v === "") continue;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = v;
    if (key === "unlocked") dd.dataset.flag = v === "yes" ? "warn" : "ok";
    dl.append(dt, dd);
  }
  dl.hidden = false;
  $("device-empty").hidden = true;
}

function setConnected(on: boolean) {
  const st = $("conn-state");
  st.dataset.state = on ? "on" : "off";
  st.textContent = on ? `Connected: ${fb.usbName}` : "No device";
  $("btn-connect").hidden = on;
  $("btn-disconnect").hidden = !on;
  document.querySelectorAll<HTMLButtonElement>("[data-cmd], #btn-flash, #btn-getvar-all").forEach((b) => {
    b.disabled = !on;
  });
  if (!on) {
    $("device-facts").hidden = true;
    $("device-empty").hidden = false;
  }
}

// ---------- command execution ----------

async function execute(cmd: Command, file?: File | null) {
  if (cmd.kind === "help") return log("info", HELP);
  if (cmd.kind === "clear") return logEl.replaceChildren();

  const line = cli(cmd, file?.name);
  if (!fb.connected) {
    log("cmd", line);
    return log("err", "No device connected. Press Connect device first.");
  }
  const needsFile = cmd.kind === "flash" || cmd.kind === "boot";
  if (needsFile && !file) return log("err", "No file chosen.");
  if (busy) return log("err", "Another command is still running.");

  busy = true;
  try {
    switch (cmd.kind) {
      case "getvar": {
        log("cmd", line);
        if (cmd.name === "all") {
          const vars = await fb.getvarAll();
          for (const [k, v] of vars) log("out", `${k}: ${v}`);
        } else {
          log("out", `${cmd.name}: ${(await fb.getvar(cmd.name)) ?? "(not set)"}`);
        }
        break;
      }
      case "flash": {
        const targets = await fb.resolvePartitions(cmd.partition, cmd.slot);
        for (const t of targets) {
          if (!(await confirmRisk(assessFlash(t), line))) return log("info", `Cancelled: flash ${t}`);
        }
        log("cmd", line);
        for (const t of targets) {
          await fb.flash(t, file!, (p) => progress(`Flashing ${t}`, p));
          log("ok", `Flashed ${t} (${file!.size.toLocaleString()} bytes)`);
        }
        break;
      }
      case "erase": {
        const targets = await fb.resolvePartitions(cmd.partition, cmd.slot);
        for (const t of targets) {
          if (!(await confirmRisk(assessErase(t), line))) return log("info", `Cancelled: erase ${t}`);
        }
        log("cmd", line);
        for (const t of targets) {
          await fb.erase(t);
          log("ok", `Erased ${t}`);
        }
        break;
      }
      case "wipe": {
        const ok = await confirmRisk(
          { risk: "data-loss", reason: "Erases userdata and metadata: all apps, settings and files on the phone." },
          line,
        );
        if (!ok) return log("info", "Cancelled: -w");
        log("cmd", line);
        for (const p of ["userdata", "metadata"]) {
          try {
            await fb.erase(p);
            log("ok", `Erased ${p}`);
          } catch (e) {
            log("err", `erase ${p}: ${describeError(e)}`);
          }
        }
        break;
      }
      case "boot": {
        log("cmd", line);
        await fb.boot(file!, (p) => progress("Uploading", p));
        log("ok", "Booting image");
        setConnected(false);
        break;
      }
      case "set_active": {
        log("cmd", line);
        await fb.setActive(cmd.slot);
        log("ok", `Active slot is now ${cmd.slot}`);
        await refreshFacts();
        break;
      }
      case "reboot": {
        log("cmd", line);
        await fb.reboot(cmd.target);
        if (cmd.target === "bootloader" || cmd.target === "fastboot") {
          log("info", "Waiting for the device to come back…");
          await fb.waitForReconnect(() =>
            log("info", "Unplug and replug the device, then press Connect device."),
          );
          log("ok", "Reconnected");
          await refreshFacts();
        } else {
          log("ok", "Rebooting");
          setConnected(false);
        }
        break;
      }
      case "raw": {
        const protocol = cmd.command; // "flashing unlock", "oem ...", or raw protocol text
        if (!(await confirmRisk(assessRaw(protocol), line))) return log("info", `Cancelled: ${line}`);
        log("cmd", line);
        const out = await fb.raw(protocol);
        log("out", out.trim() || "OKAY");
        break;
      }
    }
  } catch (e) {
    log("err", describeError(e));
  } finally {
    busy = false;
    progress(null);
  }
}

// ---------- wiring ----------

if (!("usb" in navigator)) {
  $("unsupported").hidden = false;
  $<HTMLButtonElement>("btn-connect").disabled = true;
}

$("btn-connect").addEventListener("click", async () => {
  try {
    await fb.connect();
    setConnected(true);
    log("ok", `Connected to ${fb.usbName}`);
    await refreshFacts();
  } catch (e) {
    log("err", `Could not connect: ${describeError(e)}`);
  }
});

$("btn-disconnect").addEventListener("click", async () => {
  await fb.disconnect();
  setConnected(false);
  log("info", "Disconnected");
});

navigator.usb?.addEventListener("disconnect", () => {
  if (!busy && !fb.connected) setConnected(false);
});

$("btn-getvar-all").addEventListener("click", () => execute({ kind: "getvar", name: "all" }));

document.querySelectorAll<HTMLButtonElement>("[data-cmd]").forEach((b) =>
  b.addEventListener("click", () => {
    const cmd = parse(b.dataset.cmd!);
    if (cmd) execute(cmd);
  }),
);

$<HTMLFormElement>("flash-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const partition = $<HTMLInputElement>("f-partition").value.trim();
  const slot = $<HTMLSelectElement>("f-slot").value as SlotChoice;
  const file = $<HTMLInputElement>("f-file").files?.[0] ?? null;
  execute({ kind: "flash", partition, slot, fileHint: file?.name }, file);
});

const input = $<HTMLInputElement>("console-input");
const history: string[] = [];
let histPos = 0;

$<HTMLFormElement>("console-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = input.value;
  input.value = "";
  if (!text.trim()) return;
  history.push(text);
  histPos = history.length;
  let cmd: Command | null;
  try {
    cmd = parse(text);
  } catch (e) {
    log("cmd", text.replace(/^fastboot\s+/, ""));
    return log("err", e instanceof ParseError ? e.message : describeError(e));
  }
  if (!cmd) return;
  if ((cmd.kind === "flash" || cmd.kind === "boot") && fb.connected) {
    // Open the picker synchronously, while the Enter keypress still counts as a user gesture.
    const c = cmd;
    pickFile().then((f) => execute(c, f));
  } else {
    execute(cmd);
  }
});

input.addEventListener("keydown", (ev) => {
  if (ev.key === "ArrowUp" && histPos > 0) {
    input.value = history[--histPos];
    ev.preventDefault();
  } else if (ev.key === "ArrowDown") {
    histPos = Math.min(history.length, histPos + 1);
    input.value = history[histPos] ?? "";
    ev.preventDefault();
  }
});

log("info", "Type help to see the commands. Nothing is sent to the device until you connect it.");
