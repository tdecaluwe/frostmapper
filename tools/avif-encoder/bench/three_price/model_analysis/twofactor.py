import os
import sys,os
exec(open(os.path.dirname(os.path.abspath(__file__))+'/heldout.py').read().split('summ=collections')[0])
summ=collections.defaultdict(list)
for q,(tiles,F,R,W) in datas.items():
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=np.nonzero(half==1)[0]
  P=F/F[:,:1]; scale=np.median(R[:,REF]/W[:,REF])
  opts=options
  def logfit(Ytr,Pt,Pe,lam=0.1):
    X=Pt[:,1:]; mu,sd=X.mean(0),X.std(0); sd[sd==0]=1; Z=(X-mu)/sd; Ze=(Pe[:,1:]-mu)/sd
    B=np.linalg.solve(Z.T@Z+lam*len(Z)*np.eye(Z.shape[1]),Z.T@(Ytr-Ytr.mean(0)))
    return Ytr.mean(0)+Ze@B, Ytr-(Ytr.mean(0)+((Pt[:,1:]-mu)/sd)@B)
  Yw=np.log(W[:,opts]/W[:,[REF]]); Yr=np.log(R[:,opts]/R[:,[REF]])
  pw,rw=logfit(Yw[tr],P[tr],P[te]); pr_,rr=logfit(Yr[tr],P[tr],P[te])
  Lw=np.linalg.svd(rw,full_matrices=False)[2][0]; Lr=np.linalg.svd(rr,full_matrices=False)[2][0]
  oracle={p:sum((R[i,opts]+p*scale*W[i,opts]).min() for i in te) for p in PRICES}
  for v in ('model','scale_r','scale_w','scale_rw','pc_r','pc_w','pc_rw','true_rw'):
    row=[]
    for p in PRICES:
      mu=p*scale; tot=0
      for a,i in enumerate(te):
        hr=pr_[a].copy(); hw=pw[a].copy(); yr=Yr[i]; yw=Yw[i]
        if v in('scale_r','scale_rw'): hr=hr*(hr@yr)/(hr@hr+1e-12)
        if v in('scale_w','scale_rw'): hw=hw*(hw@yw)/(hw@hw+1e-12)
        if v in('pc_r','pc_rw'): hr=hr+Lr*((yr-hr)@Lr)
        if v in('pc_w','pc_rw'): hw=hw+Lw*((yw-hw)@Lw)
        if v=='true_rw': hr,hw=yr,yw
        c=opts[int(np.argmin(R[i,REF]*np.exp(hr)+mu*W[i,REF]*np.exp(hw)))]; tot+=R[i,c]+mu*W[i,c]
      row.append(100*(tot/oracle[p]-1))
    summ[v].append(row)
for k,v in summ.items(): print(f'{k:9s}',' '.join(f'{x:.2f}' for x in np.mean(v,0)),'all',f'{np.mean(v):.3f}')
