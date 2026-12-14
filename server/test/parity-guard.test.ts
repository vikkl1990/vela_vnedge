import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { assertParity, canonical } from './support/parity.ts';

test('parity gate rejects changes in fill quantity, fees and frozen policy without hiding them in normalization', () => {
  const original = JSON.parse(
    fs.readFileSync(new URL('./fixtures/parity/shadow-maker-timing-fees.json', import.meta.url), 'utf8'),
  ).value;
  for (const mutate of [
    (v: typeof original) => {
      v.orders[0].qty += 1;
    },
    (v: typeof original) => {
      v.orders[0].fee += 0.01;
    },
    (v: typeof original) => {
      v.positions[0].policy_id = 'different-policy';
    },
  ]) {
    const changed = structuredClone(original);
    mutate(changed);
    // A failure here must never be allowed to rewrite the baseline.
    const update = process.env.VNEDGE_UPDATE_PARITY,
      reports = process.env.VNEDGE_PARITY_REPORT_DIR;
    delete process.env.VNEDGE_UPDATE_PARITY;
    delete process.env.VNEDGE_PARITY_REPORT_DIR;
    try {
      assert.throws(() => assertParity('shadow-maker-timing-fees', changed), /replay changed/);
    } finally {
      if (update !== undefined) process.env.VNEDGE_UPDATE_PARITY = update;
      if (reports !== undefined) process.env.VNEDGE_PARITY_REPORT_DIR = reports;
    }
  }
  assert.throws(() => canonical({ fee: NaN }), /non-finite/);
  assert.notEqual(canonical([1, 2]), canonical([2, 1]), 'event ordering is significant');
});

test('normal checkout commit metadata is pinned only inside the replay process and the file mock is restored', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-checkout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.git', 'server/src/paper', 'server/test/support'])
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, '.git/HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  for (const file of ['fingerprint.ts', 'makerPricing.ts'])
    fs.copyFileSync(
      new URL(`../src/paper/${file}`, import.meta.url),
      path.join(root, 'server/src/paper', file),
    );
  fs.copyFileSync(
    new URL('./support/parity.ts', import.meta.url),
    path.join(root, 'server/test/support/parity.ts'),
  );
  const child = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const {repoSha} = await import(${JSON.stringify(pathToFileURL(path.join(root, 'server/src/paper/fingerprint.ts')).href)});
    await import(${JSON.stringify(pathToFileURL(path.join(root, 'server/test/support/parity.ts')).href)});
    assert.equal(repoSha(),'unknown');
    assert.match(fs.readFileSync(${JSON.stringify(path.join(root, '.git/HEAD'))},'utf8'), /^0123456789abcdef/);
  `,
    ],
    { encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(child.status, 0, child.stderr);
});
