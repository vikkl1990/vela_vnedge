import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = fileURLToPath(new URL('../fixtures/parity/', import.meta.url));

/** Sort object keys only. Array order, precision, timestamps, IDs and policy identities remain significant. */
export function canonical(value: unknown): string {
  function ordered(v: unknown): unknown {
    if (typeof v === 'number') assert.ok(Number.isFinite(v), 'non-finite parity value');
    if (Array.isArray(v)) return v.map(ordered);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => a.localeCompare(b, 'en'))
          .map(([k, x]) => [k, ordered(x)]),
      );
    return v;
  }
  return JSON.stringify(ordered(value), null, 2) + '\n';
}

/** Baselines contain owned synthetic inputs only; updates must be explicit and reviewed. */
export function assertParity(name: string, value: unknown) {
  assert.match(name, /^[a-z0-9-]+$/);
  const normalized = JSON.parse(canonical(value));
  const actual = {
    version: 1,
    sha256: createHash('sha256').update(canonical(normalized)).digest('hex'),
    value: normalized,
  };
  const file = path.join(fixtures, `${name}.json`);
  if (process.env.VNEDGE_UPDATE_PARITY === '1') {
    assert.ok(!process.env.CI, 'CI must never update replay baselines');
    fs.mkdirSync(fixtures, { recursive: true });
    fs.writeFileSync(file, canonical(actual));
  }
  const expected = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (process.env.VNEDGE_PARITY_REPORT_DIR) {
    const dir = path.resolve(process.env.VNEDGE_PARITY_REPORT_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.actual.json`), canonical(actual));
  }
  assert.equal(
    expected.sha256,
    createHash('sha256').update(canonical(expected.value)).digest('hex'),
    `${name}: baseline checksum invalid`,
  );
  assert.deepEqual(
    actual.value,
    expected.value,
    `${name}: replay changed; inspect the financial/policy diff before updating the baseline`,
  );
  assert.equal(actual.sha256, expected.sha256, `${name}: canonical replay digest changed`);
}
