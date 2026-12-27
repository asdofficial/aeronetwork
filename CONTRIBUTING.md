# Contributing to AeroNetwork

Thanks for contributing to AeroNetwork.

## Prerequisites

- Node.js 22.13.0+
- npm
- Windows 10 or Windows 11 (for `netsh` Wi-Fi scanning and building `desktop/` executables)

## Local setup

```powershell
npm ci
npm start
```

## Checks before opening a PR

```powershell
npm test
```

If you change desktop launcher code (`desktop/`), also verify:

```powershell
.\desktop\build.ps1
```

## Guidelines

- Keep `127.0.0.1` as the default bind address and preserve per-boot host token and QR expiration checks.
- Do not commit `data/`, `backups/`, `dist/`, `.exe` binaries, or local session logs.
