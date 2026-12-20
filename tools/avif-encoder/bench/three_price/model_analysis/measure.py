import os
# Value of in-tile measurement: decisions with (a) feature-predicted R, W; (b) the tile's own per-knob
# main effects on R (training pair constants), model W; (c) true R, model W; (d) model R, true W.
import sys
exec(open(os.path.dirname(os.path.abspath(__file__))+'/heldout.py').read().split('summ=collections')[0])
PAIRF=0
X=ind(INTER)
summ=collections.defaultdict(list)
for q,(tiles,F,R,W) in datas.items():
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=np.nonzero(half==1)[0]
  P=F/F[:,:1]; scale=np.median(R[:,REF]/W[:,REF])
  Yr=R[:,:128]/R[:,REF:REF+1]-1; Yw=np.log(W[:,:128]/W[:,REF:REF+1])
  fr=fit_fact(P[tr],Yr[tr],1.0); fw=fit_fact(P[tr],Yw[tr],1.0)
  hr=fr(P[te]); hw=fw(P[te])
  pair=np.linalg.lstsq(X,Yr[tr].mean(0),rcond=None)[0][11:]   # mean pair constants
  oracle={pr:sum((R[i]+pr*scale*W[i]).min() for i in te) for pr in PRICES}
  for v in ('model','tile_main','true_R','true_W'):
    row=[]
    for pr in PRICES:
      mu=pr*scale; tot=0
      for a,i in enumerate(te):
        r=R[i,REF]*(1+hr[a]); w=W[i,REF]*np.exp(hw[a])
        if v=='tile_main':
          y=Yr[i]-X[:,11:]@pair; m=np.linalg.lstsq(X[:,:11],y,rcond=None)[0]; r=R[i,REF]*(1+X[:,:11]@m+X[:,11:]@pair)
        if v=='true_R': r=R[i,:128]
        if v=='true_W': w=W[i,:128]
        m=np.concatenate([r+mu*w,[R[i,REF]+mu*W[i,REF]]])
        c=int(np.argmin(m)); tot+=R[i,c]+mu*W[i,c]
      row.append(100*(tot/oracle[pr]-1))
    summ[v].append(row)
for k,v in summ.items(): print(f'{k:10s}',' '.join(f'{x:.2f}' for x in np.mean(v,0)),'all',f'{np.mean(v):.3f}')
