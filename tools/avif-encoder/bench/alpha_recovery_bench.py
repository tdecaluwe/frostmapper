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
# Real Kartverket Grey fixtures, one per area/zoom as in layer regression.
import io
import fetch_more as M
import fetch_tiles as F
for terrain,lat,lon in M.NO:
 for z in (15,16):
  try:
   tx,ty=F.tile_xy(lat,lon,z)
   cfg=M.P["kv-grey"]
   data,_=M.get(cfg["url"].format(z=z,x=tx,y=ty,**cfg["kw"]),cfg["pause"])
   if data:
    a=np.asarray(Image.open(io.BytesIO(data)).convert("RGBA"))
    if a.shape==(256,256,4): cases[f"kv-grey/{terrain}/{z}"]=a
  except Exception as ex: print("FETCH_ERROR",terrain,z,repr(ex),flush=True)
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp); src=d/"in.rgba";out=d/"out.avif";png=d/"out.png"
 for name,a in cases.items():
  if a.ndim==2:
   rgba=np.empty((256,256,4),np.uint8);rgba[:,:,:3]=[90,130,170];rgba[:,:,3]=a
  else: rgba=a; a=rgba[:,:,3]
  if not np.any(a<255): continue
  rgba.tofile(src)
  for q in (60,75,95):
   for speed in (.55,.65,.75,.85,1):
    vals={mode:[] for mode in range(5)}; results={}
    for i in range(5):
     order=list(vals);random.Random(i).shuffle(order)
     for mode in order:
      p=subprocess.run([proto,str(src),str(q),str(out)],env={**os.environ,"TINY_AVIF":str(q),"TINY_SPEED":str(speed),"TINY":f"alpha_bias16=1,alpha_endpoint_penalty=65536,alpha_even_work={mode}","TINY_STATS":"1"},check=True,capture_output=True,text=True)
      st=json.loads(next(l for l in p.stderr.splitlines() if l.startswith('{"ms"')))
      vals[mode].append(st["cpu_ms"])
      if i==0:
       ast=dict(zip(st["names"],st["alpha"]));wk=dict(zip(st["work_names"],st["work"]))
       subprocess.run(["avifdec",str(out),str(png)],check=True,capture_output=True)
       dec=np.asarray(Image.open(png).convert("RGBA"));err=dec[:,:,3].astype(int)-a
       assert not np.any(err[(a==0)|(a==255)]) and ast["qidx"]>0 and wk["frames"]==2
       import hashlib
       results[mode]=dict(bytes=ast["bytes"],total=out.stat().st_size,mae=float(np.abs(err).mean()),mse=float(np.mean(err*err)),rgb_mse=float(np.mean((dec[:,:,:3].astype(int)-rgba[:,:,:3])**2)),hash=hashlib.sha256(out.read_bytes()).hexdigest())
    assert results[1]["hash"]==results[2]["hash"], ("kernel regression",name,q,speed)
    for mode in vals: results[mode]["ms"]=statistics.median(vals[mode])
    print("RECOVERY "+json.dumps(dict(case=name,q=q,speed=speed,results=results)),flush=True)
