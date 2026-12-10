import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigStore, DEFAULT_CONFIG, TF_SECONDS } from '../config.ts';
import { AUTHOR_SHADOW_PLANS, enableAuthorShadow } from '../../../ops/enable-author-shadow.ts';
import { LIFECYCLE_SHADOW_PLANS, enableLifecycleShadow } from '../../../ops/enable-lifecycle-shadow.ts';
import {
  ETH_SCALPING_LIFECYCLE_PLANS,
  ETH_SCALPING_LIFECYCLE_TFS,
  enableEthScalpingLifecycleShadow,
  parseScalpingTfs,
} from '../../../ops/enable-eth-scalping-lifecycle-shadow.ts';
import {
  planBacktest,
  planSnapshot,
  validateExecutionPlans,
  MAX_RESEARCH_PLANS,
  type ExecutionPlan,
} from './executionPlans.ts';
import { willyNativeReady } from '../scanners/willyContracts.ts';

const INSTALLER = fileURLToPath(
  new URL('../../../ops/enable-eth-scalping-lifecycle-shadow.ts', import.meta.url),
);
const PROFILES = [
  'structure-anchored-vwap-upstream-2-0',
  'synapse-trail-pro-author-native',
  'liquidity-trail-matrix-author-native',
  'reactive-trail-system-author-native',
  'reaction-level-matrix-author-native',
  'strat-trap-vwap-engine-author-native',
];

function fixture(t: any) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eth-scalping-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json'),
    raw = structuredClone(DEFAULT_CONFIG);
  raw.execution.mode = 'paper';
  raw.paper.sizingMode = 'margin';
  raw.paper.marginPerTrade = 150;
  raw.paper.maxStopLossPct = 3;
  raw.incubator.enabled = true;
  fs.writeFileSync(file, JSON.stringify(raw));
  return { dir, file, raw };
}
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** Everything the paper account trades with: byte-compared before and after. */
const accountSettings = (raw: any) =>
  JSON.stringify([
    raw.paper,
    raw.risk,
    raw.execution,
    raw.incubator,
    raw.timeframes,
    raw.scanners,
    Object.entries(raw.scanners).map(([id, sc]: [string, any]) => [id, sc.enabled]),
  ]);

test('the plan set is six validated reader-3 profiles on 1m, 3m, 5m and 30m and never touches the 15m plans', () => {
  assert.deepEqual([...ETH_SCALPING_LIFECYCLE_TFS], ['1m', '3m', '5m', '30m']);
  assert.equal(ETH_SCALPING_LIFECYCLE_PLANS.length, 24);
  const ids = ETH_SCALPING_LIFECYCLE_PLANS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, 'plan ids are unique');
  const earlier = [...AUTHOR_SHADOW_PLANS, ...LIFECYCLE_SHADOW_PLANS];
  for (const id of earlier.map((p) => p.id)) assert.ok(!ids.includes(id), `${id} is not reinstalled`);
  assert.ok(ETH_SCALPING_LIFECYCLE_PLANS.every((p) => p.tf !== '15m' && p.tf in TF_SECONDS));
  for (const tf of ETH_SCALPING_LIFECYCLE_TFS)
    assert.deepEqual(
      ETH_SCALPING_LIFECYCLE_PLANS.filter((p) => p.tf === tf)
        .map((p) => p.scannerId)
        .sort(),
      [...PROFILES].sort(),
    );
  for (const p of ETH_SCALPING_LIFECYCLE_PLANS) {
    assert.ok(willyNativeReady(p.scannerId), `${p.scannerId} has a validated native adapter`);
    // Same shape and the same <key> as the profile's 15m plan; only the frame and the label differ.
    const base = earlier.find((x) => x.scannerId === p.scannerId)!;
    assert.equal(p.id, base.id.replace('-eth-15m-v1', `-eth-${p.tf}-v1`));
    assert.match(p.id, /^[a-z0-9][a-z0-9-]{0,79}$/);
    assert.deepEqual({ ...p, id: base.id, tf: base.tf, label: base.label }, base);
    assert.match(p.label!, /\(experimental\)$/);
    assert.ok(p.label!.length <= 120);
    assert.deepEqual(p.readingOverride, { version: 1, reader: 3 });
  }
});

test('--tfs selects a subset of the four frames and refuses anything else', () => {
  assert.deepEqual(parseScalpingTfs([]), ['1m', '3m', '5m', '30m']);
  assert.deepEqual(parseScalpingTfs(['--dry-run']), ['1m', '3m', '5m', '30m']);
  assert.deepEqual(parseScalpingTfs(['--dry-run', '--tfs=30m,5m']), ['5m', '30m']);
  assert.deepEqual(parseScalpingTfs(['--tfs=1m']), ['1m']);
  for (const bad of ['--tfs=15m', '--tfs=5m,1h', '--tfs=', '--tfs=5m,5m', '--tfs'])
    assert.throws(() => parseScalpingTfs([bad]), /--tfs/, bad);
  assert.throws(() => parseScalpingTfs(['--tfs=5m', '--tfs=30m']), /--tfs/);
});

