#!/usr/bin/env node
/**
 * Downloads the pinned osquery release (scripts/osquery-release.js) from the
 * official osquery/osquery GitHub releases, checks it against the pinned SHA-256,
 * and places the binary where src/utils/osquery.ts expects it:
 *   resources/osquery/<win32|darwin|linux>/osqueryi[.exe]
 *
 * Usage:
 *   node scripts/fetch-osquery.js            # fetch for the current platform
 *   node scripts/fetch-osquery.js win32       # fetch for a specific platform
 *
 * CI runs this before packaging. It is not part of `npm install`: packaging fails
 * with a clear message when the binary is missing (scripts/verify-osquery.js).
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { OSQUERY_VERSION, DOWNLOAD_BASE, RELEASE_ASSETS, bundledBinaryPath } = require('./osquery-release');

function download(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    const request = (requestUrl) => {
      https.get(requestUrl, (response) => {
        if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          request(response.headers.location);
          return;
        }
        if (response.statusCode !== 200) {
          reject(new Error(`Download failed: HTTP ${response.statusCode} for ${requestUrl}`));
          return;
        }
        response.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      }).on('error', reject);
    };
    request(url);
  });
}

function sha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function findBinaryRecursive(dir, binaryName) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findBinaryRecursive(fullPath, binaryName);
      if (found) return found;
    } else if (entry.isFile() && entry.name === binaryName) {
      return fullPath;
    }
  }
  return null;
}

async function main() {
  const platform = process.argv[2] || os.platform();
  const asset = RELEASE_ASSETS[platform];
  if (!asset) {
    console.error(`No known osquery release asset mapping for platform "${platform}". Supported: ${Object.keys(RELEASE_ASSETS).join(', ')}`);
    process.exit(1);
  }

  const outPath = bundledBinaryPath(platform);
  const url = `${DOWNLOAD_BASE}/${asset.file}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novaris-osquery-'));

  try {
    const archivePath = path.join(tmpDir, asset.file);
    console.log(`Downloading osquery ${OSQUERY_VERSION} for ${platform} from:\n  ${url}`);
    await download(url, archivePath);

    const hash = sha256(archivePath);
    if (hash !== asset.sha256) {
      throw new Error(`checksum mismatch for ${asset.file}: expected ${asset.sha256}, got ${hash}`);
    }
    console.log(`Checksum verified: ${hash}`);

    const extractDir = path.join(tmpDir, 'extracted');
    fs.mkdirSync(extractDir);
    console.log('Extracting...');
    if (asset.file.endsWith('.zip')) {
      // GNU tar (Git Bash) cannot read .zip; Expand-Archive is always there on Windows
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path "${archivePath}" -DestinationPath "${extractDir}" -Force`,
      ], { stdio: 'inherit' });
    } else {
      // Relative names: GNU tar reads "C:\..." as a remote host, and the option that
      // turns this off does not exist in the tar macOS ships
      execFileSync('tar', ['-xzf', asset.file, '-C', 'extracted'], { cwd: tmpDir, stdio: 'inherit' });
    }

    const found = findBinaryRecursive(extractDir, asset.binaryNameInArchive);
    if (!found) {
      throw new Error(`"${asset.binaryNameInArchive}" not found in ${asset.file}; the archive layout may have changed`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.copyFileSync(found, outPath);
    if (platform !== 'win32') fs.chmodSync(outPath, 0o755);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // A binary that cannot start is as bad as a missing one
  if (platform === os.platform()) {
    const output = execFileSync(outPath, ['--json', 'SELECT version FROM osquery_info'], { encoding: 'utf8', timeout: 60000 });
    const version = JSON.parse(output)[0]?.version;
    if (version !== OSQUERY_VERSION) throw new Error(`expected osquery ${OSQUERY_VERSION}, the binary reports ${version}`);
    console.log(`Query test passed (osquery ${version})`);
  }

  console.log(`\nPlaced osquery binary at: ${outPath}`);
}

main().catch((error) => {
  console.error('fetch-osquery failed:', error.message || error);
  process.exit(1);
});
