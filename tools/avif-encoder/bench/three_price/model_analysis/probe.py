import os
# Superblock-level simulation of paired probes. Options = the 16 current options; per superblock forced data.
import json, math, collections, statistics, zlib, os, sys
import numpy as np
S=os.environ['TP_SCRATCH']
QUALITIES=[35,45,55,65,75,85,95]; REF=128
OPTS=[128,0,1,2,8,9,25,31,32,64,96,98,102,119,127,130]
by=collections.defaultdict(dict)
for l in open(S+'/sbcal2/all.jsonl'):
  r=json.loads(l)
  if r.get('mask'): continue
  by[(r['id'],r['q'])][r['c']]=r
# k per quality from tile-level reference
k={}
for qi,q in enumerate(QUALITIES):
  lo,hi=QUALITIES[max(qi-1,0)],QUALITIES[min(qi+1,6)]; ks=[]
  for (t,qq),cs in by.items():
    if qq!=q: continue
    a,b=by.get((t,lo),{}).get(REF),by.get((t,hi),{}).get(REF)
    if a and b and 'psnr' in a: pass
  k[q]=None
# psnr per superblock from sse; tile k: use slope of tile bytes vs tile psnr from sse sums
def tile_psnr(r): sse=sum(b[2] for b in r['sb']); return 10*math.log10(255**2*3*65536/max(sse,1))
for qi,q in enumerate(QUALITIES):
  lo,hi=QUALITIES[max(qi-1,0)],QUALITIES[min(qi+1,6)]; ks=[]
  for (t,qq),cs in by.items():
    if qq!=q: continue
    a,b=by.get((t,lo),{}).get(REF),by.get((t,hi),{}).get(REF)
    if a and b:
      pa,pb=tile_psnr(a),tile_psnr(b)
      if abs(pb-pa)>0.05:
        v=(math.log(b['bytes'])-math.log(a['bytes']))/(pb-pa)
        if v>0: ks.append(v)
  k[q]=statistics.median(ks)
def units(t,q):
  cs=by[(t,q)]
  if any(c not in cs for c in OPTS): return None
  ref=cs[REF]; sr=sum(b[1] for b in ref['sb']) or 1; sw=sum(b[0] for b in ref['sb']) or 1
  F=[];R=[];W=[]
  for b in range(16):
    rb=ref['sb'][b]
    if rb[1]<=0 or rb[0]<=0: return None
    pr=10*math.log10(255**2*3*4096/max(rb[2],1)); Rr=[];Wr=[]
    for c in OPTS:
      x=cs[c]['sb'][b]; p=10*math.log10(255**2*3*4096/max(x[2],1))
      Rr.append(x[1]*math.exp(-k[q]*(p-pr))*ref['bytes']/sr); Wr.append(x[0]*ref['work']/sw)
    F.append(rb[3:]);R.append(Rr);W.append(Wr)
  return np.array(F,float),np.array(R),np.array(W)
def fit_rel(F,Y,wt,lam=0.1):
  X=(F/F[:,:1])[:,1:]; w=wt/wt.sum(); mu=w@X; sd=np.sqrt(w@(X-mu)**2); sd[sd==0]=1; Z=(X-mu)/sd
  out=[]
  for o in range(Y.shape[1]):
    y=Y[:,o]; ym=w@y
    b=np.linalg.solve((Z*w[:,None]).T@Z+lam*np.eye(Z.shape[1]),(Z*w[:,None]).T@(y-ym)); out.append((ym,b))
  return lambda Fq: np.array([[m+(((f/f[0])[1:]-mu)/sd)@b for (m,b) in out] for f in Fq])
PRICES=[3,1,0.3,0.1,0.03]
MODES=os.environ.get('MODES','none,free4,probe4,probe2,free_all').split(',')
N0=float(os.environ.get('N0','2'))
res=collections.defaultdict(list)
for q in QUALITIES:
  tiles=sorted({t for (t,qq) in by if qq==q})
  U={t:units(t,q) for t in tiles}; tiles=[t for t in tiles if U[t] is not None]
  tr=[t for t in tiles if zlib.crc32(t.encode())&1==0]; te=[t for t in tiles if zlib.crc32(t.encode())&1]
  Ft=np.concatenate([U[t][0] for t in tr]); Rt=np.concatenate([U[t][1] for t in tr]); Wt=np.concatenate([U[t][2] for t in tr])
  pdr=fit_rel(Ft,Rt/Rt[:,:1]-1,Rt[:,0]); pdw=fit_rel(Ft,Wt/Wt[:,:1]-1,Rt[:,0])
  for pr in PRICES:
    for mode in MODES:
      tot=orc=0
      for t in te:
        F,R,W=U[t]; mu=pr*R[:,0].sum()/W[:,0].sum()
        dr=pdr(F); dw=pdw(F)
        er=np.zeros(16); ew=np.zeros(16); n=np.zeros(16)
        every=int(mode[-1]) if mode[-1].isdigit() else 1
        for b in range(16):
          cr=dr[b]+er/(N0+n); cw=dw[b]+ew/(N0+n)
          J=R[b,0]*(1+cr)+mu*W[b,0]*(1+cw)
          order=np.argsort(J); o1,o2=int(order[0]),int(order[1])
          probing=mode!='none' and b%every==0
          if probing:
            for o in (o1,o2):
              er[o]+=R[b,o]/R[b,0]-1-dr[b,o]; ew[o]+=W[b,o]/W[b,0]-1-dw[b,o]; n[o]+=1
            if mode.startswith('free'): tot+=R[b,o1]+mu*W[b,o1]
            else: tot+=min(R[b,o1],R[b,o2])+mu*(W[b,o1]+W[b,o2])
          else: tot+=R[b,o1]+mu*W[b,o1]
        orc+=min((R[:,o]+mu*W[:,o]).sum() for o in range(16))   # per-tile oracle (one option per tile)
      res[(mode,pr)].append(100*(tot/orc-1))
for mode in MODES:
  row=[statistics.mean(res[(mode,pr)]) for pr in PRICES]
  print(f'{mode:9s}',' '.join(f'{x:6.2f}' for x in row),' all',f'{statistics.mean(row):.3f}')
