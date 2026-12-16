# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on `main`.

| Version | Supported |
| ------- | --------- |
| 0.2.x   | Yes       |
| < 0.2   | No        |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities through one of these channels:

1. **GitHub Security Advisories** (preferred): open a private advisory at
   https://github.com/jiunshinn/serve-emu/security/advisories/new
2. **Email**: send details to `jiun.dev@gmail.com` with the subject prefix
   `[serve-emu security]`.

Please include:

- Affected `serve-emu` version or commit SHA
- Reproduction steps or a minimal proof of concept
- Expected impact (for example, unauthorized remote device control, path
  traversal, command injection, or cross-origin bypass)
- Any suggested mitigation or patch, if known

## Response Timeline

- Initial acknowledgment: within 3 business days
- Triage and remediation plan: within 7 business days
- Coordinated disclosure: after a fix is released on GitHub and npm

## Scope Notes

`serve-emu` binds to `127.0.0.1` by default and proxies input, media, and
control commands to locally connected Android devices via `adb` and `scrcpy`.
Reports covering the following surfaces are especially welcome:

- Non-loopback `--host` exposure, token/origin validation, and WebSocket auth
- Command construction around `adb`, `emulator`, and vendored `scrcpy` binaries
- File upload, APK installation, and deep-link handling boundaries
