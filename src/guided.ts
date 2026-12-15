// Guided install: drop a package (or several) and the tool works out the steps.
//
// The guided path is deliberately narrower than the manual one. It refuses instead of
// asking whenever something could brick the device:
//   - never flashes bootloader/firmware partitions over fastboot (OTAs install those via recovery,
//     after the anti-rollback check passes)
//   - never wipes, erases, locks or unlocks
//   - any failed safety check stops the run; there is no override here (use the manual panels)
//   - checks that every target partition exists before writing anything
//   - stops at the first error and never reboots after a failure

import type { Command } from "./commands";
import type { DeviceInfo } from "./checks";
import { evaluate, packageFacts, worst, type Check } from "./checks";
import { extractEntry, findExpectedHash, formatSize, openPackage, sha256, type PackageInfo } from "./package";
import type { RiskAssessment } from "./safety";
import { isCriticalPartition, stripSlot } from "./safety";
import { renderChecks } from "./package-ui";
import { isAvbPublicKey, sameBytes } from "./vbmeta";
import { extractPartition, readPayload } from "./payload";
import { detectPhone, MODE_TEXT, type UsbMode } from "./usbmode";
import { parseAccounts, parseScreenLock } from "./frp";

export interface GuidedDeps {
  log(kind: "cmd" | "out" | "ok" | "err" | "info", text: string): void;
  progress(label: string | null, fraction?: number): void;
  execute(cmd: Command, file?: File | null): Promise<boolean>;
  confirmRisk(a: RiskAssessment, cliLine: string, title?: string): Promise<boolean>;
  deviceInfo(): Promise<DeviceInfo | null>;
  connectFastboot(pairedOnly: boolean): Promise<boolean>;
  connectAdb(pairedOnly: boolean): Promise<boolean>;
  fastbootConnected(): boolean;
  adbConnected(): boolean;
  getvar(name: string): Promise<string | null>;
  /** `getprop` over ADB; null when unavailable (no ADB, or no shell). */
  adbProp(name: string): Promise<string | null>;
  /** Run a shell command over ADB; null when unavailable. */
  adbShell(command: string): Promise<string | null>;
  /** Send a raw fastboot command and return its text output; null on failure. */
  fastbootRaw(command: string): Promise<string | null>;
}

type StepState = "pending" | "active" | "done" | "failed" | "skipped";
interface Step {
  label: string;
  state: StepState;
  detail?: string;
}

class Stop extends Error {}

// Images that carry the kernel and recovery. Before sideloading an OTA onto an unlocked
// device, these are flashed from the OTA itself, so the recovery that installs the OTA is
// the one built with it (stock recovery would reject a third-party OTA). Same set the
// LineageOS install guides flash by hand. None of them is a bootloader/firmware partition.
const RECOVERY_IMAGES = ["boot", "init_boot", "dtbo", "vendor_kernel_boot", "vendor_boot", "recovery"];

