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
import json, statistics, random
rng=np.random.default_rng(137)
cases["fine noise"]=ramp(128+40*np.sin(x/16)+rng.normal(0,2,x.shape))
cases["strong noise"]=ramp(128+40*np.sin(x/16)+rng.normal(0,16,x.shape))
cases["random translucent"]=rng.integers(1,255,(256,256),dtype=np.uint8)
cases["mixed texture"]=np.where(x<128,cases["hillshade"],cases["noisy translucent"]).astype(np.uint8)
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp); src=d/"in.rgba";out=d/"out.avif";png=d/"out.png"
 for name,a in cases.items():
  if a.ndim!=2: continue
  rgba=np.empty((256,256,4),np.uint8);rgba[:,:,:3]=[90,130,170];rgba[:,:,3]=a;rgba.tofile(src)
  for q in (60,75,95):
   for speed in (.55,.65,.75,.85,1):
    vals={0:[],1:[]}; results={}
    for i in range(7):
     for mode in ((0,1) if i%2==0 else (1,0)):
      p=subprocess.run([proto,str(src),"75",str(out)],env={**os.environ,"TINY_AVIF":str(q),"TINY_SPEED":str(speed),"TINY":f"alpha_bias16=1,alpha_endpoint_penalty=65536,alpha_even_work={mode}","TINY_STATS":"1"},check=True,capture_output=True,text=True)
      st=json.loads(next(l for l in p.stderr.splitlines() if l.startswith('{"ms"')))
      vals[mode].append(st["cpu_ms"])
      if i==0:
       ast=dict(zip(st["names"],st["alpha"]));wk=dict(zip(st["work_names"],st["work"]))
       subprocess.run(["avifdec",str(out),str(png)],check=True,capture_output=True)
       dec=np.asarray(Image.open(png).convert("RGBA"))[:,:,3];err=dec.astype(int)-a
       assert not np.any(err[(a==0)|(a==255)]) and ast["qidx"]>0 and wk["frames"]==2
       results[mode]=dict(bytes=ast["bytes"],mae=float(np.abs(err).mean()),mse=float(np.mean(err*err)),work=wk)
    for mode in (0,1): results[mode]["ms"]=statistics.median(vals[mode])
    print("TUNE "+json.dumps(dict(case=name,q=q,speed=speed,results=results)),flush=True)
