// Windows event log collection, using recorded PowerShell output only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createLogger } = require('../dist/utils/logger');
const { DEFAULT_CONFIG } = require('../dist/types/config');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'novaris-logs-test-'));
createLogger({ ...DEFAULT_CONFIG, logLevel: 'error', logFile: path.join(tmp, 'test.log') });

const { FakeRunner } = require('./helpers/evidenceFakes');
const { LogCollector, windowsEventScript, dedupeLogs } = require('../dist/collectors/logCollector');

const SINCE = new Date('2026-12-15T08:00:00.000Z');
const event = (overrides = {}) => ({
  TimeCreated: '2026-12-15T08:01:02.1234567Z', Level: 2, ProviderName: 'disk', LogName: 'System', Id: 7, Message: 'bad block', ...overrides,
});
const collect = (answer, overrides = {}) => {
  const runner = new FakeRunner({ powershell: () => (typeof answer === 'string' ? { ok: true, stdout: answer, stderr: '' } : answer) });
  return new LogCollector(runner).collectWindows({ since: SINCE, maxItems: 2, minSeverity: 'warning', includeRaw: false, ...overrides });
};
const json = (events, errors = []) => JSON.stringify({ events, errors });

test('events keep the time they happened, and severity comes from the numeric level', async () => {
  const { logs } = await collect(json([event(), event({ Level: 1 }), event({ Level: 3 }), event({ Level: 0 }), event({ Level: 4 })]), { maxItems: 10 });
  assert.equal(logs[0].collectedAt.toISOString(), '2026-12-15T08:01:02.123Z');
  assert.deepEqual(logs.map((l) => l.severity), ['error', 'critical', 'warning', 'info', 'info']);
  assert.equal(logs[0].source, 'windows:eventlog:System:disk');
});

test('a full batch continues from its last event, a partial one from just before now', async () => {
  const full = await collect(json([event(), event({ TimeCreated: '2026-12-15T08:05:00.0000000Z' })]));
  assert.equal(full.cursor.toISOString(), '2026-12-15T08:05:00.000Z');

  const partial = await collect(json([event()]));
  assert.ok(partial.cursor > full.cursor && partial.cursor <= new Date());

  // A whole batch on the same timestamp must not be read forever
  const same = event({ TimeCreated: SINCE.toISOString() });
  assert.ok((await collect(json([same, same]))).cursor > SINCE);
});

test('a failed read keeps the cursor, so the period is read again', async () => {
  const failure = { ok: false, reason: 'timeout', exitCode: null, stdout: '', stderr: '', error: 'timed out' };
  assert.deepEqual(await collect(failure), { logs: [], cursor: SINCE });
  assert.deepEqual(await collect(json([], ['System: denied', 'Application: denied'])), { logs: [], cursor: SINCE });
});

test('the query filters by level before applying the limit', () => {
  const warning = windowsEventScript(SINCE, 200, 'warning');
  assert.match(warning, /Level = @\(1,2,3\)/);
  assert.match(warning, /-Oldest -MaxEvents 200/);
  assert.doesNotMatch(windowsEventScript(SINCE, 200, 'info'), /Level = @/);
});

test('overlap: events sent in the previous run are dropped', async () => {
  const { logs } = await collect(json([event()]));
  const first = dedupeLogs([...logs, ...logs], new Set());
  assert.equal(first.fresh.length, 1);
  assert.equal(dedupeLogs(logs, first.keys).fresh.length, 0);
});

test('secrets in event text are redacted', async () => {
  const { logs } = await collect(json([event({ Message: 'login failed password=hunter2' })]));
  assert.doesNotMatch(logs[0].message, /hunter2/);
});
