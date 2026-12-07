import fs from 'node:fs';
const S=process.argv[2];
const d=JSON.parse(fs.readFileSync(S+'/receipt-candles.json','utf8'));
const TF={'15m':900,'1h':3600,'4h':14400};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const res=[]; let fail=0;
for (const x of d){
  const s=x.bt/1000, e=s+TF[x.tf]*2;
  const url=`https://api.india.delta.exchange/v2/history/candles?resolution=${x.tf}&symbol=${x.symbol}&start=${s}&end=${e}`;
  try{ const r=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0','Accept':'application/json'}}); const j=await r.json(); const c=(j.result||[]).find(k=>k.time===s); if(!c){fail++; res.push({...x,missing:true}); continue}
    res.push({...x, rest:{o:+c.open,h:+c.high,l:+c.low,c:+c.close,v:+c.volume}}); }catch(e){ fail++; res.push({...x,missing:true}) }
  await sleep(120);
}
fs.writeFileSync(S+'/rest-compare.json', JSON.stringify(res));
const ok=res.filter(r=>r.rest); console.log('compared',ok.length,'of',res.length,'(missing/failed',res.length-ok.length+')');
const bps=(a,b)=>Math.abs(a-b)/b*1e4;
const stat=(name,f)=>{ const v=ok.map(f); const diff=v.filter(x=>x>0.0001); const s=[...v].sort((a,b)=>a-b); console.log(name.padEnd(8),'differs on',diff.length,'of',v.length,`(${(100*diff.length/v.length).toFixed(0)}%)`,'| p50',s[Math.floor(s.length*.5)].toFixed(2),'p90',s[Math.floor(s.length*.9)].toFixed(2),'max',s[s.length-1].toFixed(1)); };
console.log('\nbar as the scanner saw it vs final REST bar (difference in bps; volume in %)');
stat('open',r=>bps(r.o,r.rest.o)); stat('high',r=>bps(r.h,r.rest.h)); stat('low',r=>bps(r.l,r.rest.l)); stat('close',r=>bps(r.c,r.rest.c)); stat('volume%',r=>Math.abs(r.v-r.rest.v)/Math.max(1,r.rest.v)*100);
const anyOHLC=ok.filter(r=>bps(r.h,r.rest.h)>0.0001||bps(r.l,r.rest.l)>0.0001||bps(r.c,r.rest.c)>0.0001||bps(r.o,r.rest.o)>0.0001);
console.log('\nbars with ANY OHLC difference:', anyOHLC.length, 'of', ok.length);
const big=ok.filter(r=>bps(r.c,r.rest.c)>1).length; console.log('close differs by more than 1 bps:', big, '| more than 5 bps:', ok.filter(r=>bps(r.c,r.rest.c)>5).length);
const byTf={}; ok.forEach(r=>{ (byTf[r.tf] ??= {n:0,d:0}); byTf[r.tf].n++; if(bps(r.h,r.rest.h)>0.0001||bps(r.l,r.rest.l)>0.0001||bps(r.c,r.rest.c)>0.0001) byTf[r.tf].d++; }); console.log('by tf (bars differing/total):', JSON.stringify(byTf));
console.log('\nworst 6 by close difference:'); for (const r of [...ok].sort((a,b)=>bps(b.c,b.rest.c)-bps(a.c,a.rest.c)).slice(0,6)) console.log(r.symbol.padEnd(11), r.tf.padEnd(4), new Date(r.bt).toISOString().slice(5,16), 'scanner close', r.c, 'REST close', r.rest.c, bps(r.c,r.rest.c).toFixed(1)+'bps | high', r.h, r.rest.h, '| low', r.l, r.rest.l);
