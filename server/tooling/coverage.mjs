import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../', import.meta.url));
fs.mkdirSync(new URL('../.test-artifacts/', import.meta.url), { recursive: true });
const result = spawnSync(
  process.execPath,
  [
    '--no-warnings=ExperimentalWarning',
    '--experimental-test-coverage',
    '--test-coverage-exclude=**/*.test.ts',
    '--test-coverage-exclude=test/**',
    '--test-reporter=tap',
    '--test-reporter-destination=stdout',
    '--test-reporter=lcov',
    '--test-reporter-destination=.test-artifacts/coverage.lcov',
    '--test',
    '--test-concurrency=2',
    'src/**/*.test.ts',
    'test/**/*.test.ts',
  ],
  { cwd: server, env: process.env, stdio: 'inherit' },
);
assert.equal(result.status, 0, 'coverage test suite failed');
assert.ok(
  fs.statSync(new URL('../.test-artifacts/coverage.lcov', import.meta.url)).size > 0,
  'coverage report missing',
);
