import numpy as np,json,math,sys,glob,re
qs=[int(q) for q in sys.argv[1].split(',')]; R={}
for r in map(json.loads,open('runs/tip.jsonl')): R.setdefault(r['id'],[]).append(r)
def slope(i,psnr):
  p=np.array(sorted((r['psnr'],math.log(r['bytes'])) for r in R[i])).T; return (np.interp(psnr+.5,*p)-np.interp(psnr-.5,*p))
# fixed (streaming) sets are trained over all frames at one quality
for q in qs:
  Z=[]
  for f in sorted(glob.glob(f'ora/*_{q}.npz')):
    z=np.load(f); n=f[4:].rsplit('_',1)[0]; w,h=z['wh']; bpp=z['bytes']*8/(w*h)
    if not .1<=bpp<.4: continue
    k=[tuple(x) for x in z['keys']]; L=sorted({a[0] for a in k}); Z.append(dict(n=n,k=k,L=L,y=z['y'].astype(float),c=z['c'].astype(float),t=z['table'],N=1.5*w*h,b=int(z['bytes'])))
  P=sorted({(p,s) for _,p,s in Z[0]['k']}); 
  def cube(d):   # lf, setting, block
    ix={a:i for i,a in enumerate(d['k'])}; g=np.array([[ix[l,p,s] for p,s in P] for l in d['L']]); return d['y'][g],d['c'][g]
  for d in Z: d['Y'],d['C']=cube(d)
  near=lambda p:min((a for a,_ in P),key=lambda a:abs(a-p))
  res={}
  def add(name,d,sse,bits):
    base=d['base']; db=10*math.log10(base/sse); s=slope(d['n'],10*math.log10(65025/(base/d['N']))); res.setdefault(name,[]).append(100*(-db*s+bits/8/d['b']))
  for d in Z:
    t=d['t']; d['l0']=0; a=P.index((near(t[2]),t[3])); u=P.index((near(t[4]),t[5])); d['base']=d['Y'][0,a].sum()+d['C'][0,u].sum()
    zero=P.index((0,0)); add('no cdef',d,d['Y'][0,zero].sum()+d['C'][0,zero].sum(),0)
  def split(d,l): return d['Y'][l],d['C'][l]
  nb=lambda d:d['Y'].shape[2]
  def greedy(costs,K,start=()):   # costs: list of (Y,C) per frame; sets = pairs (luma,chroma), chosen by coordinate descent
    n=len(P); S=list(start) or [(0,0)]*0
    while len(S)<K:
      best=None
      cur=[np.min([Y[a]+C[u] for a,u in S],0) if S else None for Y,C in costs]
      gain=np.zeros((n,n))
      for (Y,C),c,w in zip(costs,cur,[1/x['base'] for x in ref]):
        for a in range(n):
          m=Y[a][None]+C if c is None else np.minimum(Y[a][None]+C,c); gain[a]+=m.sum(1)*w
      S.append(tuple(int(v) for v in np.unravel_index(gain.argmin(),gain.shape)))
    return S
  nl=min(len(d['L']) for d in Z)
  for l in range(nl):   # the deblocking factor
    tag=['lf x1','lf x1.6','lf x2.2','lf x3'][l] if nl==4 else f'lf#{l}'
    for d in Z:
      t=d['t']; a=P.index((near(t[2]),t[3])); u=P.index((near(t[4]),t[5])); add(tag+' cdef table',d,d['Y'][l,a].sum()+d['C'][l,u].sum(),0)
    ref=Z; S=greedy([split(d,l) for d in Z],8)
    for K in (1,2,4,8):
      for d in Z: Y,C=split(d,l); add(f'{tag} {K} fixed sets',d,np.min([Y[a]+C[u] for a,u in S[:K]],0).sum(),nb(d)*math.log2(K))
    if l==2 or l==1: print(q,tag,'sets',[(P[a],P[u]) for a,u in S[:4]])
    for K in (1,2,4,8):
      for d in Z:
        ref=[d]; Y,C=split(d,l); T=greedy([(Y,C)],K); add(f'{tag} {K} sets of the frame',d,np.min([Y[a]+C[u] for a,u in T],0).sum(),nb(d)*math.log2(K))
  for d in Z:   # deblocking per block (borders ignored), 4 fixed-per-frame sets
    m=np.minimum.reduce([np.min(d['Y'][l],0)+np.min(d['C'][l],0) for l in range(nl)]); add('all free, no bits',d,m.sum(),0)
    a=P.index((near(d['t'][2]),d['t'][3])); u=P.index((near(d['t'][4]),d['t'][5])); add('lf per block, cdef table, 1 bit',d,np.minimum.reduce([d['Y'][l,a]+d['C'][l,u] for l in range(nl)]).sum(),nb(d))
  print('quality',q,'frames',len(Z)); 
  for k,v in res.items(): print('  %-28s %+6.2f (%.2f)'%(k,np.mean(v),np.std(v)/len(v)**.5))
