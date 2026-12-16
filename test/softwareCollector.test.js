// Installed software collection, using recorded output only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createLogger } = require('../dist/utils/logger');
const { DEFAULT_CONFIG } = require('../dist/types/config');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novaris-software-test-'));
createLogger({ ...DEFAULT_CONFIG, logLevel: 'error', logFile: path.join(tmp, 'test.log') });

const { FakeRunner, FakeOsquery } = require('./helpers/evidenceFakes');
const { SoftwareCollector } = require('../dist/collectors/softwareCollector');

const registry = (items) => new FakeRunner({ powershell: () => ({ ok: true, stdout: JSON.stringify({ items }), stderr: '' }) });
const noOsquery = new FakeOsquery({}, { available: false });

test('Windows reads the registry without osquery', async () => {
  const result = await new SoftwareCollector(registry([
    { name: ' PHP 8.3.14 ', version: '8.3.14', date: '20261201' },
    { name: 'php 8.3.14', version: '8.3.14', date: '' }, // same program, listed for a user as well
    { name: 'Tool', version: '', date: '12/01/2026' },
    { name: '', version: '1' },
  ]), noOsquery, 'win32').collect();
  assert.equal(result.source, 'registry:uninstall');
  assert.deepEqual(result.items, [
    { name: 'PHP 8.3.14', version: '8.3.14', installedAt: new Date(2026, 11, 1) },
    { name: 'Tool', version: null, installedAt: null },
  ]);
});

test('Windows adds Store apps from osquery without repeating registry entries', async () => {
  const osquery = new FakeOsquery({ programs: [{ name: 'Git', version: '2.47', date: '' }, { name: 'MSTeams', version: '25.1', date: '' }] });
  const result = await new SoftwareCollector(registry([{ name: 'Git', version: '2.47', date: '20261201' }]), osquery, 'win32').collect();
  assert.deepEqual(result.items.map((i) => i.name), ['Git', 'MSTeams']);
  assert.ok(result.items[0].installedAt, 'the registry entry wins');
});

test('Windows falls back to osquery, and reports a failure when neither works', async () => {
  const fallback = await new SoftwareCollector(new FakeRunner(), new FakeOsquery({ programs: [{ name: 'Git', version: '2.47' }] }), 'win32').collect();
  assert.deepEqual([fallback.source, fallback.items.length], ['osquery:programs', 1]);

  const broken = await new SoftwareCollector(new FakeRunner(), noOsquery, 'win32').collect();
  assert.deepEqual([broken.ok, broken.source, broken.reason], [false, 'registry:uninstall', 'tool_unavailable']);
  assert.equal((await new SoftwareCollector(registry([]), noOsquery, 'win32').collect()).reason, 'not_detected');
});

test('Linux uses deb or rpm packages; a missing osquery is a failure, not an empty list', async () => {
  const rpm = await new SoftwareCollector(new FakeRunner(), new FakeOsquery({ rpm_packages: [{ name: 'bash', version: '5.2' }] }), 'linux').collect();
  assert.equal(rpm.source, 'osquery:rpm_packages');
  assert.equal((await new SoftwareCollector(new FakeRunner(), noOsquery, 'linux').collect()).reason, 'tool_unavailable');
});
