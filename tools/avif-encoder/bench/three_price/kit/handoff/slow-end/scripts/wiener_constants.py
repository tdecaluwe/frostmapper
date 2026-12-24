"""fits `lasting` and `already` of restore.inc on wz.json, with halves of the layers held out"""
import json,numpy as np,collections,itertools
R=json.load(open('wz.json')); lay=np.array([r[0] for r in R]); q=np.array([r[1] for r in R]); p=np.array([min(r[2],1) for r in R]); G=np.array([r[3] for r in R]); A=np.array([r[4] for r in R]); E=np.array([r[6] for r in R])
G=np.array(G); bits=np.where(p==0,3.5,2.0)
ls=sorted(set(lay)); half={l:i%2 for i,l in enumerate(ls)}; h=np.array([half[l] for l in lay])
grid=list(itertools.product((.3,.4,.5,.6,.7,.8,1),(0,.01,.02,.03,.04,.05,.07)))
def val(a,b,m): u=m&(a*G-b*E>bits); return (A-bits)[u].sum()
for pl in(0,1):
  m=p==pl; print('plane',pl,'all as bought %.0f'%((A-bits)[m].sum()),'oracle %.0f'%((A-bits)[m].clip(min=0).sum()))
  best=max(grid,key=lambda g:val(*g,m)); print('  best',best,'%.0f'%val(*best,m))
  for t in(0,1):
    g=max(grid,key=lambda g:val(*g,m&(h==t))); print('  fitted on half',t,g,'on the other %.0f'%val(*g,m&(h!=t)),'its own best %.0f'%max(val(*x,m&(h!=t)) for x in grid))
  for Q in(20,40,60,80): g=max(grid,key=lambda g:val(*g,m&(q==Q))); print('  q',Q,g,'%.0f'%val(*g,m&(q==Q)),'with the common one %.0f'%val(*best,m&(q==Q)), 'bought all %.0f'%((A-bits)[m&(q==Q)].sum()))
