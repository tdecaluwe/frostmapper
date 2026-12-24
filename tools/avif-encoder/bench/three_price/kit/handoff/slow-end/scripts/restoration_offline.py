# lr.py TILES RUN.j s : loop restoration on the decoded picture, fitted and judged per unit with its bits; size % per layer group
import sys,json,subprocess,collections,math,numpy as np,os
DY=os.environ['DYUV']
pth=dict(l.split()[:2] for l in open(sys.argv[1])); R=[json.loads(l) for l in open(sys.argv[2]) if l[0]=='{']; R=[r for r in R if r['s']==float(sys.argv[3])]
if len(sys.argv)>4: a,b=map(int,sys.argv[4].split('/')); R=R[a::b]
o=subprocess.run([DY],input=('\n'.join(r['file'] for r in R)+'\n').encode(),capture_output=True).stdout
A=np.frombuffer(o,np.uint8).reshape(len(R),1+3*65536); RAW=int(os.environ.get('RAW','0'))
if RAW:
  NF={(r['id'],r['q'],r['s']):r['file'] for r in map(json.loads,(l for l in open('r/lrraw.j') if l[0]=='{'))}
  A2=np.frombuffer(subprocess.run([DY],input=('\n'.join(NF[r['id'],r['q'],r['s']] for r in R)+'\n').encode(),capture_output=True).stdout,np.uint8).reshape(len(R),1+3*65536)
else: A2=A
WP=[1,1.086,.825]; LO=[-5,-23,-17]; HI=[10,8,46]
K={20:.0925,30:.0875,40:.085,60:.078,80:.073,85:.0715}
def subexp(n,k,r,a):   # bits of a against reference r, both 0..n-1
  f=lambda r,a:(a if a>2*r else 2*(a-r) if a>=r else 2*(r-a)-1)
  t=f(r,a) if 2*r<=n else f(n-1-r,n-1-a); mk=0;q=0;b=0
  while 1:
    B=k+q-1 if q else k; S=1<<B
    if n<=mk+3*S: return b+max(1,int(np.ceil(np.log2(max(n-mk,1)))))
    b+=1
    if t<mk+S: return b+B
    q+=1; mk+=S
P3=lambda x:np.pad(x,3,mode='edge')
def filt1(q,c):  # along last axis, q padded 3
  y=q[...,3:-3].copy()
  for i in range(3):
    if c[i]: y=y+c[i]/128*(q[...,i:q.shape[-1]-6+i]+q[...,6-i:q.shape[-1]-i]-2*q[...,3:-3])
  return y
def wiener(pad,S,W,p):   # pad: unit with 3 pixels around
  k0=0 if p==0 else 1; h=[0,0,0]; v=[0,0,0]
  for it in range(4):
    for ax in (1,0):
      q=pad if ax==1 else pad.T
      s=(S if ax==1 else S.T); w=(W if ax==1 else W.T); o=v if ax==1 else h
      y=filt1(q.T,o).T   # the other axis first
      F=[(y[:,i:y.shape[1]-6+i]+y[:,6-i:y.shape[1]-i]-2*y[:,3:-3])/128 for i in range(k0,3)]; b=y[:,3:-3]
      M=np.array([[(w*f*g).sum() for g in F] for f in F])+np.eye(3-k0); r=np.array([(w*f*(s-b)).sum() for f in F])
      c=[0]*k0+[int(min(max(round(z),LO[i+k0]),HI[i+k0])) for i,z in enumerate(np.linalg.solve(M,r))]
      if ax==1: h=c
      else: v=c
  y=filt1(filt1(pad.T,v).T,h); return np.clip(np.round(y),0,255),h+v
SG=[(2,1,140,3236),(2,1,112,2158),(2,1,93,1618),(2,1,80,1438),(2,1,70,1295),(2,1,58,1177),(2,1,47,1079),(2,1,37,996),(2,1,30,925),(2,1,25,863),(0,1,0,2589),(0,1,0,1618),(0,1,0,1177),(0,1,0,925),(2,0,56,0),(2,0,22,0)]
def box(x,r):  # box sums of a padded plane, result shrinks by r each side
  c=np.pad(np.cumsum(np.cumsum(x,0),1),((1,0),(1,0))); k=2*r+1; return c[k:,k:]-c[:-k,k:]-c[k:,:-k]+c[:-k,:-k]
def guided(x,r,s):   # x plane 256x256
  q=np.pad(x,r+1,mode='edge'); n=(2*r+1)**2; B=box(q,r); A2=box(q*q,r); p=np.maximum(A2*n-B*B,0); z=np.minimum(np.floor(p*s/(1<<20)+.5),255)
  a=np.where(z>=255,256,np.where(z==0,1,np.floor((z*256+z/2)/(z+1)))); b=(256-a)*B/n
  def near(m):
    N=m[:-2,1:-1]+m[2:,1:-1]; D=m[:-2,:-2]+m[:-2,2:]+m[2:,:-2]+m[2:,2:]; H=m[1:-1,:-2]+m[1:-1,2:]; C=m[1:-1,1:-1]
    if r==1: return (4*(C+N+H)+3*D)/32
    e=(6*N+5*D)/32; o=(6*C+5*H)/16; e[1::2]=o[1::2]; return e
  return (near(a)*x+near(b))/256
