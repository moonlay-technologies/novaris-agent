// Remote actions: when they run, what is reported, and network isolation.
// No command is run on this machine: every command goes to a fake runner.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NOVARIS_INSTALL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'novaris-actions-'));
const { createLogger } = require('../dist/utils/logger');
createLogger({ logLevel: 'error' }).silent = true;
const { ResponseActionService, effectiveMode } = require('../dist/services/responseActionService');
const { NetworkIsolation } = require('../dist/services/networkIsolation');
const { isElevated, topProcesses, restartDelaySeconds } = require('../dist/services/actionExecutor');

test.after(() => fs.rmSync(process.env.NOVARIS_INSTALL_DIR, { recursive: true, force: true }));

const EXECUTE = { source: 'client', mode: 'execute', allowed_actions: ['collect_diagnostics', 'restart_device', 'refresh_inventory'] };
let files = 0;
const newFile = () => path.join(process.env.NOVARIS_INSTALL_DIR, `journal-${++files}.json`);

/** A server that hands out the given actions, and an agent that talks to it. */
function setup({ actions = [], policy = EXECUTE, status = 'delivered', config = {}, ...deps } = {}) {
  const queue = actions.map((action, index) => ({ id: index + 1, status, parameters: null, ...action }));
  const server = { started: [], results: [], capabilities: [], params: null, startStatus: 200, resultError: null, standby: false };
  const fail = (code) => Object.assign(new Error(`HTTP ${code}`), { response: { status: code } });
  const apiClient = {
    get: async (_url, options) => {
      server.params = options.params;
      return { data: { data: server.standby ? [] : queue.splice(0, options.params.limit), policy, standby: server.standby } };
    },
    post: async (url, body) => {
      if (url.endsWith('/start')) {
        if (server.startStatus !== 200) throw fail(server.startStatus);
        server.started.push(Number(url.split('/').at(-2)));
      } else if (url.endsWith('/result')) {
        if (server.resultError) throw server.resultError;
        server.results.push({ id: Number(url.split('/').at(-2)), ...body });
      } else if (url.endsWith('/capabilities')) {
        server.capabilities.push(body);
      }
      return { data: {} };
    },
  };
  const commands = [];
  const runner = {
    run: async (file, args) => {
      commands.push([file, ...args].join(' '));
      return { ok: true, stdout: '{}', stderr: '' };
    },
  };
  const isolation = { state: () => null, tick: async () => null, release: async () => undefined };
  const service = new ResponseActionService(
    { apiUrl: 'https://api.test/api/v1', retryAttempts: 1, retryDelay: 1, responseActionTimeout: 5, responseActionsMode: 'acknowledge', ...config },
    { apiClient, runner, isolation, journalFile: newFile(), elevated: async () => true, bootTime: () => 0, agentVersion: '1.3.0', ...deps },
  );
  return { service, server, commands, poll: () => service.processPendingActions(7) };
}

test('the server policy replaces the local mode but never exceeds the local limit', () => {
  const mode = (config, policy) => effectiveMode({ responseActionsMode: 'acknowledge', ...config }, policy);
  const policy = (value) => ({ source: 'device', mode: value, allowedActions: [] });
  assert.equal(mode({}, null), 'acknowledge');
  assert.equal(mode({ responseActionsMode: 'execute' }, { source: 'none', mode: null, allowedActions: [] }), 'execute');
  assert.equal(mode({}, policy('execute')), 'execute');
  assert.equal(mode({ responseActionsMode: 'execute' }, policy('off')), 'off');
  assert.equal(mode({ maxResponseActionsMode: 'acknowledge' }, policy('execute')), 'acknowledge');
  assert.equal(mode({ maxResponseActionsMode: 'exceute' }, policy('execute')), 'acknowledge', 'a typing error must not unlock the device');
  assert.equal(mode({ responseActionsMode: 'execute', maxResponseActionsMode: 'off' }, null), 'off');
});

test('an action that the mode or policy does not allow is reported as not executed', async () => {
  const acknowledge = setup({ actions: [{ action_type: 'restart_device' }], policy: null });
  await acknowledge.poll();
  assert.deepEqual(acknowledge.server.started, []);
  assert.deepEqual(acknowledge.commands, []);
  assert.equal(acknowledge.server.results[0].status, 'not_executed');
  assert.equal(acknowledge.server.results[0].success, false);
  assert.match(acknowledge.server.results[0].message, /acknowledge/);

  const notAllowed = setup({ actions: [{ action_type: 'kill_process', parameters: { pid: 4 } }] });
  await notAllowed.poll();
  assert.equal(notAllowed.server.results[0].status, 'not_executed');
  assert.match(notAllowed.server.results[0].message, /policy/);

  const isolated = setup({ actions: [{ action_type: 'isolate_network' }], policy: { ...EXECUTE, allowed_actions: ['isolate_network'] } });
  await isolated.poll();
  assert.equal(isolated.server.results[0].status, 'not_executed', 'isolation needs networkIsolationEnabled');
});

