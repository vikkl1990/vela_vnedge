// Read-only: turn the replay archive into one row per second for ETHUSD.
// t, bid, ask, bidSize, askSize (last quote in the second), buyVol, sellVol, trades
const fs = require('fs'), zlib = require('zlib'), readline = require('readline'), path = require('path');
const dir = '/opt/vnedge/data/replay';
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson.gz')).sort();
const out = fs.createWriteStream('/tmp/eth_book_1s.csv');
let cur = null, last = null, rows = 0, sample = 0, bad = 0;
const flush = () => { if (cur) { out.write([cur.t, cur.bid, cur.ask, cur.bs, cur.as, cur.bv, cur.sv, cur.n].join(',') + '\n'); rows++; } };
const at = (sec) => { if (!cur || cur.t !== sec) { flush(); cur = { t: sec, bid: last?.bid ?? '', ask: last?.ask ?? '', bs: last?.bs ?? '', as: last?.as ?? '', bv: 0, sv: 0, n: 0 }; } };
(async () => {
  let i = 0;
  for (const f of files) {
    i++;
    try {
      const rl = readline.createInterface({ input: fs.createReadStream(path.join(dir, f)).pipe(zlib.createGunzip()) });
      for await (const line of rl) {
        if (line.indexOf('"symbol":"ETHUSD"') < 0) continue;
        const q = line.indexOf('"kind":"quote"') >= 0, tr = !q && line.indexOf('"kind":"trade"') >= 0;
        if (!q && !tr) continue;
        let e; try { e = JSON.parse(line); } catch { bad++; continue; }
        const p = e.payload || {};
        const sec = Math.floor((e.receivedAt || 0) / 1000);
        if (!sec || (cur && sec < cur.t)) continue;
        at(sec);
        if (q) { last = { bid: p.bestBid, ask: p.bestAsk, bs: p.bidSize, as: p.askSize }; cur.bid = p.bestBid; cur.ask = p.bestAsk; cur.bs = p.bidSize; cur.as = p.askSize; }
        else {
          if (sample < 3) { console.error('TRADE', JSON.stringify(p).slice(0, 300)); sample++; }
          const size = Number(p.size ?? p.qty ?? p.quantity ?? 0);
          const side = p.aggressor ?? p.side ?? p.buyerRole ?? p.buyer_role ?? p.takerSide ?? '';
          const buy = side === 'buy' || side === 'taker' || side === 'buyer';
          const sell = side === 'sell' || side === 'maker' || side === 'seller';
          if (buy) cur.bv += size; else if (sell) cur.sv += size;
          cur.n++;
        }
      }
    } catch (err) { console.error('skip', f, String(err).slice(0, 80)); }
    if (i % 2000 === 0) console.error(new Date().toISOString(), i, '/', files.length, 'rows', rows);
  }
  flush(); out.end(); console.error('DONE files', files.length, 'rows', rows, 'bad', bad);
})();
