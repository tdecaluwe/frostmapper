"""per 64x64 squared error of one coded frame under every filter strength, by patching the header. writes ora/NAME_Q.npz"""
import sys,os,subprocess,tempfile,json,re,numpy as np,concurrent.futures as cf
sys.path.insert(0,'/home/user/w/filmwt/tools/avif-encoder/bench/three_price/film'); import film
BIN='/home/user/w/gx2.bin'; S=os.environ.get('S','0')
def enc(fr,q,d,**x):
  env={**os.environ,'TP_SUBSAMPLE':'420','TP_WITH_EFFORT':S,'X_LR':'0','X_LOG':'1',**x}; open(d+'/l','w').write(f'{fr[0]} {fr[1]} {fr[2]}x{fr[3]}\n')
  r=subprocess.run([BIN,d+'/l',str(q),S,'1',d],env=env,capture_output=True,text=True); row=json.loads([l for l in r.stdout.splitlines() if l[0]=='{'][0])
  return film.payload(open(row['file'],'rb').read()),[int(v) for v in re.findall(r'FILT (.*)',r.stderr)[-1].split()]
def dec(data,w,h,d):
  open(d+'/x.obu','wb').write(b'\x12\0'+data); o=subprocess.run(['ffmpeg','-v','error','-threads','1','-c:v','libdav1d','-f','obu','-i',d+'/x.obu','-frames:v','1','-f','rawvideo','-'],capture_output=True)
  a=np.frombuffer(o.stdout,np.uint8); assert a.size==w*h*3//2,o.stderr[-300:]; return a
def job(fr,q):
  n,_,w,h=fr; out=f'ora/{n}_{q}.npz'
  if os.path.exists(out): return
  src=np.fromfile(fr[1][:-4]+'yuv',np.uint8)
  def fb(a):   # per 64x64: luma, both chroma
    e=(a.astype(np.int32)-src)**2; m=w*h; R=[]
    for off,ww,hh,b in ((0,w,h,64),(m,w//2,h//2,32),(m+m//4,w//2,h//2,32)):
      p=e[off:off+ww*hh].reshape(hh,ww); R.append(np.add.reduceat(np.add.reduceat(p,np.arange(0,hh,b),0),np.arange(0,ww,b),1).ravel())
    return R[0],R[1]+R[2]
  with tempfile.TemporaryDirectory() as d:
    a,_=enc(fr,q,d,X_ABS='21,5,0,0,0,0'); b,_=enc(fr,q,d,X_ABS='42,5,15,3,15,3'); _,tab=enc(fr,q,d)if 0 else (0,None)
    A,B=(np.unpackbits(np.frombuffer(z,np.uint8)) for z in (a,b)); assert len(A)==len(B); x=np.flatnonzero(A!=B); assert len(x)==36,(n,q,len(x))
    lf,cd=x[:24],x[24:]; assert (np.diff(cd)==1).all()
    def put(l,p,s):
      z=A.copy(); z[lf]=np.tile([l>>k&1 for k in range(5,-1,-1)],4); z[cd]=np.tile([p>>k&1 for k in (3,2,1,0)]+[s>>k&1 for k in (1,0)],2); return np.packbits(z).tobytes()
    t=json.load(open('filt.json'))[str(q)]; L=sorted({max(1,round(t[0]*k)) for k in (1,1.6,2.2,3)} if t[0] else {1,2}); L=[min(l,63) for l in L]
    T={}
    for l in L:
      for p in range(16):
        for s in range(4):
          if l==0 and p+s: continue
          if p in (3,5,7,9,11,13,14): continue
          T[l,p,s]=fb(dec(put(l,p,s),w,h,d))
    k=list(T); np.savez_compressed(out,keys=np.array(k),y=np.array([T[i][0] for i in k]),c=np.array([T[i][1] for i in k]),bytes=len(a),table=t,wh=(w,h))
if __name__=='__main__':
  os.makedirs('ora',exist_ok=True); F=film.frames_of(sys.argv[1]); Q=[int(q) for q in sys.argv[2].split(',')]
  if not os.path.exists('filt.json'):
    with tempfile.TemporaryDirectory() as d: S='1'; json.dump({q:enc(F[3],q,d)[1][1:] for q in range(4,96,2)},open('filt.json','w')); S=os.environ.get('S','0')
  with cf.ThreadPoolExecutor(4) as p:
    for r in [p.submit(job,f,q) for f in F for q in Q]: r.result()
