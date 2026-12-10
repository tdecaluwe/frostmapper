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
import json
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp)
 for name, a in cases.items():
  if a.ndim==2:
   rgba=np.empty((256,256,4),np.uint8); rgba[:,:,:3]=[90,130,170]; rgba[:,:,3]=a
  else: rgba=a; a=rgba[:,:,3]
  b, dec, ba=encode(base,rgba,100,d)
  assert np.array_equal(a,dec)
  mask=(a>0)&(a<255)
  for q in (60,75,85,95):
   for bias in (1,2):
    n,dec,na=encode(proto,rgba,q,d,bias,65536)
    delta=dec.astype(int)-a.astype(int)
    assert not np.any(delta[~mask])
    e=delta[mask]; ab=np.abs(e)
    if not len(e): continue
    near=np.zeros_like(mask)
    for dy,dx in ((0,1),(0,-1),(1,0),(-1,0)):
     shifted=np.roll(~mask,(dy,dx),(0,1))
     if dy==1: shifted[0,:]=False
     if dy==-1: shifted[-1,:]=False
     if dx==1: shifted[:,0]=False
     if dx==-1: shifted[:,-1]=False
     near |= shifted
    edge=delta[near&mask]
    def metrics(e):
     ab=np.abs(e)
     return dict(count=len(e),mean=float(e.mean()),mae=float(ab.mean()),rmse=float(np.sqrt(np.mean(e*e))),p95=float(np.percentile(ab,95)),p99=float(np.percentile(ab,99)),p999=float(np.percentile(ab,99.9)),max=int(ab.max()),hist=[int(np.count_nonzero(ab==i)) for i in range(9)]+[int(np.count_nonzero(ab>=9))],signed_hist={str(i):int(np.count_nonzero(e==i)) for i in np.unique(e)})
    print("DIST "+json.dumps(dict(case=name,q=q,bias16=bias,alpha_bytes=na,all=metrics(e),edge=metrics(edge) if len(edge) else None)),flush=True)
