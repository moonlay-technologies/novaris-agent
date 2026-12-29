# Changelog

## v1.2.1 — Unreleased

**Deploy the backend first.** It must accept an unknown disk encryption state (`disk_encryption_enabled: null`); an older backend rejects the whole security posture report.

- **osquery is now part of every package.** CI downloads it and checks its SHA-256, and packaging fails if it is missing. Earlier packages did not contain it, so disk encryption and installed software were not reported. macOS uses a universal binary (Apple silicon and Intel).
- **Disk encryption on Windows** also works without osquery or administrator rights. When no source can answer, it is reported as *unknown* instead of *disabled*. "Enabled" now means the system drive is encrypted and protection is on.
- **Windows event logs**
  - Events keep the time they happened instead of the time they were collected.
  - Severity no longer depends on the Windows display language.
  - Information events no longer use up the batch, and a backlog is continued on the next run instead of being skipped.
- **Installed software on Windows** is read from the registry, plus Microsoft Store apps from osquery. A failed read is reported as evidence and retried on the next report.
- **Desktop settings survive updates.** `config.json`, `logs/` and `plugins/` moved from the application folder to a per-user folder (`%APPDATA%\novaris-agent`, `~/Library/Application Support/novaris-agent`, `~/.config/novaris-agent`). The Windows `.exe` installer carries an existing `config.json` over; on macOS, copy it before replacing the app (see [INSTALL.md](INSTALL.md#upgrade)). This also lets the Linux AppImage save its settings. The background service is unchanged.
- **The Windows installer closes the running agent**, including the assistant, before it replaces or removes files. Earlier installers never noticed it and stopped with *Failed to uninstall old application files*. If the agent cannot be closed, a silent install ends with exit code 2.
- **Install scripts** can be run from any folder, copy only what the agent needs, and never replace an existing `config.json`. On Windows the default `config.json` no longer has a byte order mark, which the agent could not read; the agent now accepts one too.
- **Remote actions** (needs the backend with the remote action policy; an older backend keeps working without it)
  - An action that only got acknowledged is reported as *not run* instead of *success*, and a restart succeeds only after the device has restarted.
  - Results are kept on disk until the backend has received them.
  - A policy set in Novaris now replaces the local `responseActionsMode`. Set `maxResponseActionsMode` to limit it on a device.
  - New actions: refresh data now, scan a file or folder, update and scan with Microsoft Defender. Diagnostics contain more.
  - Network isolation with automatic release (Windows). Off unless `networkIsolationEnabled` is `true`; not yet tried on a test device.
- `npm run fetch-yara` works with the `tar` that macOS ships.

## v1.2.0 — Unreleased

Changes since v1.0.2.

### Highlights

- **New AI assistant on LangChain Deep Agents (replaces Hermes).** A local Python runtime (`runtime/`, bundled with PyInstaller) that Electron starts and supervises, talking to it over a loopback WebSocket.
  - Reads, and with your approval changes, files in `Documents/AssetAssistant`, and can search the web.
  - Keeps memory and chat history on the device.
  - No provider API keys are stored on the device; model calls go through the backend AI proxy.
- **The assistant runs as the signed-in user.** A new **Account** page handles sign-in, with the session stored encrypted.
  - The assistant policy comes from `GET /me/assistant`, and usage is billed to that user.
  - Refreshed session tokens are passed to the running assistant without a restart.
  - Replaces the old install-code activation, bootstrap and install heartbeat.
- **Helpdesk tools in the assistant.** Create tickets and request access or assets through the `/me/*` routes. Every submission needs your approval first.
- **Compliance evidence collection.** A versioned report sent to `POST /devices/:id/evidence` covering identity, agent health, patches, protection, encryption, access, exposure, software, hardening and audit settings, on Windows, macOS and Linux.
  - Each item has its own status. A check that couldn't run is reported as *unknown*, *error* or *not applicable*, never as pass or fail.
  - Missing privileges or tools never turn into a result.
- **Network Gateway mode.** A new agent mode, chosen on first run, adds a syslog listener, SNMP polling (`net-snmp`), device discovery from the ARP table, and reading Zeek logs. These only run in Gateway mode.
- **Detection rules.** 8 built-in Sigma rules (authentication failure, account lockout, antivirus or firewall disabled, malware, privilege escalation, service installation, suspicious process start) and a YARA scan. The yara-x scanner installs from the **Malware scan** card and is checksum-verified.
- **osquery support**, used wherever it has a matching table, with built-in OS tools as the fallback.

### Privacy and data minimization

- Running-process snapshots and scheduled YARA scans are now **off by default**. Existing configs with `collectProcesses: true` stay on.
- Process command lines, recovery keys, `/etc/shadow` and event contents are never read.
- Bluetooth devices and Wi-Fi SSID/BSSID/router are no longer collected.

### UI

- Redesigned desktop app. The chat page has approvals for file changes and clarifying questions.
- The **Activities** page is read-only. Each activity uses its Settings page name and links to it.
- Settings are grouped into Connection, Device inventory, Security, Network monitoring, Remote actions and Application.
- The agent mode switcher sits above the settings sub-menu.
- Removed: the Channels page, the command palette and the Hermes slash commands.

### Configuration changes

Existing `config.json` files are migrated automatically on load.

- New `responseActionsMode`: `off`, `acknowledge` (default) or `execute`. Replaces `pollResponseActions`, `remoteActionsEnabled` and `responseActionsDryRun`.
- `softwareCollectionInterval` (report cycles) becomes `softwareInterval` (seconds, default 3600).
- `collectInterval` and `securityEventsMinSeverity` are removed. `logsMinSeverity` now applies to all security event sources.
- New settings: `agentMode`, `collectEvidence` / `evidenceInterval` (6 h), the `yaraScan*` settings, the syslog/SNMP/discovery/Zeek settings, and `deviceAssetTag` (changing the asset tag re-links the device).
- New environment variables: `NOVARIS_AGENT_MODE`, `NOVARIS_ASSET_TAG`, `NOVARIS_SOFTWARE_INTERVAL`, `NOVARIS_LOGS_MIN_SEVERITY`, `NOVARIS_RESPONSE_ACTIONS_MODE`. The deprecated variables still work when the new one isn't set.

### Fixes

- Signing in works before the agent configuration is complete; previously it reported a missing backend URL even when one was set.
- The Settings page shows a partly filled-in configuration as saved instead of blank defaults. A failed write to `config.json` now reports an error instead of failing silently.
- SNMP polling and device discovery no longer fail with "Unknown Novaris process"; the gateway jobs are now registered.

### Build, packaging and tests

- GitHub Actions workflow builds Windows x64, macOS arm64/x64 and Linux x64: tests the runtime, smoke-tests the bundled runtime, runs the Electron tests and packages installers.
- New scripts: `dist:full`, `build-runtime`, `test-runtime`, `test`, `test-electron`, `fetch-osquery`, `fetch-yara`. osquery and YARA binaries are bundled per platform.
- Windows builds are unsigned and set `signAndEditExecutable: false`.
- Hermes installers removed (`install-hermes.sh`, `install-hermes.ps1`).
- New test suites for evidence, evidence packs, assistant runtime, user session and helpdesk (JS), and for the Python runtime.

### Upgrade notes

- **Backend requirements:** `/me/assistant`, the `/me/*` helpdesk routes, `/api/v1/proxy`, `/api/v1/agent-tools/web-search` and `POST /devices/:id/evidence` must ship first or alongside this release.
- Users must sign in on the Account page to use the assistant. Install codes no longer work.
- Hermes is completely removed.