D=collections.defaultdict(lambda:collections.defaultdict(float)); base=collections.defaultdict(float)
KIND=['wY','wUV','sY','sUV','bestY','bestUV','bestall']
for r,a,a2 in zip(R,A,A2):
  src=np.fromfile(pth[r['id']],np.uint8).reshape(256,256,4).astype(float); w=(src[...,3]/255)**2; R_,G,B=src[...,0],src[...,1],src[...,2]; Y=.299*R_+.587*G+.114*B; S=[Y,128+(B-Y)/1.772,128+(R_-Y)/1.402]
  rec=a[1:].reshape(3,256,256).astype(float); mono=a[0]; T=max(sum(WP[p]*(w*(rec[p]-S[p])**2).sum() for p in range(1 if mono else 3)),65536*.02)
  bytes_per=lambda dsse:K[r['q']]*4.3429*r['bytes']/T*dsse   # bytes an error reduction is worth
  res={}
  for p in range(1 if mono else 3):
    SGF={}
    for i,(r0,r1,s0,s1) in enumerate(SG):
      SGF[i]=(guided(rec[p],2,s0) if r0 else None,guided(rec[p],1,s1) if r1 else None)
    raw=a2[1:].reshape(3,256,256)[p].astype(float); padr=P3(raw); pad=P3(rec[p]); refw=[3,-7,15]*2; refs=[-32,31]; tot=collections.defaultdict(float); refw2=list(refw); refs2=list(refs)
    pw=ps=.4; pb=[.29,.4,.31]
    for y in range(0,256,64):
      for x in range(0,256,64):
        U=np.s_[y:y+64,x:x+64]; W=w[U]; So=S[p][U]; X=rec[p][U]; e0=(W*(X-So)**2).sum(); WF=W.copy(); IN=int(os.environ.get('INNER','0'))
        if IN: WF[:,64-IN:]=0; WF[64-IN:]=0
        if not W.any(): continue
        z,c=wiener(padr[y:y+70,x:x+70],So,WF,p); est=bytes_per(WP[p]*(WF*((raw[U]-So)**2-(z-So)**2)).sum()); h_,v_=c[:3],c[3:]; z=np.clip(np.round(filt1(filt1(pad[y:y+70,x:x+70].T,v_).T,h_)),0,255); e1=(W*(z-So)**2).sum(); gw=bytes_per(WP[p]*(e0-e1))
        wb=lambda ref:sum(subexp(HI[i%3]-LO[i%3]+1,i%3+1,ref[i]-LO[i%3],c[i]-LO[i%3]) for i in range(6) if not(p and i%3==0))
        best=(0,None,None)
        for i,(f0,f1) in SGF.items():
          F=[(f[U]-X) for f in (f0,f1) if f is not None]; M=np.array([[(W*f*g).sum() for g in F] for f in F])+np.eye(len(F))*1e-3; v=np.linalg.solve(M,[(W*f*(So-X)).sum() for f in F])
          if f0 is None: q0=0; q1=v[0]
          elif f1 is None: q0=v[0]; q1=0
          else: q0,q1=v
          x0=int(min(max(round(q0*128),-96),31)); 
          if f1 is None: x1=95 if 128-x0>95 else 128-x0
          else: x1=int(min(max(round(128-x0-q1*128),-32),95))
          x1=min(max(x1,-32),95); w1=0 if f1 is None else 128-x0-x1
          zz=np.clip(np.round(X+(x0/128*(f0[U]-X) if f0 is not None else 0)+(w1/128*(f1[U]-X) if f1 is not None else 0)),0,255); g=bytes_per(WP[p]*(e0-(W*(zz-So)**2).sum()))
          if g>best[0]: best=(g,(x0,x1),i)
        sb=lambda ref:4+subexp(128,4,ref[0]+96,best[1][0]+96)+subexp(128,4,ref[1]+32,best[1][1]+32)
        # each type alone (adaptive flag), then both
        for name,g,b,P in (('w',gw,wb(refw),pw),('s',best[0],sb(refs) if best[1] else 0,ps)):
          use=(est if name=='w' and (RAW or IN) else g)>(b-math.log2(P)+math.log2(1-P))/8 and (name=='w' or best[1])
          tot[name]+=-g+(b-math.log2(P))/8 if use else -math.log2(1-P)/8
          P2=P+((1-P) if use else -P)/16
          if name=='w': pw=P2
          else: ps=P2
          if use:
            if name=='w': refw=c
            else: refs=best[1]
        J=[-math.log2(pb[0])/8,-gw+(wb(refw2)-math.log2(pb[1]))/8,-best[0]+(sb(refs2)-math.log2(pb[2]))/8 if best[1] else 9e9]; k=int(np.argmin(J)); tot['b']+=J[k]
        pb=[q+((k==i)-q)/16 for i,q in enumerate(pb)]
        if k==1: refw2=c
        if k==2: refs2=best[1]
    for n in 'wsb':
      t=min(0,tot[n]); res[n,p]=t
  l=r['id'].split('__')[0]
  for g in ([l] if l in('kodak','kartverket') else [])+(['maps'] if l!='kodak' else [])+([l] if l not in('kodak','kartverket') else []):
    base[g,r['q']]+=r['bytes']
    for n,k in (('w','wiener'),('s','guided'),('b','either')):
      D[g,r['q']][k+' Y']+=res[n,0]; D[g,r['q']][k+' UV']+=res.get((n,1),0)+res.get((n,2),0)
print(json.dumps([[g,q,base[g,q],dict(D[g,q])] for g,q in base]))
