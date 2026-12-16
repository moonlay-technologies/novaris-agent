/**
 * electron-builder afterPack hook: stops packaging when the app does not contain
 * osquery. Without it the agent silently loses disk encryption and software data,
 * and electron-builder itself only skips a missing resources folder.
 */
const fs = require('fs');
const path = require('path');
const { RELEASE_ASSETS } = require('./osquery-release');

function packedBinaryPath({ electronPlatformName, appOutDir, packager }) {
  const resources = electronPlatformName === 'darwin'
    ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  return path.join(resources, 'osquery', electronPlatformName, RELEASE_ASSETS[electronPlatformName].outputName);
}

exports.default = async function verifyOsquery(context) {
  const binary = packedBinaryPath(context);
  if (!fs.existsSync(binary) || fs.statSync(binary).size === 0) {
    throw new Error(
      `osquery is missing from the packaged app (${binary}). Run "npm run fetch-osquery" and package again.`,
    );
  }
  console.log(`  • osquery is bundled  path=${binary}`);
};
