"""What would each way to predict the yield of a palette trial earn? usage: fit_start.py LOG...
Held out by tile (two halves). At price p (2^p bytes per work unit) a trial is bought if predicted saving > p x mean work;
printed: net benefit (bytes saved - p x work) in percent of buying exactly the trials that pay."""
import numpy as np,sys,glob,zlib,collections
C='q kind n cls qidx cost saved work photo gy gc edges flat colours ctx mono pal mixed d span runs t2 t4 t8 eq uvd uvt area'.split()
def load(fs):
  ids=[];X=[]
  for f in fs:
    for l in open(f):
      p=l.split()
      if len(p)==len(C)+1: ids.append(p[0]); X.append([float(v) for v in p[1:]])
  X=np.array(X); return np.array(ids),{c:X[:,i] for i,c in enumerate(C)}
lay=lambda i:i.split('__')[0] if '__' in i else 'other'
if __name__=='__main__':
  I,D=load(sys.argv[1:]); L=np.array([lay(i) for i in I]); fold=np.array([zlib.crc32(i.encode())%2 for i in I])
  print(len(I),collections.Counter(L))
  ly=np.log2(D['cost']+.01); w=D['work']+1
  F={}
  F['class now']=D['cls']
  F['class + photo mark']=D['cls']+8*D['photo']
  F['class x fill']=D['cls']+8*np.clip((4*D['d']/(D['span']+1)).astype(int),0,3)
  F['class x distinct']=D['cls']+8*np.clip(np.log2(D['d']).astype(int),0,7)
  F['class x eq']=D['cls']+8*(D['eq']//130)
  F['class x top8']=D['cls']+8*(D['t8']//130)
  F['class x gradient']=D['cls']+8*np.clip(np.log2(D['gy']/250+1).astype(int),0,7)
  F['class x flat']=D['cls']+8*(D['flat']//130)
  F['class x cost/px']=D['cls']+8*np.clip((np.log2(D['cost']/D['n']**2+1e-3)+8).astype(int),0,9)
  F['class x uv distinct/area']=D['cls']+8*np.clip((-np.log2(D['uvd']/D['n']**2)).astype(int),0,7)
  F['class x runs']=D['cls']+8*np.clip(np.log2(D['runs']+1).astype(int),0,6)
  try:
    from sklearn.ensemble import HistGradientBoostingRegressor as G
    cols=['kind','n','qidx','gy','gc','edges','flat','colours','ctx','mono','pal','mixed','d','span','runs','t2','t4','t8','eq','uvd','uvt']
    X=np.stack([D[c] for c in cols]+[D['cost']/D['n']**2,D['cls']],1)
  except ImportError: G=None
  y=D['saved']/np.maximum(D['cost'],.01)
  for kind in(4,5):
    for name in list(F)+(['boosted trees (bound)'] if G else []):
      out=[];tot=collections.defaultdict(float)
      P=np.zeros(len(I))
      if name in F:
        key=F[name]+1000*D['n']+1e6*D['kind']+1e7*D['q']
        for f in(0,1):
          t=fold!=f; u,inv=np.unique(key,return_inverse=True); s=np.bincount(inv,D['saved']*t,len(u)); c=np.bincount(inv,D['cost']*t,len(u)); 
          P[~t]=((s+.02*5)/(c+5))[inv][~t]
      else:
        for f in(0,1):
          t=(fold!=f)&(D['kind']==kind); e=(fold==f)&(D['kind']==kind); P[e]=np.clip(G(max_iter=200,learning_rate=.08).fit(X[t],y[t],sample_weight=np.maximum(D['cost'][t],.01)).predict(X[e]),0,1)
      k=D['kind']==kind; ew=np.zeros(len(I))
      kk=D['n']+100*D['q']; 
      for v in np.unique(kk): m=(kk==v)&k; ew[m]=w[m].mean() if m.any() else 1
      for p in(-7,-8,-10):
        b=2.0**p; buy=k&(P*D['cost']>b*ew); net=D['saved']-b*w; best=np.maximum(net,0)
        g={l:(net[buy&(L==l)].sum(),best[k&(L==l)].sum()) for l in sorted(set(L))}
        ph=[l for l in('swisstopo','ch-winter','ign-ortho','kodak') if l in g]
        A=lambda S:' %4.0f'%(100*sum(g[l][0] for l in S)/max(1e-9,sum(g[l][1] for l in S)))
        mp=[l for l in g if l not in ph]
        out.append('p%d maps'%p+A(mp)+' photo'+A(ph)+' sw'+A(['swisstopo']))
      print(kind,'%-26s'%name,' | '.join(out),flush=True)
