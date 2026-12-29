# Build and install the Novaris Agent

How to build the agent from source and install it on Windows, macOS and Linux.
For settings and features, see [README.md](README.md).

- [Choose an edition](#choose-an-edition)
- [Build requirements](#build-requirements)
- [Install requirements](#install-requirements)
- [Build the desktop app](#build-the-desktop-app)
- [Build the background service](#build-the-background-service)
- [Install on Windows](#install-on-windows)
- [Install on macOS](#install-on-macos)
- [Install on Linux](#install-on-linux)
- [Configure and check the agent](#configure-and-check-the-agent)
- [Upgrade](#upgrade)
- [Troubleshooting](#troubleshooting)

## Choose an edition

| | Desktop app | Background service |
|---|---|---|
| Use it for | Employee laptops and desktops | Servers, and devices that must report before anyone logs in |
| Starts | At login, in the system tray | At boot |
| Runs as | The logged-in user | SYSTEM (Windows) or root (macOS, Linux) |
| User interface, AI assistant, helpdesk | Yes | No |
| Node.js on the device | Not needed | Required |
| You install | `.exe`, `.msi`, `.dmg`, `.zip` or `.AppImage` | A folder plus an install script |

Some checks need administrator or root rights. The desktop app reports those as
*unknown* when it runs as a normal user.

Both can be installed on one device. The desktop app detects the running service
and stays idle, so the device does not report twice.

## Build requirements

Build on the operating system you are building for. The AI assistant is packaged
with PyInstaller, which cannot cross-compile.

### Hardware

| | Minimum | Recommended |
|---|---|---|
| CPU | 2 cores, 64-bit | 4 cores |
| RAM | 4 GB | 8 GB |
| Free disk space | 5 GB | 10 GB |

These are estimates, not measured limits.

### Operating system

These are the systems the CI workflow builds on:

| Target | CI build machine | Output |
|---|---|---|
| Windows x64 | Windows Server (`windows-latest`) | `.exe`, `.msi` |
| macOS Apple silicon | macOS 15, arm64 | `.dmg`, `.zip` |
| macOS Intel | macOS 15, x64 | `.dmg`, `.zip` |
| Linux x64 | Ubuntu 22.04 | `.AppImage` |

Windows 10 and 11 x64 also work as build machines. Windows on ARM and Linux on ARM
are not supported build targets.

On Linux, build on the oldest distribution you need to support. The packaged
assistant may not start on a system with an older glibc than the build machine.

### Software

| Tool | Version | Needed for |
|---|---|---|
| Git | Any recent version | Getting the source |
| Node.js with npm | 22 LTS (20 is the minimum) | Everything |
| [uv](https://docs.astral.sh/uv/getting-started/installation/) | Any recent version | Desktop app only |
| Python | 3.12, downloaded by uv when missing | Desktop app only |
| Xcode Command Line Tools | Any recent version | Desktop app on macOS: `xcode-select --install` |
| binutils | Any recent version | Desktop app on Linux: `sudo apt install binutils` or `sudo dnf install binutils` |

The build needs internet access to the npm registry, PyPI and GitHub (Electron,
osquery, packaging tools and Python).

## Install requirements

### Hardware

| | Desktop app | Background service |
|---|---|---|
| CPU | 64-bit, 2 cores | 64-bit, 1 core |
| RAM | 4 GB | 1 GB |
| Free disk space | 1 GB | 500 MB |

These are recommendations with room for logs, not measured limits. For scale, a
Windows build takes about 320 MB installed for the desktop app and 40 MB for the
service, not counting Node.js.

### Operating system

| Platform | Desktop app | Background service |
|---|---|---|
| Windows | Windows 10 or 11, x64 | Windows 10, 11 or Server 2016 and later, x64 |
| macOS | macOS 11 or later, with the build that matches the processor | macOS 11 or later, Apple silicon or Intel |
| Linux | x64 desktop with glibc 2.35 or later when built on Ubuntu 22.04 (for example Ubuntu 22.04, Debian 12), and FUSE 2 | x64 with systemd 240 or later and glibc 2.28 or later (for example Debian 10, Ubuntu 20.04, RHEL 9) |

These minimums come from Electron 28, Node.js 22 and the build machine. CI only runs
on the systems listed under [build requirements](#build-requirements), so try older
versions on one device first.

### Software and access

| Requirement | Desktop app | Background service |
|---|---|---|
| Node.js | Not needed | 22 LTS recommended (18 is the minimum), installed for all users |
| Rights to install | Normal user on Windows and Linux; administrator to use `/Applications` on macOS | Administrator or root |
| FUSE 2 | Linux only | Not needed |

Every device also needs:

- Outbound access to the Novaris backend URL, for example `https://novaris.example.com/api/v1`.
- An **API key** from a backend administrator. See [Getting an API Key](README.md#getting-an-api-key).
- An **asset tag** that identifies the device.

Version 1.2.1 needs a matching backend. **Deploy the backend first**; see
[CHANGELOG.md](CHANGELOG.md).

*Network Gateway* mode also receives syslog on port 514 by default. Allow that port
through the device firewall, and note that Linux and macOS may require root for it.

## Build the desktop app

Run these in the `novaris-agent` folder. They are the same on all three systems.

1. Install the dependencies:

   ```bash
   npm ci
   ```

2. Download osquery for this system. Packaging fails without it:

   ```bash
   npm run fetch-osquery
   ```

3. Build the AI assistant and the installer:

   ```bash
   npm run dist:full
   ```

The result is in `release/`:

| System | Files for version 1.2.1 |
|---|---|
| Windows | `Novaris Agent Setup 1.2.1.exe`, `Novaris Agent 1.2.1.msi` |
| macOS Apple silicon | `Novaris Agent-1.2.1-arm64.dmg`, `Novaris Agent-1.2.1-arm64-mac.zip` |
| macOS Intel | `Novaris Agent-1.2.1.dmg`, `Novaris Agent-1.2.1-mac.zip` |
| Linux | `Novaris Agent-1.2.1.AppImage` |

Use `npm run dist` to package again without rebuilding the assistant. It needs
`runtime/dist/novaris-runtime` from an earlier `dist:full`; without that folder the
app is packaged with no assistant.

To run the tests first: `npm run test-runtime` and `npm run test-electron`.

**Signing.** Windows builds are unsigned. To sign and notarize on macOS, set
`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`,
`APPLE_TEAM_ID`, `NOVARIS_MAC_SIGN_IDENTITY` and `NOVARIS_MAC_ENTITLEMENTS` as in
[build.yml](.github/workflows/build.yml).

**CI builds.** The GitHub Actions *Build* workflow builds all four targets on every
push to `master`, pull request and `v*` tag. Download the files from the workflow run.

## Build the background service

This creates a `stage` folder with only what the service needs. Create it on the
same operating system as the target devices, in the `novaris-agent` folder.

On a machine that has the built source, you can skip `stage` and run the script in
`installers/` directly. That also installs the development dependencies.

### Windows (PowerShell)

```powershell
npm ci
npm run fetch-osquery
npm run build
New-Item -ItemType Directory -Path stage
Copy-Item dist, resources, package.json, package-lock.json -Destination stage -Recurse
Copy-Item installers\windows\*.ps1 -Destination stage
npm ci --omit=dev --prefix stage
```

### macOS and Linux

Replace `macos` with `linux/debian` or `linux/rpm` on Linux:

```bash
npm ci
npm run fetch-osquery
npm run build
mkdir stage
cp -R dist resources package.json package-lock.json stage/
cp installers/macos/*.sh stage/
(cd stage && npm ci --omit=dev)
```

### Add the configuration

For a first install, create `stage/config.json`:

```json
{
  "apiUrl": "https://novaris.example.com/api/v1",
  "apiKey": "your-api-key",
  "assetTag": "ASSET-001",
  "agentMode": "endpoint",
  "reportInterval": 300,
  "logLevel": "info"
}
```

The asset tag must be different on every device. The file holds the API key, so do
not commit it or leave it on a shared drive.

Copy the `stage` folder to the device. The build tools are not needed there.

## Install on Windows

### Desktop app

1. Run `Novaris Agent Setup 1.2.1.exe`. It installs for the current user and does not
   ask for administrator rights.
2. If SmartScreen appears, check that the file came from your own build, then choose
   **More info > Run anyway**. It appears because the build is unsigned.
3. Open **Novaris Agent**, go to **Settings**, and fill in the API URL, API key and
   asset tag.

For a silent install, run this as the user who will use the app:

```powershell
& ".\Novaris Agent Setup 1.2.1.exe" /S
```

The `.msi` is a wrapper around the same per-user `.exe`. Started by a normal user, it
installs for that user. It opens the installer window even with `/qn`, and waits for a
click on **OK** when the app is running, so use the `.exe` with `/S` for unattended
installs. Deploying the `.msi` as administrator or SYSTEM has not been tested; try it on
one device first.

| | Location |
|---|---|
| Application | `%LOCALAPPDATA%\Programs\novaris-agent` |
| `config.json` | `%APPDATA%\novaris-agent` |
| Logs | `%APPDATA%\novaris-agent\logs` |

**Uninstall:** Windows **Settings > Apps > Installed apps > Novaris Agent**. Settings and
logs are kept; delete `%APPDATA%\novaris-agent` to remove them.

### Background service

1. Install Node.js 22 LTS for all users from [nodejs.org](https://nodejs.org/).
2. Open PowerShell **as Administrator** in the `stage` folder.
3. Run the installer:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```

It installs to `C:\Program Files\Novaris\Agent` and registers the scheduled task
`NovarisAgent`, which starts the agent at boot and right away.

| Action | Command (as Administrator) |
|---|---|
| Status | `Get-ScheduledTask -TaskName NovarisAgent` |
| Start | `Start-ScheduledTask -TaskName NovarisAgent` |
| Stop | `Stop-ScheduledTask -TaskName NovarisAgent` |
| Restart | Stop, then start. Windows has no restart command for tasks. |
| Logs | `Get-Content "C:\Program Files\Novaris\Agent\logs\novaris-agent.log" -Tail 50` |

**Uninstall** (also deletes the configuration and logs), from the `stage` folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

## Install on macOS

### Desktop app

1. Open the `.dmg` that matches the processor: `arm64` for Apple silicon, the one
   without a suffix for Intel.
2. Drag **Novaris Agent** to **Applications**.
3. Open it. If macOS blocks an unsigned build that you made yourself, allow it under
   **System Settings > Privacy & Security > Open Anyway**.
4. Go to **Settings** and fill in the API URL, API key and asset tag.

| | Location |
|---|---|
| `config.json` | `~/Library/Application Support/novaris-agent` |
| Logs | `~/Library/Application Support/novaris-agent/logs` |

**Uninstall:** quit the app and move it from **Applications** to the Trash. To remove
settings and logs too, delete `~/Library/Application Support/novaris-agent`.

### Background service

1. Install Node.js 22 LTS for all users from [nodejs.org](https://nodejs.org/).
2. Open Terminal in the `stage` folder and run:

   ```bash
   sudo bash ./install.sh
   sudo chmod 600 /usr/local/novaris/agent/config.json
   ```

It installs to `/usr/local/novaris/agent` and registers the LaunchDaemon
`com.novaris.agent`, which starts the agent at boot and right away.

| Action | Command |
|---|---|
| Status | `sudo launchctl list \| grep com.novaris.agent` |
| Start | `sudo launchctl load -w /Library/LaunchDaemons/com.novaris.agent.plist` |
| Stop | `sudo launchctl unload /Library/LaunchDaemons/com.novaris.agent.plist` |
| Restart | `sudo launchctl kickstart -k system/com.novaris.agent` |
| Logs | `sudo tail -n 50 /usr/local/novaris/agent/logs/novaris-agent.log` |

**Uninstall** (also deletes the configuration and logs): `sudo bash ./uninstall.sh`
from the `stage` folder.

## Install on Linux

### Desktop app

1. Install FUSE 2:

   | Distribution | Command |
   |---|---|
   | Ubuntu 22.04, Debian 12 | `sudo apt install libfuse2` |
   | Ubuntu 24.04 | `sudo apt install libfuse2t64` |
   | Fedora, RHEL | `sudo dnf install fuse-libs` |

2. Put the AppImage in a permanent place:

   ```bash
   mkdir -p ~/Applications
   cp "Novaris Agent-1.2.1.AppImage" ~/Applications/novaris-agent.AppImage
   chmod +x ~/Applications/novaris-agent.AppImage
   ```

3. Start the app, go to **Settings**, and fill in the API URL, API key and asset tag:

   ```bash
   ~/Applications/novaris-agent.AppImage
   ```

Settings are in `~/.config/novaris-agent` and logs in `~/.config/novaris-agent/logs`.

**Uninstall:**

```bash
rm -f ~/Applications/novaris-agent.AppImage ~/.config/autostart/novaris-agent.desktop
rm -r ~/.config/novaris-agent   # settings, logs and assistant data
```

### Background service

1. Install Node.js 22 LTS system-wide, for example from
   [NodeSource](https://github.com/nodesource/distributions). A copy installed with
   `nvm` is usually not visible to `sudo`. Check with `sudo node --version`.
2. In the `stage` folder, run:

   ```bash
   sudo bash ./install.sh
   sudo chmod 600 /opt/novaris/agent/config.json
   ```

It installs to `/opt/novaris/agent` and registers the systemd service
`novaris-agent`, which starts the agent at boot and right away. The Debian and RPM
scripts do the same thing.

| Action | Command |
|---|---|
| Status | `sudo systemctl status novaris-agent` |
| Start | `sudo systemctl start novaris-agent` |
| Stop | `sudo systemctl stop novaris-agent` |
| Restart | `sudo systemctl restart novaris-agent` |
| Logs | `sudo tail -n 50 /opt/novaris/agent/logs/novaris-agent.log` |

**Uninstall** (also deletes the configuration and logs): `sudo bash ./uninstall.sh`
from the `stage` folder.

## Configure and check the agent

The agent does not start until `apiUrl`, `apiKey` and `assetTag` are set. Restart the
service after editing `config.json`. All settings and environment variables are in
[README.md](README.md#agent-configuration).

To prepare the desktop app for a user, place a complete `config.json` next to the
application executable (Windows and macOS). The app copies it to the user's settings
folder on the next start, unless that user already has a working configuration.

To check an installation:

1. The log contains `Novaris Agent started successfully`.
2. The device appears in the Novaris web app under its asset tag.

## Upgrade

Deploy the matching backend before the agent. Settings are kept in every edition.

| Edition | Steps |
|---|---|
| Windows desktop app | Run the new installer. It closes the running app; a silent install (`/S`) does so without asking and does not start the app again. |
| macOS desktop app | Quit the app and replace it in **Applications**. |
| Linux desktop app | Quit the app and replace the AppImage. |
| Background service | Stop the service, build a new `stage` folder and run the install script. A `config.json` in `stage` is ignored when the device already has one. |

**Upgrading the desktop app from 1.2.0 or earlier.** Those versions kept `config.json`
in the application folder.

- **Windows:** the `.exe` installer moves it for you. Back it up first if you use the `.msi`.
- **macOS:** before replacing the app, copy it yourself:

  ```bash
  mkdir -p ~/Library/Application\ Support/novaris-agent
  cp "/Applications/Novaris Agent.app/Contents/MacOS/config.json" ~/Library/Application\ Support/novaris-agent/
  ```

- **Linux:** if you set `NOVARIS_INSTALL_DIR`, it still works and needs no change.

## Troubleshooting

| Problem | Cause and fix |
|---|---|
| `osquery is missing from the packaged app` | Run `npm run fetch-osquery`, then build again. |
| `uv` is not recognized or not found | Install uv and open a new terminal. |
| `dist/index.js was not found` during install | The build is missing. Run `npm run build`, or run the script from `stage`. |
| `Node.js was not found` during install | Install Node.js for all users, then open a new administrator terminal. |
| `API URL, API Key, Asset Tag are required` | Fill in the missing fields in `config.json` and restart the agent. |
| `Failed to parse config file` | `config.json` is not valid JSON. Check for missing quotes and commas, then restart. |
| `bash\r: No such file or directory` or `$'\r': command not found` | The scripts have Windows line endings. Build `stage` on Linux or macOS, or run `sed -i 's/\r$//' *.sh` on Linux. |
| The AppImage does not start and mentions FUSE | Install FUSE 2, as shown above. |
| The desktop app shows *Running as a service* | This is expected when the background service is installed. The service does the reporting. |
