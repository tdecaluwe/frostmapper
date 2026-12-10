"""Stratified real-provider regression; report missing providers explicitly."""
import os, sys, json, pathlib, subprocess, tempfile, statistics, hashlib, random, math
import numpy as np
from PIL import Image
import common as C
import fetch_tiles as F
import fetch_more as M
import avif_boxes
cli=os.path.abspath(sys.argv[1])
providers=list(dict.fromkeys(C.PROVIDERS+C.CARTO_MORE+C.AERIAL+['ign-ortho-ho','ch-aerial-ho']))
# Keep requests modest: one tile per area and zoom, including coastal/coverage areas.
def collect(provider):
 if provider in F.PROVIDERS:
  plan=F.plan(provider); seen=set(); entries=[]
  for terrain,z,x,y in plan:
   key=(terrain,z)
   if key in seen: continue
   seen.add(key);entries.append((terrain,z,x,y))
  cfg=F.PROVIDERS[provider]
  for terrain,z,x,y in entries:
   yield terrain,z,x,y,cfg['url'].format(z=z,x=x,y=y),cfg['pause']
 else:
  cfg=M.P[provider]
  if cfg.get('derived'): return
  for terrain,lat,lon in cfg['areas']:
   for z in cfg['zs']:
    x,y=M.polar_xy(lat,lon,z) if cfg.get('polar') else F.tile_xy(lat,lon,z)
    yield terrain,z,x,y,cfg['url'].format(z=z,x=x,y=y,**cfg['kw']),cfg['pause']
def download(provider):
 import io
 if provider=='steep-app':
  try:
   for t in M.steep_app(): yield t['file'],C.load_rgba(t)
  except Exception as e: print('FETCH_ERROR',provider,repr(e),flush=True)
  return
 for terrain,z,x,y,url,pause in collect(provider):
  try:
   data,_=M.get(url,pause)
   if data is None: continue
   im=Image.open(io.BytesIO(data)).convert('RGBA')
   if im.size==(256,256): yield f'{terrain}/{z}/{x}/{y}',np.asarray(im)
  except Exception as e: print('FETCH_ERROR',provider,terrain,z,x,y,repr(e),flush=True)
def encode(src,out,q,aq,speed,mode):
 probe,share=mode
 p=subprocess.run([cli,str(src),str(q),str(out)],env={**os.environ,'TINY_AVIF':str(aq),'TINY_SPEED':str(speed),'TINY':f'alpha_bias16=1,alpha_endpoint_penalty=65536,alpha_even_work=5,alpha_exchange_probe={probe},alpha_exchange_share={share}','TINY_STATS':'1'},check=True,capture_output=True,text=True)
 st=json.loads(next(l for l in p.stderr.splitlines() if l.startswith('{"ms"')))
 return out.read_bytes(),st
with tempfile.TemporaryDirectory() as tmp:
 d=pathlib.Path(tmp);src=d/'in.rgba';out=d/'out.avif'
 for provider in providers:
  samples=list(download(provider))
  print('COVERAGE '+json.dumps(dict(provider=provider,tiles=len(samples),alpha=sum(bool(np.any(a[:,:,3]<255)) for _,a in samples),mixed=sum(bool(np.any((a[:,:,3]>0)&(a[:,:,3]<255))) for _,a in samples))),flush=True)
  for name,rgba in samples:
   rgba.tofile(src);a=rgba[:,:,3];has_alpha=bool(np.any(a<255));mask=(a>0)&(a<255)
   for q in (60,75,95):
    for speed in (.55,.65,.75,.85,1):
     aq=q if has_alpha else 100
     # Baseline plus paired exchanges, including fractional activation.
     # Slow-end saturated search is not expanded by these candidates.
     modes=[(0,0)]
     if has_alpha and mask.any() and .65<speed<1:
      modes += [(p,a) for p in (1,2,3,8,9) for a in (.25,.5,1)]
     elif has_alpha and mask.any() and speed==1:
      modes += [(p,a) for p in (3,9) for a in (.25,.5,1)]
     else: modes += [(9,1)] if not has_alpha else []
     results={}; times={m:[] for m in modes}
     for i in range(3):
      order=modes.copy(); random.Random(i).shuffle(order)
      for mode in order:
       data,st=encode(src,out,q,aq,speed,mode)
       times[mode].append(st['cpu_ms'])
       if i: continue
       dec=C.avifdec(data);err=dec.astype(np.int32)-rgba.astype(np.int32);ae=err[:,:,3]
       ast=dict(zip(st['names'],st['alpha']));wk=dict(zip(st['work_names'],st['work']))
       info=avif_boxes.check(data);ab=sum(i['bytes'] for i in info['items'].values() if i['kind']=='alpha')
       results[mode]=dict(bytes=len(data),alpha_bytes=ab,alpha_mse=float(np.mean(ae*ae)),alpha_mae=float(np.mean(np.abs(ae))),translucent_mae=float(np.mean(np.abs(ae[mask]))) if mask.any() else None,rgb_mse=float(np.mean(err[:,:,:3]**2)),endpoint_errors=int(np.count_nonzero(ae[~mask])),qidx=ast['qidx'],frames=wk['frames'],hash=hashlib.sha256(data).hexdigest(),work=wk)
       assert results[mode]['endpoint_errors']==0 and wk['frames']==(2 if has_alpha else 1)
       if has_alpha: assert ast['qidx']>0
     for mode in modes: results[mode]['ms']=statistics.median(times[mode])
     if not has_alpha: assert all(results[(0,0)]['hash']==v['hash'] for v in results.values())
     print('LAYER '+json.dumps(dict(provider=provider,tile=name,q=q,speed=speed,alpha=has_alpha,mixed=bool(mask.any()),results={f'{p}:{a}':v for (p,a),v in results.items()})),flush=True)
