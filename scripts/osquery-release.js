/**
 * The pinned osquery release, shared by the fetch script and the packaging check.
 *
 * Bumping OSQUERY_VERSION means updating every sha256 below too. Take them from
 * the asset digests on https://github.com/osquery/osquery/releases.
 */
const path = require('path');

const OSQUERY_VERSION = '5.23.1';
const DOWNLOAD_BASE = `https://github.com/osquery/osquery/releases/download/${OSQUERY_VERSION}`;

// Portable archives, no system install. On Linux and macOS `osqueryi` is only a
// symlink to `osqueryd` (an absolute one, broken outside a real install); the
// program picks shell mode from its file name, so osqueryd is copied as osqueryi.
const RELEASE_ASSETS = {
  win32: {
    file: `osquery-${OSQUERY_VERSION}.windows_x86_64.zip`,
    sha256: '7bd411050ef6b5aae1b23956aec0dc5ce6e800c5656f0cd463ac70a6e1bdf30b',
    binaryNameInArchive: 'osqueryi.exe',
    outputName: 'osqueryi.exe',
  },
  darwin: {
    // Standalone universal binary (arm64 + x86_64). The one inside osquery.app
    // relies on its bundle for signing, so it cannot be copied out on its own.
    file: `osqueryd-macos-bare-${OSQUERY_VERSION}.tar.gz`,
    sha256: '8c10f293def8cda9734a4d8e734fac8d271032868f14c7bc4fcef789832602b6',
    binaryNameInArchive: 'osqueryd',
    outputName: 'osqueryi',
  },
  linux: {
    file: `osquery-${OSQUERY_VERSION}_1.linux_x86_64.tar.gz`,
    sha256: '0f37a478a1dbda24b67c81551e32d734b392c5a2f5deb156bf1c41ca204cfa67',
    binaryNameInArchive: 'osqueryd',
    outputName: 'osqueryi',
  },
};

/** Where src/utils/osquery.ts looks for the binary in a source checkout. */
function bundledBinaryPath(platform) {
  return path.join(__dirname, '..', 'resources', 'osquery', platform, RELEASE_ASSETS[platform].outputName);
}

module.exports = { OSQUERY_VERSION, DOWNLOAD_BASE, RELEASE_ASSETS, bundledBinaryPath };
