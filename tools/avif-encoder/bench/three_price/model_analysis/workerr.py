import os
import sys
exec(open(os.path.dirname(os.path.abspath(__file__))+'/heldout.py').read().split('summ=collections')[0])
for q,(tiles,F,R,W) in datas.items():
  if q not in (45,75): continue
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles]); tr=half==0; te=half==1
  P=F/F[:,:1]
  jw=fit_joint(P[tr],W[tr]); jr=fit_joint(P[tr],R[tr])
  pw=jw(P[te]); prr=jr(P[te])
  print(f'q{q}: option  work-ratio: spread  err | rate-ratio: spread err   (std over test tiles, %)')
  for o,c in enumerate(options):
    yw=W[te][:,c]/W[te][:,REF]-1; yr=R[te][:,c]/R[te][:,REF]-1
    print(f'  {c:3d}  {100*yw.mean():+7.1f} {100*yw.std():6.1f} {100*np.std(yw-pw[:,o]):6.1f} | {100*yr.mean():+6.2f} {100*yr.std():5.2f} {100*np.std(yr-prr[:,o]):5.2f}')
