"""Build a private local navigator from the inventoried publications and Vela output."""
from collections import Counter, defaultdict
import csv
import json
from pathlib import Path
import sys

out = Path(sys.argv[1])


def read(name):
    with (out / (name + ".csv")).open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


data = [read("willy-directions"), read("zeiierman"), read("playbook")]
by_id = defaultdict(list)
for r in read("vela-runs"):
    by_id[r["publication"]].append(r)
for author in data[:2]:
    for row in author:
        runs = by_id[row["publication"]]
        row["runs"] = runs
        row["passed"] = sum(r["status"] == "ran" for r in runs)
        row["errors"] = sum(r["status"] == "error" for r in runs)
        if row["status"] in ("Removed", "Restricted"):
            assert not runs
assert len(set(r["publication"] for r in data[0])) == 52
assert len(set(r["publication"] for r in data[1])) == 243
assert all(not x["errors"] for x in data[0]+data[1] if x["status"] == "Local study")
for author in data[:2]:
    print(Counter(r["status"] for item in author for r in item["runs"]))
html = """<!doctype html><html lang="en"><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ETH Paper · Scanner review</title>
<style>
:root{color-scheme:dark;font:15px/1.5 system-ui;background:#0b111b;color:#e8effb}
*{box-sizing:border-box}body{margin:auto;max-width:1160px;padding:clamp(12px,3vw,36px)}
h1{font-size:clamp(24px,4vw,36px);letter-spacing:-.04em;margin:3px 0}p{margin:4px 0 14px;color:#afc0d3}
b,small{color:#72dec9}a{color:#96caff}header,nav,section{display:flex;flex-wrap:wrap;align-items:center;gap:9px}header{justify-content:space-between}
nav{margin:20px 0 12px}button,select,input{background:#17263b;color:inherit;border:1px solid #324358;padding:9px 13px;border-radius:8px;font:inherit;max-width:100%}
button{cursor:pointer}button[aria-pressed=true]{background:#9cead9;color:#082923}input{flex:1 1 240px;min-width:0}
#rows{margin-top:14px}details{background:#121e2e;border:1px solid #253650;margin-bottom:8px;border-radius:10px;overflow-wrap:anywhere}summary{cursor:pointer;padding:13px 16px}summary span{display:inline-block;color:#a3bddc;font-size:13px;margin-left:9px}
article{border-top:1px solid #2a394d;padding:16px}aside{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(265px,100%),1fr));gap:10px;margin:0 0 12px}
aside div{background:#0c1623;border-radius:7px;padding:12px}
aside div:nth-child(2) b,.warn{color:#ffae89}
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 14px}dd{margin:0}dt{color:#9eb6d5}
.report{padding:6px 0;font-variant-numeric:tabular-nums;border-top:1px solid #28394e;font-size:13px}small{letter-spacing:.1em}
@media(max-width:500px){summary span{display:block;margin:3px 0 0}dl{grid-template-columns:1fr}button{padding:8px}dd{margin-bottom:6px}}
</style>
<header><small>ETHUSD &nbsp; / &nbsp; PAPER RESEARCH &nbsp; / &nbsp; 22 DEC 2026</small><a href="vela-runs.csv">Worker results ↓</a></header>
<h1>Scanner review</h1>
<p>Open a publication for directional rules and Vela checks. A completed run shows compatibility. It does not certify the signal or authorize a trade.</p>
<nav><button>Willy</button><button>Zeiierman</button><button>Exit study</button></nav>
<section><input type="search" placeholder="Find a scanner" aria-label="Find a scanner"><select aria-label="Filter rows"></select><b id="count" aria-live="polite"></b></section>
<p id="note"></p><div id="rows"></div>
<script>
const data=__DATA__, get=s=>document.querySelector(s),search=get('input'),filter=get('select'),rows=get('#rows')
let tab=0
const safe=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const money=x=>x===''?'—':(+x).toLocaleString('en-US',{style:'currency',currency:'USD'})
const pct=x=>x===''?'—':(+x).toFixed(2)+'%'
function show(x){
 if(tab===2){
 const pair=(w,n)=>pct(w)+' · '+money(n)
 return '<details><summary>'+safe(x.scanner)+' · '+safe(x.tf)+' · '+safe(x.side)+'<span>'+x.matched+' matched / '+x.closed+' closed · '+money(x.scannerNet)+' → '+money(x.splitNet)+'</span></summary><article><dl><dt>All closed</dt><dd>'+pair(x.allWR,x.allNet)+'</dd><dt>Matched scanner</dt><dd>'+pair(x.scannerWR,x.scannerNet)+'</dd><dt>40 / 40 / 20</dt><dd>'+pair(x.splitWR,x.splitNet)+'</dd><dt>Stress</dt><dd>'+pair(x.stressWR,x.stressNet)+'</dd><dt>Changed</dt><dd>'+x.changed+' · '+x.winnersCut+' smaller winners · '+x.lossToWin+' losses turned positive</dd></dl></article></details>'
 }
 const result=x.runs.map(r=>'<div class="report">'+safe(r.tf)+' · '+safe(r.scanner)+' · '+(r.status==='ran'?r.bars+' bars · '+r.alerts+' alerts · '+r.long+' long · '+r.short+' short · '+r.exits+' exit events':'<span class="warn">'+safe(r.error)+'</span>')+'</div>').join('')
 return '<details><summary>'+safe(x.name)+'<span>'+safe(x.role||x.status)+'</span><span class="'+(x.errors?'warn':'')+'">'+(x.runs.length?x.passed+'/'+x.runs.length+' ran':safe(x.access))+'</span></summary><article>'+
 (x.long?'<aside><div><b>Long / bullish</b><br>'+safe(x.long)+'</div><div><b>Short / bearish</b><br>'+safe(x.short)+'</div></aside><dl><dt>Entry</dt><dd>'+safe(x.entry)+'</dd><dt>Exit</dt><dd>'+safe(x.exits)+'</dd><dt>Timing</dt><dd>'+safe(x.timing)+'</dd></dl>':'')+
 '<p>'+safe(x.status)+' · <a rel="noreferrer" target="_blank" href="'+safe(x.url)+'">Author publication</a> · v'+safe(x.version)+'</p>'+result+'</article></details>'
}
function render(){
 const q=search.value.toLowerCase().trim(),f=filter.value
 const a=data[tab].filter(x=>(!q||[x.name,x.scanner,x.localId,x.reviewId,x.publication,x.side,x.tf,x.entry].join(' ').toLowerCase().includes(q))&&(!f||[x.role,x.status,x.tf].includes(f)||(f==='Errors'&&x.errors)||(f==='Matched'&&+x.matched)))
 get('#count').textContent=a.length+' of '+data[tab].length
 rows.innerHTML=a.map(show).join('')||'<p>No matching rows.</p>'
}
function select(t){
 tab=t;search.value=''
 document.querySelectorAll('button').forEach((b,i)=>b.setAttribute('aria-pressed',i===t))
 filter.innerHTML='<option value="">All</option>'+[...new Set(data[t].map(x=>[x.role,x.status,x.tf][t])),t===2?'Matched':'Errors'].map(v=>'<option>'+safe(v)+'</option>').join('')
 get('#note').innerHTML=['52 publications · 49 runnable sources with variants · Two restricted and one removed.','The five new studies are chart context only. Restricted and removed studies stay outside the library. ML RSI remains held.','Fixed entries and stops · After fees · Shared print volume · 3 s and 5 bp stress on new clips · Empty cells have no verified outcome. <a href="entry-groups.csv">Entry results ↓</a>'][t]
 render()
}
document.querySelectorAll('button').forEach((b,i)=>b.onclick=()=>select(i))
search.oninput=filter.onchange=render;select(0)
</script></html>"""
(out / "ETH-scanners.html").write_text(
    html.replace("__DATA__", json.dumps(data).replace("<", r"\u003c")), encoding="utf-8"
)
