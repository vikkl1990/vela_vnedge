import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FEATURE_SCHEMA } from '../src/ml/predictionEvidence.ts';
import { SCANNER_RUNTIME } from '../src/scanners/certification.ts';

test('housekeeping preserves byte-bound ML feature and scanner certification identities', () => {
  const expected = JSON.parse(
    fs.readFileSync(new URL('./fixtures/runtime-identities.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(
    { featureSchema: FEATURE_SCHEMA, scannerRuntime: SCANNER_RUNTIME },
    expected,
    'Source formatting or lockfile edits changed research identity; preserve bytes or require an explicitly evaluated identity migration',
  );
});
