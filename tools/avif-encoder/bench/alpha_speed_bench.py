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
import json, statistics, hashlib, random
randomizer=random.Random(42)
def sample(cli,rgba,q,aq,speed,d,bias=1,penalty=65536):
 src=d/"in.rgba"; out=d/"out.avif"; rgba.tofile(src)
 p=subprocess.run([cli,str(src),str(q),str(out)],env={**os.environ,"TINY_AVIF":str(aq),"TINY_SPEED":str(speed),"TINY":f"alpha_bias16={bias},alpha_endpoint_penalty={penalty}","TINY_STATS":"1"},check=True,capture_output=True,text=True)
 stats=json.loads(next(l for l in p.stderr.splitlines() if l.startswith('{"ms"')))
 a=dict(zip(stats["names"],stats["alpha"]))
 w=dict(zip(stats["work_names"],stats["work"]))
 return stats["cpu_ms"],hashlib.sha256(out.read_bytes()).hexdigest(),a.get("qidx"),w.get("frames")
def compare(name,rgba,q,aq,speed,d,configs):
 results={k:[] for k in configs}
 for i in range(15):
  order=list(configs); randomizer.shuffle(order)
  for k in order:
   cli,aq0,bias,pen=configs[k]
   results[k].append(sample(cli,rgba,q,aq0,speed,d,bias,pen))
 out={}
 for k,v in results.items():
  out[k]=dict(ms=statistics.median(x[0] for x in v),hash=v[0][1],qidx=v[0][2],frames=v[0][3],stable=len(set(x[1] for x in v))==1)
 print("SPEED "+json.dumps(dict(case=name,q=q,aq=aq,speed=speed,results=out)),flush=True)
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp)
 rgb=np.stack([ramp(120+80*np.sin(x/12)*np.cos(y/15)),ramp(130+60*np.cos(y/7)),ramp(100+70*np.sin((x+y)/9))],axis=-1)
 for name,col in [("opaque smooth",rgb),("opaque noisy",rng.integers(0,256,(256,256,3),dtype=np.uint8)),("opaque map",np.stack([((x//24+y//24)%4*70).astype(np.uint8),((x//16)%3*100).astype(np.uint8),((y//32)%4*60).astype(np.uint8)],axis=-1))]:
  rgba=np.empty((256,256,4),np.uint8);rgba[:,:,:3]=col;rgba[:,:,3]=255
  for q in (60,75,95,100):
   for speed in (.55,.75,1):
    compare(name,rgba,q,100,speed,d,{"base":(base,100,1,65536),"proto":(proto,100,1,65536)})
 for name,a in cases.items():
  if a.ndim!=2: continue
  rgba=np.empty((256,256,4),np.uint8);rgba[:,:,:3]=[90,130,170];rgba[:,:,3]=a
  for aq in (60,75,95):
   compare(name,rgba,75,aq,.75,d,{"base_lossless":(base,100,1,65536),"proto_lossless":(proto,100,1,65536),"base_lossy":(base,aq,1,65536),"proto_lossy":(proto,aq,1,65536),"proto_weak":(proto,aq,0,0)})
