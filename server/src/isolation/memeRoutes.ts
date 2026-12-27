import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import type { RouteAdder } from '../api/extensions.ts';
import { frames, forwardNames, type ForwardView, type Desk } from '../../../shared/meme.ts';

const refused = () => Object.assign(Error('Meme Paper service unavailable or stale'), { status: 503 });
const invalid = () => Object.assign(Error('Invalid Meme Paper request'), { status: 400 });
export function registerMeme(
  add: RouteAdder,
  allowed: () => unknown,
  dir = '/run/vnedge-meme-paper',
  quantDir = '/run/vnedge-meme-quant',
  forwardDir = '/run/vnedge-meme-forward',
) {
  function read(name: string) {
    try {
      const path = join(dir, name + '.json');
      const info = lstatSync(path);
      if (!info.isFile() || info.size > 900000) throw refused();
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw refused();
    }
  }
  function monitor(account: number, now: number) {
    try {
      const path = join(quantDir, 'quant.json');
      const info = lstatSync(path);
      if (!info.isFile() || info.size > 150000 || !Number.isSafeInteger(account)) return;
      const q = JSON.parse(readFileSync(path, 'utf8'));
      if (
        q?.desk === 'meme' &&
        q.mode === 'research' &&
        q.version === 1 &&
        q.account === account &&
        Number.isSafeInteger(q.at) &&
        now >= q.at &&
        now - q.at <= 8000 &&
        typeof q.connected === 'boolean' &&
        [q.seen, q.complete, q.markets].every((v) => Number.isSafeInteger(v) && v >= 0) &&
        q.complete <= q.seen &&
        Array.isArray(q.rows) &&
        q.rows.length <= 100 &&
        q.rows.every(
          (r: any) =>
            r &&
            [r.id, r.symbol, r.tf, r.scanner, r.side, r.reason].every((v) => typeof v === 'string') &&
            Number.isSafeInteger(r.at) &&
            r.at <= q.at &&
            [r.probability, r.edge, r.pressure, r.vr, r.spread].every((v) => v == null || Number.isFinite(v)),
        )
      )
        return q;
    } catch {
      /* The independent research feed can be unavailable. */
    }
  }
  function forward(account: number, now: number): ForwardView | undefined {
    try {
      const path = join(forwardDir, 'forward.json');
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 8192) return;
      const data: ForwardView = JSON.parse(readFileSync(path, 'utf8'));
      const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
      if (
        data?.mode === 'observation' &&
        data.version === 1 &&
        count(account) &&
        data.account === account &&
        [data.since, data.through, data.scanned, data.expected, data.missed].every(count) &&
        account <= data.since &&
        data.since < data.through &&
        data.through % 60000 === 0 &&
        data.through <= now &&
        now - data.through < 120000 &&
        data.scanned <= data.expected &&
        Array.isArray(data.rows) &&
        data.rows.length === forwardNames.length &&
        data.rows.every(
          (r, i) =>
            r?.name === forwardNames[i] &&
            [
              r.setups,
              r.pending,
              r.open,
              r.rejected,
              r.filtered,
              r.incomplete,
              r.closed,
              r.wins,
              r.days,
            ].every(count) &&
            r.wins <= r.closed &&
            r.filtered <= r.rejected &&
            r.closed + r.open + r.pending + r.incomplete + r.rejected === r.setups &&
            Number.isFinite(r.net) &&
            (r.pf === null || (Number.isFinite(r.pf) && r.pf >= 0)) &&
            (r.sharpe === null || (r.days >= 7 && Number.isFinite(r.sharpe))),
        )
      )
        return data;
    } catch {
      // The optional observer can be stopped or unavailable independently.
    }
  }
  function view() {
    allowed();
    const x: Desk = read('view'),
      now = Date.now();
    if (
      x.version !== 1 ||
      x.desk !== 'meme' ||
      x.mode !== 'paper' ||
      !Number.isSafeInteger(x.at) ||
      x.at > now ||
      now - x.at > 12000 ||
      !Array.isArray(x.symbols) ||
      !Array.isArray(x.positions) ||
      !Array.isArray(x.rows)
    )
      throw refused();
    return { ...x, quant: monitor(x.start, now), forward: forward(x.start, now), servedAt: now };
  }
  add('GET', '/api/paper/desks/meme', view);
  add('GET', '/api/paper/desks/meme/chart', (_, url) => {
    const x = view(),
      symbol = url.searchParams.get('symbol') ?? '',
      tf = url.searchParams.get('tf') ?? '';
    if (!/^[A-Z0-9]{1,24}USD$/.test(symbol) || !x.symbols.includes(symbol) || !frames.some((f) => f === tf))
      throw invalid();
    const row = x.rows.find((r) => r.symbol === symbol && r.tf === tf);
    if (!row) throw refused();
    const data = read(symbol + '-' + tf);
    if (
      data.symbol !== symbol ||
      data.tf !== tf ||
      !Array.isArray(data.bars) ||
      data.bars.length > 96 ||
      data.bars.at(-1)?.time + parseInt(tf, 10) * 60000 !== row.at
    )
      throw refused();
    return { at: data.at, symbol, tf, bars: data.bars };
  });
  // Authenticated trade role only. The API cannot route these commands to the ETH execution process.
  add('POST', '/api/paper/desks/meme/control', (_, __, body) => {
    const x = view(),
      { action, id } = body ?? {};
    if (
      !['pause', 'resume', 'close'].includes(action) ||
      (action === 'close'
        ? typeof id !== 'string' ||
          !/^[a-zA-Z0-9/ ._-]{1,128}$/.test(id) ||
          !x.positions.some((p) => p.id === id)
        : id !== undefined)
    )
      throw invalid();
    return sendControl(dir, action, id, refused);
  });
}

export function sendControl(dir: string, action: string, id: string | undefined, unavailable: () => Error) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: join(dir, 'controls.sock'),
        method: 'POST',
        path: '/' + action,
        headers: { 'x-position': id ?? '' },
      },
      (res) => {
        res.resume();
        if (res.statusCode === 200) resolve({ ok: true });
        else if (res.statusCode === 409)
          reject(Object.assign(Error('Paper state changed. Refresh and retry.'), { status: 409 }));
        else reject(unavailable());
      },
    );
    req.setTimeout(2000, () => req.destroy(unavailable()));
    req.on('error', () => reject(unavailable()));
    req.end();
  });
}
