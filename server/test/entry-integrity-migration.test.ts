import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { enableEntryIntegrity } from '../../ops/enable-entry-integrity.ts';
test('entry-integrity migration is private, dry-run safe, scoped, revision-checked and idempotent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-integrity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json'),
    cfg = structuredClone(DEFAULT_CONFIG);
  cfg.scanners.other = { enabled: true, symbols: ['BTCUSD'], timeframes: ['1h'], exitMode: 'both' };
  fs.writeFileSync(file, JSON.stringify(cfg));
  const before = fs.readFileSync(file, 'utf8'),
    hash = createHash('sha256').update(before).digest('hex');
  assert.equal(enableEntryIntegrity(file).changed, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.throws(() => enableEntryIntegrity(file, false), /hash/);
  assert.throws(() => enableEntryIntegrity(file, false, 'wrong'), /revision/);
  const result = enableEntryIntegrity(file, false, hash);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  const restored = structuredClone(after);
  restored.scanners = cfg.scanners;
  assert.deepEqual(restored, cfg);
  assert.deepEqual(after.scanners.other, cfg.scanners.other);
  assert.equal(after.scanners['average-directional-index'].enabled, false);
  assert.equal(after.scanners['average-directional-index'].reader, 4);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok('backup' in result);
  assert.equal(fs.readFileSync(result.backup!, 'utf8'), before);
  const newHash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(enableEntryIntegrity(file, false, newHash).changed, false);
  after.execution.mode = 'testnet';
  fs.writeFileSync(file, JSON.stringify(after));
  assert.throws(() => enableEntryIntegrity(file), /Paper mode/);
});
