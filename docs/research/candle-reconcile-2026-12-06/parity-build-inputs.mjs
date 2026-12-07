import fs from 'node:fs';
const S=process.argv[2]; const W=JSON.parse(fs.readFileSync(S+'/review/windows.json','utf8'));
const TF={'15m':900,'1h':3600,'4h':14400}; const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const pick=[['ETHUSD','15m'],['SOLUSD','15m'],['SOLUSD','1h'],['XRPUSD','15m']];
for (const [sym,tf] of pick){ const w=W.find(x=>x.symbol===sym&&x.tf===tf); if(!w){console.log('no window',sym,tf);continue}
  const pj=await (await fetch(`https://api.india.delta.exchange/v2/products/${sym}`,{headers:{'User-Agent':'Mozilla/5.0'}})).json(); const tick=Number(pj.result?.tick_size ?? 0.01);
  const first=w.bars[0][0], last=w.bars.at(-1)[0]; const out=[]; const step=TF[tf]*1500;
  for(let s=first/1000; s<=last/1000; s+=step){ const e=Math.min(last/1000+TF[tf], s+step); const j=await (await fetch(`https://api.india.delta.exchange/v2/history/candles?resolution=${tf}&symbol=${sym}&start=${s}&end=${e}`,{headers:{'User-Agent':'Mozilla/5.0'}})).json(); out.push(...(j.result||[])); await sleep(150); }
  const m=new Map(out.map(c=>[c.time*1000,c])); const restBars=w.bars.map(b=>{const c=m.get(b[0]); return c?{time:b[0],open:+c.open,high:+c.high,low:+c.low,close:+c.close,volume:+c.volume}:{time:b[0],open:b[1],high:b[2],low:b[3],close:b[4],volume:b[5]}});
  const botBars=w.bars.map(b=>({time:b[0],open:b[1],high:b[2],low:b[3],close:b[4],volume:b[5]}));
  const key=`${sym}-${tf}`; fs.writeFileSync(`${S}/parity/${key}-bot.json`, JSON.stringify({symbol:sym,tf,tick,bars:botBars})); fs.writeFileSync(`${S}/parity/${key}-rest.json`, JSON.stringify({symbol:sym,tf,tick,bars:restBars}));
  const diff=botBars.filter((b,i)=>b.high!==restBars[i].high||b.low!==restBars[i].low||b.close!==restBars[i].close).length; console.log(key,'tick',tick,'bars',botBars.length,'bars differing',diff); }
