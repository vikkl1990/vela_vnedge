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
