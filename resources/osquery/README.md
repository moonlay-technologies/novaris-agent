# osquery binaries (not committed)

`src/utils/osquery.ts` looks for a bundled `osqueryi` binary at:

- `resources/osquery/win32/osqueryi.exe` (dev) / packaged app's `resources/osquery/win32/osqueryi.exe`
- `resources/osquery/darwin/osqueryi` (dev) / packaged app's `resources/osquery/darwin/osqueryi`
- `resources/osquery/linux/osqueryi` (dev) / packaged app's `resources/osquery/linux/osqueryi`

osquery is the main source for disk encryption, and on macOS and Linux for installed software. Disk encryption falls back to built-in OS tools, and Windows software is read from the registry, with osquery adding Microsoft Store apps. A check that has no working source is reported as **unknown**, never as "off" or "none installed".

## Fetching the binary

```bash
npm run fetch-osquery                 # current platform
node scripts/fetch-osquery.js win32   # a specific platform
```

`scripts/fetch-osquery.js` downloads the **pinned version** from the official [osquery/osquery releases](https://github.com/osquery/osquery/releases), checks it against the SHA-256 pinned in `scripts/osquery-release.js`, and runs a test query. A mismatch stops the fetch. On macOS it uses the standalone universal binary, so both Apple silicon and Intel are covered.

CI fetches it before packaging. It is not part of `npm install`, so run it once before `npm run dist` on your own machine. **Packaging fails when the binary is missing** (`scripts/verify-osquery.js`).

For the script installers in `installers/`, run the fetch on the build machine before copying the files: the `resources` folder is installed with the agent. The installers warn when the binary is missing.

To move to a newer release, change `OSQUERY_VERSION` and all checksums in `scripts/osquery-release.js`.

We fetch from the official osquery/osquery releases rather than the `Velocidex/OSQuery-Releases` standalone-binary redistribution some guides point to — that fork hasn't been updated since v4.4.0 in 2020, while the official project ships current, actively-maintained portable archives directly.

These binaries are gitignored (see `.gitignore`) — they're third-party executables, not source, and shouldn't bloat the repo history. `package.json`'s `build.mac/win/linux.extraResources` points electron-builder at these folders, so `npm run dist` bundles whatever's here into the packaged app automatically.
