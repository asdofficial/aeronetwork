# AeroNetwork (`v2.0.0`)

Local-first Windows Wi-Fi analyzer, layered network diagnostics tool, and multi-device walk survey app by ASD Official.

Runs on Windows 10/11 (x64) as a portable executable or Node.js app, with mobile companion access over Android and iOS browsers (PWA).

## Capabilities

- Layered diagnostics: separates Wi-Fi signal checks from local gateway, DNS, and internet reachability tests, with transparent measurement failure percentages.
- Locale-agnostic Windows Wi-Fi scanner: parses `netsh` output across system locales (English, Indonesian, and others) with 2.4, 5, and 6 GHz band support.
- Local-first storage: uses SQLite in WAL mode (`node:sqlite`) with automatic migration and backup from legacy v1.x `sessions.json` files.
- Mobile pairing: connect phones over local Wi-Fi (LAN) or an optional HTTPS tunnel via time-limited QR codes (10 minutes) with one-click access revocation.
- Default-safe networking: binds to `127.0.0.1` by default, issues a per-boot host token, enforces CSP and security headers, protects against reverse-proxy bypass behind `cloudflared`, and validates uploaded snapshot magic bytes.
- Desktop launcher: Win32 Job Object (`KILL_ON_JOB_CLOSE`) lifecycle management, automatic port fallback, 128-bit runtime hash verification, and system tray exit controls.

## Quick start (portable)

1. Run `AeroNetwork.exe` (no separate Node.js installation required).
2. Open the Overview view that loads automatically.
3. Click Connect Phone, choose LAN Wi-Fi mode or HTTPS tunnel mode, and scan the QR code.
4. To exit completely, right-click the AeroNetwork tray icon and choose Exit.

## Run from source and test

Requires Node.js 22.13.0 or newer.

```powershell
npm ci
npm test
npm start
```

## Build Windows portable executable

```powershell
.\desktop\build.ps1
.\desktop\build-portable.ps1
```

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md)
- [LICENSE](LICENSE) (MIT License, Copyright 2026 ASD Official)
