import { lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import type { RouteAdder } from '../api/extensions.ts';
import { frames, type Desk } from '../../../shared/meme.ts';

const refused = () => Object.assign(Error('Meme Paper service unavailable or stale'), { status: 503 });
const invalid = () => Object.assign(Error('Invalid Meme Paper request'), { status: 400 });
export function registerMeme(add: RouteAdder, allowed: () => unknown, dir = '/run/vnedge-meme-paper') {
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
    return { ...x, servedAt: now };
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
    return data;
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
            reject(Object.assign(Error('Position no longer open'), { status: 409 }));
          else reject(refused());
        },
      );
      req.setTimeout(2000, () => req.destroy(refused()));
      req.on('error', () => reject(refused()));
      req.end();
    });
  });
}
