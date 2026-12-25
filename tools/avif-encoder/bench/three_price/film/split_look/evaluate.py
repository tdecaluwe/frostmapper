#!/usr/bin/env python3
"""evaluate.py PRICE,.. LOG...   what a light look at a block whole and in quarters is worth to the split forecast.
LOG: "TPS" lines of a -DTP_SPLIT_LOG=1 -include stdio.h build with log.patch, one log per picture or group of pictures: each is
forecast from the others. After the usual fields: price of work, then for the whole and for the four quarters the transformed
difference (DC; best of 5 modes; best of 13) and the estimated DCT cost (DC; best of 5), and bytes per cost.
Net: bytes saved by the splits bought minus price x work, and minus the price of the look itself."""
import numpy as np, sys
from scipy.optimize import minimize
def load(fs):
  A=[];G=[]
  for g,f in enumerate(fs):
    for l in open(f,errors='replace'):
      p=l.split()
      if len(p)==30 and p[0]=='TPS':
        try: A.append(list(map(float,p[1:]))); G.append(g)
        except ValueError: pass
  return np.array(A),np.array(G)
def prep(fs):
  A,G=load(fs); area=(4<<A[:,0].astype(int))**2; m=A[:,2]<2*area; A,G,area=A[m],G[m],area[m]
  lvl,qi,cost,own,err,sav,work=A[:,:7].T; f=A[:,7:17]; price=A[:,17]; L=A[:,18:28].reshape(-1,2,5); el=A[:,28]
  base=np.c_[np.ones(len(A)),np.log2(1+16*np.maximum(f[:,1:]/area[:,None],0)),(qi-100)/50,np.log2(np.maximum(cost/area,1e-3)),np.log2(np.maximum(own,1)/area),np.minimum(np.log2((err+.05)/4),0)]
  lam=np.log2(el)/2
  def light(k):
    w,q=np.maximum(L[:,0,k],1),np.maximum(L[:,1,k],1); r=np.log2(q/w)
    if k<3: s=np.log2(w/area+.05)-lam
    else: s=np.log2(w/area/el*8+1e-3)
    return np.c_[r,np.clip(r,-9,0)*(r<0),s,r*s]
  sets={'now':base,'+DC hadamard':light(0),'+5 modes hadamard':light(1),'+13 modes hadamard':light(2),'+DC DCT':light(3),'+best of 5 DCT':light(4)}
  def fit(X,b,y,R=2e-3):
    mean,sd=X.mean(0),X.std(0)+1e-9; mean[0],sd[0]=0,1; z=(X-mean)/sd; tot=b.sum(); pen=R*y.sum()/tot
    def loss(t):
      e=np.clip(z@t,-20,20); mu=b*np.exp(e); return (mu.sum()-(y*e).sum())/tot+pen*t[1:]@t[1:],z.T@(mu-y)/tot+2*pen*np.r_[0,t[1:]]
    st=np.zeros(z.shape[1]); st[0]=np.log(max(y.sum(),1e-9)/tot); t=minimize(loss,st,jac=True,method='L-BFGS-B',options=dict(maxiter=300)).x
    return lambda X:np.exp(np.clip((X-mean)/sd@t,-20,20))
  return A,G,area,lvl,qi,cost,own,err,sav,work,price,base,sets,fit
U={'+DC hadamard':(.31,.10,.06),'+13 modes hadamard':(6,2.5,1.5),'+DC DCT':(.85,.70,.66),'+best of 5 DCT':(2.9,1.6,1.2)}
prices=list(map(float,sys.argv[1].split(',')))
fs=sorted(sys.argv[2:])
if True:
  A,G,area,lvl,qi,cost,own,err,sav,work,price,base,sets,fit=prep(fs); y=np.clip(sav,0,np.percentile(sav,99.95)); wk=np.maximum(work,0); total=cost[lvl==2].sum()
  for P in prices:
    pr=np.full(len(A),P); print('at %g bytes per unit'%P)
    for l in(1,2,3):
      k=lvl==l; row=[]
      def value(X):
        ps=np.zeros(len(A)); pw=np.zeros(len(A))
        for g in np.unique(G):
          tr=k&(G!=g); te=k&(G==g); ps[te]=cost[te]*fit(X[tr],cost[tr],y[tr])(X[te]); pw[te]=own[te]*fit(X[tr],own[tr],wk[tr])(X[te])
        b=k&(ps>pr*pw); return ps,pw,(sav-pr*wk)[b].sum(),wk[b].sum()/wk[k].sum(),b
      p0,w0,v0,s0,b0=value(base); ideal=np.maximum(sav-pr*wk,0)[k].sum()
      print('  %2d now: net %.2f %% of the bytes, buys %.0f%% of the split work; perfect %.2f'%(4<<l,100*v0/total,100*s0,100*ideal/total))
      for nm in U:
        X=np.c_[base,sets[nm]]; p1,w1,v1,s1,b1=value(X); look=U[nm][l-1]*area*pr
        # bought only near break-even: |log2(benefit/cost)| < t by the free forecast
        r=np.abs(np.log2(np.maximum(p0,1e-9)/np.maximum(pr*w0,1e-9))); o=[]
        for t in(1,2,3): z=k&(r<t); b=np.where(z,b1,b0); o.append((t,(100*((sav-pr*wk)[b&k].sum()-look[z].sum()-v0)/total),100*z.sum()/k.sum()))
        print('     %-20s everywhere %+.2f (work bought %.0f%%) |'%(nm,100*(v1-look[k].sum()-v0)/total,100*s1),' '.join('within %d octaves %+.2f (%.0f%% of blocks)'%a for a in o))
