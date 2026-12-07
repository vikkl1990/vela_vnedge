import fs from 'node:fs';
const S=process.argv[2]; const W=JSON.parse(fs.readFileSync(S+'/windows.json','utf8'));
const TF={'15m':900,'1h':3600,'4h':14400}; const RESTART=Date.parse('2026-12-04T13:13:13Z');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function rest(sym,tf,startS,endS){ const out=[]; const step=TF[tf]*1500; for(let s=startS;s<endS;s+=step){ const e=Math.min(endS,s+step); const r=await fetch(`https://api.india.delta.exchange/v2/history/candles?resolution=${tf}&symbol=${sym}&start=${s}&end=${e}`,{headers:{'User-Agent':'Mozilla/5.0'}}); const j=await r.json(); out.push(...(j.result||[])); await sleep(150);} return new Map(out.map(c=>[c.time*1000,{o:+c.open,h:+c.high,l:+c.low,c:+c.close,v:+c.volume}])); }
const bp=(a,b)=>b? Math.abs(a-b)/b*1e4:0;
const agg={pre:{n:0,any:0,close:0,hi:0,lo:0,vol:0,missing:0}, post:{n:0,any:0,close:0,hi:0,lo:0,vol:0,missing:0}}; const per=[]; const eps=1e-4;
for (const w of W){ const first=w.bars[0][0], last=w.bars.at(-1)[0];
  const m=await rest(w.symbol,w.tf,first/1000,last/1000+TF[w.tf]); let a={n:0,any:0,close:0};
  for (const [t,o,h,l,c,v] of w.bars){ const g=t<RESTART?agg.pre:agg.post; g.n++; const r=m.get(t); if(!r){g.missing++; continue}
    const dc=bp(c,r.c)>eps, dh=bp(h,r.h)>eps, dl=bp(l,r.l)>eps, d_o=bp(o,r.o)>eps, dv=Math.abs(v-r.v)/Math.max(1,r.v)>1e-6; if(dc)g.close++; if(dh)g.hi++; if(dl)g.lo++; if(dv)g.vol++; if(dc||dh||dl||d_o) {g.any++; a.any++} a.n++; if(dc) a.close++; }
  per.push(`${w.symbol.padEnd(10)} ${w.tf.padEnd(4)} bars ${a.n} OHLC-differing ${a.any} (${(100*a.any/Math.max(1,a.n)).toFixed(1)}%) close-differing ${a.close}`); }
console.log(per.join('\n'));
for (const [k,g] of Object.entries(agg)) console.log(`\n${k==='pre'?'bars BEFORE the 4 Dec restart (REST-backfilled at startup)':'bars AFTER the restart (built from the websocket at runtime)'}:\n  bars ${g.n} | not found in REST ${g.missing} | any OHLC differs ${g.any} (${(100*g.any/Math.max(1,g.n)).toFixed(1)}%) | close differs ${g.close} (${(100*g.close/Math.max(1,g.n)).toFixed(1)}%) | high ${g.hi} | low ${g.lo} | volume ${g.vol}`);
