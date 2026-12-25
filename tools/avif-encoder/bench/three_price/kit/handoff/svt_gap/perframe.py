import json,math,sys,numpy as np
sys.argv=['g','runs',sys.argv[1],*sys.argv[2:]]
import importlib.util,io,contextlib
src=open('gap.py').read().replace("  print('%-22s'%n","  PF[n]=dict(W)\n  print('%-22s'%n").replace("  for i,_,d in F:\n","  for i,_,d in F:\n    W.append((i,None))\n",1).replace("    for k,(lo,hi) in enumerate(E):","    m=(bp>=.1)&(bp<.4); W[-1]=(i,x[m].mean() if m.sum()>3 else None)\n    for k,(lo,hi) in enumerate(E):",1)
PF={}
with contextlib.redirect_stdout(io.StringIO()): exec(src)
n0=list(PF)[0]; L=sorted((v,k) for k,v in PF[n0].items() if v is not None)
for v,k in L: print('%-26s'%k,' '.join('%+6.1f'%PF[n][k] if PF[n][k] is not None else '   .  ' for n in PF))
