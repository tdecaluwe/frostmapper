"""what a least-squares 7-tap separable Wiener filter per unit could win on our output without restoration, against what ours and SVT's win"""
import numpy as np,json,math,os,subprocess,sys,tempfile
sys.path.insert(0,'filmwt/tools/avif-encoder/bench/three_price/film'); import film
import oracle
F=film.frames_of('clips/t16.txt'); q=int(sys.argv[1]); R={}
for r in map(json.loads,open('runs/tip.jsonl')): R.setdefault(r['id'],[]).append(r)
def slope(i,x):
  p=np.array(sorted((r['psnr'],math.log(r['bytes'])) for r in R[i])).T; return np.interp(x+.5,*p)-np.interp(x-.5,*p)
def solve(pad,src,y0,y1,x0,x1,taps):   # alternate rows/columns, symmetric taps with unit sum, quantised to 1/128
  r=3; f=[np.zeros(4),np.zeros(4)]; S=pad[y0:y1+2*r,x0:x1+2*r]; T=src[y0:y1,x0:x1]; f[0][0]=f[1][0]=0
  full=lambda t:np.array([t[3],t[2],t[1],1-2*t[1:].sum(),t[1],t[2],t[3]])
  for it in range(4):
    for a in (0,1):
      o=full(f[1-a]); Z=S if a==0 else S.T; t=(T if a==0 else T.T)
      V=sum(o[k]*Z[k:k+t.shape[0]] for k in range(7))   # other direction first
      c=V[:,3:-3]; A=np.stack([(V[:,3-k:V.shape[1]-3-k]+V[:,3+k:V.shape[1]-3+k]-2*c).ravel() for k in range(1,taps+1)]); b=(t-c).ravel()
      f[a][1:]=0; f[a][1:taps+1]=np.linalg.lstsq(A@A.T+np.eye(taps)*1e-3,A@b,rcond=None)[0]
      lo,hi=(np.array([-23,-17,-5])[::-1],None) if 0 else (None,None); f[a]=np.clip(np.round(f[a]*128),[0,-17,-23,-5],[0,46,8,10])/128
  oh,ov=full(f[0]),full(f[1]); V=sum(ov[k]*S[k:k+T.shape[0]] for k in range(7)); H=sum(oh[k]*V[:,k:k+T.shape[1]] for k in range(7))
  return ((np.clip(np.round(H),0,255)-T)**2).sum(),((S[3:-3,3:-3]-T)**2).sum()
G={}
for fr in F:
  n,_,w,h=fr; row=[r for r in R[n] if r['q']==q][0]
  if not float(os.environ.get('LO','.08'))<=row['bytes']*8/w/h<float(os.environ.get('HI','.45')): continue
  src=np.fromfile(fr[1][:-4]+'yuv',np.uint8).astype(float)
  with tempfile.TemporaryDirectory() as d:
    t=json.load(open('filt.json'))[str(q)]; t=eval(os.environ.get('F','lambda t:t'))(t); X=dict(X_ABS=','.join(str(int(v)) for v in t),X_NOCH='1') if 'F' in os.environ else {}; o,_=oracle.enc(fr,q,d,**X); a=oracle.dec(o,w,h,d).astype(float); base=((a-src)**2).sum(); s0=None; db0=10*math.log10(65025*1.5*w*h/base); s=slope(n,db0); m=w*h
    if X:
      z,_=oracle.enc(fr,q,d); zb=((oracle.dec(z,w,h,d).astype(float)-src)**2).sum(); G.setdefault('strengths alone',[]).append(-1000*math.log10(zb/base)*s)
    o2,_=oracle.enc(fr,q,d,**{**X,'X_LR':'1'}); b=oracle.dec(o2,w,h,d); ours=((b-src)**2).sum(); G.setdefault('ours',[]).append((-1000*math.log10(base/ours)*s+100*(len(o2)/len(o)-1)))
    for u in (64,128,256):
      tot=base; bits=0; lam=base*math.log(10)/10/s/(len(o)*8) if 0 else base*(math.log(10)/10)/(s*len(o)*8)
      for off,ww,hh,U,t in ((0,w,h,u,3),(m,w//2,h//2,max(u//2,32),2),(m+m//4,w//2,h//2,max(u//2,32),2)):
        A,S=a[off:off+ww*hh].reshape(hh,ww),src[off:off+ww*hh].reshape(hh,ww); P=np.pad(A,3,'edge')
        for y in range(0,max(hh-U//2,1),U):
          for x in range(0,max(ww-U//2,1),U):
            y1=hh if y+U+U//2>hh else y+U; x1=ww if x+U+U//2>ww else x+U
            e1,e0=solve(P,S,y,y1,x,x1,t); c=18 if t==2 else 26
            bits+=.7
            if e0-e1>lam*c: tot-=e0-e1; bits+=c
      G.setdefault(f'best {u}',[]).append(-1000*math.log10(base/tot)*s+100*bits/8/len(o))
print('F',os.environ.get('F'),'q',q,'frames',len(G['ours'])); 
for k,v in G.items(): print('  %-10s %+.2f (%.2f)'%(k,np.mean(v),np.std(v)/len(v)**.5),' '.join('%+.1f'%x for x in v))