test('an action runs after the server confirms the start', async () => {
  const { server, poll } = setup({ actions: [{ action_type: 'collect_diagnostics' }, { action_type: 'collect_diagnostics' }] });
  await poll();
  assert.deepEqual(server.started, [1, 2]);
  assert.deepEqual(server.results.map((result) => result.status), ['success', 'success']);
  assert.equal(server.results[0].details.hostname, os.hostname());
  assert.equal(server.params.supports_start, true);
  assert.equal(server.capabilities.length, 1);
  assert.equal(server.capabilities[0].mode, 'execute');
  assert.ok(server.capabilities[0].supported_actions.includes('collect_diagnostics'));
  await poll();
  assert.equal(server.capabilities.length, 1, 'unchanged capabilities are not sent on every poll');
});

test('an action that was cancelled in the meantime does not run', async () => {
  const { server, commands, poll } = setup({ actions: [{ action_type: 'restart_device' }] });
  server.startStatus = 409;
  await poll();
  assert.deepEqual(commands, []);
  assert.deepEqual(server.results, []);
});

test('a server without policies and start confirmation keeps working', async () => {
  const { server, poll } = setup({
    actions: [{ action_type: 'collect_diagnostics' }], policy: null, status: 'in_progress', config: { responseActionsMode: 'execute' },
  });
  await poll();
  assert.deepEqual(server.started, []);
  assert.equal(server.results[0].status, 'success');
});

test('nothing runs while another agent on the device handles the actions', async () => {
  const { server, poll } = setup({ actions: [{ action_type: 'collect_diagnostics' }] });
  server.standby = true;
  await poll();
  assert.deepEqual(server.started, []);
  assert.deepEqual(server.capabilities, []);
});

test('a result that could not be sent survives a restart of the agent', async () => {
  const journalFile = newFile();
  const first = setup({ actions: [{ action_type: 'collect_diagnostics' }], journalFile });
  first.server.resultError = new Error('offline');
  await first.poll();
  assert.deepEqual(first.server.results, []);

  const second = setup({ actions: [{ action_type: 'collect_diagnostics' }], journalFile });
  await second.poll();
  assert.deepEqual(second.server.results.map((result) => [result.id, result.status]), [[1, 'success']]);
  assert.deepEqual(second.server.started, [], 'the same action is not run twice');
});

test('a restart counts as a success only after the device restarted', async () => {
  const journalFile = newFile();
  const before = setup({ actions: [{ action_type: 'restart_device', parameters: { delay_seconds: 60 } }], journalFile });
  await before.poll();
  await before.poll();
  assert.equal(before.commands.filter((command) => command.startsWith('shutdown')).length, 1);
  assert.deepEqual(before.server.results, []);

  const after = setup({ journalFile, bootTime: () => Date.now() + 1000 });
  await after.poll();
  assert.deepEqual(after.server.results.map((result) => [result.id, result.status]), [[1, 'success']]);
});

test('a restart that did not happen is a failure', async (t) => {
  const journalFile = newFile();
  const agent = setup({ actions: [{ action_type: 'restart_device', parameters: { delay_seconds: 0 } }], journalFile });
  await agent.poll();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60 * 1000 });
  await agent.poll();
  assert.equal(agent.server.results[0].status, 'failed');
  assert.match(agent.server.results[0].message, /did not restart/);
});

test('an action that was interrupted is a failure, not a repeat', async () => {
  const journalFile = newFile();
  fs.writeFileSync(journalFile, JSON.stringify([{ actionId: 1, actionType: 'defender_scan', state: 'running', startedAt: new Date().toISOString() }]));
  const { server, poll } = setup({ journalFile });
  await poll();
  assert.equal(server.results[0].status, 'failed');
  assert.match(server.results[0].message, /unknown/);
});

test('a damaged journal does not stop the agent', async () => {
  const journalFile = newFile();
  fs.writeFileSync(journalFile, '[{"actionId":');
  const { server, poll } = setup({ actions: [{ action_type: 'collect_diagnostics' }], journalFile });
  await poll();
  assert.equal(server.results[0].status, 'success');
});

test('a long action does not hold up the others', async () => {
  let finish;
  const { service, server, poll } = setup({
    actions: [{ action_type: 'refresh_inventory' }, { action_type: 'collect_diagnostics' }],
    refreshInventory: () => new Promise((resolve) => { finish = resolve; }),
  });
  await poll();
  assert.deepEqual(server.results.map((result) => result.id), [2]);
  finish({ refreshed: ['logs'], failed: ['patch status'] });
  await service.whenIdle();
  assert.equal(server.results[1].status, 'failed');
  assert.match(server.results[1].message, /patch status/);
});

