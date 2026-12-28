# Breakout model (post of 28 Dec 2026): close beyond the prior N-bar high/low, volume vs its own
# N-bar average, exit on a close back through the level or after HOLD bars. Fills at the signal
# bar's close; taker both sides (11.8 bps) plus one full spread per round trip.
import json, sys, statistics as st
from collections import defaultdict
SYMS=['ETHUSD','BTCUSD','SOLUSD','ZECUSD','XMRUSD','VVVUSD','1000PEPEUSD','INITUSD','BLESSUSD','EVAAUSD','SKYAIUSD']
HOLD0=1788998400-0  # placeholder, replaced below
import calendar
HOLD0=calendar.timegm((2026,9,10,0,0,0))
P=json.load(open('products.json'))
FRAMES=[5,15,60,240,1440]; VOLS=[0,1.5,2.5]; N=20; HOLD=10
def load(sym):
    rows=[]
    for l in open(sym+'_1m.csv'):
        a=l.split(',')
        if len(a)<6: continue
        rows.append((int(a[0]),float(a[1]),float(a[2]),float(a[3]),float(a[4]),float(a[5])))
    return rows
def agg(rows,mins):
    step=mins*60; out=[]; cur=None
    for t,o,h,l,c,v in rows:
        k=t-t%step
        if cur and cur[0]==k:
            cur[2]=max(cur[2],h); cur[3]=min(cur[3],l); cur[4]=c; cur[5]+=v; cur[6]+=1
        else:
            if cur: out.append(cur)
            cur=[k,o,h,l,c,v,1]
    # drop the unfinished last bar and bars missing over 10% of their minutes
    return [b for b in out if b[6]>=0.9*mins]
def trades(bars,vol,sides=('long','short'),hold=HOLD,n=N,step=0):
    out=[]; i=n; L=len(bars)
    while i<L:
        w=bars[i-n:i]
        if bars[i][0]-w[0][0]>step*(n+3): i+=1; continue   # a gap inside the lookback
        hi=max(b[2] for b in w); lo=min(b[3] for b in w); av=sum(b[5] for b in w)/n
        c=bars[i][4]; side=None
        if c>hi: side='long'; lvl=hi
        elif c<lo: side='short'; lvl=lo
        if side is None or side not in sides or (vol and not(av>0 and bars[i][5]>=vol*av)): i+=1; continue
        j=i; ex=None
        while j+1<L and j-i<hold:
            j+=1; cj=bars[j][4]
            if (side=='long' and cj<lvl) or (side=='short' and cj>lvl): break
        if j==i: break
        ex=bars[j][4]; g=(ex/c-1)*1e4*(1 if side=='long' else -1)
        out.append((bars[i][0]+step,g,side,j-i)); i=j+1
    return out
def stats(tr,cost):
    if not tr: return None
    net=[g-cost for _,g,_,_ in tr]; n=len(net); wins=sum(1 for x in net if x>0)
    gp=sum(x for x in net if x>0); gl=-sum(x for x in net if x<0)
    days=defaultdict(float)
    for (t,g,_,_),x in zip(tr,net): days[t//86400]+=x
    best=sorted(days.values(),reverse=True)[:5]
    ts=sorted(t for t,_,_,_ in tr); mid=ts[n//2]
    h1=[x for (t,_,_,_),x in zip(tr,net) if t<mid]; h2=[x for (t,_,_,_),x in zip(tr,net) if t>=mid]
    return dict(n=n,gross=sum(g for _,g,_,_ in tr)/n,net=sum(net)/n,win=wins/n,pf=(gp/gl if gl else 9.99),h1=(sum(h1)/len(h1) if h1 else 0),h2=(sum(h2)/len(h2) if h2 else 0),nobest=(sum(net)-sum(best))/n,total=sum(net))
if __name__=='__main__':
    res={}; cache={}
    for sym in SYMS:
        rows=load(sym); cost=11.8+P.get(sym,{}).get('spread',1)
        for f in FRAMES:
            bars=agg(rows,f); cache[(sym,f)]=bars
            for v in VOLS:
                for sd in (('long','short'),('long',),('short',)):
                    tr=trades(bars,v,sd,step=f*60)
                    res[(sym,f,v,'+'.join(sd))]=(tr,cost)
    print('TRAINING (before 10 Sep 2026). Pooled over 11 markets; net = after 11.8 bps fees and the spread')
    print(f"{'frame':>6} {'vol':>4} {'side':>10} {'n':>6} {'win':>4} {'gross':>7} {'net':>7} {'PF':>5} {'h1':>6} {'h2':>6} {'w/o best5d':>10} {'mkts +':>6}")
    rank=[]
    for f in FRAMES:
        for v in VOLS:
            for sd in ('long+short','long','short'):
                pooled=[]; pos=0; per={}
                for sym in SYMS:
                    tr,cost=res[(sym,f,v,sd)]; tr=[x for x in tr if x[0]<HOLD0]
                    s=stats(tr,cost); per[sym]=s
                    if s and s['net']>0: pos+=1
                    pooled+=[(t,g-cost+11.8,side,h) for t,g,side,h in tr]   # carry each market's spread into gross
                s=stats(pooled,11.8)
                if not s: continue
                ok=s['n']>=100 and s['net']>0 and s['h1']>0 and s['h2']>0 and s['nobest']>0 and pos>=7
                rank.append((ok,s['net'],f,v,sd,s,pos,per))
                print(f"{f:>5}m {v:>4} {sd:>10} {s['n']:>6} {s['win']*100:>3.0f}% {s['gross']:>7.1f} {s['net']:>7.1f} {s['pf']:>5.2f} {s['h1']:>6.1f} {s['h2']:>6.1f} {s['nobest']:>10.1f} {pos:>4}/11 {'PASS' if ok else ''}")
    json.dump([(f,v,sd) for ok,_,f,v,sd,_,_,_ in rank if ok],open('breakout_pass.json','w'))
    import pickle; pickle.dump((res,),open('breakout_res.pkl','wb'))
