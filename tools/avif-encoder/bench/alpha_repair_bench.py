import os, subprocess, tempfile, pathlib, sys
import numpy as np
from PIL import Image
base, proto = map(os.path.abspath, sys.argv[1:3])
y,x=np.mgrid[:256,:256]
rng=np.random.default_rng(42)
def ramp(v): return np.clip(v,0,255).astype(np.uint8)
cases={
 "binary coast":np.where(x<120+30*np.sin(y/25),255,0).astype(np.uint8),
 "soft coast":ramp((120+30*np.sin(y/25)-x)*32+128),
 "hillshade":ramp(128+85*np.sin(x/17)*np.cos(y/23)+30*np.sin((x+y)/7)),
 "masked hillshade":np.where(x<120+30*np.sin(y/25),ramp(128+85*np.sin(x/17)*np.cos(y/23)),0).astype(np.uint8),
 "snow overlay":ramp(128+160*np.sin(x/36)*np.cos(y/43)),
 "noisy translucent":ramp(128+40*np.sin(x/16)+rng.normal(0,6,x.shape)),
}
cache=pathlib.Path(".cache/avif-tiles")
for p in sorted(cache.glob("*/*/*")):
 if p.suffix.lower() not in (".png",".webp",".jpg",".jpeg"): continue
 a=np.asarray(Image.open(p).convert("RGBA"))
 if a.shape==(256,256,4) and a[:,:,3].min()<255: cases[str(p)]=a
import json, random
rng=np.random.default_rng(137)
for share in (.01,.1,.5,.9):
 a=rng.integers(1,255,(256,256),dtype=np.uint8)
 m=rng.random(a.shape)<share
 a[m]=rng.choice(np.array([0,255],np.uint8),m.sum())
 cases[f"random endpoints {share}"]=a
cases["checker endpoints"]=np.where((x+y)%3==0,0,np.where((x+y)%3==1,255,127)).astype(np.uint8)
cases["thin lines"]=np.where(x%7==0,0,np.where(y%9==0,255,128)).astype(np.uint8)
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp)
 for name,a in cases.items():
  if a.ndim!=2: continue
  rgba=np.empty((256,256,4),np.uint8);rgba[:,:,:3]=[90,130,170];rgba[:,:,3]=a
  src=d/"in.rgba";rgba.tofile(src);out=d/"out.avif";png=d/"out.png"
  for q in (2,20,40,60,75,85,95,99):
   for bias,penalty in ((0,0),(1,65536)):
    for speed in (.55,.75,1):
     p=subprocess.run([proto,str(src),"75",str(out)],env={**os.environ,"TINY_AVIF":str(q),"TINY_SPEED":str(speed),"TINY":f"alpha_bias16={bias},alpha_endpoint_penalty={penalty}","TINY_STATS":"1"},capture_output=True,text=True)
     if p.returncode:
      print("FAIL",name,q,bias,speed,p.returncode,p.stderr,flush=True);raise RuntimeError("encode failed")
     st=json.loads(next(l for l in p.stderr.splitlines() if l.startswith('{"ms"')))
     ast=dict(zip(st["names"],st["alpha"]));wk=dict(zip(st["work_names"],st["work"]))
     subprocess.run(["avifdec",str(out),str(png)],check=True,capture_output=True)
     dec=np.asarray(Image.open(png).convert("RGBA"))[:,:,3];err=dec.astype(int)-a
     bad=int(np.count_nonzero(err[(a==0)|(a==255)]))
     print("REPAIR "+json.dumps(dict(case=name,q=q,bias=bias,speed=speed,bad=bad,qidx=ast["qidx"],frames=wk["frames"],bytes=ast["bytes"],mae=float(np.abs(err).mean()),ms=st["cpu_ms"],idtx=ast["tx_idtx"])),flush=True)
     assert bad==0 and ast["qidx"]>0 and wk["frames"]==2
