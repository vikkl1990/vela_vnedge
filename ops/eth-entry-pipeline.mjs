// Usage: node ops/eth-entry-pipeline.mjs <snapshot> <private registry> <training boundary ms>
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  readdirSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { plan, report } from './eth-entry-lab.mjs';

const ops = fileURLToPath(new URL('.', import.meta.url));
const digest = (x) => createHash('sha256').update(x).digest('hex');
async function sum(path) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
}
async function fingerprint(input, cut) {
  const sources = {};
  for (const sub of ['ops', 'server/src/research', 'server/src/paper', 'server/src/scanners']) {
    for (const file of readdirSync(resolve(ops, '..', sub)).sort()) {
      if (sub === 'ops' && !file.startsWith('eth-')) continue;
      if (!/\.(ts|mjs|py|html)$/.test(file) || file.includes('.test.')) continue;
      sources[sub + '/' + file] = await sum(resolve(ops, '..', sub, file));
    }
  }
  const files = {};
  for (const name of ['controls.gz', 'events.gz', 'candles.gz']) files[name] = await sum(join(input, name));
  return { cut, files, code: digest(JSON.stringify(sources)), node: process.version };
}

// Every attempt has a fresh, private directory. COMPLETE is written last.
// A failed or interrupted attempt is never counted as a verified run.
export async function run(input, registry, cut) {
  input = resolve(input);
  registry = resolve(registry);
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(registry, 'attempt-'));
  const save = (name, obj) =>
    writeFileSync(join(dir, name), JSON.stringify(obj, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  let stage = 'snapshot';
  try {
    const pin = await fingerprint(input, cut),
      id = digest(JSON.stringify(pin));
    save('input.json', { id, ...pin });
    const bytes = readFileSync(join(input, 'controls.gz'));
    assert.equal(digest(bytes), pin.files['controls.gz']);
    const data = JSON.parse(gunzipSync(bytes));
    stage = 'proposal';
    const frozen = plan(data, cut);
    save('plan.json', frozen);
    stage = 'replay';
    const result = join(dir, 'replay.json');
    const fd = openSync(result, 'wx', 0o600);
    try {
      execFileSync(
        process.execPath,
        ['--no-warnings', join(ops, 'eth-combined-study.mjs'), input, 'entries'],
        { stdio: ['ignore', fd, 'pipe'] },
      );
    } finally {
      closeSync(fd);
    }
    stage = 'independent verification';
    const proof = JSON.parse(
      execFileSync('python3', ['-I', join(ops, 'eth-entry-verify.py'), input, result], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    const contents = readFileSync(result);
    assert(proof.verified && proof.digest === digest(contents));
    assert.deepEqual(await fingerprint(input, cut), pin, 'Inputs changed during replay');
    save('verification.json', proof);
    stage = 'review';
    const { decisions, ...summary } = report(data, JSON.parse(contents), frozen, proof, dir);
    save('registry.json', { id, decisions });
    const artifacts = {};
    for (const name of readdirSync(dir).sort()) artifacts[name] = await sum(join(dir, name));
    save('COMPLETE', { id, ...summary, artifacts });
    return { dir, id, ...summary };
  } catch (e) {
    save('FAILED', { stage, error: e.message.slice(0, 500), decision: 'hold' });
    throw e;
  }
}
if (import.meta.main) {
  process.umask(0o077);
  assert.equal(process.argv.length, 5, 'Expected a snapshot, private registry and integer cut time');
  console.log(JSON.stringify(await run(process.argv[2], process.argv[3], Number(process.argv[4]))));
}
