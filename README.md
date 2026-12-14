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
4. ✅ Safety checks against the connected device: device match, known anti-rollback bumps (Pixel table, Xiaomi `anti`), bootloader lock state, battery level, security patch direction. In manual mode a failed check needs a typed override.
