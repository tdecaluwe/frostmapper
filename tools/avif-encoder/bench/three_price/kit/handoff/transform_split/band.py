"""band.py REF@S CAND@S.. [--clips LO-HI]: like rate_bands.py for any pair; REF's bpp"""
import json,math,sys,os,numpy as np
a=sys.argv[1:]; clip=None
if '--clips' in a: i=a.index('--clips'); clip=[float(x) for x in a[i+1].split('-')]; del a[i:i+2]
lst=os.environ.get('LST','clips/tune.txt'); rows=[l.split()[:3] for l in open(lst) if l.strip()]; C={}
def L(f):
  if f not in C: C[f]=[json.loads(l) for l in open(f'runs/{f}.jsonl')]
  return C[f]
key=os.environ.get('KEY','psnr')
def c(n,i): f,s=n.split('@'); return sorted((r[key],math.log(r['bytes'])) for r in L(f) if r['id']==i and r['s']==float(s))
E=[.01,.02,.05,.1,.2,.4,.8,2]
if __name__=='__main__':
  print(' '*18,' '.join('%-9s'%('-%g'%e) for e in E[1:]))
  for n in a[1:]:
    D=[[] for _ in E[1:]]; T=[]; W=[]
    for i,_,d in rows:
      w,h=map(int,d.split('x')); p,q=c(a[0],i),c(n,i)
      if len(p)<3 or len(q)<3: continue
      g=np.linspace(max(p[0][0],q[0][0]),min(p[-1][0],q[-1][0]),200); la=np.interp(g,*zip(*p)); x=100*(np.exp(np.interp(g,*zip(*q))-la)-1); bp=np.exp(la)*8/(w*h); T.append(x.mean())
      for k in range(len(D)):
        m=(bp>=E[k])&(bp<E[k+1])
        if m.any(): D[k].append(x[m].mean())
      if clip:
        m=(bp>=clip[0])&(bp<clip[1])
        if m.sum()>5: W.append((x[m].mean(),i))
    print('%-18s'%n,' '.join('%+5.2f(%2d)'%(np.mean(d),len(d)) if d else '   -    ' for d in D),'all %+.2f'%np.mean(T))
    if clip: print('   ',' '.join('%s %+.1f'%(i,v) for v,i in sorted(W)[::-1]))
