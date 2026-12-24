"""where in the unit the gain and the losses lie"""
import os,json,subprocess,numpy as np,collections
exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'wiener_realised.py')).read().split("rows=[]")[0])
tot=collections.Counter(); neg=collections.Counter(); worst=[]
for q in(20,40,60,80):
  R,m,W=load(f'{os.environ["WORK"]}/tmp/zW{q}'); _,_,Z=load(f'{os.environ["WORK"]}/tmp/zZ{q}'); enc=[]
  for l in open(f'{os.environ["WORK"]}/tmp/zW{q}/log.e'):
    if l.startswith('LRU'):
      f=l.split()[1:]
      if f[:3]==['0','0','0']: enc.append([])
      enc[-1].append(f)
  for r,w,z,e in zip(R,W,Z,enc[1:]):
    src=np.fromfile(pth[r['id']],np.uint8).reshape(256,256,4).astype(float); r_,g,b=[src[...,i] for i in range(3)]; Y=.299*r_+.587*g+.114*b; S=[Y,128+(b-Y)/1.772,128+(r_-Y)/1.402]
    for f in e:
      x,y,p,u=map(int,f[:4])
      if not u: continue
      d=((z[p]-S[p])**2-(w[p]-S[p])**2)*float(f[5]); a=dict(above=d[max(y-8,0):y,x:x+64].sum(),right=d[y:min(y+56,256),x+61:x+64].sum() if x<192 else 0,first3=d[y:y+3,x:x+61].sum(),inside=d[y+3:min(y+56,256),x:x+61].sum())
      for k,v in a.items(): tot[p>0,k]+=v; neg[p>0,k]+=min(v,0)
      worst.append((sum(a.values()),r['id'],q,p,x,y,{k:round(v) for k,v in a.items()}))
for k in sorted(tot): print(k,'gain %.0f, losses in it %.0f'%(tot[k],neg[k]))
for w in sorted(worst,key=lambda w:w[0])[:10]: print(w)
