import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { willyContract } from '../scanners/willyContracts.ts';
import {
  ETH_FAMILIES,
  familyOf,
  type EthFamily,
  type FamilyCell,
  type FamilyReport,
  type FamilyScanner,
} from '../../../shared/ethFamilies.ts';

type Meta = { id: string; name: string; file: string };
type Row = { scanner_id: string; tf: string; kind: string; n: number; taken: number };
type Last = {
  scanner_id: string;
  tf: string;
  at: number;
  kind: string;
  side: string | null;
  action: string | null;
};

/**
 * Every enabled ETH scanner, grouped by script family, with what it recorded on each of its
 * timeframes since `from`. Read-only: two queries over the signals table.
 */
export function ethFamilyReport(
  db: Db,
  cfg: AppConfig,
  meta: (id: string) => Meta | undefined,
  frames: readonly string[],
  from: number,
  now: number,
): FamilyReport {
  const counts = db.all<Row>(
    `SELECT scanner_id, tf, kind, count(*) n,
            sum(CASE WHEN kind='entry' AND (action LIKE 'opened%' OR action LIKE 'pending%') THEN 1 ELSE 0 END) taken
       FROM signals WHERE symbol='ETHUSD' AND at>=? GROUP BY scanner_id, tf, kind`,
    from,
  );
  const lasts = db.all<Last>(
    `SELECT s.scanner_id, s.tf, s.at, s.kind, s.side, s.action FROM signals s
       JOIN (SELECT scanner_id, tf, max(at) at FROM signals
              WHERE symbol='ETHUSD' AND at>=? AND kind!='info' GROUP BY scanner_id, tf) m
         ON m.scanner_id=s.scanner_id AND m.tf=s.tf AND m.at=s.at
      WHERE s.symbol='ETHUSD' AND s.kind!='info'`,
    from,
  );
  const cells = new Map<string, FamilyCell>();
  const cell = (id: string, tf: string) => {
    const k = id + '|' + tf;
    let c = cells.get(k);
    if (!c) cells.set(k, (c = { entries: 0, exits: 0, info: 0, taken: 0, last: null }));
    return c;
  };
  for (const r of counts) {
    const c = cell(r.scanner_id, r.tf);
    if (r.kind === 'entry') {
      c.entries += r.n;
      c.taken += r.taken;
    } else if (r.kind === 'exit') c.exits += r.n;
    else c.info += r.n;
  }
  for (const l of lasts) {
    const c = cell(l.scanner_id, l.tf);
    if (!c.last || l.at > c.last.at) c.last = { at: l.at, kind: l.kind, side: l.side, action: l.action };
  }
  const families = Object.fromEntries(ETH_FAMILIES.map((f) => [f, [] as FamilyScanner[]])) as Record<
    EthFamily,
    FamilyScanner[]
  >;
  for (const [id, sc] of Object.entries(cfg.scanners)) {
    if (!sc.enabled) continue;
    const m = meta(id);
    const family = familyOf(m ?? { id, name: id, file: '' }, !!willyContract(id));
    if (!family) continue;
    const assigned = frames.filter((tf) => sc.pairs?.some((p) => p.symbol === 'ETHUSD' && p.tf === tf));
    if (!assigned.length) continue;
    families[family].push({
      id,
      name: willyContract(id)?.name ?? m?.name ?? id,
      recordOnly: sc.recordOnly === true,
      frames: assigned,
      cells: Object.fromEntries(assigned.map((tf) => [tf, cell(id, tf)])),
    });
  }
  for (const list of Object.values(families)) list.sort((a, b) => a.name.localeCompare(b.name));
  return { at: now, hours: Math.round((now - from) / 3_600_000), families };
}
