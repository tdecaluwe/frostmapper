import os
# Upper bound of an online savings loop: per test tile, rescale the predicted savings by the tile's own
# least-squares scale(s) (pooled: 1 scale; per knob: 4 scales on main effects), then decide; vs no loop.
import sys
exec(open(os.path.dirname(os.path.abspath(__file__))+'/heldout.py').read().split('summ=collections')[0])
PAIRF=1
summ=collections.defaultdict(list)
groups=[[1,2,3],[4,5,6],[7,8,9],[10]]   # columns of X11 per knob
for q,(tiles,F,R,W) in datas.items():
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=np.nonzero(half==1)[0]
  P=F/F[:,:1]; scale=np.median(R[:,REF]/W[:,REF])
  Yr=R[:,:128]/R[:,REF:REF+1]-1; Yw=np.log(W[:,:128]/W[:,REF:REF+1])
  fr=fit_fact(P[tr],Yr[tr],1.0); fw=fit_fact(P[tr],Yw[tr],1.0)
  # per-knob contributions: refit pieces -> evaluate contribution of each knob group by zeroing others
  mu_,sd_=P[tr][:,1:].mean(0),P[tr][:,1:].std(0)
  hw=fw(P[te]); hr=fr(P[te])
  # decompose hr into per-knob parts using the design: recompute with masks
  def parts(a):
    Zt=zfeat(P[te][a:a+1],mu_,np.where(sd_==0,1,sd_))
    return Zt
  oracle={pr:sum((R[i]+pr*scale*W[i]).min() for i in te) for pr in PRICES}
  # build per-knob predicted savings by finite difference on fr: knob contribution = predict - predict with knob rung forced to 0
  # simpler: per tile, the predicted vector over 128 configs h; groups of configs by knob level give contributions via indicator regression
  Xm=ind(INTER)
  res={'none':[], 'pooled':[], 'knob':[], 'pooled_ideal':[], 'knob_ideal':[]}
  for variant in res:
    row=[]
    for pr in PRICES:
      mu=pr*scale; tot=0
      for a,i in enumerate(te):
        h=hr[a].copy()
        if variant!='none':
          # decompose h onto indicator design (exact since h is in its span)
          coef=np.linalg.lstsq(Xm,h,rcond=None)[0]
          y=Yr[i]
          if variant.startswith('pooled'):
            A=h[:,None]
          else:
            A=np.stack([Xm[:,g]@coef[g] for g in groups]+[Xm[:,11:]@coef[11:]],1)
          s=np.linalg.lstsq(A,y-Xm[:,:1]@coef[:1] if not variant.startswith('pooled') else y,rcond=None)[0]
          if not variant.endswith('ideal'): s=1+0.5*(s-1)   # partial trust: half way
          h=(A@s)+(Xm[:,:1]@coef[:1] if not variant.startswith('pooled') else 0)
        m=np.concatenate([R[i,REF]*(1+h)+mu*W[i,REF]*np.exp(hw[a]),[R[i,REF]+mu*W[i,REF]]])
        mm=np.full(129,np.inf); mm[options]=m[options]; c=int(np.argmin(mm)); tot+=R[i,c]+mu*W[i,c]
      row.append(100*(tot/oracle[pr]-1))
    summ[variant].append(row)
for k,v in summ.items(): print(k,' '.join(f'{x:.2f}' for x in np.mean(v,0)),'all',f'{np.mean(v):.3f}')
