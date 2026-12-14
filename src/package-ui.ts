// "Open a package" panel: inspect a zip, verify its checksum, and flash the images the
// user picks (or sideload it if it is an OTA). Every flash goes through the same
// execute() path as typed commands, so each step is echoed and risk-checked.

import type { Command } from "./commands";
import type { SlotChoice } from "./fastboot";
import type { RiskAssessment } from "./safety";
import { isCriticalPartition } from "./safety";
import { evaluate, packageFacts, worst, type Check, type DeviceInfo } from "./checks";
import { indexAsDate } from "./vbmeta";
import {
  extractEntry,
  findExpectedHash,
  formatSize,
  openPackage,
  sha256,
  type PackageImage,
  type PackageInfo,
} from "./package";

export interface PackageDeps {
  execute(cmd: Command, file?: File | null): Promise<boolean>;
  log(kind: "cmd" | "out" | "ok" | "err" | "info", text: string): void;
  progress(label: string | null, fraction?: number): void;
  confirmRisk(a: RiskAssessment, cliLine: string, title?: string): Promise<boolean>;
  /** `getvar product` when fastboot is connected, else null. */
  fastbootProduct(): Promise<string | null>;
  deviceInfo(): Promise<DeviceInfo | null>;
}

export function renderChecks(container: HTMLElement, checks: Check[]) {
  container.replaceChildren();
  const ul = document.createElement("ul");
  ul.className = "checks";
  for (const c of checks) {
    const li = document.createElement("li");
    li.dataset.level = c.level;
    li.textContent = c.text;
    ul.append(li);
  }
  container.append(ul);
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}

