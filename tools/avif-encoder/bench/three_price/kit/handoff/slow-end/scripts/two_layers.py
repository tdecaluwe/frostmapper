# two.py PRE BASE CAND : size at equal PSNR (each tile's own base curve over q) and at equal work (base's line between settings 1 and .9), with standard error over tiles
import json,math,sys,collections,numpy as np
L=lambda f:{(r['id'],r['q'],r['s']):r for r in map(json.loads,(l for l in open(f) if l[0]=='{'))}
p=sys.argv[1]; A,B=L(f'r/{p}_{sys.argv[2]}.j'),L(f'r/{p}_{sys.argv[3]}.j'); A.update(L(f'r/{p}8_{sys.argv[2]}.j')); Q=sorted({k[1] for k in A}); ids=sorted({k[0] for k in A})
C={i:(np.maximum.accumulate([A[i,q,1]['psnr'] for q in Q])+np.arange(len(Q))*1e-6,np.log([A[i,q,1]['bytes'] for q in Q])) for i in ids}
def cell(D,s,I,qs=Q):
  n=m=w=w0=0
  for i in I:
    x,y=C[i]
    for q in qs:
      r=D[i,q,s]; j=min(max(int(np.searchsorted(x,r['psnr'])),1),len(x)-1); sl=min(.3,max(.01,(y[j]-y[j-1])/max(x[j]-x[j-1],.05)))
      a=A[i,q,1]; n+=r['bytes']*math.exp(-sl*(r['psnr']-a['psnr'])); m+=a['bytes']; w+=r['work']; w0+=a['work']
  return math.log(n/m),math.log(w/w0)
for g in('ch-relief','kartverket'):
  I=[i for i in ids if i.startswith(g)]
  def f(I,s,qs=Q):
    c=cell(B,s,I,qs); P=[(0,0)]+[cell(A,t,I,qs)[::-1] for t in(.9,.8,.7)]; return 100*(c[0]-np.interp(c[1],[a for a,_ in P],[b for _,b in P])),c[1],100*(c[0]-cell(A,s,I,qs)[0])
  for s in(1,.9):
    v,w,same=f(I,s); rng=np.random.default_rng(1); bs=[f(list(rng.choice(I,len(I))),s)[0] for _ in range(200)]
    print(p,g,len(I),'setting',s,'work x%.3f (base .9: x%.3f)'%(math.exp(w),math.exp(cell(A,.9,I)[1])),'same setting %+.2f'%same,'equal work %+.2f +- %.2f'%(v,np.std(bs)),'by q 10-30/40-60/70-90: '+'/'.join('%+.2f'%f(I,s,qs)[0] for qs in(Q[:3],Q[3:6],Q[6:])))
