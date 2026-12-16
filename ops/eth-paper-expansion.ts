/** ETH Paper cutover. Run without flags to validate. The optional clear
 * requests exits only for the current Paper book. Fresh depth after restart
 * is the sole execution authority, just like a dashboard manual close. */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertPaper, commitFleetConfig, requireFleetMaintenance } from './fleet-maintenance.ts';
import {
  ConfigStore,
  validateConfig,
  paperOnlyCell,
  isEthScalpCell,
  DATA_DIR,
  type AppConfig,
} from '../server/src/config.ts';
import { ScannerRegistry } from '../server/src/scanners/registry.ts';
import { installEthPaperSources } from '../server/src/scanners/ethPaperSources.ts';
import { ScriptHealth } from '../server/src/scanners/health.ts';
import { Db } from '../server/src/db.ts';
import { DeltaRest } from '../server/src/delta/rest.ts';
import { priceTimeRefusal } from '../server/src/execution/observationTime.ts';
import { PaperEngine } from '../server/src/paper/engine.ts';

const strat = 'strat-trap-vwap-engine-author-native';
const stops = ['adaptive-squeeze-momentum-pro', 'phantom-trend-cloud'];
const expand = ['precision-sniper', 'stealthtrail-supertrend', 'breakout-pattern-setup'];
const ids = [strat, ...stops, ...expand];
const symbol = 'ETHUSD';

export function expandPaper(cfg: AppConfig) {
  assertPaper(cfg);
  if (
    cfg.runtimeProfile !== 'eth-scalping' ||
    cfg.symbols.length !== 1 ||
    cfg.symbols[0] !== symbol ||
    !cfg.ethScannerPaper ||
    !cfg.timeframes.every((tf) => paperOnlyCell(cfg, { symbol, tf })) ||
    cfg.paper.fallbackRR.join(',') !== '2,4,6'
  )
    throw Error('Requires ETH Paper and the reviewed 2/4/6R ladder');
  if (Object.entries(cfg.scanners).some(([id, v]) => ScriptHealth.operatorHeld(id) && v.enabled))
    throw Error('ML RSI must remain held');
  const next = structuredClone(cfg);
  for (const id of ids) {
    const sc = next.scanners[id];
    if (
      !sc?.enabled ||
      sc.hidden ||
      !sc.pairs?.some((p) => p.tf === '15m' && p.symbol === symbol) ||
      ScriptHealth.operatorHeld(id)
    )
      throw Error('Unavailable scanner ' + id);
    if (id === strat) {
      if (
        sc.reader !== 3 ||
        sc.inputs?.alertFmtInput !== 'JSON' ||
        sc.inputs.entryAlertInput !== true ||
        !['Trap Bar', 'Both'].includes(String(sc.inputs.entryModeInput))
      )
        throw Error('Unexpected STRAT reading');
      sc.inputs.entryModeInput = 'Both';
    } else if (stops.includes(id)) {
      if (sc.sources && !sc.sources.includes('alert')) throw Error('Alert channel unavailable');
      sc.sources = ['alert'];
    } else {
      if (sc.sources?.join(',') !== 'alert') throw Error('Unexpected channel ' + id);
      for (const tf of ['1m', '3m', '5m'])
        if (!sc.pairs.some((p) => p.tf === tf && p.symbol === symbol)) sc.pairs.push({ symbol, tf });
    }
  }
  const errors = validateConfig(next);
  if (errors.length) throw Error(errors.join(', '));
  return next;
}

export function requestEthClear(book: PaperEngine, ref: number, at: number) {
  if (!Number.isFinite(ref) || ref <= 0 || priceTimeRefusal(at, Date.now()))
    throw Error('Fresh ETH reference required');
  const open = book.openPositions();
  if (
    book.book !== 0 ||
    open.some((p) => !isEthScalpCell(p) || !book.supportsVerifiedExit(p)) ||
    book.pendingEntries().some((p) => !isEthScalpCell(p))
  )
    throw Error('Refusing unverified or non-ETH book');
  return book.commitDecision(() => {
    book.setMark(symbol, ref);
    book.closeAll('manual');
    const pending = book.pendingExits();
    if (
      book.pendingEntries().length ||
      open.some((p) => !pending.some((i) => i.position_id === p.id)) ||
      book.openPositions().length !== open.length
    )
      throw Error('Could not queue verified exits');
    return open.map((p) => p.id);
  });
}

if (import.meta.main) {
  const apply = process.argv.includes('--apply');
  const clear = process.argv.includes('--close-paper');
  if (clear && !apply) throw Error('Closing requires --apply');
  if (apply) requireFleetMaintenance();
  const file = path.join(DATA_DIR, 'config.json');
  const dbFile = path.join(DATA_DIR, 'vnedge.db');
  const before = fs.readFileSync(file, 'utf8');
  const raw = JSON.parse(before) as AppConfig;
  const cfg = new ConfigStore(file).get();
  const next = expandPaper(cfg);
  const registry = new ScannerRegistry();
  installEthPaperSources(registry.all());
  const ro = new DatabaseSync(dbFile, { readOnly: true });
  try {
    for (const id of ids) {
      const loaded = registry.get(id);
      if (
        loaded?.status !== 'ok' ||
        ro.prepare('select 1 from script_health where scanner_id=? and quarantined=1').get(id)
      )
        throw Error('Hold or missing source ' + id);
      if (expand.includes(id)) raw.scanners[id].pairs = next.scanners[id].pairs;
      else if (id === strat) raw.scanners[id].inputs = next.scanners[id].inputs;
      else raw.scanners[id].sources = ['alert'];
      console.log(
        id,
        raw.scanners[id].pairs?.map((p) => p.tf),
        loaded.patches.at(-1),
      );
    }
    if (
      ro
        .prepare("select 1 from positions where bt=0 and status in ('open','pending') and symbol!='ETHUSD'")
        .get()
    )
      throw Error('Unexpected non-ETH exposure');
  } finally {
    ro.close();
  }
  if (apply) {
    const quote = clear ? await new DeltaRest().ticker(symbol) : null;
    if (clear && quote?.symbol !== symbol) throw Error('ETH reference unavailable');
    const backup = commitFleetConfig(
      file,
      before,
      JSON.stringify(raw, null, 2) + '\n',
      'eth-expansion-' + Date.now(),
      () => {
        requireFleetMaintenance();
        if (!quote) return;
        const db = new Db(dbFile, { schema: false });
        try {
          const book = new PaperEngine(db, () => cfg);
          book.causalExits = true;
          const stamp = Number(quote.timestamp);
          const queued = requestEthClear(
            book,
            Number(quote.close),
            stamp > 1e14 ? Math.floor(stamp / 1000) : stamp,
          );
          console.log('Manual exit intents', queued);
        } finally {
          db.db.close();
        }
      },
    );
    console.log('Saved original settings', backup);
  }
}
