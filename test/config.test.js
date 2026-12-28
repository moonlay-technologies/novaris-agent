// Where the configuration lives, and how an earlier one is taken over.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novaris-config-test-'));
process.env.NOVARIS_INSTALL_DIR = path.join(tmp, 'not', 'created', 'yet');
for (const name of ['NOVARIS_CONFIG_FILE', 'NOVARIS_API_URL', 'NOVARIS_API_KEY', 'NOVARIS_ASSET_TAG']) delete process.env[name];
const { adoptApplicationConfig, desktopDataDirectory, getDataDirectory, readConfig, saveConfig } = require('../dist/utils/config');

const complete = { apiUrl: 'https://example.test/api/v1', apiKey: 'key', assetTag: 'ASSET-1' };
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function files(application, current) {
  const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
  const from = path.join(dir, 'app', 'config.json');
  const to = path.join(dir, 'data', 'config.json');
  for (const [file, content] of [[from, application], [to, current]]) {
    if (content === undefined) continue;
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return [from, to];
}

test('the desktop app keeps its settings in a per-user folder', () => {
  assert.equal(desktopDataDirectory('win32', { APPDATA: 'roaming' }, 'home'), path.join('roaming', 'novaris-agent'));
  assert.equal(desktopDataDirectory('darwin', {}, 'home'), path.join('home', 'Library', 'Application Support', 'novaris-agent'));
  assert.equal(desktopDataDirectory('linux', {}, 'home'), path.join('home', '.config', 'novaris-agent'));
  assert.equal(desktopDataDirectory('linux', { XDG_CONFIG_HOME: 'xdg' }, 'home'), path.join('xdg', 'novaris-agent'));
});

test('a missing settings folder is created, and a byte order mark is accepted', () => {
  const file = path.join(getDataDirectory(), 'config.json');
  assert.equal(readConfig().assetTag, '');
  assert.ok(fs.existsSync(file));

  fs.writeFileSync(file, `\uFEFF${JSON.stringify(complete)}`);
  assert.equal(readConfig().assetTag, 'ASSET-1');
  saveConfig({ assetTag: 'ASSET-2' });
  assert.deepEqual(read(file), { ...complete, assetTag: 'ASSET-2' });
});

test('a config.json in the application folder is taken over when none exists', () => {
  const [from, to] = files({ assetTag: 'ASSET-1' });
  assert.equal(adoptApplicationConfig(from, to), true);
  assert.deepEqual(read(to), { assetTag: 'ASSET-1' });
});

test('a complete one replaces an incomplete or unreadable configuration', () => {
  for (const current of [{ apiKey: '' }, '{ broken']) {
    const [from, to] = files(complete, current);
    assert.equal(adoptApplicationConfig(from, to), true);
    assert.deepEqual(read(to), complete);
  }
});

test('a working configuration is never replaced, nor edits by an incomplete one', () => {
  const working = { ...complete, assetTag: 'MINE' };
  for (const [application, current] of [[complete, working], [{ assetTag: 'X' }, { assetTag: 'MINE' }], ['{ broken', working], [undefined, working]]) {
    const [from, to] = files(application, current);
    assert.equal(adoptApplicationConfig(from, to), false);
    assert.deepEqual(read(to), current);
  }
});
