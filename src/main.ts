import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./style.css";

import { Fastboot, describeError, type SlotChoice } from "./fastboot";
import { AdbClient } from "./adb";
import { parse, ParseError, HELP, type Command } from "./commands";
import { assessErase, assessFlash, assessRaw, type RiskAssessment } from "./safety";
import { initPackageUI } from "./package-ui";
import { initGuided } from "./guided";
import { detectPhone } from "./usbmode";
import { buildDate } from "./devices";
import type { DeviceInfo } from "./checks";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const fb = new Fastboot();
const adb = new AdbClient();
let busy = false;

// ---------- console ----------

type LogKind = "cmd" | "out" | "ok" | "err" | "info";
const logEl = $<HTMLDivElement>("log");

function log(kind: LogKind, text: string) {
  const line = document.createElement("div");
  line.className = `line ${kind}`;
  line.textContent = kind === "cmd" ? `$ ${text}` : text;
  logEl.append(line);
  logEl.scrollTop = logEl.scrollHeight;
}

/** The exact CLI equivalent of a command, so users can reproduce it in a terminal. */
function cli(cmd: Command, fileName?: string): string {
  const slot = (s: string) => (s === "current" ? "" : `--slot=${s} `);
  const file = (hint?: string) => fileName ?? hint ?? "<file>";
  switch (cmd.kind) {
    case "getvar":
      return `fastboot getvar ${cmd.name}`;
    case "flash":
      return `fastboot ${slot(cmd.slot)}flash ${cmd.partition} ${file(cmd.fileHint)}`;
    case "erase":
      return `fastboot ${slot(cmd.slot)}erase ${cmd.partition}`;
    case "boot":
      return `fastboot boot ${file(cmd.fileHint)}`;
    case "set_active":
      return `fastboot set_active ${cmd.slot}`;
    case "reboot":
      return cmd.target ? `fastboot reboot ${cmd.target}` : "fastboot reboot";
    case "wipe":
      return "fastboot -w";
    case "raw":
      return cmd.command.startsWith("flashing ") || cmd.command.startsWith("oem ")
        ? `fastboot ${cmd.command}`
        : `fastboot raw ${cmd.command}`;
    case "adb-devices":
      return "adb devices";
    case "adb-shell":
      return `adb shell ${cmd.command}`;
    case "adb-getprop":
      return cmd.key ? `adb shell getprop ${cmd.key}` : "adb shell getprop";
    case "adb-reboot":
      return cmd.target ? `adb reboot ${cmd.target}` : "adb reboot";
    case "adb-sideload":
      return `adb sideload ${file(cmd.fileHint)}`;
    default:
      return cmd.kind;
  }
}

// ---------- confirmation dialog ----------

const dlg = $<HTMLDialogElement>("confirm");

