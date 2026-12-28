import pickle
from breakout import *
res,=pickle.load(open('breakout_res.pkl','rb'))
f,v,sd=240,2.5,'long'
print(f"{'market':>12} | train n  win   net   total | holdout n  win   net   total")
pt=[];ph=[]
for sym in SYMS:
    tr,cost=res[(sym,f,v,sd)]
    a=[x for x in tr if x[0]<HOLD0]; b=[x for x in tr if x[0]>=HOLD0]
    sa=stats(a,cost); sb=stats(b,cost)
    pt+=[(t,g-cost+11.8,s,h) for t,g,s,h in a]; ph+=[(t,g-cost+11.8,s,h) for t,g,s,h in b]
    fm=lambda s: f"{s['n']:>4} {s['win']*100:>4.0f}% {s['net']:>6.0f} {s['total']:>7.0f}" if s else "   0"
    print(f"{sym:>12} | {fm(sa)} | {fm(sb)}")
for name,p in (('TRAIN',pt),('HOLDOUT',ph)):
    s=stats(p,11.8); print(name,{k:(round(x,2) if isinstance(x,float) else x) for k,x in s.items()})
import statistics as st
print('holdout median net', round(st.median([g-11.8 for _,g,_,_ in ph]),1), 'avg bars held', round(sum(h for *_,h in ph)/len(ph),1))
# neighbours on the holdout, for context only (not used to choose)
for vv in (0,1.5):
    p=[]
    for sym in SYMS:
        tr,cost=res[(sym,f,vv,sd)]; p+=[(t,g-cost+11.8,s,h) for t,g,s,h in tr if t>=HOLD0]
    s=stats(p,11.8); print('holdout 4h long vol',vv,{k:(round(x,2) if isinstance(x,float) else x) for k,x in s.items()})
