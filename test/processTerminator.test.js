// The "kill process" remote action. Nothing on this machine is stopped by these tests.
const test = require('node:test');
const assert = require('node:assert/strict');

const { FakeRunner } = require('./helpers/evidenceFakes');
const { ProcessTerminator, parseProcessSelector, parsePs } = require('../dist/utils/processTerminator');

const WINDOWS = { 4: 'System', 700: 'lsass', 800: 'MsMpEng', 900: 'notepad', 901: 'Notepad', 950: 'node', 951: 'node', 960: 'Novaris Agent' };

/** A machine whose processes disappear when killed, unless listed in `stubborn`. */
function windows({ stubborn = [], ...deps } = {}) {
  const running = new Map(Object.entries(WINDOWS).map(([pid, name]) => [Number(pid), name]));
  const runner = new FakeRunner({
    powershell: () => ({ ok: true, stdout: JSON.stringify({ processes: [...running].map(([pid, name]) => ({ pid, name })) }), stderr: '' }),
    taskkill: (args) => {
      args.filter((a) => /^\d+$/.test(a)).map(Number).filter((pid) => !stubborn.includes(pid)).forEach((pid) => running.delete(pid));
      return stubborn.length ? { ok: false, reason: 'command_failed', exitCode: 1, stdout: '', stderr: 'ERROR: Access is denied.', error: 'exit 1' } : { ok: true, stdout: '', stderr: '' };
    },
  });
  const terminator = new ProcessTerminator({ runner, platform: 'win32', ownPids: [950], ownExecutable: 'node.exe', settleMs: 0, ...deps });
  return { terminator, kills: () => runner.calls.filter((call) => call.startsWith('taskkill')) };
}
const byName = (name) => ({ pid: null, name });
const byPid = (pid, name = null) => ({ pid, name });

test('names that could break out of a command are rejected', () => {
  for (const name of ['a" & calc & "', 'x; rm -rf /', '$(id)', '`id`', 'a|b', 'a\nb', 'a%PATH%', '..\\x', 'a/b', '*', ' ', '', 'x'.repeat(129), 5, ['a']]) {
    assert.throws(() => parseProcessSelector({ process_name: name }), /process_name/, JSON.stringify(name));
  }
  assert.deepEqual(parseProcessSelector({ process_name: ' Code Helper (Renderer) ' }), byName('Code Helper (Renderer)'));
});

test('only positive whole PIDs are accepted', () => {
  for (const pid of [0, -1, 1.5, NaN, '900', '1 & calc', true, 2 ** 40]) {
    assert.throws(() => parseProcessSelector({ pid }), /pid/, String(pid));
  }
  // null used to become PID 0
  assert.throws(() => parseProcessSelector({ pid: null }), /requires/);
  assert.throws(() => parseProcessSelector(null), /requires/);
});

test('a name stops every exact match, and only PIDs reach the command', async () => {
  const { terminator, kills } = windows();
  const stopped = await terminator.terminate(byName('NOTEPAD'));
  assert.deepEqual(stopped.map((p) => p.pid), [900, 901]);
  assert.deepEqual(kills(), ['taskkill /PID 900 /PID 901 /F']);
  await assert.rejects(windows().terminator.terminate(byName('note')), /No process named/);
});

test('system, security and agent processes are refused, by name and by PID', async () => {
  for (const selector of [byName('lsass'), byPid(700), byPid(4), byName('msmpeng.exe'), byPid(960), byPid(950), byName('node.exe')]) {
    const { terminator, kills } = windows();
    await assert.rejects(terminator.terminate(selector), /Refused/, JSON.stringify(selector));
    assert.deepEqual(kills(), []);
  }
  assert.equal((await windows().terminator.terminate(byPid(951))).length, 1, "another program's Node process is allowed");
});

test('a PID that now belongs to another program is not stopped', async () => {
  const { terminator, kills } = windows();
  await assert.rejects(terminator.terminate(byPid(900, 'calc.exe')), /is now "notepad"/);
  await assert.rejects(terminator.terminate(byPid(12345)), /No process with PID/);
  assert.deepEqual(kills(), []);
});

test('a process that keeps running is a failure', async () => {
  await assert.rejects(windows({ stubborn: [901] }).terminator.terminate(byName('notepad.exe')), /Still running: Notepad \(901\).*Access is denied/);
});

test('Linux: truncated names match and stay protected, signals go to PIDs', async () => {
  const ps = '    1 systemd\n  210 systemd-journal\n  300 firefox\n  301 gnome-calculato\n';
  let alive = ps;
  const signalled = [];
  const terminator = new ProcessTerminator({
    runner: { run: async () => ({ ok: true, stdout: alive, stderr: '' }) },
    platform: 'linux', ownPids: [9], ownExecutable: 'node', settleMs: 0,
    signal: (pid) => { signalled.push(pid); alive = alive.split('\n').filter((l) => !l.includes(` ${pid} `)).join('\n'); },
  });
  await terminator.terminate(byName('gnome-calculator'));
  assert.deepEqual(signalled, [301]);
  await assert.rejects(terminator.terminate(byName('systemd-journald')), /Refused/);
  await assert.rejects(terminator.terminate(byPid(1)), /Refused/);
  assert.deepEqual(parsePs('  88 /System/Library/WindowServer\n', 'darwin'), [{ pid: 88, name: 'WindowServer' }]);
});
