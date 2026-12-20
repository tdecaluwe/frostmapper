import os
import sys
exec(open(os.path.dirname(os.path.abspath(__file__))+'/additive.py').read().split('tot={}')[0])
def lower_hull(points):
  pts=sorted(points,key=lambda p:(p[1],p[2])); front=[]
  for p in pts:
    if not front or p[2]<front[-1][2]: front.append(p)
  h=[]
  for p in front:
    while len(h)>=2 and (h[-1][2]-h[-2][2])*(p[1]-h[-2][1])>=(p[2]-h[-2][2])*(h[-1][1]-h[-2][1]): h.pop()
    h.append(p)
  return [c for c,_,_ in h]
PRICES=(3,1,0.3,0.1,0.03)
LAMS=[float(x) for x in os.environ.get('LAMS','0.01,0.1,1').split(',')]
PAIRF=int(os.environ.get('PAIRF','0'))
datas={}
freq=collections.Counter()
for qi,q in enumerate(QUALITIES):
  tiles=sorted(t for (t,qq) in complete if qq==q)
  k=statistics.median([s for s in (slope(t,qi) for t in tiles) if s and s>0])
  R=np.array([[complete[(t,q)][c][0]*math.exp(-k*(complete[(t,q)][c][1]-complete[(t,q)][REF][1])) for c in configs] for t in tiles])
  W=np.array([[complete[(t,q)][c][2] for c in configs] for t in tiles])
  F=np.array([feat[t] for t in tiles]); datas[q]=(tiles,F,R,W)
  for i in range(len(tiles)):
    for c in lower_hull([(c,W[i,c],R[i,c]) for c in configs]): freq[c]+=1
options=[REF]+[c for c,_ in freq.most_common() if c!=REF][:15]
X11=ind(None); XP=ind(INTER)
def zfeat(P,mu,sd): return np.concatenate([np.ones((len(P),1)),(P[:,1:]-mu)/sd],1)
def fit_fact(Ptr,Y,lam):
  # Y: n x 128 log ratios. design per (tile,config): main indicators x [1,z] (+ pairs const or x z)
  mu=Ptr[:,1:].mean(0); sd=Ptr[:,1:].std(0); sd[sd==0]=1
  Z=zfeat(Ptr,mu,sd); n,kz=Z.shape
  Xm=X11; Xp=XP[:,11:]
  rows=[]
  A=np.einsum('cj,nk->ncjk',Xm,Z).reshape(n*128,-1)
  B=np.einsum('cj,nk->ncjk',Xp,Z if PAIRF else Z[:,:1]).reshape(n*128,-1)
  D=np.concatenate([A,B],1); y=Y.reshape(-1)
  pen=np.ones(D.shape[1]); 
  G=D.T@D+lam*len(y)*np.diag(pen)*1e-3
  b=np.linalg.solve(G,D.T@y)
  def pred(P):
    Zt=zfeat(P,mu,sd)
    At=np.einsum('cj,nk->ncjk',Xm,Zt).reshape(len(P),128,-1)
    Bt=np.einsum('cj,nk->ncjk',Xp,Zt if PAIRF else Zt[:,:1]).reshape(len(P),128,-1)
    return np.concatenate([At,Bt],2)@b
  return pred
def fit_joint(Ptr,Rtr,lam=0.1):
  X=Ptr[:,1:]; mu,sd=X.mean(0),X.std(0); sd[sd==0]=1; Z=(X-mu)/sd
  coefs=[]
  for c in options:
    y=Rtr[:,c]/Rtr[:,REF]-1
    b=np.linalg.solve(Z.T@Z+lam*len(y)*np.eye(Z.shape[1]),Z.T@(y-y.mean()))
    coefs.append((y.mean(),b))
  return lambda P: np.array([[m+((p[1:]-mu)/sd)@b for (m,b) in coefs] for p in P])
summ=collections.defaultdict(list)
for q,(tiles,F,R,W) in datas.items():
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=half==1
  P=F/F[:,:1]
  scale=np.median(R[:,REF]/W[:,REF])
  oracle={pr:sum((R[i]+pr*scale*W[i]).min() for i in np.nonzero(te)[0]) for pr in PRICES}
  # joint 16
  jr=fit_joint(P[tr],R[tr]); 
  jw=(lambda Wtr: fit_joint(P[tr],Wtr))(W[tr])
  pr_r,pr_w=jr(P[te]),jw(P[te])
  row=[]
  for pr in PRICES:
    mu=pr*scale; tot=0
    for a,i in enumerate(np.nonzero(te)[0]):
      o=int(np.argmin(R[i,REF]*pr_r[a]+mu*W[i,REF]*pr_w[a])); c=options[o]; tot+=R[i,c]+mu*W[i,c]
    row.append(100*(tot/oracle[pr]-1))
  summ['joint16'].append(row); line=f'q{q} joint16 '+' '.join(f'{x:.2f}' for x in row)
  for lam in LAMS:
    fr=fit_fact(P[tr],np.log(R[tr,:128]/R[tr,REF:REF+1]),lam); fw=fit_fact(P[tr],np.log(W[tr,:128]/W[tr,REF:REF+1]),lam)
    hr,hw=fr(P[te]),fw(P[te])
    row=[]
    for pr in PRICES:
      mu=pr*scale; tot=0
      for a,i in enumerate(np.nonzero(te)[0]):
        m=np.concatenate([R[i,REF]*np.exp(hr[a])+mu*W[i,REF]*np.exp(hw[a]),[R[i,REF]+mu*W[i,REF]]])
        if os.environ.get('RESTRICT'): mm=np.full(129,np.inf); mm[options]=m[options]; m=mm
        c=int(np.argmin(m)); tot+=R[i,c]+mu*W[i,c]
      row.append(100*(tot/oracle[pr]-1))
    summ[f'fact{lam}'].append(row); line+=f' | fact{lam} '+' '.join(f'{x:.2f}' for x in row)
  print(line,flush=True)
for k,v in summ.items(): print(k,'mean',' '.join(f'{x:.2f}' for x in np.mean(v,0)),'all',f'{np.mean(v):.3f}')