// Partitions the guided mode never touches, on top of the critical (bootloader/firmware) list.
const NEVER_GUIDED = /^(userdata|metadata|cache|misc|frp|persist)$/;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initGuided(deps: GuidedDeps) {
  const panel = $("guided");
  const stepsEl = $<HTMLOListElement>("guided-steps");
  const actionEl = $("guided-action");
  const checksEl = $("guided-checks");
  const picker = $<HTMLInputElement>("g-files");
  const wipeBox = $<HTMLInputElement>("g-wipe");
  const lockBox = $<HTMLInputElement>("g-lock");
  let running = false;
  let steps: Step[] = [];

  // ---- files in: picker or drag-and-drop anywhere on the page ----
  picker.addEventListener("change", () => {
    if (picker.files?.length) start([...picker.files]);
    picker.value = "";
  });
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    dragDepth++;
    document.body.classList.add("dropping");
  });
  window.addEventListener("dragleave", () => {
    if (--dragDepth <= 0) {
      dragDepth = 0;
      document.body.classList.remove("dropping");
    }
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove("dropping");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) start(files);
  });

  // ---- step list ----
  function setSteps(labels: string[]) {
    steps = labels.map((label) => ({ label, state: "pending" }));
    draw();
  }
  function step(i: number, state: StepState, detail?: string) {
    steps[i].state = state;
    if (detail !== undefined) steps[i].detail = detail;
    draw();
  }
  function draw() {
    stepsEl.replaceChildren(
      ...steps.map((s) => {
        const li = document.createElement("li");
        li.dataset.state = s.state;
        li.textContent = s.label;
        if (s.detail) {
          const d = document.createElement("span");
          d.className = "detail";
          d.textContent = s.detail;
          li.append(d);
        }
        return li;
      }),
    );
  }

  /**
   * Show buttons that need the user's click (WebUSB device prompts must come from a click),
   * while `poll` keeps trying to finish the step without one. Resolves when either succeeds.
   */
  function action(
    buttons: { label: string; onClick: () => Promise<boolean> }[],
    hint: string,
    poll: () => Promise<boolean>,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        actionEl.replaceChildren();
        if (err) reject(err);
        else resolve();
      };
      actionEl.replaceChildren();
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = hint;
      actionEl.append(p);
      buttons.forEach((b, i) => {
        const btn = document.createElement("button");
        if (i === 0) btn.className = "primary";
        btn.textContent = b.label;
        btn.onclick = async () => {
          if (await b.onClick()) finish();
        };
        actionEl.append(btn);
      });
      const cancel = document.createElement("button");
      cancel.textContent = "Stop";
      cancel.onclick = () => finish(new Stop("Stopped by you."));
      actionEl.append(cancel);

      void (async () => {
        while (!settled) {
          if (await poll()) return finish();
          await new Promise((r) => setTimeout(r, 1500));
        }
      })();
    });
  }

  /**
   * Wait for the device to show up in `mode`. Devices this site was already allowed to use
   * are picked up automatically; otherwise a button asks for one click.
   */
  async function waitForDevice(mode: "fastboot" | "adb", hint: string): Promise<void> {
    const connected = () => (mode === "fastboot" ? deps.fastbootConnected() : deps.adbConnected());
    const connect = (paired: boolean) => (mode === "fastboot" ? deps.connectFastboot(paired) : deps.connectAdb(paired));
    if (connected()) return;
    await action(
      [{ label: mode === "fastboot" ? "Connect fastboot" : "Connect ADB", onClick: () => connect(false) }],
      hint,
      async () => connected() || (await connect(true)),
    );
    if (!connected()) throw new Stop(`No ${mode} device connected.`);
  }

  // ---- the run ----
  async function start(files: File[]) {
    if (running) return deps.log("err", "A guided install is already running.");
    running = true;
    panel.dataset.running = "true";
    checksEl.replaceChildren();
    try {
      await run(files);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const i = steps.findIndex((s) => s.state === "active");
      if (i >= 0) step(i, "failed", msg);
      deps.log("err", `Guided install stopped: ${msg}`);
      showRetry(files);
    } finally {
      running = false;
      panel.dataset.running = "false";
      deps.progress(null);
    }
  }

  /**
   * After a stop: retry with the same files (checks run again from the start, so fixing the
   * cause on the phone or changing the options above is enough), or pick other files.
   */
  function showRetry(files: File[]) {
    actionEl.replaceChildren();
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "Fix the cause shown above (on the phone or in the options), then try again. Nothing is reused from the stopped run except the files.";
    const retry = document.createElement("button");
    retry.className = "primary";
    retry.textContent = "Try again";
    retry.onclick = () => {
      actionEl.replaceChildren();
      void start(files);
    };
    const other = document.createElement("button");
    other.textContent = "Choose other files";
    other.onclick = () => {
      actionEl.replaceChildren();
      steps = [];
      draw();
      checksEl.replaceChildren();
      picker.click();
    };
    actionEl.append(p, retry, other);
  }

  async function run(files: File[]) {
    // Read once at the start: changing the box mid-run must not change what happens.
    const wipe = wipeBox.checked;
    const lock = lockBox.checked;
    setSteps(["Read the files", "Verify checksums", "Find the phone", "Safety checks", "Confirm the plan"]);

    // 1. Read
    step(0, "active");
    const hashTexts: string[] = [];
    let droppedKey: { name: string; bytes: Uint8Array } | null = null;
    const zips: { file: File; info: PackageInfo }[] = [];
    for (const f of files) {
      if (/\.(sha256|sha256sum|txt)$/i.test(f.name) && f.size < 1 << 20) {
        hashTexts.push(await f.text());
        continue;
      }
      if (/\.bin$/i.test(f.name)) {
        const bytes = new Uint8Array(await f.arrayBuffer().catch(() => new ArrayBuffer(0)));
        if (f.size > 4096 || !isAvbPublicKey(bytes)) throw new Stop(`${f.name} is not an AVB public key (avb_pkmd.bin).`);
        droppedKey = { name: f.name, bytes };
        continue;
      }
      let info = await openPackage(f, f.name).catch(() => null);
      if (!info) throw new Stop(`${f.name} is not a zip file.`);
      let file = f;
      // A wrapper around one nested zip (e.g. Google factory images): look inside it.
      if (info.kind === "other" && info.nestedZips.length === 1) {
        const z = info.nestedZips[0];
        deps.log("info", `Extracting ${z.entryName} (${formatSize(z.size)})…`);
        file = new File([await extractEntry(z.entry, (p) => deps.progress("Extracting", p))], z.entryName.split("/").pop()!);
        info = await openPackage(file, file.name);
      }
      if (info.kind === "other") throw new Stop(`${f.name} has no images and no OTA payload. Use the manual panels for it.`);
      zips.push({ file, info });
    }
    const images = zips.filter((z) => z.info.kind === "images");
    const otas = zips.filter((z) => z.info.kind === "ota");
    if (images.length > 1 || otas.length > 1) throw new Stop("Drop at most one image package and one OTA at a time.");
    if (!images.length && !otas.length) throw new Stop("No package found among the files.");
    const imgPkg = images[0] ?? null;
    const otaPkg = otas[0] ?? null;
    const packagedKey = imgPkg?.info.avbKey ?? otaPkg?.info.avbKey ?? null;
    const avbKey = droppedKey ?? (packagedKey ? { name: "avb_pkmd.bin (from the package)", bytes: packagedKey } : null);
    step(0, "done", [
      imgPkg && `${imgPkg.file.name}: ${imgPkg.info.images.length} images`,
      otaPkg && `${otaPkg.file.name}: OTA`,
      avbKey && `AVB key: ${avbKey.name}`,
    ].filter(Boolean).join("; "));

    // 2. Checksums
    step(1, "active");
    const verified: string[] = [];
    for (const z of zips) {
      const expected = hashTexts.map((t) => findExpectedHash(t, z.file.name)).find(Boolean) ?? null;
      if (!expected) continue;
      const got = await sha256(z.file, (p) => deps.progress(`Hashing ${z.file.name}`, p));
      deps.progress(null);
      if (got !== expected) throw new Stop(`${z.file.name}: checksum does NOT match. The file is damaged or not the one published.`);
      verified.push(z.file.name);
    }
    step(1, verified.length ? "done" : "skipped", verified.length ? `Matched: ${verified.join(", ")}` : "No .sha256 file was dropped with the package");

    // 3. Device
    step(2, "active");
    await findPhone();
    const device = await deps.deviceInfo();
    if (!device) throw new Stop("No device connected.");
    step(2, "done", `${device.codename ?? "unknown device"}: ${await describeState(device)}`);

    // 4. Checks — any block stops the run
    step(3, "active");
    // Locked bootloader but the run needs fastboot writes (erase data, AVB key, images):
    // unlock it as the first step. Unlocking itself erases all data.
    // A locked phone would also refuse an OTA whose AVB rollback index is below what it stored;
    // unlocking resets the stored indexes, so treat that as needing the unlock step too.
    const otaRollback = otaPkg ? packageFacts(otaPkg.info).rollbackDate : null;
    const rollbackOlder = !!(otaRollback && device.securityPatch && otaRollback < device.securityPatch);
    const needsUnlock = device.unlocked === false && (wipe || !!avbKey || !!imgPkg || rollbackOlder);
    // Checks below judge the phone as it will be after that unlock.
    const dev: DeviceInfo = needsUnlock ? { ...device, unlocked: true } : device;
    const all: Check[] = [];
    const plan = imgPkg ? planImages(imgPkg.info) : null;
    if (imgPkg && plan) {
      all.push(...evaluate(dev, packageFacts(imgPkg.info), { includesFirmware: false, needsFastbootUnlock: true }));
      if (plan.flash.length === 0) all.push({ level: "block", text: "The image package has nothing the guided mode is allowed to flash." });
    }
    if (otaPkg) all.push(...evaluate(dev, packageFacts(otaPkg.info), { includesFirmware: true, needsFastbootUnlock: false }));
    // Manual mode only warns about packages that do not say which device they are for;
    // the guided mode will not flash them at all.
    for (const z of [imgPkg, otaPkg]) {
      if (z && packageFacts(z.info).codenames.length === 0) {
        all.push({
          level: "block",
          text: `${z.file.name} does not state which device it is for (no android-info.txt "require board=" / OTA "pre-device"). Use the manual panels if you are sure.`,
        });
      }
    }
    if (avbKey) {
      // The key must be the one the package's vbmeta is signed with, or a relocked device
      // would refuse to boot it. Read from the top-level vbmeta of whichever package has it.
      const signer = [imgPkg, otaPkg]
        .flatMap((z) => z?.info.vbmeta ?? [])
        .find((v) => v.partition === "vbmeta" && v.publicKey)?.publicKey;
      if (!signer) {
        all.push({ level: "warn", text: "Could not read the key the package is signed with, so the AVB key could not be matched to it." });
      } else if (!sameBytes(signer, avbKey.bytes)) {
        all.push({ level: "block", text: `${avbKey.name} is not the key this package is signed with. Flashing it would make relocking fail.` });
      } else {
        all.push({ level: "ok", text: `${avbKey.name} matches the key the package is signed with.` });
      }
    }
    if (device.unlocked === false && lock && !needsUnlock) {
      all.push({ level: "block", text: "The bootloader is already locked; untick “Lock the bootloader afterwards”." });
    } else {
      if (lock) all.push(...lockPreconditions());
      // Erasing data, locking and unlocking all wipe the phone. With a Google account or
      // screen lock still set up that arms Factory Reset Protection, and the new OS then
      // cannot set a screen lock.
      if (wipe || lock || needsUnlock) all.push(...(await frpChecks(device)));
    }
    if (needsUnlock) all.push(...(await unlockChecks(device)));
    function lockPreconditions(): Check[] {
      const c: Check[] = [];
      if (!otaPkg) c.push({ level: "block", text: "Locking is only offered together with a full OTA install, so the whole system is signed by one key." });
      if (!avbKey) c.push({ level: "block", text: "Locking needs the custom AVB key (avb_pkmd.bin) installed in this run; drop it with the package." });
      const signer = otaPkg?.info.vbmeta.find((v) => v.partition === "vbmeta" && v.publicKey)?.publicKey;
      if (avbKey && (!signer || !sameBytes(signer, avbKey.bytes))) {
        c.push({ level: "block", text: "Locking needs proof that the OTA is signed with the AVB key being installed, and it could not be confirmed." });
      }
      // No rollback-index requirement here: relocking resets the bootloader's stored rollback
      // indexes (AVB spec: every lock-state change zeroes them), so the new build is what sets
      // them from then on. Booting the exact build before locking (checked later) covers the rest.
      c.push({ level: "ok", text: "Relocking resets the bootloader's stored rollback indexes, so an older patch level than the previous OS does not prevent locking." });
      return c;
    }
    const unique = dedupe(all);
    renderChecks(checksEl, unique);
    if (worst(unique) === "block") {
      throw new Stop("A safety check failed (see the list). The guided mode never overrides these.");
    }
    step(3, "done");

    // 5. Plan + one confirmation
    step(4, "active");
    const lines: string[] = [];
    if (plan && imgPkg) {
      lines.push(...plan.flash.map((i) => `fastboot flash ${i.partition} ${i.entryName}`));
      if (plan.skipped.length) lines.push(`(not flashed: ${plan.skipped.map((s) => s.partition).join(", ")})`);
    }
    if (avbKey) lines.unshift("fastboot erase avb_custom_key", `fastboot flash avb_custom_key ${avbKey.name}`);
    let otaBoot: string[] = [];
    if (otaPkg) {
      if (otaPkg.info.payloadStart === null) throw new Stop(`${otaPkg.file.name}: payload.bin is compressed inside the zip; this is not a standard A/B OTA.`);
      const payload = await readPayload(otaPkg.file, otaPkg.info.payloadStart);
      const fromImages = new Set(plan?.flash.map((i) => stripSlot(i.partition)) ?? []);
      // Only when the bootloader is (or may be) unlocked: a locked device cannot be flashed,
      // and its current recovery must already accept the OTA.
      otaBoot = dev.unlocked === false ? [] : RECOVERY_IMAGES.filter((p) => payload.partitions.has(p) && !fromImages.has(p));
      lines.push(...otaBoot.map((p) => `fastboot flash ${p} <${p} from ${otaPkg.file.name}>`));
      lines.push("reboot to recovery", `adb sideload ${otaPkg.file.name}`);
    }
    if (wipe) {
      // Wipe last in fastboot, i.e. before rebooting to recovery for the sideload, or at the end.
      const at = otaPkg ? lines.indexOf("reboot to recovery") : lines.length;
      lines.splice(at < 0 ? lines.length : at, 0, "fastboot erase userdata", "fastboot erase metadata");
    }
    if (needsUnlock) lines.unshift("fastboot flashing unlock  (erases all data; confirm on the phone)");
    if (lock) lines.push("reboot to system, verify the new build and OEM unlocking", "fastboot flashing lock");
    const ok = await deps.confirmRisk(
      {
        risk: wipe || lock || needsUnlock ? "critical" : "data-loss",
        reason:
          "These steps will run in order. Keep the phone plugged in and do not touch it unless asked. " +
          "Bootloader and firmware images are never flashed by the guided mode. " +
          (needsUnlock
            ? "The bootloader is locked, so it is UNLOCKED first. ALL DATA ON THE PHONE WILL BE ERASED: apps, accounts, photos, files. "
            : "") +
          (wipe || needsUnlock
            ? needsUnlock ? "" : "ALL DATA ON THE PHONE WILL BE ERASED: apps, accounts, photos, files."
            : "Your data is kept. If the phone does not start after moving from a different OS, run this again with “Erase all data” ticked.") +
          (lock
            ? " At the end the bootloader is LOCKED, which also erases all data once more. It only happens after the new system has booted and OEM unlocking is confirmed to be on."
            : ""),
        confirmText: lock ? "lock" : needsUnlock ? "unlock" : wipe ? "erase" : undefined,
      },
      lines.join("\n"),
      lock ? "Install and lock the bootloader?" : needsUnlock ? "Unlock the bootloader and install?" : wipe ? "Install and erase all data?" : "Install now (keep data)?",
    );
    if (!ok) throw new Stop("Cancelled by you.");
    step(4, "done");

    if (needsUnlock) await runUnlock();
    if (avbKey) await runKey(avbKey);
    if (imgPkg && plan) await runImages(imgPkg, plan);
    if (otaPkg && otaBoot.length) await runOtaBootImages(otaPkg, otaBoot);
    if (wipe) await runWipe();
    if (otaPkg) await runOta(otaPkg, device);
    if (lock && otaPkg) {
      await runLock(otaPkg);
      steps.push({ label: "Finished", state: "done", detail: "Bootloader locked. The phone will set itself up as new." });
      draw();
      deps.log("ok", "Guided install finished; bootloader locked.");
      return;
    }

    steps.push({ label: "Finished", state: "done", detail: otaPkg ? "Use the recovery menu to reboot when you are ready." : "Reboot the phone when you are ready." });
    draw();
    deps.log("ok", "Guided install finished.");
  }

  interface PlanItem {
    partition: string;
    entryName: string;
    entry: PackageInfo["images"][number];
  }

  function planImages(info: PackageInfo) {
    const flash: PlanItem[] = [];
    const skipped: PlanItem[] = [];
    for (const img of info.images) {
      const item = { partition: img.partition, entryName: img.entryName, entry: img };
      if (isCriticalPartition(img.partition) || NEVER_GUIDED.test(stripSlot(img.partition))) skipped.push(item);
      else flash.push(item);
    }
    return { flash, skipped };
  }

  async function runImages(pkg: { file: File; info: PackageInfo }, plan: { flash: PlanItem[] }) {
    const base = steps.length;
    steps.push({ label: "Reboot to fastboot", state: "pending" }, { label: "Check partitions", state: "pending" }, { label: `Flash ${plan.flash.length} image(s)`, state: "pending" });
    draw();

    step(base, "active");
    if (!deps.fastbootConnected()) {
      if (deps.adbConnected()) await mustRun({ kind: "adb-reboot", target: "bootloader" });
      await waitForDevice("fastboot", "Waiting for the phone in fastboot mode. If nothing happens, press Connect fastboot.");
    }
    // Re-check the bootloader state now that fastboot can report it.
    if ((await deps.getvar("unlocked")) !== "yes") throw new Stop("The bootloader is locked. Unlock it first (this wipes the device).");
    step(base, "done");

    // Every target must exist before anything is written. Partitions the bootloader does not
    // know (logical partitions inside super) need fastbootd.
    step(base + 1, "active");
    let missing = await missingPartitions(plan.flash);
    if (missing.length && (await deps.getvar("is-userspace")) !== "yes") {
      deps.log("info", `Not known to the bootloader: ${missing.join(", ")}. Switching to fastbootd.`);
      await mustRun({ kind: "reboot", target: "fastboot" });
      if (!deps.fastbootConnected()) await waitForDevice("fastboot", "Waiting for fastbootd. If nothing happens, press Connect fastboot.");
      missing = await missingPartitions(plan.flash);
    }
    if (missing.length) throw new Stop(`This device has no partition named: ${missing.join(", ")}. Nothing was flashed.`);
    step(base + 1, "done");

    step(base + 2, "active");
    for (const [n, item] of plan.flash.entries()) {
      step(base + 2, "active", `${n + 1}/${plan.flash.length}: ${item.partition}`);
      const blob = await extractEntry(item.entry.entry, (p) => deps.progress(`Extracting ${item.partition}`, p));
      deps.progress(null);
      const file = new File([blob], item.entryName.split("/").pop()!);
      await mustRun({ kind: "flash", partition: item.partition, slot: "current", fileHint: file.name, preconfirmed: true }, file);
    }
    step(base + 2, "done", `${plan.flash.length} image(s) from ${pkg.file.name}`);
  }

  /** Set the custom AVB key (Pixel-style avb_custom_key). Needs the bootloader, not fastbootd. */
  async function runKey(key: { name: string; bytes: Uint8Array }) {
    const i = steps.length;
    steps.push({ label: "Set the custom AVB key", state: "pending" });
    draw();
    step(i, "active");
    if (!deps.fastbootConnected()) {
      if (deps.adbConnected()) await mustRun({ kind: "adb-reboot", target: "bootloader" });
      await waitForDevice("fastboot", "Waiting for the phone in fastboot mode. If nothing happens, press Connect fastboot.");
    }
    if ((await deps.getvar("is-userspace")) === "yes") {
      await mustRun({ kind: "reboot", target: "bootloader" });
      if (!deps.fastbootConnected()) await waitForDevice("fastboot", "Waiting for the bootloader. If nothing happens, press Connect fastboot.");
    }
    if ((await deps.getvar("unlocked")) !== "yes") throw new Stop("The bootloader is locked. The AVB key can only be set while unlocked.");
    // avb_custom_key is not a regular GPT partition: Pixel bootloaders handle it internally and
    // do not report it through `getvar partition-size`, so it cannot be probed in advance.
    // The erase is the probe: a bootloader without custom-key support rejects it, and nothing
    // has been written at that point.
    if (!(await deps.execute({ kind: "erase", partition: "avb_custom_key", slot: "current", preconfirmed: true }))) {
      throw new Stop(
        "The bootloader rejected erasing avb_custom_key, so this device most likely does not support custom AVB keys. Nothing was written.",
      );
    }
    const file = new File([new Uint8Array(key.bytes)], "avb_pkmd.bin");
    await mustRun({ kind: "flash", partition: "avb_custom_key", slot: "current", fileHint: key.name, preconfirmed: true }, file);
    step(i, "done");
  }

  /** Flash the kernel/recovery images taken out of the OTA, verified against its checksums. */
  async function runOtaBootImages(pkg: { file: File; info: PackageInfo }, names: string[]) {
    const i = steps.length;
    steps.push({ label: `Flash recovery images from the OTA (${names.join(", ")})`, state: "pending" });
    draw();
    step(i, "active");
    if (!deps.fastbootConnected()) {
      if (deps.adbConnected()) await mustRun({ kind: "adb-reboot", target: "bootloader" });
      await waitForDevice("fastboot", "Waiting for the phone in fastboot mode. If nothing happens, press Connect fastboot.");
    }
    if ((await deps.getvar("unlocked")) !== "yes") {
      step(i, "skipped", "Bootloader is locked: the installed recovery must accept this OTA by itself.");
      return;
    }
    const missing = await missingPartitions(names.map((n) => ({ partition: n, entryName: n, entry: null as never })));
    if (missing.length) throw new Stop(`This device has no partition named: ${missing.join(", ")}. Nothing was flashed.`);

    const payload = await readPayload(pkg.file, pkg.info.payloadStart!);
    // Extract and verify everything first, so a damaged OTA stops before the first write.
    const images: [string, Uint8Array][] = [];
    for (const name of names) {
      step(i, "active", `Extracting and verifying ${name}…`);
      images.push([name, await extractPartition(pkg.file, payload, name, (p) => deps.progress(`Extracting ${name}`, p))]);
      deps.progress(null);
    }
    for (const [name, bytes] of images) {
      step(i, "active", `Flashing ${name}…`);
      const file = new File([bytes as Uint8Array<ArrayBuffer>], `${name}.img`);
      await mustRun({ kind: "flash", partition: name, slot: "current", fileHint: `${name}.img`, preconfirmed: true }, file);
    }
    step(i, "done", "Extracted from the OTA and checked against its SHA-256 hashes");
  }

  /** Factory reset from fastboot. Only ever runs when the user ticked the box and typed "erase". */
  async function runWipe() {
    const i = steps.length;
    steps.push({ label: "Erase all data", state: "pending" });
    draw();
    step(i, "active");
    if (!deps.fastbootConnected()) {
      if (deps.adbConnected()) await mustRun({ kind: "adb-reboot", target: "bootloader" });
      await waitForDevice("fastboot", "Waiting for the phone in fastboot mode. If nothing happens, press Connect fastboot.");
    }
    if ((await deps.getvar("unlocked")) !== "yes") throw new Stop("The bootloader is locked; data cannot be erased from fastboot.");
    for (const p of ["userdata", "metadata"]) {
      if (!(await deps.getvar(`partition-size:${p}`))) continue; // e.g. no metadata partition on older devices
      await mustRun({ kind: "erase", partition: p, slot: "current", preconfirmed: true });
    }
    step(i, "done", "The phone will set itself up as new on the next boot");
  }

  /**
   * Find the phone and connect to it in whatever mode it is in. Detects from the USB
   * descriptors whether it is in fastboot, has ADB, or is running Android with USB
   * debugging off, and tells the user exactly what to do in each case.
   */
  async function findPhone() {
    const any = () => deps.adbConnected() || deps.fastbootConnected();
    const connectAs = async (mode: UsbMode | undefined) =>
      mode === "fastboot" ? deps.connectFastboot(true) : mode === "adb" ? deps.connectAdb(true) : false;

    while (!any()) {
      const found = await detectPhone(false);
      if (found && (await connectAs(found.mode))) break;

      const hint =
        found?.mode === "android-no-debugging"
          ? "The phone is running Android with USB debugging off. Either turn it on (Settings → About phone → tap Build number 7 times; then System → Developer options → USB debugging) and press Connect ADB, or switch the phone off, hold Power + Volume down to enter fastboot mode, and press Connect fastboot."
          : found?.mode === "adb"
            ? "The phone has USB debugging on. Unlock its screen and tap Allow on “Allow USB debugging?”, ticking “Always allow from this computer”."
            : "Plug in the phone and press Find my phone. If it is switched off, hold Power + Volume down to start it in fastboot mode.";
      let lastMode = found?.mode;
      await action(
        [
          {
            label: "Find my phone",
            onClick: async () => {
              const d = await detectPhone(true);
              if (!d) return false;
              lastMode = d.mode;
              deps.log("info", `Phone found: ${MODE_TEXT[d.mode]}.`);
              if (await connectAs(d.mode)) return true;
              // Recognised but not connectable yet (debugging off): re-show the right instructions.
              return d.mode === "android-no-debugging";
            },
          },
          { label: "Connect ADB", onClick: () => deps.connectAdb(false) },
          { label: "Connect fastboot", onClick: () => deps.connectFastboot(false) },
        ],
        hint,
        async () => {
          if (any()) return true;
          const d = await detectPhone(false);
          if (!d) return false;
          if (d.mode !== lastMode && d.mode === "android-no-debugging") return true; // refresh instructions
          return connectAs(d.mode);
        },
      );
    }
  }

  async function describeState(d: DeviceInfo): Promise<string> {
    if (d.via === "adb") return d.sideloadOnly ? "recovery, waiting for sideload" : "running Android, USB debugging on";
    return (await deps.getvar("is-userspace")) === "yes" ? "fastbootd" : "bootloader (fastboot)";
  }

  /**
   * Lock the bootloader, only after proving the new system boots and can be unlocked again.
   * The lock command itself still asks for a typed confirmation, and the phone asks too.
   */
  async function runLock(pkg: { file: File; info: PackageInfo }) {
    const i = steps.length;
    steps.push({ label: "Check that the new system boots", state: "pending" }, { label: "Lock the bootloader", state: "pending" });
    draw();

    step(i, "active");
    deps.log("info", "Sideload done. Reboot the phone into the system (recovery: Reboot system now).");
    // Wait for Android itself (not recovery): an ADB connection that has a shell.
    for (;;) {
      await waitForDevice(
        "adb",
        "On the phone: reboot to the system, finish setup if asked, then turn on USB debugging (Settings → About phone → Build number ×7 → Developer options) and press Connect ADB.",
      );
      if ((await deps.adbProp("ro.build.fingerprint")) !== null) break;
      deps.log("info", "Connected to recovery, not the system yet. Reboot the phone into the system.");
      await new Promise((r) => setTimeout(r, 3000));
    }

    // 1. The running system is the build that was just installed.
    const want = pkg.info.otaMetadata.get("post-build-incremental");
    const wantFp = pkg.info.otaMetadata.get("post-build");
    const inc = await deps.adbProp("ro.build.version.incremental");
    const fp = await deps.adbProp("ro.build.fingerprint");
    const sameBuild = (want && inc === want) || (wantFp && fp === wantFp);
    if (!sameBuild) {
      throw new Stop(`The phone is not running the build just installed (running ${inc ?? fp ?? "unknown"}, expected ${want ?? wantFp}). Not locking.`);
    }
    // 2. Booted with the bootloader unlocked (orange), i.e. nothing unexpected.
    const vbs = await deps.adbProp("ro.boot.verifiedbootstate");
    if (vbs !== "orange") throw new Stop(`Unexpected verified boot state "${vbs}". Not locking.`);
    // 3. OEM unlocking stays on, so the phone can always be unlocked again if anything goes wrong.
    const oem = await deps.adbProp("sys.oem_unlock_allowed");
    if (oem !== "1") {
      throw new Stop("OEM unlocking is off. Turn it on (Developer options → OEM unlocking) and run again: it is the way back if a locked phone fails to boot.");
    }
    step(i, "done", `Running ${inc ?? fp}; OEM unlocking is on`);

    step(i + 1, "active");
    await mustRun({ kind: "adb-reboot", target: "bootloader" });
    await waitForDevice("fastboot", "Waiting for the phone in fastboot mode. If nothing happens, press Connect fastboot.");
    step(i + 1, "active", "Confirm on the phone with the volume and power keys");
    await mustRun({ kind: "raw", command: "flashing lock" });
    step(i + 1, "done", "Locked. Keep OEM unlocking on in Developer options.");
  }

  /** OEM unlocking must be allowed, or `fastboot flashing unlock` is refused. */
  async function unlockChecks(d: DeviceInfo): Promise<Check[]> {
    let allowed: boolean | null = null;
    if (d.via === "adb" && !d.sideloadOnly) {
      const v = await deps.adbProp("sys.oem_unlock_allowed");
      allowed = v === null ? null : v === "1";
    } else if (d.via === "fastboot") {
      const out = await deps.fastbootRaw("flashing get_unlock_ability");
      const m = out?.match(/get_unlock_ability:\s*(\d)/);
      allowed = m ? m[1] === "1" : null;
    }
    if (allowed === false) {
      return [{ level: "block", text: "The bootloader is locked and OEM unlocking is off. Turn on Developer options → OEM unlocking, then run this again; the guided install then unlocks it for you." }];
    }
    if (allowed === null) {
      return [{ level: "warn", text: "The bootloader will be unlocked first, but whether OEM unlocking is on could not be read. If unlocking is refused, turn it on in Developer options." }];
    }
    return [{ level: "ok", text: "The bootloader is locked and OEM unlocking is on: it will be unlocked first (this erases the phone)." }];
  }

  /** `fastboot flashing unlock`, confirmed by the user on the phone, then wait until it reports unlocked. */
  async function runUnlock() {
    const i = steps.length;
    steps.push({ label: "Unlock the bootloader", state: "pending" });
    draw();
    step(i, "active");
    if (!deps.fastbootConnected()) {
      if (deps.adbConnected()) await mustRun({ kind: "adb-reboot", target: "bootloader" });
      await waitForDevice("fastboot", "Waiting for the phone in fastboot mode. If nothing happens, press Connect fastboot.");
    }
    if ((await deps.getvar("unlocked")) === "yes") {
      step(i, "skipped", "Already unlocked");
      return;
    }
    const ability = await deps.fastbootRaw("flashing get_unlock_ability");
    if (ability && /get_unlock_ability:\s*0/.test(ability)) {
      throw new Stop("OEM unlocking is off. Turn it on in Developer options, then run this again. Nothing was changed.");
    }
    await mustRun({ kind: "raw", command: "flashing unlock" });
    step(i, "active", "On the phone: use the volume keys to choose “Unlock the bootloader”, then press Power");
    // The phone wipes itself after the confirmation and may drop off USB for a moment.
    for (let n = 0; n < 120; n++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (!deps.fastbootConnected()) {
        await waitForDevice("fastboot", "Waiting for the phone to come back in fastboot mode after unlocking. If nothing happens, press Connect fastboot.");
      }
      if ((await deps.getvar("unlocked")) === "yes") {
        step(i, "done", "Unlocked; the phone was erased");
        return;
      }
    }
    throw new Stop("The bootloader did not report unlocked within 4 minutes (was the prompt on the phone declined?). Nothing else was done.");
  }

  async function frpChecks(d: DeviceInfo): Promise<Check[]> {
    const removeAccounts = "In the current Android, remove them (Settings → Passwords & accounts), then run this again.";
    const removeLock = "In the current Android, set Security → Screen lock → None, then run this again.";
    if (d.via !== "adb" || d.sideloadOnly) {
      return [{
        level: "warn",
        text: "Could not check for Google accounts or a screen lock (the phone is not running Android with USB debugging). If it had either, remove them in Android before erasing data, or the new OS will not be able to set a screen lock.",
      }];
    }
    const accounts = parseAccounts((await deps.adbShell("dumpsys account")) ?? "");
    const locked = parseScreenLock((await deps.adbShell("dumpsys lock_settings")) ?? "");
    const c: Check[] = [];
    if (accounts === null) c.push({ level: "warn", text: "Could not read the phone's accounts. Make sure no Google account is signed in before erasing data." });
    else if (accounts > 0) c.push({ level: "block", text: `${accounts} Google account(s) are signed in. Erasing data now arms Factory Reset Protection and the new OS will not be able to set a PIN or password. ${removeAccounts}` });
    else c.push({ level: "ok", text: "No Google account is signed in." });
    if (locked === null) c.push({ level: "warn", text: "Could not read whether a screen lock is set. Turn it off before erasing data." });
    else if (locked) c.push({ level: "block", text: `A screen lock (PIN, pattern or password) is set; erasing data with it set arms Factory Reset Protection too. ${removeLock}` });
    else c.push({ level: "ok", text: "No screen lock is set." });
    return c;
  }

  async function missingPartitions(items: PlanItem[]): Promise<string[]> {
    const slot = await deps.getvar("current-slot");
    const missing: string[] = [];
    for (const { partition } of items) {
      const hasSlot = (await deps.getvar(`has-slot:${partition}`)) === "yes";
      const name = hasSlot && slot && !/_(a|b)$/.test(partition) ? `${partition}_${slot}` : partition;
      const size = await deps.getvar(`partition-size:${name}`);
      if (!size) missing.push(partition);
    }
    return missing;
  }

  async function runOta(pkg: { file: File; info: PackageInfo }, before: DeviceInfo) {
    const base = steps.length;
    steps.push({ label: "Reboot to recovery sideload", state: "pending" }, { label: `Sideload ${pkg.file.name}`, state: "pending" });
    draw();

    step(base, "active");
    const inSideload = deps.adbConnected() && (await deps.deviceInfo())?.sideloadOnly;
    if (!inSideload) {
      step(base, "active", "On the phone: Apply update → Apply from ADB");
      if (deps.fastbootConnected()) {
        await mustRun({ kind: "reboot", target: "recovery" });
      } else if (deps.adbConnected()) {
        await mustRun({ kind: "adb-reboot", target: "sideload" });
      }
    }
    // Wait for the sideload screen itself. A recovery main menu (or Android) can also answer
    // over ADB; if that is what got connected, wait for it to drop: tapping "Apply from ADB"
    // restarts adbd in sideload mode and the phone re-enumerates.
    for (;;) {
      await waitForDevice(
        "adb",
        "On the phone: Apply update → Apply from ADB. The sideload screen is picked up automatically; press Connect ADB only if it is not.",
      );
      if ((await deps.deviceInfo())?.sideloadOnly) break;
      step(base, "active", "Connected, but not to the sideload screen. On the phone: Apply update → Apply from ADB");
      await action([], "Waiting for the phone to switch to the sideload screen (Apply update → Apply from ADB).", async () => !deps.adbConnected());
    }
    const now = await deps.deviceInfo();
    const expected = packageFacts(pkg.info).codenames;
    const codename = now?.codename ?? before.codename;
    if (!codename || (expected.length && !expected.includes(codename))) {
      throw new Stop(`The device in recovery reports "${codename}", which does not match the package (${expected.join(", ")}).`);
    }
    step(base, "done");

    step(base + 1, "active");
    await mustRun({ kind: "adb-sideload", fileHint: pkg.file.name, preconfirmed: true }, pkg.file);
    step(base + 1, "done");
  }

  async function mustRun(cmd: Command, file?: File) {
    if (!(await deps.execute(cmd, file ?? null))) throw new Stop("A step failed; see the console. Nothing further was done.");
  }
}

function dedupe(checks: Check[]): Check[] {
  const seen = new Set<string>();
  return checks.filter((c) => (seen.has(c.text) ? false : (seen.add(c.text), true)));
}
