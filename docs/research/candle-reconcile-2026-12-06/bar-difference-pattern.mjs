import fs from 'node:fs';
const S=process.argv[2]; const W=JSON.parse(fs.readFileSync(S+'/windows.json','utf8'));
const TF={'15m':900,'1h':3600,'4h':14400}; const RESTART=Date.parse('2026-12-04T13:13:13Z'); const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function rest(sym,tf,a,b){ const r=await fetch(`https://api.india.delta.exchange/v2/history/candles?resolution=${tf}&symbol=${sym}&start=${a}&end=${b}`,{headers:{'User-Agent':'Mozilla/5.0'}}); const j=await r.json(); await sleep(150); return new Map((j.result||[]).map(c=>[c.time*1000,{o:+c.open,h:+c.high,l:+c.low,c:+c.close,v:+c.volume}])); }
const rows=[];
for (const w of W){ const post=w.bars.filter(b=>b[0]>=RESTART); if(!post.length) continue; const m=await rest(w.symbol,w.tf,post[0][0]/1000,post.at(-1)[0]/1000+TF[w.tf]);
  for (const [t,o,h,l,c,v] of post){ const r=m.get(t); if(!r) continue; rows.push({sym:w.symbol,tf:w.tf,t,end:t+TF[w.tf]*1000,o,h,l,c,v,r}); } }
const bp=(a,b)=>(a-b)/b*1e4; const eps=1e-4;
const dif=rows.filter(x=>Math.abs(bp(x.h,x.r.h))>eps||Math.abs(bp(x.l,x.r.l))>eps||Math.abs(bp(x.c,x.r.c))>eps);
console.log('post-restart bars', rows.length, '| differing', dif.length);
const vs=rows.filter(x=>Math.abs(x.v-x.r.v)/Math.max(1,x.r.v)>1e-6); console.log('volume differs', vs.length, '| bot volume SMALLER than REST in', vs.filter(x=>x.v<x.r.v).length, '(', (100*vs.filter(x=>x.v<x.r.v).length/vs.length).toFixed(0)+'%) | median shortfall %', (vs.map(x=>(x.r.v-x.v)/x.r.v*100).sort((a,b)=>a-b)[Math.floor(vs.length/2)]).toFixed(2));
const hi=rows.filter(x=>Math.abs(bp(x.h,x.r.h))>eps); console.log('high differs', hi.length, '| bot high LOWER than REST in', hi.filter(x=>x.h<x.r.h).length);
const lo=rows.filter(x=>Math.abs(bp(x.l,x.r.l))>eps); console.log('low differs', lo.length, '| bot low HIGHER than REST in', lo.filter(x=>x.l>x.r.l).length);
const cl=rows.filter(x=>Math.abs(bp(x.c,x.r.c))>eps); const mag=cl.map(x=>Math.abs(bp(x.c,x.r.c))).sort((a,b)=>a-b); console.log('close differs', cl.length, '| size bps p50', mag[Math.floor(mag.length*.5)]?.toFixed(1), 'p90', mag[Math.floor(mag.length*.9)]?.toFixed(1), 'max', mag.at(-1)?.toFixed(0));
const byMin={}; for (const x of rows){ const mm=new Date(x.end).getUTCMinutes(); const k=x.tf==='15m'?`:${String(mm).padStart(2,'0')}`:'top-of-hour'; (byMin[k] ??= {n:0,d:0}); byMin[k].n++; if(dif.includes(x)) byMin[k].d++; }
console.log('share of bars differing by bar-end minute:', Object.entries(byMin).map(([k,v])=>`${k} ${(100*v.d/v.n).toFixed(0)}% (${v.d}/${v.n})`).join(' | '));
const byTf={}; for (const x of rows){ (byTf[x.tf] ??= {n:0,d:0}); byTf[x.tf].n++; if(dif.includes(x)) byTf[x.tf].d++; } console.log('by tf:', Object.entries(byTf).map(([k,v])=>`${k} ${(100*v.d/v.n).toFixed(0)}% (${v.d}/${v.n})`).join(' | '));
const byHr={}; for (const x of dif){ const h=new Date(x.end).getUTCHours(); byHr[h]=(byHr[h]||0)+1 } console.log('differing bars by UTC hour of bar end:', JSON.stringify(byHr));
console.log('\nexamples (ETHUSD 15m):'); for (const x of dif.filter(x=>x.sym==='ETHUSD').slice(0,6)) console.log(new Date(x.end).toISOString().slice(5,16), 'bot O/H/L/C', x.o,x.h,x.l,x.c,'vol',x.v,'| REST', x.r.o,x.r.h,x.r.l,x.r.c,'vol',x.r.v);
