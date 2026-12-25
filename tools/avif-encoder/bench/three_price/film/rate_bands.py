"""Mean size difference at equal PSNR to SVT-AV1 by SVT's bits per pixel, with the number of frames per band.

  rate_bands.py RUNS LIST PRESETS NAME@SETTING..   RUNS as written by film.py, with svt.jsonl in it"""
import json,math,sys,numpy as np
runs=sys.argv.pop(1); rows=[l.split()[:3] for l in open(sys.argv[1])]; C={}
def L(f):
  if f not in C: C[f]=[json.loads(l) for l in open(f'{runs}/{f}.jsonl')]
  return C[f]
def c(n,i): f,s=n.split('@'); return sorted((r['psnr'],math.log(r['bytes'])) for r in L(f) if r['id']==i and r['s']==float(s))
edges=[.02,.05,.1,.2,.4,.8,2]
for p in sys.argv[2].split(','):
  for n in sys.argv[3:]:
    D=[[] for _ in edges[1:]]; T=[]
    for i,_,d in rows:
      w,h=map(int,d.split('x')); a=c('svt@'+p,i); b=c(n,i)
      if not a or not b: continue
      g=np.linspace(max(a[0][0],b[0][0]),min(a[-1][0],b[-1][0]),200); la=np.interp(g,*zip(*a)); x=100*(np.exp(np.interp(g,*zip(*b))-la)-1); bp=np.exp(la)*8/(w*h); T.append(x.mean())
      for k in range(len(D)):
        m=(bp>=edges[k])&(bp<edges[k+1])
        if m.any(): D[k].append(x[m].mean())
    print('svt',p,'%-9s'%n,' '.join('%+5.1f(%2d)'%(np.mean(d),len(d)) if d else '   -    ' for d in D),'all %+.2f (%d)'%(np.mean(T),len(T)))
