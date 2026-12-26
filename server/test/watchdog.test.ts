import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../ops/vnedge-watchdog.sh', import.meta.url));

test('the watchdog restarts only a running, settled engine that fails to answer several times in a row', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'watchdog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  execFileSync('mkdir', ['-p', bin]);
  const log = join(dir, 'restarts');
  // Stand-ins for systemctl and curl, driven by files so each run can change the engine's state.
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), '#!/bin/sh\n' + body);
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    'systemctl',
    `case "$1" in
  is-active) cat "${dir}/active";;
  show) cat "${dir}/started";;
  restart) echo restart >>"${log}";;
esac
`,
  );
  fake('curl', `cat "${dir}/http"\n`);
  const set = (name: string, value: string) => writeFileSync(join(dir, name), value + '\n');
  const state = join(dir, 'state', 'failures');
  const run = () =>
    execFileSync('sh', [script], {
      env: {
        PATH: bin + ':' + process.env.PATH,
        VNEDGE_WATCHDOG_STATE: state,
        VNEDGE_WATCHDOG_FAILURES: '3',
        VNEDGE_WATCHDOG_GRACE_SEC: '180',
      },
      encoding: 'utf8',
    });
  const failures = () => readFileSync(state, 'utf8').trim();
  const restarts = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0);

  set('active', 'active');
  set('started', '1'); // started long ago
  set('http', '200');
  run();
  assert.deepEqual([failures(), restarts()], ['0', 0], 'a healthy engine is left alone');

  set('http', '000');
  assert.match(run(), /failure 1 of 3/);
  run();
  assert.deepEqual([failures(), restarts()], ['2', 0], 'two misses are not enough');
  set('http', '200');
  run();
  assert.equal(failures(), '0', 'one good answer clears the count');

  set('http', '503');
  run();
  run();
  assert.match(run(), /restarting vnedge\.service after 3 consecutive failures/);
  assert.deepEqual([failures(), restarts()], ['0', 1]);

  // A stopped engine is never started, and its misses are not counted.
  set('active', 'inactive');
  run();
  run();
  run();
  run();
  assert.deepEqual([failures(), restarts()], ['0', 1]);

  // An engine that has only just started is given time to load.
  set('active', 'active');
  set('started', '99999999999999999');
  if (existsSync('/proc/uptime')) {
    run();
    run();
    run();
    run();
    assert.deepEqual([failures(), restarts()], ['0', 1]);
  }
});
