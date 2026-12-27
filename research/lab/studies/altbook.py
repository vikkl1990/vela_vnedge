"""The same order-book and momentum readings on the other markets the engine records. Mid-to-mid, before fees."""
import os
import csv, math, collections, sys
ROOT = os.environ.get('LAB_STUDY_DATA', './').rstrip('/') + '/chartfix/'
data=collections.defaultdict(dict)
with open(ROOT+'alt_book_1s.csv') as f:
    for r in csv.reader(f):
        if not r[2] or not r[3] or not r[4] or not r[5]: continue
        try: data[r[0]][int(r[1])]=(float(r[2]),float(r[3]),float(r[4]),float(r[5]))
        except ValueError: pass
def tstat(by):
    v=list(by.values()); n=len(v)
    if n<10: return 0.0
    m=sum(v)/n; sd=math.sqrt(sum((a-m)**2 for a in v)/(n-1)); return m/(sd/math.sqrt(n)) if sd else 0.0
out=[]
for sym,rows in data.items():
    ts=sorted(rows)
    if len(ts)<20000: continue
    T0,T1=ts[0],ts[-1]; gaps=sorted(b-a for a,b in zip(ts,ts[1:])); step=gaps[len(gaps)//2]
    mid={}; imb={}; spr=[]
    for t in ts:
        b,a,bs,as_=rows[t]
        if not (a>b>0): continue
        mid[t]=(a+b)/2; imb[t]=(bs-as_)/(bs+as_) if bs+as_>0 else 0; spr.append((a-b)/mid[t]*1e4)
    if len(spr)<20000: continue
    spr.sort(); spread=spr[len(spr)//2]
    def near(t,tol):
        for k in range(0,tol+1):
            if t+k in mid: return mid[t+k]
        return None
    tol=max(2,int(step*2))
    split=T0+(T1-T0)*2//3
    # per quote: forward mid at 60 s and 600 s; past 60 s move
    res={(p,k):[collections.defaultdict(float),0,0.0] for p in (0,1) for k in ('book60','book600','mom60','mom600')}
    vol=[]
    tt=[t for t in ts if t in mid]
    for t in tt[::2]:
        m0=mid[t]; f60=near(t+60,tol); f600=near(t+600,tol); p60=near(t-60,tol)
        if not f60 or not f600 or not p60: continue
        r60=(f60/m0-1)*1e4; r600=(f600/m0-1)*1e4; past=(m0/p60-1)*1e4
        vol.append(abs(r60))
        part=1 if t>=split else 0; h=t//3600
        i=imb[t]
        if abs(i)>0.5:
            s=1 if i>0 else -1
            for k,r in (('book60',r60),('book600',r600)):
                a=res[(part,k)]; a[0][h]+=r*s; a[1]+=1; a[2]+=r*s
        if abs(past)>max(3*spread,5):
            s=1 if past>0 else -1
            for k,r in (('mom60',r60),('mom600',r600)):
                a=res[(part,k)]; a[0][h]+=r*s; a[1]+=1; a[2]+=r*s
    if len(vol)<5000: continue
    vol.sort()
    row={'sym':sym,'days':(T1-T0)/86400,'step':step,'spread':spread,'move60':vol[len(vol)//2],'move60_p90':vol[int(len(vol)*.9)]}
    for (p,k),(by,n,s) in res.items():
        row[f'{k}_{p}']=(n,(s/n if n else 0.0),tstat(by))
    out.append(row)
out.sort(key=lambda r:-r['spread'])
print(f'{"market":12s} {"days":>4s} {"quote every":>11s} {"spread":>7s} {"typical 1-min move":>18s} | follow the heavy side of the book: 1 min, 10 min (train -> holdout) | follow a sharp 1-min move: 1 min, 10 min (train -> holdout)')
f=lambda x: f'{x[1]:+6.2f}({x[2]:+4.1f},n{x[0]:5d})'
for r in out:
    print(f'{r["sym"]:12s} {r["days"]:4.1f} {r["step"]:9d} s {r["spread"]:7.2f} {r["move60"]:8.2f} / {r["move60_p90"]:6.2f} | {f(r["book60_0"])} -> {f(r["book60_1"])} ; {f(r["book600_0"])} -> {f(r["book600_1"])} | {f(r["mom60_0"])} -> {f(r["mom60_1"])} ; {f(r["mom600_0"])} -> {f(r["mom600_1"])}')
import json; json.dump(out,open(ROOT+'altbook.json','w'))
