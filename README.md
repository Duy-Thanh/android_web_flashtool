# Android Web Flash Tool

Flash Android devices from the browser over WebUSB. It works with any device that speaks fastboot or adb, not one specific ROM, and every action is also available as a typed command, so you can always take over by hand.

## Principles

- **Universal.** No ROM-specific logic. The tool speaks the fastboot and adb protocols and nothing more.
- **Manual control first.** The console accepts the same syntax as the AOSP `fastboot` and `adb` CLIs. Each button prints the exact command it runs, so you can repeat it in a terminal.
- **Guarded, not locked.** Operations are classified by risk. Bootloader, firmware and identity partitions (`abl`, `xbl`, `preloader`, `modem`, `persist`, …) and `flashing lock` need a typed confirmation. Nothing is blocked outright; you decide.

## Use

Open the page in Chrome, Edge or another Chromium-based browser (desktop or Android), put the device in fastboot mode, and press **Connect device**.

On Linux you need a udev rule that lets your user open the device, for example for Google devices:

```
SUBSYSTEM=="usb", ATTR{idVendor}=="18d1", MODE="0660", TAG+="uaccess"
```

On Windows you need the Google USB driver (or your vendor's) for fastboot and adb.

If an `adb` server is running on the same computer it holds the device; run `adb kill-server` before pressing **Connect ADB**.

## Guided install

Drop a package (and, ideally, its `.sha256` file) on the page. An optional `avb_pkmd.bin` (or one shipped inside the package) is written to `avb_custom_key` first, but only after it is confirmed to be the key the package's `vbmeta` is signed with, and only on devices that have that partition. The tool reads it, verifies the checksum, finds the phone, runs the safety checks, shows the plan once, then reboots and flashes or sideloads as needed. It is deliberately narrower than the manual panels:

- bootloader and firmware partitions are never flashed over fastboot (an OTA installs them through recovery, only after the anti-rollback check passes)
- for an OTA on an unlocked device, it first flashes the kernel and recovery images (`boot`, `init_boot`, `dtbo`, `vendor_kernel_boot`, `vendor_boot`, `recovery`, whichever exist) taken out of the OTA itself, each rebuilt from `payload.bin` and checked against the OTA's SHA-256 hashes, so the recovery that installs the OTA is the one built with it; then it reboots to recovery and sideloads
- before erasing data (or locking, which erases too) it checks over ADB that no Google account is signed in and no screen lock is set, and refuses otherwise: wiping with either still set arms Factory Reset Protection, after which the new OS cannot set a PIN or password
- it keeps your data by default: nothing is wiped unless you tick **Erase all data** (off by default) and type `erase` to confirm; then `userdata` and `metadata` are erased from fastboot before the sideload
- if the bootloader is locked and the run needs fastboot writes (erase data, AVB key, images), it unlocks it first (OEM unlocking must be on, no Google account or screen lock, typed `unlock`, confirmed on the phone); it never erases anything else; it locks the bootloader only if you tick **Lock the bootloader afterwards** (off by default), and only after: a full OTA was installed with its `avb_pkmd.bin`, the OTA is proven to be signed with that key, and, back in fastboot right after the sideload, the active slot has switched and `flashing get_unlock_ability` reports 1 (OEM unlocking on, so it can always be unlocked again). It does not boot the new system first: locking erases data anyway. The lock command still needs `lock` typed and a confirmation on the phone
- a package that does not state which device it is for is refused
- every target partition must exist before anything is written
- any failed check stops the run; there is no override (use the manual panels if you really mean it)
- it stops at the first error and does not reboot afterwards

## Fewer prompts

- Devices this site was already allowed to use are connected without the browser's chooser, including after reboots.
- The ADB key is kept in the browser's storage (marked persistent). When the phone asks **Allow USB debugging?**, tick **Always allow from this computer**. Android still forgets the authorization after 7 days without use unless **Developer options → Disable adb authorization timeout** is on. Opening the tool from a different address (for example `localhost` during development) uses a different key.

## Develop

```
npm install
npm run dev      # local dev server
npm run build    # type-check and build into dist/
```

Pushing to `main` deploys `dist/` to GitHub Pages (Settings → Pages → Source: GitHub Actions).

## Roadmap

1. ✅ Fastboot: connect, device info, flash/erase/boot, reboot, slots, console, risk confirmations.
2. ✅ ADB over WebUSB: shell, device properties, reboot, `adb sideload` for recovery.
3. ✅ Packages: open a zip (fastboot images, Google factory images, OTAs), verify its SHA-256, flash a chosen set in order or sideload an OTA.
4. ✅ Safety checks against the connected device: device match, known anti-rollback bumps (Pixel table, Xiaomi `anti`), bootloader lock state, battery level, AVB rollback index (only enforced while the phone is locked: a lock-state change resets the stored indexes). In manual mode a failed check needs a typed override.
5. ✅ Guided install (drag and drop) with hard safety stops; automatic reconnection to already-allowed devices.