test('dry run changes nothing; apply writes only executionPlans and a backup; a second run is a no-op', (t) => {
  const { dir, file, raw } = fixture(t);
  const original = fs.readFileSync(file, 'utf8');
  const dry = enableEthScalpingLifecycleShadow(file, true);
  assert.equal(dry.changed, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.totalPlans, 24);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);

  const done = enableEthScalpingLifecycleShadow(file) as ReturnType<
    typeof enableEthScalpingLifecycleShadow
  > & {
    backup: string;
  };
  assert.equal(done.changed, true);
  assert.equal(done.experimentalPlans.length, 24);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['config.json', path.basename(done.backup)].sort());
  assert.equal(fs.readFileSync(done.backup, 'utf8'), original);
  const next = read(file);
  assert.deepEqual(Object.keys(next), [...Object.keys(raw), 'executionPlans']);
  const { executionPlans, ...rest } = next;
  assert.deepEqual(rest, JSON.parse(original), 'only executionPlans may change');
  assert.deepEqual(executionPlans, ETH_SCALPING_LIFECYCLE_PLANS);
  assert.equal(accountSettings(next), accountSettings(JSON.parse(original)));

  const written = fs.readFileSync(file, 'utf8');
  const again = enableEthScalpingLifecycleShadow(file);
  assert.equal(again.changed, false);
  assert.equal(again.totalPlans, 24);
  assert.equal(fs.readFileSync(file, 'utf8'), written);
  assert.equal(fs.readdirSync(dir).length, 2, 'no second backup');

  const cfg = new ConfigStore(file).get();
  assert.deepEqual(validateExecutionPlans(cfg.executionPlans, TF_SECONDS, cfg), []);
  for (const p of ETH_SCALPING_LIFECYCLE_PLANS) {
    assert.equal(cfg.scanners[p.scannerId].enabled, false, 'the account scanner stays disabled');
    const snapshot = planSnapshot(cfg, p, 'source');
    assert.equal(snapshot.paper.marginPerTrade, 150);
    assert.equal(snapshot.paper.maxStopLossPct, 3);
    assert.ok(!snapshot.paper.scalperOffer?.enabled);
    assert.equal(planBacktest(snapshot).scriptStopAmendments, 'after-close-v1');
  }
});

test('the scalping plans install beside the existing 15m plans without altering them', (t) => {
  const { file } = fixture(t);
  enableAuthorShadow(file);
  enableLifecycleShadow(file);
  const before = read(file);
  const earlier: ExecutionPlan[] = [...AUTHOR_SHADOW_PLANS, ...LIFECYCLE_SHADOW_PLANS];
  assert.deepEqual(before.executionPlans, earlier);
  const done = enableEthScalpingLifecycleShadow(file);
  assert.equal(done.totalPlans, earlier.length + 24);
  const after = read(file);
  assert.deepEqual(after.executionPlans.slice(0, earlier.length), earlier, '15m plans are untouched');
  assert.deepEqual(after.executionPlans.slice(earlier.length), ETH_SCALPING_LIFECYCLE_PLANS);
  assert.deepEqual({ ...after, executionPlans: before.executionPlans }, before);
  assert.equal(
    new Set(after.executionPlans.map((p: ExecutionPlan) => p.id)).size,
    after.executionPlans.length,
  );
  const written = fs.readFileSync(file, 'utf8');
  assert.equal(enableEthScalpingLifecycleShadow(file).changed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), written);
});

test('a subset installs only its frames and the rest can follow later', (t) => {
  const { file } = fixture(t);
  const first = enableEthScalpingLifecycleShadow(file, false, ['5m', '30m']);
  assert.equal(first.totalPlans, 12);
  assert.deepEqual([...new Set(read(file).executionPlans.map((p: ExecutionPlan) => p.tf))], ['5m', '30m']);
  assert.equal(enableEthScalpingLifecycleShadow(file, false, ['5m', '30m']).changed, false);
  const rest = enableEthScalpingLifecycleShadow(file);
  assert.equal(rest.changed, true);
  assert.equal(rest.totalPlans, 24);
  assert.deepEqual(
    read(file)
      .executionPlans.map((p: ExecutionPlan) => p.id)
      .sort(),
    ETH_SCALPING_LIFECYCLE_PLANS.map((p) => p.id).sort(),
  );
  for (const bad of [[], ['15m'], ['5m', '1h'], ['5m', '5m']])
    assert.throws(() => enableEthScalpingLifecycleShadow(file, true, bad), /non-empty subset/);
});

