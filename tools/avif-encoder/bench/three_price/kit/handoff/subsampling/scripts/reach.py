# reach.py: the error of the stored planes, decoded by ffmpeg, against the encoder's own (subsampled) source, less the dB asked for. This is what
# the encoder can answer for; opsnr (db.py) also holds what subsampling itself loses. Reads `measure.sh db`; files stay for three hours.
# Only opaque tiles with Y'CbCr planes. Run it with python3 -I.
import json,subprocess,sys,os,collections,numpy as np
M=np.array([[77,150,29],[-43,-85,128],[128,-107,-21]])/256
P=dict(l.split()[:2] for l in open(os.environ['SUB_WORK']+'/L4')); PH='ch-winter','ign-ortho','swisstopo'
def half(a):  # last axis
  p=np.pad(a,((0,0),(1,2)),'edge'); return (5*(p[:,1:-2:2]+p[:,2:-1:2])-p[:,0:-3:2]-p[:,3::2])/8
for m in('444','420','422'):
  by=collections.defaultdict(list)
  for r in map(json.loads,open(f"{os.environ['SUB_WORK']}/r/db_{m}.j")):
    s=np.fromfile(P[r['id']],np.uint8).reshape(256,256,4)
    if s[:,:,3].min()<255 or not r.get('work',1): continue
    raw=np.frombuffer(subprocess.run(['ffmpeg','-v','error','-i',r['file'],'-map','0:v:0','-f','rawvideo','-'],capture_output=True).stdout,np.uint8)
    pix=subprocess.run(['ffprobe','-v','error','-select_streams','v:0','-show_entries','stream=pix_fmt','-of','csv=p=0',r['file']],capture_output=True,text=True).stdout
    if 'gbr' in pix or 'gray' in pix: continue
    y=s[:,:,:3].astype(float)@M.T; y[:,:,1:]+=128; o=0; e=0
    for p in range(3):
      a=y[:,:,p]
      if p and m!='444': a=half(a)
      if p and m=='420': a=half(a.T).T
      a=np.clip(np.round(a),0,255); n=a.size; e+=((raw[o:o+n].reshape(a.shape)-a)**2).sum(); o+=n
    assert o==raw.size,(r['id'],pix,o,raw.size)
    by['photos' if '__' not in r['id'] or r['id'].split('__')[0] in PH else 'maps',r['q']/10].append((10*np.log10(65025/max(1e-4,e/65536))-r['q']/10,r['id']))
  for k in sorted(by): v=np.array([x[0] for x in by[k]]); print(m,*k,'n %d mean %+.2f below %d worst %+.2f %s'%(len(v),v.mean(),(v<0).sum(),*min(by[k])))