export function initPackageUI(deps: PackageDeps) {
  const fileInput = $<HTMLInputElement>("p-file");
  const hashInput = $<HTMLInputElement>("p-hash");
  const verifyBtn = $<HTMLButtonElement>("btn-p-verify");
  const view = $<HTMLDivElement>("pkg-view");

  let current: { file: File; info: PackageInfo } | null = null;
  // Stack of opened packages, so a nested zip can go back to its parent.
  const stack: { file: File; info: PackageInfo }[] = [];
  let checksBox: HTMLElement | null = null;

  /** Manual mode: show the checks; a blocking result needs an explicit, typed override. */
  async function preflight(opts: { includesFirmware: boolean; needsFastbootUnlock: boolean }, cliLine: string): Promise<boolean> {
    const device = await deps.deviceInfo();
    if (!device) {
      deps.log("err", "No device connected, so the package cannot be checked against it.");
      return false;
    }
    const checks = evaluate(device, packageFacts(current!.info), opts);
    if (checksBox) renderChecks(checksBox, checks);
    for (const c of checks) deps.log(c.level === "block" ? "err" : c.level === "warn" ? "info" : "ok", `check: ${c.text}`);
    if (worst(checks) !== "block") return true;
    return deps.confirmRisk(
      {
        risk: "critical",
        reason:
          "The checks above found a reason this could brick or break the device: " +
          checks.filter((c) => c.level === "block").map((c) => c.text).join(" "),
        confirmText: "override",
      },
      cliLine,
      "Safety check failed",
    );
  }

  fileInput.addEventListener("change", async () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    stack.length = 0;
    await open(f);
  });

  async function open(file: File) {
    deps.log("info", `Reading ${file.name} (${formatSize(file.size)})…`);
    try {
      const info = await openPackage(file, file.name);
      current = { file, info };
      verifyBtn.disabled = false;
      render();
      deps.log("ok", `${file.name}: ${describeKind(info)}`);
    } catch (e) {
      current = null;
      view.hidden = true;
      deps.log("err", `${file.name} is not a readable zip: ${e instanceof Error ? e.message : e}`);
    }
  }

  verifyBtn.addEventListener("click", async () => {
    if (!current) return;
    const expected = findExpectedHash(hashInput.value, current.file.name);
    deps.log("info", `Computing SHA-256 of ${current.file.name}…`);
    verifyBtn.disabled = true;
    try {
      const got = await sha256(current.file, (f) => deps.progress("Hashing", f));
      deps.log("out", `sha256 ${got}  ${current.file.name}`);
      if (!expected) deps.log("info", "No expected hash given (or none matching this file name), so nothing to compare against.");
      else if (expected === got) deps.log("ok", "Checksum matches.");
      else deps.log("err", `Checksum does NOT match. Expected ${expected}. Do not flash this file.`);
    } finally {
      verifyBtn.disabled = false;
      deps.progress(null);
    }
  });

  function describeKind(info: PackageInfo): string {
    if (info.kind === "ota") return "OTA package (install with adb sideload from recovery)";
    if (info.kind === "images") return `${info.images.length} image(s) for fastboot`;
    if (info.nestedZips.length) return `${info.nestedZips.length} nested zip(s), open one to see its images`;
    return "no images or OTA payload found";
  }

  function render() {
    if (!current) return;
    const { info, file } = current;
    view.replaceChildren();
    view.hidden = false;

    if (stack.length) {
      const back = el("button", { type: "button", className: "ghost", textContent: `Back to ${stack[stack.length - 1].file.name}` });
      back.onclick = () => {
        current = stack.pop()!;
        render();
      };
      view.append(back);
    }

    view.append(el("p", { className: "pkg-kind" }, describeKind(info)));

    if (info.requiredBoards.length) {
      view.append(el("p", { className: "hint" }, `Built for: ${info.requiredBoards.join(", ")} (from android-info.txt)`));
    }
    if (info.requirements.length) {
      view.append(
        el("p", { className: "hint" }, "Also requires: " + info.requirements.map(([k, v]) => `${k}=${v.join("|")}`).join("; ")),
      );
    }

    if (info.vbmeta.length) {
      const parts = info.vbmeta.map((v) => {
        const d = indexAsDate(v.rollbackIndex);
        return `${v.partition}: ${v.rollbackIndex}${d ? ` (${d})` : ""}${v.flags ? `, flags ${v.flags}` : ""}`;
      });
      view.append(el("p", { className: "hint" }, `AVB rollback index: ${parts.join("; ")}`));
    }

    if (info.kind !== "other") {
      const checkBtn = el("button", { type: "button", className: "ghost", textContent: "Check against connected device" });
      checksBox = el("div", { className: "checks-box" });
      checkBtn.onclick = async () => {
        const device = await deps.deviceInfo();
        if (!device) return deps.log("err", "Connect the device (fastboot or ADB) first.");
        const hasFirmware = info.kind === "ota" || info.images.some((i) => i.critical);
        renderChecks(checksBox!, evaluate(device, packageFacts(info), {
          includesFirmware: hasFirmware,
          needsFastbootUnlock: info.kind === "images",
        }));
      };
      view.append(checkBtn, checksBox);
    }

    if (info.kind === "ota") renderOta(info, file);
    if (info.images.length) renderImages(info);
    if (info.nestedZips.length) renderNested(info);
    for (const t of info.texts) {
      view.append(el("details", { className: "pkg-text" }, el("summary", {}, t.name), el("pre", {}, t.content)));
    }
  }

  function renderOta(info: PackageInfo, file: File) {
    const keys: [string, string][] = [
      ["pre-device", "Device"],
      ["post-build", "Build"],
      ["post-security-patch-level", "Security patch"],
      ["ota-type", "Type"],
      ["pre-build", "Requires build"],
    ];
    const dl = el("dl", { className: "facts" });
    for (const [k, label] of keys) {
      const v = info.otaMetadata.get(k);
      if (v) dl.append(el("dt", {}, label), el("dd", {}, v));
    }
    const btn = el("button", { type: "button", className: "primary", textContent: "Sideload this package" });
    btn.onclick = async () => {
      if (!(await preflight({ includesFirmware: true, needsFastbootUnlock: false }, `adb sideload ${file.name}`))) {
        return deps.log("info", "Cancelled: sideload");
      }
      await deps.execute({ kind: "adb-sideload", fileHint: file.name }, file);
    };
    view.append(dl, btn);
  }

  function renderImages(info: PackageInfo) {
    const slot = el("select", { id: "p-slot" });
    for (const [v, t] of [["current", "Current slot"], ["other", "Other slot"], ["all", "Both slots"], ["a", "Slot a"], ["b", "Slot b"]]) {
      slot.append(el("option", { value: v, textContent: t }));
    }
    view.append(el("label", { className: "inline" }, "Slot ", slot));

    const table = el("table", { className: "pkg-table" });
    table.append(el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Partition"), el("th", {}, "Size"))));
    const tbody = el("tbody");
    const rows: { img: PackageImage; check: HTMLInputElement; part: HTMLInputElement }[] = [];
    for (const img of info.images) {
      // Critical images and user-data images start unticked: the user has to opt in to each one.
      // Flashing userdata/metadata erases the user's data; by default nothing here does that.
      const userData = /^(userdata|metadata|data)$/.test(img.partition.replace(/_(a|b)$/, ""));
      const check = el("input", { type: "checkbox", checked: !img.critical && !userData });
      const part = el("input", { value: img.partition, spellcheck: false, title: img.entryName });
      const tr = el("tr", {}, el("td", {}, check), el("td", {}, part), el("td", {}, formatSize(img.size)));
      const mark = () => (tr.dataset.critical = String(isCriticalPartition(part.value.trim())));
      part.oninput = mark;
      mark();
      tbody.append(tr);
      rows.push({ img, check, part });
    }
    table.append(tbody);

    const flashBtn = el("button", { type: "button", className: "primary", textContent: "Flash selected" });
    flashBtn.onclick = () => flashSelected(rows, slot.value as SlotChoice);
    view.append(
      table,
      el("p", { className: "hint" }, "Rows marked in amber are bootloader or firmware partitions and start unticked. User data (userdata, metadata) also starts unticked, so flashing keeps your data unless you tick it."),
      flashBtn,
    );
  }

  function renderNested(info: PackageInfo) {
    const list = el("ul", { className: "pkg-nested" });
    for (const z of info.nestedZips) {
      const btn = el("button", { type: "button", textContent: "Open" });
      btn.onclick = async () => {
        deps.log("info", `Extracting ${z.entryName} (${formatSize(z.size)})…`);
        try {
          const blob = await extractEntry(z.entry, (f) => deps.progress("Extracting", f));
          stack.push(current!);
          await open(new File([blob], z.entryName.split("/").pop()!));
        } finally {
          deps.progress(null);
        }
      };
      list.append(el("li", {}, `${z.entryName} (${formatSize(z.size)}) `, btn));
    }
    view.append(list);
  }

  async function flashSelected(rows: { img: PackageImage; check: HTMLInputElement; part: HTMLInputElement }[], slot: SlotChoice) {
    const plan = rows
      .filter((r) => r.check.checked)
      .map((r) => ({ img: r.img, partition: r.part.value.trim() }))
      .filter((p) => p.partition);
    if (!plan.length) return deps.log("err", "Nothing selected.");

    if ((await deps.fastbootProduct()) === null) return deps.log("err", "No fastboot device. Press Connect fastboot first.");
    const includesFirmware = plan.some((p) => isCriticalPartition(p.partition));
    if (!(await preflight({ includesFirmware, needsFastbootUnlock: true }, "fastboot flash (selected images)"))) {
      return deps.log("info", "Cancelled: safety check");
    }

    const slotArg = slot === "current" ? "" : `--slot=${slot} `;
    const summary = plan.map((p) => `fastboot ${slotArg}flash ${p.partition} ${p.img.entryName}`).join("\n");
    const ok = await deps.confirmRisk(
      { risk: "data-loss", reason: `${plan.length} image(s) will be flashed in this order. Critical partitions still ask separately.` },
      summary,
      "Flash these images?",
    );
    if (!ok) return deps.log("info", "Cancelled: flash plan");

    for (const p of plan) {
      deps.log("info", `Extracting ${p.img.entryName}…`);
      let blob: Blob;
      try {
        blob = await extractEntry(p.img.entry, (f) => deps.progress(`Extracting ${p.partition}`, f));
      } finally {
        deps.progress(null);
      }
      const file = new File([blob], p.img.entryName.split("/").pop()!);
      const success = await deps.execute({ kind: "flash", partition: p.partition, slot, fileHint: file.name }, file);
      if (!success) {
        deps.log("err", "Stopped: the remaining images were not flashed.");
        return;
      }
    }
    deps.log("ok", `All ${plan.length} image(s) flashed.`);
  }
}