function confirmRisk(a: RiskAssessment, cliLine: string, title?: string): Promise<boolean> {
  if (a.risk === "safe") return Promise.resolve(true);
  $("confirm-title").textContent =
    title ?? (a.risk === "critical" ? "This can brick the device" : "This deletes data");
  $("confirm-reason").textContent = a.reason;
  $("confirm-cmd").textContent = cliLine;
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
    hiddenFile.addEventListener("change", () => resolve(hiddenFile.files?.[0] ?? null), { once: true });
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

const FASTBOOT_FACTS: [string, string][] = [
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

const ADB_FACTS: [string, string][] = [
  ["ro.product.device", "Device"],
  ["ro.build.fingerprint", "Build"],
  ["ro.build.version.security_patch", "Security patch"],
  ["ro.bootloader", "Bootloader"],
  ["gsm.version.baseband", "Baseband"],
  ["ro.boot.slot_suffix", "Current slot"],
  ["ro.boot.flash.locked", "Bootloader locked"],
  ["ro.boot.verifiedbootstate", "Verified boot state"],
];

type FactRow = [key: string, label: string, value: string | null];

function renderFacts(source: string, rows: FactRow[]) {
  const dl = $<HTMLDListElement>("device-facts");
  dl.replaceChildren();
  const head = document.createElement("div");
  head.className = "facts-source";
  head.textContent = source;
  dl.append(head);
  for (const [key, label, v] of rows) {
    if (!v) continue;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = v;
    if (key === "unlocked") dd.dataset.flag = v === "yes" ? "warn" : "ok";
    if (key === "ro.boot.flash.locked") dd.dataset.flag = v === "0" ? "warn" : "ok";
    dl.append(dt, dd);
  }
  dl.hidden = false;
  $("device-empty").hidden = true;
}

async function refreshFastbootFacts() {
  const rows: FactRow[] = [];
  for (const [key, label] of FASTBOOT_FACTS) {
    let v: string | null = null;
    try {
      v = await fb.getvar(key);
    } catch {
      /* unsupported variable */
    }
    rows.push([key, label, v]);
  }
  renderFacts("From fastboot", rows);
}

async function refreshAdbFacts() {
  const rows: FactRow[] = [];
  for (const [key, label] of ADB_FACTS) {
    let v: string | null = null;
    try {
      v = (await adb.getprop(key)) || null;
    } catch {
      /* recovery sideload mode has no shell */
    }
    rows.push([key, label, v]);
  }
  if (rows.every(([, , v]) => !v)) {
    renderFacts("From ADB. No shell available: the device is probably waiting for a sideload.", [
      ["banner", "Device", adb.bannerText || null],
    ]);
  } else {
    renderFacts("From ADB", rows);
  }
}

function showEmptyFacts() {
  if (fb.connected || adb.connected) return;
  $("device-facts").hidden = true;
  $("device-empty").hidden = false;
}

function setFastbootConnected(on: boolean) {
  const st = $("conn-state");
  st.dataset.state = on ? "on" : "off";
  st.textContent = on ? `Fastboot: ${fb.usbName}` : "Fastboot: not connected";
  $("btn-connect").hidden = on;
  $("btn-disconnect").hidden = !on;
  document.querySelectorAll<HTMLButtonElement>("[data-cmd], #btn-flash, #btn-getvar-all").forEach((b) => {
    b.disabled = !on;
  });
  if (!on) showEmptyFacts();
}

function setAdbConnected(on: boolean) {
  const st = $("adb-state");
  st.dataset.state = on ? "on" : "off";
  st.textContent = on ? `ADB: ${adb.name || adb.bannerText}` : "ADB: not connected";
  $("btn-adb-connect").hidden = on;
  $("btn-adb-disconnect").hidden = !on;
  $<HTMLButtonElement>("btn-sideload").disabled = !on;
  if (!on) showEmptyFacts();
}

// ---------- command execution ----------

const needsFile = (c: Command) => c.kind === "flash" || c.kind === "boot" || c.kind === "adb-sideload";
const isAdb = (c: Command) => c.kind.startsWith("adb-");

async function execute(cmd: Command, file?: File | null): Promise<boolean> {
  if (cmd.kind === "help") return done(log("info", HELP));
  if (cmd.kind === "clear") return done(logEl.replaceChildren());

  const line = cli(cmd, file?.name);
  if (isAdb(cmd) ? !adb.connected : !fb.connected) {
    log("cmd", line);
    return fail(isAdb(cmd) ? "No ADB device. Press Connect ADB first." : "No fastboot device. Press Connect fastboot first.");
  }
  if (needsFile(cmd) && !file) return fail("No file chosen.");
  if (busy) return fail("Another command is still running.");

  busy = true;
  try {
    return await run(cmd, line, file ?? null);
  } catch (e) {
    return fail(describeError(e));
  } finally {
    busy = false;
    progress(null);
  }
}

const done = (_?: unknown) => true;
const fail = (msg: string) => (log("err", msg), false);
const cancelled = (msg: string) => (log("info", msg), false);

async function run(cmd: Command, line: string, file: File | null): Promise<boolean> {
  switch (cmd.kind) {
    case "getvar": {
      log("cmd", line);
      if (cmd.name === "all") {
        for (const [k, v] of await fb.getvarAll()) log("out", `${k}: ${v}`);
      } else {
        log("out", `${cmd.name}: ${(await fb.getvar(cmd.name)) ?? "(not set)"}`);
      }
      return true;
    }
    case "flash": {
      const targets = await fb.resolvePartitions(cmd.partition, cmd.slot);
      for (const t of targets) {
        const risk = assessFlash(t);
        // A guided plan confirmed up front skips per-image data-loss prompts, never critical ones.
        if (cmd.preconfirmed && risk.risk !== "critical") continue;
        if (!(await confirmRisk(risk, line))) return cancelled(`Cancelled: flash ${t}`);
      }
      log("cmd", line);
      for (const t of targets) {
        await fb.flash(t, file!, (p) => progress(`Flashing ${t}`, p));
        log("ok", `Flashed ${t} (${file!.size.toLocaleString()} bytes)`);
      }
      return true;
    }
    case "erase": {
      const targets = await fb.resolvePartitions(cmd.partition, cmd.slot);
      for (const t of targets) {
        const risk = assessErase(t);
        if (cmd.preconfirmed && risk.risk !== "critical") continue;
        if (!(await confirmRisk(risk, line))) return cancelled(`Cancelled: erase ${t}`);
      }
      log("cmd", line);
      for (const t of targets) {
        await fb.erase(t);
        log("ok", `Erased ${t}`);
      }
      return true;
    }
    case "wipe": {
      const ok = await confirmRisk(
        { risk: "data-loss", reason: "Erases userdata and metadata: all apps, settings and files on the phone." },
        line,
      );
      if (!ok) return cancelled("Cancelled: -w");
      log("cmd", line);
      for (const p of ["userdata", "metadata"]) {
        try {
          await fb.erase(p);
          log("ok", `Erased ${p}`);
        } catch (e) {
          log("err", `erase ${p}: ${describeError(e)}`);
        }
      }
      return true;
    }
    case "boot": {
      log("cmd", line);
      await fb.boot(file!, (p) => progress("Uploading", p));
      log("ok", "Booting image");
      setFastbootConnected(false);
      return true;
    }
    case "set_active": {
      log("cmd", line);
      await fb.setActive(cmd.slot);
      log("ok", `Active slot is now ${cmd.slot}`);
      await refreshFastbootFacts();
      return true;
    }
    case "reboot": {
      log("cmd", line);
      await fb.reboot(cmd.target);
      if (cmd.target === "bootloader" || cmd.target === "fastboot") {
        log("info", "Waiting for the device to come back…");
        const back = await fb.waitForReconnect(() => log("info", "Unplug and replug the device, then press Connect fastboot."));
        if (back) {
          log("ok", "Reconnected");
          await refreshFastbootFacts();
        } else {
          log("info", "The device did not reconnect by itself. Press Connect fastboot.");
          setFastbootConnected(false);
        }
      } else {
        log("ok", "Rebooting");
        setFastbootConnected(false);
      }
      return true;
    }
    case "raw": {
      if (!(await confirmRisk(assessRaw(cmd.command), line))) return cancelled(`Cancelled: ${line}`);
      log("cmd", line);
      log("out", (await fb.raw(cmd.command)).trim() || "OKAY");
      return true;
    }
    case "adb-devices": {
      log("cmd", line);
      log("out", `${adb.name}\t${adb.bannerText}`);
      return true;
    }
    case "adb-shell": {
      log("cmd", line);
      log("out", (await adb.shell(cmd.command)).replace(/\n$/, "") || "(no output)");
      return true;
    }
    case "adb-getprop": {
      log("cmd", line);
      log("out", cmd.key ? (await adb.getprop(cmd.key)) || "(empty)" : await adb.shell("getprop"));
      return true;
    }
    case "adb-reboot": {
      log("cmd", line);
      await adb.reboot(cmd.target);
      log("ok", "Rebooting");
      return true;
    }
    case "adb-sideload": {
      const ok = cmd.preconfirmed || await confirmRisk(
        {
          risk: "data-loss",
          reason:
            "Recovery installs this package onto the device, including any bootloader or firmware images it " +
            "carries. Only send packages built for this exact device.",
        },
        line,
        "Install this package?",
      );
      if (!ok) return cancelled("Cancelled: sideload");
      log("cmd", line);
      log("info", `Serving ${file!.name} (${file!.size.toLocaleString()} bytes). Watch the phone for install progress.`);
      await adb.sideload(file!, (p) => progress("Sideloading", p));
      log("ok", "Sideload finished. Check the result on the phone's screen.");
      return true;
    }
  }
  return true;
}

// ---------- wiring ----------

if (!("usb" in navigator)) {
  $("unsupported").hidden = false;
  $<HTMLButtonElement>("btn-connect").disabled = true;
  $<HTMLButtonElement>("btn-adb-connect").disabled = true;
}

async function connectFastboot(pairedOnly = false): Promise<boolean> {
  try {
    if (pairedOnly) {
      if (!(await fb.connectPaired())) return false;
    } else {
      await fb.connect();
    }
    setFastbootConnected(true);
    log("ok", `Fastboot connected: ${fb.usbName}`);
    await refreshFastbootFacts();
    return true;
  } catch (e) {
    if (!pairedOnly) log("err", `Could not connect over fastboot: ${describeError(e)}`);
    return false;
  }
}

async function connectAdb(pairedOnly = false): Promise<boolean> {
  if (!pairedOnly) log("info", "If the phone asks to allow USB debugging, tick “Always allow from this computer” and tap Allow.");
  try {
    const ok = await adb.connect(() => {
      setAdbConnected(false);
      log("info", "ADB device disconnected");
    }, pairedOnly);
    if (!ok) return false;
    setAdbConnected(true);
    log("ok", `ADB connected: ${adb.bannerText || adb.name}`);
    await refreshAdbFacts();
    return true;
  } catch (e) {
    // Quiet when polling in the background; report when the user pressed the button.
    if (!pairedOnly) log("err", `Could not connect over ADB: ${describeError(e)}`);
    return false;
  }
}

$("btn-connect").addEventListener("click", () => connectFastboot());

$("btn-disconnect").addEventListener("click", async () => {
  await fb.disconnect();
  setFastbootConnected(false);
  log("info", "Fastboot disconnected");
});

$("btn-adb-connect").addEventListener("click", () => connectAdb());

$("btn-adb-disconnect").addEventListener("click", async () => {
  await adb.disconnect();
  setAdbConnected(false);
  log("info", "ADB disconnected");
});

navigator.usb?.addEventListener("disconnect", () => {
  if (!busy && !fb.connected) setFastbootConnected(false);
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

$<HTMLFormElement>("sideload-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const file = $<HTMLInputElement>("s-file").files?.[0] ?? null;
  execute({ kind: "adb-sideload", fileHint: file?.name }, file);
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
    log("cmd", text.trim());
    return log("err", e instanceof ParseError ? e.message : describeError(e));
  }
  if (!cmd) return;
  const linked = isAdb(cmd) ? adb.connected : fb.connected;
  if (needsFile(cmd) && linked) {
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

/** Read what the safety checks need from whichever connection is open (ADB preferred: it knows more). */
async function deviceInfo(): Promise<DeviceInfo | null> {
  if (adb.connected) {
    const prop = async (k: string) => {
      try {
        return (await adb.getprop(k)) || null;
      } catch {
        return null;
      }
    };
    const codename = await prop("ro.product.device");
    if (codename === null) {
      // No shell: recovery waiting for sideload. Only the banner is available.
      return {
        via: "adb", codename: adb.bannerDevice, firmwareDate: null, securityPatch: null,
        anti: null, unlocked: null, battery: null, sideloadOnly: true,
      };
    }
    let battery: number | null = null;
    try {
      const m = (await adb.shell("dumpsys battery")).match(/^\s*level:\s*(\d+)/m);
      if (m) battery = Number(m[1]);
    } catch {
      /* no dumpsys in recovery */
    }
    const locked = await prop("ro.boot.flash.locked");
    return {
      via: "adb",
      codename,
      firmwareDate: buildDate(await prop("ro.vendor.build.fingerprint")) ?? buildDate(await prop("ro.build.fingerprint")),
      securityPatch: await prop("ro.build.version.security_patch"),
      anti: null,
      unlocked: locked === null ? null : locked === "0",
      battery,
      sideloadOnly: false,
    };
  }
  if (fb.connected) {
    const v = async (k: string) => {
      try {
        return await fb.getvar(k);
      } catch {
        return null;
      }
    };
    const anti = await v("anti");
    const level = (await v("battery-level")) ?? (await v("battery-soc"));
    const unlocked = await v("unlocked");
    return {
      via: "fastboot",
      codename: await v("product"),
      firmwareDate: null, // fastboot does not expose a build date
      securityPatch: null,
      anti: anti && /^\d+$/.test(anti) ? Number(anti) : null,
      unlocked: unlocked === null ? null : unlocked === "yes",
      battery: level && /^\d+$/.test(level) ? Number(level) : null,
      sideloadOnly: false,
    };
  }
  return null;
}

initPackageUI({
  deviceInfo,
  execute,
  log,
  progress,
  confirmRisk,
  fastbootProduct: async () => (fb.connected ? ((await fb.getvar("product")) ?? "") : null),
});

initGuided({
  log,
  progress,
  execute,
  confirmRisk,
  deviceInfo,
  connectFastboot,
  connectAdb,
  fastbootConnected: () => fb.connected,
  adbConnected: () => adb.connected,
  fastbootRaw: async (command) => {
    if (!fb.connected) return null;
    try {
      return await fb.raw(command);
    } catch {
      return null;
    }
  },
  adbShell: async (command) => {
    if (!adb.connected) return null;
    try {
      return await adb.shell(command);
    } catch {
      return null;
    }
  },
  adbProp: async (name) => {
    if (!adb.connected) return null;
    try {
      return (await adb.getprop(name)) || null;
    } catch {
      return null;
    }
  },
  getvar: async (name) => {
    try {
      return await fb.getvar(name);
    } catch {
      return null;
    }
  },
});

// Ask the browser not to evict site storage: the ADB key lives there, and losing it means the
// phone asks "Allow USB debugging?" again.
navigator.storage?.persist?.().catch(() => undefined);

// Pick up a device this site may already use, without a click.
void (async () => {
  if (!("usb" in navigator)) return;
  if ((await connectAdb(true)) || (await connectFastboot(true))) return;
  const found = await detectPhone(false);
  if (found?.mode === "android-no-debugging") {
    log("info", "A phone is plugged in, running Android with USB debugging off. Turn on USB debugging, or start it in fastboot mode (Power + Volume down).");
  }
})();

log("info", "Type help to see the commands. Nothing is sent to a device until you connect it.");
