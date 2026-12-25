import numpy as np,json,math,os,subprocess,sys,tempfile,concurrent.futures as cf
sys.path.insert(0,'filmwt/tools/avif-encoder/bench/three_price/film'); import film
src=open('wien.py').read(); i=src.index('def solve('); exec(src[i:src.index('G={}')])
R={}
for r in map(json.loads,open('out/tb_qk2_u0.j')): R.setdefault(r['id'],[]).append(r)
def slope(i,x):
  p=sorted((r['psnr'],math.log(r['bytes'])) for r in R[i]); p=[a for k,a in enumerate(p) if not k or a[0]>p[k-1][0]]; p=np.array(p).T; return np.interp(x+.5,*p)-np.interp(x-.5,*p)
def job(a):
  (n,path),q=a; d0=np.fromfile(path,np.uint8).reshape(-1,4); w=int(len(d0)**.5)
  if w*w!=len(d0) or d0[:,3].min()<255: return None
  r,g,b=(d0[:,i].astype(np.int64) for i in range(3))
  S=[np.clip((19595*r+38470*g+7471*b+32768)>>16,0,255),np.clip(((-11059*r-21709*g+32768*b+32768)>>16)+128,0,255),np.clip(((32768*r-27439*g-5329*b+32768)>>16)+128,0,255)]; S=[p.reshape(w,w).astype(float) for p in S]
  with tempfile.TemporaryDirectory() as d:
    open(d+'/l','w').write(open('tiles/qk2.txt').read().split(n+' ')[1].split('\n')[0].join([n+' ','\n']))
    def enc(lr):
      e={**os.environ,'TP_WITH_EFFORT':'0','X_LR':lr}; o=subprocess.run(['./gx2.bin',d+'/l',str(q),'0','1',d],env=e,capture_output=True,text=True); f=json.loads([l for l in o.stdout.splitlines() if l[0]=='{'][0])['file']; x=film.payload(open(f,'rb').read())
      open(d+'/x.obu','wb').write(b'\x12\0'+x); a=np.frombuffer(subprocess.run(['ffmpeg','-v','error','-threads','1','-c:v','libdav1d','-f','obu','-i',d+'/x.obu','-frames:v','1','-f','rawvideo','-'],capture_output=True).stdout,np.uint8)
      return x,a
    o,a=enc('0'); o2,b=enc('1')
  if a.size!=3*w*w: return None
  err=lambda z:sum(((z[k*w*w:(k+1)*w*w].reshape(w,w)-S[k])**2).sum() for k in range(3)); base=err(a.astype(float))
  if base/w/w/3>400 or base==0: return None
  db=10*math.log10(65025*3*w*w/base); s=slope(n,db); 
  if not 0<s<.6: return None
  out={'ours':-1000*math.log10(base/err(b.astype(float)))*s+100*(len(o2)/len(o)-1)}; lam=base*(math.log(10)/10)/(s*len(o)*8)
  for u in (64,128,256,512):
    tot,bits=base,0
    for k in range(3):
      A=a[k*w*w:(k+1)*w*w].reshape(w,w).astype(float); P=np.pad(A,3,'edge')
      for y in range(0,w,u):
        for x in range(0,w,u):
          e1,e0=solve(P,S[k],y,min(w,y+u),x,min(w,x+u),2 if k else 3); c=18 if k else 26; bits+=.7
          if e0-e1>lam*c: tot-=e0-e1; bits+=c
    out[u]=-1000*math.log10(base/tot)*s+100*bits/8/len(o)
  return n.split('__')[0],w,out
T=[l.split()[:2] for l in open('tiles/qk2.txt') if l.strip()]
for q in map(int,sys.argv[1].split(',')):
  with cf.ProcessPoolExecutor(4) as p: X=[x for x in p.map(job,[(t,q) for t in T]) if x]
  print('q',q,'tiles',len(X),'widths',sorted({x[1] for x in X}),' '.join('%s %+.2f(%.2f)'%(k,np.mean([x[2][k] for x in X]),np.std([x[2][k] for x in X])/len(X)**.5) for k in X[0][2]))
  L=sorted({x[0] for x in X}); print('   256 by layer',' '.join('%s %+.2f/%+.2f'%(l,np.mean([x[2]['ours'] for x in X if x[0]==l]),np.mean([x[2][256] for x in X if x[0]==l])) for l in L))