test('refuses an edited profile, an edited plan, a non-paper mode, changed economics and a full research book', (t) => {
  const { file, raw } = fixture(t);
  // The file stores only operator overrides; the reviewed profile comes from scripts/specs.json.
  const resolved = new ConfigStore(file).get();
  const profile = (id: string) => structuredClone(resolved.scanners[id]);
  const refuses = (mutate: (c: any) => void, expected: RegExp) => {
    const next = structuredClone(raw) as any;
    mutate(next);
    const text = JSON.stringify(next);
    fs.writeFileSync(file, text);
    assert.throws(() => enableEthScalpingLifecycleShadow(file), expected);
    assert.throws(() => enableEthScalpingLifecycleShadow(file, true), expected);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'a refusal writes nothing');
  };
  refuses((c) => {
    c.execution.mode = 'dry-run';
  }, /Requires paper mode/);
  refuses((c) => {
    c.execution.mode = 'testnet';
  }, /Requires paper mode/);
  refuses((c) => {
    c.paper.sizingMode = 'risk';
  }, /Requires paper mode/);
  refuses((c) => {
    c.paper.marginPerTrade = 200;
  }, /Requires paper mode/);
  refuses((c) => {
    c.paper.maxStopLossPct = 2;
  }, /Requires paper mode/);
  refuses((c) => {
    c.incubator.enabled = false;
  }, /Requires paper mode/);
  refuses((c) => {
    c.scanners['liquidity-trail-matrix-author-native'] = {
      ...profile('liquidity-trail-matrix-author-native'),
      entryProtection: 'atr',
    };
  }, /Reviewed profile differs: liquidity-trail-matrix-author-native/);
  refuses((c) => {
    const sc = profile('synapse-trail-pro-author-native');
    c.scanners['synapse-trail-pro-author-native'] = { ...sc, inputs: { ...sc.inputs, webhookInput: false } };
  }, /Reviewed profile differs: synapse-trail-pro-author-native/);
  refuses((c) => {
    c.executionPlans = [{ ...ETH_SCALPING_LIFECYCLE_PLANS[0], label: 'operator edit' }];
  }, /Edited plan will not be overwritten: author-savwap-eth-1m-v1/);
  refuses(
    (c) => {
      c.executionPlans = Array.from({ length: MAX_RESEARCH_PLANS - 23 }, (_, i) => ({
        id: `occupied-slot-${i}`,
        revision: 1,
        enabled: true,
        scannerId: 'control',
        symbol: 'BTCUSD',
        tf: '15m',
        variant: 'current',
        referenceEquity: 1000,
      }));
    },
    new RegExp(`at most ${MAX_RESEARCH_PLANS}`),
  );
  // One slot fewer occupied: exactly 24 fit, and capacity is not raised to make room.
  const full = structuredClone(raw) as any;
  full.executionPlans = Array.from({ length: MAX_RESEARCH_PLANS - 24 }, (_, i) => ({
    id: `occupied-slot-${i}`,
    revision: 1,
    enabled: true,
    scannerId: 'control',
    symbol: 'BTCUSD',
    tf: '15m',
    variant: 'current',
    referenceEquity: 1000,
  }));
  fs.writeFileSync(file, JSON.stringify(full));
  assert.equal(enableEthScalpingLifecycleShadow(file, true).totalPlans, MAX_RESEARCH_PLANS);
});

test('the command line prints one JSON line, honours VNEDGE_CONFIG, --dry-run and --tfs, and rejects 15m', (t) => {
  const { dir, file } = fixture(t);
  const original = fs.readFileSync(file, 'utf8');
  const run = (...args: string[]) =>
    execFileSync(process.execPath, ['--no-warnings=ExperimentalWarning', INSTALLER, ...args], {
      env: { ...process.env, VNEDGE_CONFIG: file },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const dryOut = run('--dry-run', '--tfs=5m,30m');
  assert.equal(dryOut.trim().split('\n').length, 1);
  const dry = JSON.parse(dryOut);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.changed, true);
  assert.equal(dry.totalPlans, 12);
  assert.deepEqual([...new Set(dry.experimentalPlans.map((p: any) => p.tf))], ['5m', '30m']);
  assert.ok(dry.experimentalPlans.every((p: any) => p.symbol === 'ETHUSD'));
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.throws(() => run('--tfs=15m'), /--tfs accepts/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const done = JSON.parse(run('--tfs=5m'));
  assert.equal(done.changed, true);
  assert.equal(done.totalPlans, 6);
  assert.equal(fs.readFileSync(done.backup, 'utf8'), original);
  assert.equal(path.dirname(done.backup), dir);
  assert.deepEqual(
    read(file).executionPlans,
    ETH_SCALPING_LIFECYCLE_PLANS.filter((p) => p.tf === '5m'),
  );
});
