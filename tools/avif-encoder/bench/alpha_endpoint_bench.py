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
def encode(cli,rgba,q,d,bias=2,penalty=65536):
 src=d/"in.rgba"; out=d/"out.avif"; png=d/"out.png"
 rgba.tofile(src)
 subprocess.run([cli,str(src),"75",str(out)],env={**os.environ,"TINY_AVIF":str(q),"TINY_SPEED":"0.75","TINY":f"alpha_bias16={bias},alpha_endpoint_penalty={penalty}"},check=True,capture_output=True)
 subprocess.run(["avifdec",str(out),str(png)],check=True,capture_output=True)
 a=np.asarray(Image.open(png).convert("RGBA"))[:,:,3]
 # Parse item extents to measure alpha separately using repository utility.
 data=out.read_bytes()
 sys.path.insert(0,"tools/avif-encoder/bench")
 import avif_boxes
 info=avif_boxes.check(data)
 return len(data), a, sum(i['bytes'] for i in info['items'].values() if i['kind']=='alpha')
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp)
 print("case,quality,bias16,penalty,baseline_total,prototype_total,baseline_alpha,prototype_alpha,alpha_mae,endpoint_errors",flush=True)
 for name, a in cases.items():
  if a.ndim==2:
   rgba=np.empty((256,256,4),np.uint8); rgba[:,:,:3]=[90,130,170]; rgba[:,:,3]=a
  else: rgba=a; a=rgba[:,:,3]
  b, dec, ba=encode(base,rgba,100,d)
  assert np.array_equal(a,dec)
  for q in (60,75,85,95):
   for bias in (0,1,2,4,8):
    for penalty in (0,65536):
     n,dec,na=encode(proto,rgba,q,d,bias,penalty)
     err=np.count_nonzero((dec!=a)&((a==0)|(a==255)))
     mae=np.abs(dec.astype(int)-a).mean()
     print(f"{name},{q},{bias},{penalty},{b},{n},{ba},{na},{mae:.4f},{err}",flush=True)
     assert err==0
