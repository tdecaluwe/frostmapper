import os
import sys,os
src=open(os.path.dirname(os.path.abspath(__file__))+'/heldout.py').read().split('summ=collections')[0]
exec(src)
allopt=[REF]+[c for c,_ in freq.most_common() if c!=REF]
for K in (2,3,4,6,8,12,16,24,32):
  options=allopt[:K]; rows=[]
  for q,(tiles,F,R,W) in datas.items():
    half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=np.nonzero(half==1)[0]
    P=F/F[:,:1]; scale=np.median(R[:,REF]/W[:,REF])
    jr=fit_joint(P[tr],R[tr]); jw=fit_joint(P[tr],W[tr]); a_r,a_w=jr(P[te]),jw(P[te])
    row=[]
    for p in PRICES:
      mu=p*scale; tot=orc=0
      for a,i in enumerate(te):
        c=options[int(np.argmin(R[i,REF]*a_r[a]+mu*W[i,REF]*a_w[a]))]; tot+=R[i,c]+mu*W[i,c]; orc+=(R[i]+mu*W[i]).min()
      row.append(100*(tot/orc-1))
    rows.append(row)
  m=np.mean(rows,0); print(f'K={K:2d}',' '.join(f'{x:.2f}' for x in m),'all',f'{m.mean():.3f}',flush=True)
