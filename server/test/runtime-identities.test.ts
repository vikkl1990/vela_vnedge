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

test('ETH worker migration pins new code while linking the previous Vela certification and unchanged reader bytes', () => {
  const migration = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/vela-chart-runtime-migration-2026-12-04.json', import.meta.url),
      'utf8',
    ),
  );
  const previous = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-scanner-runtime-migration-2026-12-15.json', import.meta.url),
      'utf8',
    ),
  );
  const current = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-scanner-runtime-migration-2026-12-16.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(previous.previousRuntime, migration.currentRuntime);
  assert.equal(current.previousRuntime, previous.currentRuntime);
  assert.deepEqual(current.serverDependency, previous.serverDependency);
  assert.ok(current.runtimeSources['pine/ethRefresh.ts']);
  assert.ok(current.runtimeSources['../../shared/ethSynapse.ts']);
  for (const [name, hash] of Object.entries(previous.runtimeSources)) {
    if (['pine/ethWorker.ts', 'pine/ethPrefixClient.ts', 'pine/ethPrefixService.ts'].includes(name))
      assert.notEqual(current.runtimeSources[name], hash);
    else assert.equal(current.runtimeSources[name], hash);
  }
  const latest = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-paper-runtime-migration-2026-12-16.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(latest.previousRuntime, current.currentRuntime);
  assert.notEqual(latest.currentRuntime, current.currentRuntime);
  const strat = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-strat-runtime-migration-2026-12-16.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(strat.previousRuntime, latest.currentRuntime);
  assert.equal(strat.currentRuntime, '051ef2243a98edb3df7cd8eaaacceda73eb6de84b6c033a704ad2fe55d0c4eab');
  const warm = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-warm-runtime-migration-2026-12-17.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(warm.previousRuntime, strat.currentRuntime);
  assert.notEqual(warm.currentRuntime, strat.currentRuntime);
  const dispatch = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-dispatch-runtime-migration-2026-12-17.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(warm.currentRuntime, 'b08a38d0dec97ab671daab0b630b61534a56132f102f5632526c4bc46f3b5c27');
  assert.equal(dispatch.previousRuntime, warm.currentRuntime);
  assert.equal(dispatch.currentRuntime, '94e380ced9a4f7634b358a00f4cdca46622dddfab166ff0921e470be90601db8');
  const cold = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-cold-runtime-migration-2026-12-17.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(cold.previousRuntime, dispatch.currentRuntime);
  assert.equal(cold.currentRuntime, '1ae96f3e9052a310de4e5891f6c835b4fc9e0e37d7d75d21a704dc2172c27d88');
  const secondary = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-secondary-runtime-migration-2026-12-17.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(secondary.previousRuntime, cold.currentRuntime);
  assert.equal(secondary.currentRuntime, 'b7c82ff0197b727b3d697e12066fd4cbe928f3897330ab9fdd7a8bd847c5df4b');
  const smarttrend = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-smarttrend-runtime-migration-2026-12-20.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(smarttrend.previousRuntime, secondary.currentRuntime);
  assert.notEqual(smarttrend.currentRuntime, secondary.currentRuntime);
  const quarter = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-quarter-runtime-migration-2026-12-21.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(quarter.previousRuntime, smarttrend.currentRuntime);
  assert.equal(quarter.currentRuntime, 'caa58e1bde0222c4cc647e60dad6bc23853c872108668f1fb8acdba0bd26c250');
  const author = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-author-runtime-migration-2026-12-22.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(author.previousRuntime, quarter.currentRuntime);
  assert.notEqual(author.currentRuntime, quarter.currentRuntime);
  const readers = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-reader-runtime-migration-2026-12-22.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(readers.previousRuntime, author.currentRuntime);
  assert.notEqual(readers.currentRuntime, author.currentRuntime);
  const queue = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-queue-runtime-migration-2026-12-23.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(queue.previousRuntime, readers.currentRuntime);
  assert.notEqual(queue.currentRuntime, readers.currentRuntime);
  const closingQueue = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-cold-queue-runtime-migration-2026-12-23.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(closingQueue.previousRuntime, queue.currentRuntime);
  assert.notEqual(closingQueue.currentRuntime, queue.currentRuntime);
  const startup = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-prefix-window-runtime-migration-2026-12-23.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(startup.previousRuntime, closingQueue.currentRuntime);
  assert.notEqual(startup.currentRuntime, closingQueue.currentRuntime);
  assert.deepEqual(startup.serverDependency, closingQueue.serverDependency);
  assert.deepEqual(Object.keys(startup.runtimeSources), Object.keys(closingQueue.runtimeSources));
  for (const [file, hash] of Object.entries(closingQueue.runtimeSources)) {
    if (['pine/ethPrefixClient.ts', 'pine/ethPrefix.ts'].includes(file))
      assert.notEqual(startup.runtimeSources[file], hash);
    else assert.equal(startup.runtimeSources[file], hash);
  }
  const parallel = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-parallel-runtime-migration-2026-12-23.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(parallel.previousRuntime, startup.currentRuntime);
  assert.notEqual(parallel.currentRuntime, startup.currentRuntime);
  assert.deepEqual(parallel.serverDependency, startup.serverDependency);
  assert.deepEqual(Object.keys(parallel.runtimeSources), Object.keys(startup.runtimeSources));
  for (const [file, hash] of Object.entries(startup.runtimeSources)) {
    if (['pine/ethSecondary.ts', 'pine/ethPrefix.ts'].includes(file))
      assert.notEqual(parallel.runtimeSources[file], hash);
    else assert.equal(parallel.runtimeSources[file], hash);
  }
  const sessionClock = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-session-clock-runtime-migration-2026-12-23.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(sessionClock.previousRuntime, parallel.currentRuntime);
  assert.notEqual(sessionClock.currentRuntime, parallel.currentRuntime);
  assert.deepEqual(sessionClock.serverDependency, parallel.serverDependency);
  assert.deepEqual(Object.keys(sessionClock.runtimeSources), Object.keys(parallel.runtimeSources));
  for (const [file, hash] of Object.entries(parallel.runtimeSources)) {
    if (['pine/ethSecondary.ts', 'pine/worker.ts'].includes(file))
      assert.notEqual(sessionClock.runtimeSources[file], hash);
    else assert.equal(sessionClock.runtimeSources[file], hash);
  }
  const ictAlert = JSON.parse(
    fs.readFileSync(
      new URL('../../docs/research/eth-ict-alert-runtime-migration-2026-12-23.json', import.meta.url),
      'utf8',
    ),
  );
  assert.equal(ictAlert.previousRuntime, sessionClock.currentRuntime);
  assert.notEqual(ictAlert.currentRuntime, sessionClock.currentRuntime);
  assert.equal(SCANNER_RUNTIME, ictAlert.currentRuntime);
  assert.deepEqual(ictAlert.serverDependency, sessionClock.serverDependency);
  assert.deepEqual(Object.keys(ictAlert.runtimeSources), Object.keys(sessionClock.runtimeSources));
  for (const [file, hash] of Object.entries(sessionClock.runtimeSources)) {
    if (file === 'pine/ethSecondary.ts') assert.notEqual(ictAlert.runtimeSources[file], hash);
    else assert.equal(ictAlert.runtimeSources[file], hash);
  }
  assert.deepEqual(closingQueue.serverDependency, queue.serverDependency);
  assert.deepEqual(Object.keys(closingQueue.runtimeSources), Object.keys(queue.runtimeSources));
  for (const [file, hash] of Object.entries(queue.runtimeSources)) {
    if (['pine/ethPrefixClient.ts', 'pine/ethSecondary.ts'].includes(file))
      assert.notEqual(closingQueue.runtimeSources[file], hash);
    else assert.equal(closingQueue.runtimeSources[file], hash);
  }
  assert.deepEqual(queue.serverDependency, readers.serverDependency);
  assert.deepEqual(Object.keys(queue.runtimeSources), Object.keys(readers.runtimeSources));
  for (const [file, hash] of Object.entries(readers.runtimeSources)) {
    if (
      [
        'pine/ethPrefix.ts',
        'pine/ethPrefixClient.ts',
        'pine/ethPrefixService.ts',
        'pine/ethSecondary.ts',
      ].includes(file)
    )
      assert.notEqual(queue.runtimeSources[file], hash);
    else assert.equal(queue.runtimeSources[file], hash);
  }
  assert.deepEqual(readers.serverDependency, author.serverDependency);
  assert.deepEqual(Object.keys(readers.runtimeSources), [
    ...Object.keys(author.runtimeSources),
    'scanners/ethZeiierman.ts',
  ]);
  for (const [file, hash] of Object.entries(author.runtimeSources)) {
    if (file === 'scanners/ethPaperSources.ts') assert.notEqual(readers.runtimeSources[file], hash);
    else assert.equal(readers.runtimeSources[file], hash);
  }
  assert.deepEqual(author.serverDependency, quarter.serverDependency);
  assert.deepEqual(Object.keys(author.runtimeSources), [
    ...Object.keys(quarter.runtimeSources),
    '../../shared/velaAuthor.ts',
    '../../shared/willyContracts.ts',
    'scanners/willyNative.ts',
    'scanners/authorContext.ts',
    'pine/patches.ts',
  ]);
  for (const [file, hash] of Object.entries(quarter.runtimeSources)) {
    if (['pine/ethWorker.ts', 'scanners/extractor.ts'].includes(file))
      assert.notEqual(author.runtimeSources[file], hash);
    else assert.equal(author.runtimeSources[file], hash);
  }
  assert.notEqual(quarter.currentRuntime, smarttrend.currentRuntime);
  assert.deepEqual(quarter.serverDependency, smarttrend.serverDependency);
  assert.deepEqual(Object.keys(quarter.runtimeSources), Object.keys(smarttrend.runtimeSources));
  for (const [file, hash] of Object.entries(smarttrend.runtimeSources)) {
    if (file === 'pine/ethSecondary.ts') assert.notEqual(quarter.runtimeSources[file], hash);
    else assert.equal(quarter.runtimeSources[file], hash);
  }
  assert.deepEqual(smarttrend.serverDependency, secondary.serverDependency);
  assert.deepEqual(Object.keys(smarttrend.runtimeSources), Object.keys(secondary.runtimeSources));
  for (const [file, hash] of Object.entries(secondary.runtimeSources)) {
    if (['pine/ethSecondary.ts', 'scanners/ethPaperSources.ts'].includes(file))
      assert.notEqual(smarttrend.runtimeSources[file], hash);
    else assert.equal(smarttrend.runtimeSources[file], hash);
  }
  assert.deepEqual(secondary.serverDependency, cold.serverDependency);
  assert.deepEqual(Object.keys(secondary.runtimeSources), [
    ...Object.keys(cold.runtimeSources),
    'pine/ethSecondary.ts',
  ]);
  for (const [file, hash] of Object.entries(cold.runtimeSources)) {
    if (['pine/worker.ts', 'pine/ethPrefixClient.ts'].includes(file))
      assert.notEqual(secondary.runtimeSources[file], hash);
    else assert.equal(secondary.runtimeSources[file], hash);
  }
  assert.deepEqual(cold.serverDependency, dispatch.serverDependency);
  assert.deepEqual(Object.keys(cold.runtimeSources), Object.keys(dispatch.runtimeSources));
  for (const [file, hash] of Object.entries(dispatch.runtimeSources)) {
    if (['pine/ethPrefixClient.ts', 'pine/ethPrefixService.ts'].includes(file))
      assert.notEqual(cold.runtimeSources[file], hash);
    else assert.equal(cold.runtimeSources[file], hash);
  }
  assert.deepEqual(dispatch.serverDependency, warm.serverDependency);
  assert.deepEqual(Object.keys(dispatch.runtimeSources), Object.keys(warm.runtimeSources));
  for (const [file, hash] of Object.entries(warm.runtimeSources)) {
    if (file === 'pine/worker.ts') assert.notEqual(dispatch.runtimeSources[file], hash);
    else assert.equal(dispatch.runtimeSources[file], hash);
  }
  assert.deepEqual(warm.serverDependency, strat.serverDependency);
  assert.deepEqual(Object.keys(warm.runtimeSources), Object.keys(strat.runtimeSources));
  for (const [file, hash] of Object.entries(strat.runtimeSources)) {
    if (file === 'pine/worker.ts') assert.notEqual(warm.runtimeSources[file], hash);
    else assert.equal(warm.runtimeSources[file], hash);
  }
  assert.notEqual(SCANNER_RUNTIME, latest.currentRuntime);
  assert.deepEqual(strat.serverDependency, latest.serverDependency);
  assert.ok(strat.runtimeSources['scanners/ethStrat.ts']);
  for (const [name, hash] of Object.entries(latest.runtimeSources)) {
    if (['pine/ethWorker.ts', 'pine/ethPrefixService.ts', 'scanners/ethPaperSources.ts'].includes(name))
      assert.notEqual(strat.runtimeSources[name], hash);
    else assert.equal(strat.runtimeSources[name], hash);
  }
  assert.deepEqual(latest.serverDependency, current.serverDependency);
  assert.ok(latest.runtimeSources['scanners/ethPaperSources.ts']);
  for (const [key, hash] of Object.entries(current.runtimeSources)) {
    if (key === 'pine/ethWorker.ts') assert.notEqual(latest.runtimeSources[key], hash);
    else assert.equal(latest.runtimeSources[key], hash);
  }
  assert.notEqual(current.previousRuntime, current.currentRuntime);
  assert.notEqual(current.runtimeSources['pine/worker.ts'], migration.runtimeSources['pine/worker.ts']);
  assert.ok(current.runtimeSources['pine/ethWorker.ts']);
  for (const [name, digest] of Object.entries(migration.runtimeSources))
    if (name !== 'pine/worker.ts') assert.equal(current.runtimeSources[name], digest);
  assert.deepEqual(current.serverDependency, migration.serverDependency);
  assert.notEqual(migration.previousRuntime, migration.currentRuntime);
  for (const [file, hash] of Object.entries(ictAlert.runtimeSources))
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
