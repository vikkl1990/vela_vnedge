import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../', import.meta.url));
const reports = path.join(server, '.test-artifacts/parity');
fs.rmSync(reports, { recursive: true, force: true });
const result = spawnSync(
  process.execPath,
  [
    '--no-warnings=ExperimentalWarning',
    '--test',
    '--test-concurrency=2',
    'test/integration.test.ts',
    'test/execution-parity.test.ts',
    'test/runtime-identities.test.ts',
    'src/paper/readingComparisons.test.ts',
  ],
  {
    cwd: server,
    env: { ...process.env, LOG_LEVEL: 'warn', VNEDGE_PARITY_REPORT_DIR: reports },
    stdio: 'inherit',
  },
);
assert.equal(result.status, 0, 'replay parity tests failed');
const required = [
  'app-entry-targets',
  'execution-risk-stop',
  'execution-maker-expiry',
  'shadow-causal-partial-restart',
  'shadow-maker-timing-fees',
];
for (const name of required) {
  const actual = JSON.parse(fs.readFileSync(path.join(reports, `${name}.actual.json`), 'utf8'));
  const expected = JSON.parse(
    fs.readFileSync(path.join(server, `test/fixtures/parity/${name}.json`), 'utf8'),
  );
  assert.deepEqual(actual, expected, `${name}: replay output must match its committed baseline`);
  console.log(`${name}: ${actual.sha256}`);
}
assert.equal(fs.readdirSync(reports).length, required.length, 'unexpected/missing parity scenario');