test('small helpers', async () => {
  const whoami = (stdout) => ({ run: async () => ({ ok: true, stdout, stderr: '' }) });
  assert.equal(await isElevated(whoami('Mandatory Label\\High S-1-16-12288'), 'win32'), true);
  assert.equal(await isElevated(whoami('NT AUTHORITY S-1-16-16384'), 'win32'), true);
  assert.equal(await isElevated(whoami('Mandatory Label\\Medium S-1-16-8192'), 'win32'), false);
  assert.equal(restartDelaySeconds(null), 300);
  assert.equal(restartDelaySeconds({ delay_seconds: 9999 }), 300);
  assert.throws(() => restartDelaySeconds({ delay_seconds: '30 & calc' }));
  assert.deepEqual(topProcesses(' 1 2048 0.5 /sbin/init\n 9 409600 12,5 /opt/My App/run\nbad'), [
    { pid: 9, memory_mb: 400, cpu_percent: 12.5, name: 'run' },
    { pid: 1, memory_mb: 2, cpu_percent: 0.5, name: 'init' },
  ]);
});

/** A fake Windows firewall. `fail` makes the first command that contains the text fail. */
function isolationSetup({ fail = null, reachable = true, blocked = true } = {}) {
  const directory = fs.mkdtempSync(path.join(process.env.NOVARIS_INSTALL_DIR, 'isolation-'));
  const clock = { now: Date.parse('2027-01-01T00:00:00Z') };
  const network = { addresses: ['203.0.113.5'] };
  const commands = [];
  let failure = fail;
  const runner = {
    run: async (file, args) => {
      const command = [file, ...args].join(' ');
      commands.push(command);
      if (failure && command.includes(failure)) {
        failure = null;
        return { ok: false, reason: 'command_failed', exitCode: 1, stdout: 'The operation failed.', stderr: '', error: 'x' };
      }
      if (args[1] === 'export') fs.writeFileSync(args[2], 'policy');
      return { ok: true, stdout: JSON.stringify({ blocked }), stderr: '' };
    },
  };
  const isolation = new NetworkIsolation({
    apiUrl: 'https://api.test:8443/api/v1', runner, directory, checkServer: async () => reachable, resolve: async () => network.addresses, now: () => clock.now,
  });
  const index = (text) => commands.findIndex((command) => command.includes(text));
  return { isolation, commands, clock, network, index, directory };
}

test('isolation saves the firewall and plans the release before it blocks anything', async () => {
  const { isolation, commands, index, directory } = isolationSetup();
  const state = await isolation.isolate(60);
  assert.equal(state.expiresAt, '2027-01-01T01:00:00.000Z');
  assert.ok(index('advfirewall export') < index('Register-ScheduledTask'));
  assert.ok(index('Register-ScheduledTask') < index('delete rule name=all'));
  assert.ok(index('remoteip=203.0.113.5 remoteport=8443') < index('blockinbound,blockoutbound'));
  assert.match(fs.readFileSync(path.join(directory, 'release.ps1'), 'utf-8'), /advfirewall import/);
  await assert.rejects(isolation.isolate(60), /already isolated/);

  await isolation.release();
  assert.ok(commands.some((command) => command.includes('advfirewall import')));
  assert.equal(isolation.state(), null);
});

test('nothing is blocked when the release cannot be planned', async () => {
  for (const fail of ['advfirewall export', 'Register-ScheduledTask']) {
    const { isolation, index } = isolationSetup({ fail });
    await assert.rejects(isolation.isolate(60));
    assert.equal(index('delete rule'), -1);
    assert.equal(isolation.state(), null);
  }
});

test('isolation that fails halfway is undone', async () => {
  for (const options of [{ fail: 'action=allow' }, { fail: 'blockoutbound' }, { reachable: false }, { blocked: false }]) {
    const { isolation, index } = isolationSetup(options);
    await assert.rejects(isolation.isolate(60), /was undone/, JSON.stringify(options));
    assert.ok(index('advfirewall import') > index('delete rule'));
    assert.equal(isolation.state(), null);
  }
});

test('isolation ends by itself', async () => {
  const expired = isolationSetup();
  await expired.isolation.isolate(60);
  expired.clock.now += 59 * 60000;
  assert.equal(await expired.isolation.tick(true), null);
  expired.clock.now += 60000;
  assert.match(await expired.isolation.tick(true), /ended/);
  assert.equal(expired.isolation.state(), null);

  const unreachable = isolationSetup();
  await unreachable.isolation.isolate(240);
  unreachable.clock.now += 14 * 60000;
  assert.equal(await unreachable.isolation.tick(false), null);
  unreachable.clock.now += 60000;
  assert.match(await unreachable.isolation.tick(false), /15 minutes/);
});

test('a failed release is tried again, and a new server address is allowed', async () => {
  const { isolation, clock, network, index } = isolationSetup({ fail: 'advfirewall import' });
  await isolation.isolate(60);
  network.addresses = ['203.0.113.5', '203.0.113.9'];
  await isolation.tick(true);
  assert.notEqual(index('remoteip=203.0.113.9 remoteport=8443'), -1);
  clock.now += 60 * 60000;
  await assert.rejects(isolation.tick(true));
  assert.notEqual(isolation.state(), null);
  assert.match(await isolation.tick(true), /ended/);
});
