import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { FEATURE_SCHEMA } from '../src/ml/predictionEvidence.ts';
import { SCANNER_RUNTIME } from '../src/scanners/certification.ts';

test('housekeeping preserves byte-bound ML feature and scanner certification identities', () => {
  const expected = JSON.parse(
    fs.readFileSync(new URL('./fixtures/runtime-identities.json', import.meta.url), 'utf8'),
  );
  const producerSources = Object.fromEntries(
    ['research/executionEvidence.ts', 'paper/tradePolicy.ts'].map((file) => [
      file,
      createHash('sha256')
        .update(fs.readFileSync(new URL(`../src/${file}`, import.meta.url)))
        .digest('hex'),
    ]),
  );
  assert.deepEqual(
    { featureSchema: FEATURE_SCHEMA, scannerRuntime: SCANNER_RUNTIME, producerSources },
    expected,
    'Source formatting or lockfile edits changed research identity; preserve bytes or require an explicitly evaluated identity migration',
  );
});

test('Vela upgrade changes certification identity explicitly while server Pine and reader bytes remain pinned', () => {
  const migration = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/vela-chart-runtime-migration-2026-12-04.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(SCANNER_RUNTIME, migration.currentRuntime);
  assert.notEqual(migration.previousRuntime, migration.currentRuntime);
  for (const [file, hash] of Object.entries(migration.runtimeSources))
    assert.equal(
      createHash('sha256')
        .update(fs.readFileSync(new URL(`../src/${file}`, import.meta.url)))
        .digest('hex'),
      hash,
    );
  const lock = JSON.parse(fs.readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  assert.deepEqual(lock.packages['node_modules/pinets'], migration.serverDependency);
  assert.deepEqual(lock.packages.server.dependencies, { pinets: '0.13.1' });
});
