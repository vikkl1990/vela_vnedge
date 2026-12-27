// The nightly lab run (decision 383): refresh prices, test every rule, write the brief.
// Research only. It reads public candles and, when present, the desk's journal read-only.
//
//   node research/lab/run.mjs            LAB_DIR=data/lab  VNEDGE_DB=data/vnedge.db  LAB_OFFLINE=1
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HOLDOUT_START, aggregate, judge, market, resolve } from './engine.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const dir = path.resolve(root, process.env.LAB_DIR ?? 'data/lab');
const START = Date.UTC(2026, 0, 1) / 1000;
const API = 'https://api.india.delta.exchange/v2/history/candles';

/** The cached one-minute series, extended to the last closed minute. A failed fetch keeps what is held. */
export async function prices(file, now, offline = false) {
  const rows = fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => l.split(',').map(Number))
    : [];
  let last = rows.at(-1)?.[0] ?? START - 60,
    added = 0,
    error = null;
  const end = Math.floor(now / 60) * 60 - 60;
  for (let t = last + 60; !offline && t <= end; t += 2000 * 60) {
    try {
      const url = `${API}?resolution=1m&symbol=ETHUSD&start=${t}&end=${Math.min(t + 2000 * 60, end + 60)}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'research-client' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const got = ((await res.json()).result ?? []).sort((a, b) => a.time - b.time);
      const fresh = got.filter((c) => c.time > last && c.time <= end);
      for (const c of fresh) rows.push([c.time, c.open, c.high, c.low, c.close, c.volume]);
      if (fresh.length) {
        fs.appendFileSync(
          file,
          fresh.map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume].join(',')).join('\n') + '\n',
        );
        last = fresh.at(-1).time;
        added += fresh.length;
      }
      await new Promise((r) => setTimeout(r, 150));
    } catch (e) {
      error = String(e?.message ?? e);
      break;
    }
  }
  return { rows, added, error };
}

async function rules() {
  const out = [];
  for (const f of fs
    .readdirSync(path.join(here, 'rules'))
    .filter((x) => x.endsWith('.mjs'))
    .sort()) {
    const file = path.join(here, 'rules', f);
    const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
    for (const rule of (await import(pathToFileURL(file).href)).default) out.push({ rule, hash, file: f });
  }
  return out;
}

/** Yesterday on the desk, from its journal. Null when no journal is reachable from here. */
async function desk(now) {
  const file = path.resolve(root, process.env.VNEDGE_DB ?? 'data/vnedge.db');
  if (!fs.existsSync(file)) return null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    const day = db
      .prepare(
        "SELECT count(*) n, coalesce(sum(realized_pnl),0) gross, coalesce(sum(fees),0) fees FROM positions WHERE bt=0 AND symbol='ETHUSD' AND status='closed' AND qty>0 AND exit_at>=?",
      )
      .get((now - 86400) * 1000);
    const open = db.prepare("SELECT count(*) n FROM positions WHERE bt=0 AND status='open'").get().n;
    db.close();
    return { ...day, open };
  } catch {
    return null;
  }
}

const bps = (x) => (x >= 0 ? '+' : '') + x.toFixed(1);
const date = (t) => new Date(t * 1000).toISOString().slice(0, 10);

export function brief(run) {
  const { now, data, verdicts, before, deskDay } = run;
  const lines = [`# Lab brief, ${new Date(now * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  const winners = verdicts.filter((v) => v.status === 'winner'),
    waiting = verdicts.filter((v) => v.status === 'changed after its holdout judgement'),
    failed = verdicts.filter((v) => v.status === 'failed the holdout'),
    dead = verdicts.filter((v) => v.status === 'dead');
  lines.push(
    winners.length
      ? `**${winners.length} rule${winners.length > 1 ? 's' : ''} passed every test:** ${winners.map((v) => v.title).join('; ')}.`
      : '**No rule passes.** Nothing here should trade.',
    '',
  );
  const changed = verdicts.filter((v) => before[v.id] && before[v.id] !== v.status);
  const fresh = verdicts.filter((v) => !before[v.id]);
  if (changed.length)
    lines.push(
      'Changed since the last run: ' +
        changed.map((v) => `${v.title} (${before[v.id]} → ${v.status})`).join('; ') +
        '.',
      '',
    );
  if (fresh.length && Object.keys(before).length)
    lines.push('New rules: ' + fresh.map((v) => v.title).join('; ') + '.', '');
  lines.push(
    `Prices: ETHUSD one-minute bars, ${date(data.first)} to ${date(data.last)} (${data.bars.toLocaleString('en-US')} bars${data.added ? `, ${data.added} new` : ''}).` +
      (data.error ? ` Price refresh failed (${data.error}); this run used the bars already held.` : ''),
    `Training span: up to ${date(HOLDOUT_START)}. Holdout: everything after, shown to a rule once and only if it passes training.`,
    '',
    '## Training results',
    '',
    '| Rule | Trades | After fees (bps) | At double fees | First / second half | Without 5 best days | Verdict |',
    '|---|---|---|---|---|---|---|',
  );
  for (const v of verdicts) {
    const s = v.train;
    lines.push(
      `| ${v.title} | ${s.trades} | ${bps(s.netBps)} | ${bps(s.doubleFeeBps)} | ${bps(s.firstHalfBps)} / ${bps(s.secondHalfBps)} | ${s.withoutBestDaysBps >= 0 ? 'positive' : 'negative'} | ${v.status} |`,
    );
  }
  lines.push('');
  if (dead.length) {
    lines.push('## Why each dead rule died', '');
    for (const v of dead) lines.push(`- **${v.title}:** ${v.why.join('; ')}.`);
    lines.push('');
  }
  const judged = [...winners, ...failed, ...waiting];
  if (judged.length) {
    lines.push(
      '## Holdout',
      '',
      '| Rule | Trades | After fees (bps) | At double fees | Verdict |',
      '|---|---|---|---|---|',
    );
    for (const v of judged)
      lines.push(
        `| ${v.title} | ${v.holdout.trades} | ${bps(v.holdout.netBps)} | ${bps(v.holdout.doubleFeeBps)} | ${v.status}${v.holdoutWhy?.length ? ': ' + v.holdoutWhy.join('; ') : ''} |`,
      );
    lines.push('');
    for (const v of judged.filter((x) => x.forward))
      lines.push(
        `- **${v.title}** since its judgement: ${v.forward.trades} trades, ${bps(v.forward.netBps)} bps a trade after fees.`,
      );
    if (judged.some((x) => x.forward)) lines.push('');
  }
  if (deskDay)
    lines.push(
      '## The desk, last 24 hours',
      '',
      `${deskDay.n} ETH trades closed: ${deskDay.gross >= 0 ? '+' : '−'}$${Math.abs(deskDay.gross).toFixed(2)} before fees, $${deskDay.fees.toFixed(2)} in fees, ${deskDay.gross - deskDay.fees >= 0 ? '+' : '−'}$${Math.abs(deskDay.gross - deskDay.fees).toFixed(2)} after. ${deskDay.open} positions open.`,
      '',
    );
  lines.push(
    'Fees: 5.9 bps for a market order and 2.36 bps for a resting limit, each side. The closing-fee waiver is not counted.',
    '',
  );
  return lines.join('\n');
}

export async function main(now = Math.floor(Date.now() / 1000)) {
  fs.mkdirSync(dir, { recursive: true });
  const data = await prices(path.join(dir, 'eth1m.csv'), now, process.env.LAB_OFFLINE === '1');
  if (data.rows.length < 100_000)
    throw new Error(`only ${data.rows.length} bars held: ${data.error ?? 'no data'}`);
  const m = market(data.rows),
    frames = new Map();
  const ctx = {
    m1: data.rows,
    // Frames of an hour or more tolerate up to a tenth of their minutes missing.
    frame: (minutes) =>
      frames.get(minutes) ??
      frames.set(minutes, aggregate(data.rows, minutes, minutes >= 60 ? 0.9 : 1)).get(minutes),
  };
  const regFile = path.join(dir, 'holdout-registry.json'),
    stateFile = path.join(dir, 'results.json');
  const registry = fs.existsSync(regFile) ? JSON.parse(fs.readFileSync(regFile, 'utf8')) : {};
  const before = fs.existsSync(stateFile)
    ? Object.fromEntries(JSON.parse(fs.readFileSync(stateFile, 'utf8')).verdicts.map((v) => [v.id, v.status]))
    : {};
  const verdicts = [];
  for (const { rule, hash } of await rules()) {
    const trades = rule
      .run(ctx)
      .map((o) => resolve(m, o))
      .filter(Boolean);
    const v = judge(rule, hash, trades, registry, now);
    if (v.burn) {
      registry[rule.id] = v.burn;
      // Written at once: a crash after the holdout was looked at must not let it be looked at again.
      fs.writeFileSync(regFile, JSON.stringify(registry, null, 2));
    }
    delete v.burn;
    verdicts.push(v);
  }
  const run = {
    now,
    data: { first: m.first, last: m.last, bars: data.rows.length, added: data.added, error: data.error },
    verdicts,
    before,
    deskDay: await desk(now),
  };
  fs.writeFileSync(stateFile, JSON.stringify({ now, verdicts }, null, 2));
  const text = brief(run);
  fs.writeFileSync(path.join(dir, 'brief.md'), text);
  fs.mkdirSync(path.join(dir, 'briefs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'briefs', `${new Date(now * 1000).toISOString().slice(0, 10)}.md`), text);
  return run;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const run = await main();
  console.log(fs.readFileSync(path.join(dir, 'brief.md'), 'utf8'));
  console.log(`written to ${path.join(dir, 'brief.md')}; ${run.verdicts.length} rules`);
}
