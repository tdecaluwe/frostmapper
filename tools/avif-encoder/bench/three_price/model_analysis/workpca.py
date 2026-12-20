import os
import sys,os
exec(open(os.path.dirname(os.path.abspath(__file__))+'/heldout.py').read().split('summ=collections')[0])
for q,(tiles,F,R,W) in datas.items():
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=half==1
  P=F/F[:,:1]
  def logfit(Ytr,Pt,Pe,lam=0.1):
    X=Pt[:,1:]; mu,sd=X.mean(0),X.std(0); sd[sd==0]=1; Z=(X-mu)/sd; Ze=(Pe[:,1:]-mu)/sd
    B=np.linalg.solve(Z.T@Z+lam*len(Z)*np.eye(Z.shape[1]),Z.T@(Ytr-Ytr.mean(0)))
    return Ytr.mean(0)+Ze@B
  opts=options[1:]
  Yw=np.log(W[:,opts]/W[:,[REF]]); Yr=np.log(R[:,opts]/R[:,[REF]])
  ew=Yw[te]-logfit(Yw[tr],P[tr],P[te]); er=Yr[te]-logfit(Yr[tr],P[tr],P[te])
  def share(E):
    s=np.linalg.svd(E-E.mean(0),compute_uv=False)**2; return s[:3]/s.sum()
  # elasticity model: residual = gamma_t * predicted log ratio
  pw=logfit(Yw[tr],P[tr],P[te])
  g=np.sum(ew*pw,1)/np.sum(pw*pw,1); expl=1-np.sum((ew-g[:,None]*pw)**2)/np.sum(ew**2)
  # also: same-tile residual correlation across q is checked below
  print(f'q{q}: work resid PC shares {np.round(share(ew),2)}  elasticity explains {expl:.2f}; rate resid PC {np.round(share(er),2)}')
