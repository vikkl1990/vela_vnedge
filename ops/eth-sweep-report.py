"""Private, read-only ETH scanner diagnostics. Run on the generated CSV directory."""
from pathlib import Path
import csv
import json
import sys
from datetime import datetime, timezone


def render(folder):
    def rows(name):
        with (folder / name).open(encoding='utf8', newline='') as f:
            yield from csv.DictReader(f)

    meta = json.loads((folder / 'results.json').read_text())['summary']
    columns = ['window', 'variant', 'stress', 'scanner', 'tf', 'side', 'status', 'signals',
               'scannerClosed', 'scannerWR', 'scannerNet', 'closed', 'wr', 'net', 'delta',
               'fees', 'sl', 'winnersCut', 'winnersLost', 'gaps', 'open', 'additional', 'displaced']
    data = []
    for file in ('timeframes.csv', 'scanner-direction.csv'):
        for r in rows(file):
            data.append([r[k] if i < 7 else float(r[k]) if r[k] else None for i, k in enumerate(columns)])
    for k in ('start', 'validationAt', 'end'):
        if meta.get(k):
            meta[k] = datetime.fromtimestamp(meta[k] / 1000, timezone.utc).strftime('%d %b %H:%M')
    meta['assignments'] = len({(r[3], r[4]) for r in data if r[3] != 'All'})
    blob = json.dumps([meta, data], separators=(',', ':'), allow_nan=False).replace('<', r'\u003c')
    return PAGE.replace('/*DATA*/', blob)


PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'">
<title>ETH Paper · Scanner review</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#09111a;color:#edf3fc;font:14px/1.48 system-ui,sans-serif;font-variant-numeric:tabular-nums}main{margin:auto;padding:26px;width:min(100%,1640px)}
header,nav,.controls,.stats{display:flex;gap:12px;flex-wrap:wrap;align-items:center}header{justify-content:space-between}h1{font-weight:650;letter-spacing:-.04em;font-size:clamp(26px,3vw,40px);margin:4px 0}p,small,label{color:#a9b8c9}small{display:block}b,a,.up{color:#63dfc7}.down{color:#ff969c}
.stats{margin:16px 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr))}
.stats div,select,input,.sheet{border:1px solid #253448;background:#101c29;color:inherit;border-radius:9px;padding:12px}
.stats strong{display:block;font-size:23px;font-weight:550}select,input{display:block;margin-top:5px;font-size:14px;background:#142334;max-width:100%;padding:9px}
.sheet{padding:0;overflow:auto;max-height:64vh}table{width:100%;font-size:13px;border-collapse:collapse}th,td{text-align:right;padding:10px;white-space:nowrap;border-bottom:1px solid #223144}th{position:sticky;top:0;color:#c3d5e9;background:#1a2a3c;font-weight:500;z-index:1}td:first-child,th:first-child{text-align:left;position:sticky;left:0;white-space:normal;overflow-wrap:anywhere;min-width:170px;max-width:250px;background:#122233}th:first-child{z-index:2;background:#1a2a3c}
tr:hover td{background:#1b3042}.muted{color:#adbdcc}#notice{color:#ebc082}a{text-decoration:none}nav{margin-top:18px}label{min-width:0}
@media(max-width:600px){main{padding:12px}.stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:7px}.stats strong{font-size:18px}.controls{display:grid;grid-template-columns:1fr 1fr}select,input{width:100%}td:first-child,th:first-child{min-width:128px;max-width:132px}td,th{font-size:12px;padding:8px}}
</style></head><body><main>
<header><div><b>VN EDGE &nbsp; / &nbsp; ETHUSD PAPER &nbsp; / &nbsp; RESEARCH</b><h1>Scanner comparison</h1></div><a href="https://vnedge.129-225-94-85.sslip.io/eth-scalping/scanners">Open live scanner directory ↗</a></header>
<small id="coverage"></small><p id="notice"></p>
<div class="controls">
<label>Test period<select id="period"></select></label><label>Policy<select id="policy"></select></label>
<label>Execution<select id="stress"><option value="false">Recorded delay</option><option value="true">+3 s and 5 bps</option></select></label>
<label>Timeframe<select id="frame"></select></label><label>Direction<select id="side"></select></label>
<label>Scanner ID<input type="search" placeholder="Search all scanners" id="find"></label></div>
<div class="stats" id="stats"></div>
<p id="note"></p><div class="sheet"><table><thead><tr><th>Scanner · TF · side</th><th>Signals</th><th>Base N</th><th>Base WR</th><th>Base net</th><th>Test N</th><th>Test WR</th><th>Test net</th><th>Net Δ</th><th>Fees</th><th>SL</th><th>Trimmed</th><th>Turned red</th><th>Gaps</th><th>Open</th><th>Added</th><th>Displaced</th></tr></thead><tbody id="rows"></tbody></table></div>
<p id="count"></p><small>Net values in USD include fees and funding. WR counts closed trades with positive net. Dashes indicate no closed sample or an unresolved path. Trimmed counts matched winners with lower returns. Turned red includes break-even. Added and displaced trades change the sample. Open trades have no realized closing result.</small>
<nav><a href="scanner-direction.csv">Scanner data</a><a href="release.csv">Evidence checks</a><a href="path-gaps.csv">Missing exits</a><a href="live-fills.csv">Verified Paper fills</a><a href="live-hour.csv">Latest scanner runs</a></nav>
</main><script>
const [meta,data]=/*DATA*/;
const el=id=>document.getElementById(id),unique=i=>[...new Set(data.map(r=>r[i]))];
const labels={continuous:'Full replay',validation:'Later validation',followed:'Matched entry hours','late restart':'Second half','common hours':'Within matched hours','late common hours':'Later matched hours',scanner:'Scanner only',sweep:'Liquidity sweep',winner:'Winner protection',capital:'Capital reserve','sweep+winner+capital':'All three'};
const options=(id,items)=>items.forEach(x=>el(id).add(new Option(labels[x]||x.replaceAll('+',' + '),x)));
options('period',unique(0));options('policy',unique(1));options('frame',unique(4));options('side',unique(5));
el('policy').value='sweep+winner+capital';
if(meta.validationAt)el('period').value='validation';
el('coverage').textContent=meta.start+' – '+meta.end+' UTC · '+(unique(3).length-1)+' scanners · '+meta.assignments+' assignments · '+meta.signals.toLocaleString()+' signals';
el('notice').textContent=meta.ready+' of '+meta.checks+' source, policy and direction checks passed. Simulations only.';
const money=x=>x==null?'—':(x<0?'−':'')+'$'+Math.abs(x).toFixed(2),pct=x=>x==null?'—':x.toFixed(2)+'%';
function render(){
 const [windowName,v,s,tf,side,search]=['period','policy','stress','frame','side','find'].map(id=>el(id).value);
 const selected=data.filter(r=>r[0]===windowName&&r[1]===v&&r[2]===s);
 const total=selected.find(r=>r[3]==='All'&&r[4]===tf&&r[5]===side);
 const rows=selected.filter(r=>r[3]!=='All'&&(tf==='All'||r[4]===tf)&&(side==='All'||r[5]===side)&&r[3].includes(search.trim().toLowerCase().replaceAll(' ','-')));
 const holder=el('stats');holder.replaceChildren();
 for(const [title,value] of [['Base WR',pct(total[9])],['Base net',money(total[10])],['Test WR',pct(total[12])],['Test net',money(total[13])],['Net change',money(total[14])],['Trimmed winners',total[17]??'—']]){
  const card=document.createElement('div'),label=document.createElement('small'),amount=document.createElement('strong');
  label.textContent=title;amount.textContent=value;card.append(label,amount);holder.append(card);
 }
 const notes={continuous:'One chronological account. Recorded scanner outcomes remain in place when protection lacks evidence.',validation:'Fresh account state at '+meta.validationAt+' UTC. Later signals only. The window overlaps the full replay.',followed:'Matched entry hours with hourly account resets. Unchanged trades are followed to the last receipt or cutoff. This is a diagnostic only.','late restart':'One continuous account restarted from recorded balances at the model split.'};
 el('note').textContent=(total[6]!=='complete'?'Incomplete account path. Test totals withheld. ':'')+(notes[windowName]||'Independent hourly resets. Trades still open at the hourly cutoff are excluded from WR and net.')+' Cards cover all scanners for this frame and direction. Search narrows the table.';
 const body=el('rows');body.replaceChildren();
 for(const r of rows){
  const tr=body.insertRow(),name=tr.insertCell(),sub=document.createElement('small');
  name.textContent=r[3];sub.textContent=r[4]+' · '+r[5];name.append(sub);
  for(let i=7;i<r.length;i++){
   const cell=tr.insertCell();cell.textContent=[9,12].includes(i)?pct(r[i]):[10,13,14,15].includes(i)?money(r[i]):r[i]??'—';
   if([10,13,14].includes(i)&&r[i]!=null)cell.className=r[i]>0?'up':r[i]<0?'down':'muted';
  }
 }
 el('count').textContent=rows.length+' scanner and direction rows · '+rows.filter(r=>!r[7]).length+' with no signals';
}
document.querySelectorAll('select,input').forEach(c=>c.addEventListener('input',render));render()
</script></body></html>"""


if __name__ == '__main__':
    folder = Path(sys.argv[1])
    (folder / 'ETH-Scanners.html').write_text(render(folder), encoding='utf8')
