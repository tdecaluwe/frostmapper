"""Size and CPU time against SVT-AV1 at the PSNR our file reaches: SVT's size and time are interpolated between its qualities."""
import json, sys, numpy as np
RUNS, TIMES, OURS = sys.argv[1:4]   # folder of film.py's runs, its time file, the label of our sizes
from numpy import interp,log,exp
T={};C={}
for r in map(json.loads,open(f'{RUNS}/{TIMES}')): k=(r['label'],r['s'],r['id'],r['q']); T[k]=min(T.get(k,1e9),r['ms'])
for f,l in((OURS,"our"),('svt','svt')):
  for r in map(json.loads,open(f'{RUNS}/{f}.jsonl')): C.setdefault((l,r['s'],r['id']),{})[r['q']]=r
Q=[(76,15),(52,30),(28,46),(16,54)]; ids=sorted({k[2] for k in T}); print(len(ids),'frames')
for p in(4,3,2):
  for s in(.8,.5,0):
    out=[];AD=[];AR=[];A1=[]
    for qi,(qo,_) in enumerate(Q):
      D=[];R=[];R1=[]
      for i in ids:
        sv=C[('svt',p,i)]; b=C[('our',s,i)][qo]; a=sorted((r['psnr'],log(r['bytes'])) for r in sv.values())
        if not a[0][0]<=b['psnr']<=a[-1][0]: continue
        t=lambda l: interp(b['psnr'],*zip(*sorted((sv[c]['psnr'],log(T[(l,p,i,k)])) for k,(_,c) in enumerate(Q))))
        D.append(log(b['bytes'])-interp(b['psnr'],*zip(*a))); R.append(log(T[('our',s,i,qi)])-t('svt')); R1.append(log(T[('our',s,i,qi)])-t('svt128'))
      out.append('q%d %+.1f%% x%.2f/%.2f (%d)'%(qo,100*np.mean(D),exp(np.mean(R)),exp(np.mean(R1)),len(D))); AD+=D;AR+=R;A1+=R1
    print('svt',p,'our',s,' | '.join(out),'|| all %+.1f%% x%.2f / x%.2f'%(100*np.mean(AD),exp(np.mean(AR)),exp(np.mean(A1))))
c=[log(T[('ctl',.5,i,q)]/T[('our',.5,i,q)]) for i in ids for q in range(4)]; print('control %+.2f%%'%(100*(exp(np.mean(c))-1)))
