// Real server extraction + a cold journal reopen; no exchange or application data access.
import fs from 'node:fs'
import { PinePool } from '../../server/src/pine/pool.ts'
import { Db } from '../../server/src/db.ts'
import { DEFAULT_CONFIG } from '../../server/src/config.ts'
import { PaperEngine } from '../../server/src/paper/engine.ts'
import { PlanComparisons } from '../../server/src/paper/planComparisons.ts'
import { sourceHash } from '../../server/src/paper/fingerprint.ts'
import { chartSource, chartCohorts } from '../../server/src/api/chartSubjects.ts'
import { chartReceipt, chartWindow } from '../../server/src/scanners/chartReceipts.ts'
const { source, bars } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const file = process.argv[2] + '.db',
  cfg = structuredClone(DEFAULT_CONFIG),
  id = 'scanner-0'
cfg.execution.mode = 'paper'
cfg.execution.allowProduction = false
cfg.incubator.enabled = true
cfg.scanners[id] = { enabled: false, symbols: null, timeframes: null, exitMode: 'both', sources: ['shape'] }
cfg.executionPlans = ['control', 'candidate'].map((role) => ({
  id: 'fixture-' + role,
  revision: 1,
  enabled: true,
  scannerId: id,
  symbol: 'ETHUSD',
  tf: '15m',
  variant: 'current',
  referenceEquity: 1000,
  comparison: { group: 'fixture-reading', role },
  readingOverride: role === 'control' ? { version: 1 } : { version: 1, reader: 2, invert: true },
  label: role + ' frozen reader',
}))
const pool = new PinePool(1),
  db = new Db(file)
try {
  const result = await pool.run({
    scannerId: id,
    source,
    symbol: 'ETHUSD',
    tf: '15m',
    tickSize: 0.01,
    bars,
    tailBars: 3,
    plotTail: 3,
  })
  if (!result.ok) throw Error(result.error)
  const paper = new PaperEngine(db, () => cfg, { book: 2 }),
    comparisons = new PlanComparisons(
      db,
      () => cfg,
      paper,
      () => sourceHash(source),
    )
  comparisons.observeScan({
    scannerId: id,
    scannerName: 'Frozen reader',
    symbol: 'ETHUSD',
    tf: '15m',
    patched: source,
    since: bars.at(-1).time,
    newLabelKeys: new Set(),
    bars,
    market: { tickSize: 0.01, contractValue: 1 },
    at: Date.now(),
    refPrice: 101,
    refusal: () => 'fixture: observation only',
    result,
  })
  for (const table of ['positions', 'orders', 'signals'])
    if (db.get(`SELECT count(*) n FROM ${table}`).n) throw Error('Diagnostic wrote financial rows')
} finally {
  await pool.stop()
  db.db.close()
}
const cold = new Db(file)
try {
  const registry = {
    get: () => ({ id, name: 'Frozen reader', source, patched: source, patches: [], overlay: true }),
  }
  const cohorts = chartCohorts(cold, 'ETHUSD', '15m'),
    subjects = Object.fromEntries(cohorts.map((c) => [c.id, chartSource(cold, registry, cfg, c.id)])),
    receipts = Object.fromEntries(cohorts.map((c) => [c.id, chartReceipt(cold, c.id, 'ETHUSD', '15m')])),
    windows = Object.fromEntries(
      cohorts.map((c) => [c.id, chartWindow(cold, c.id, 'ETHUSD', '15m', bars.at(-1).time)]),
    )
  fs.writeFileSync(process.argv[2] + '.out.json', JSON.stringify({ cohorts, subjects, receipts, windows }), {
    mode: 0o600,
  })
} finally {
  cold.db.close()
}
