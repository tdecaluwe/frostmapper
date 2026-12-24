"""after wiener_log.sh for q 20 40 60 80: predicted against realised gain of every bought unit -> wz.json. TL: tile list, DYUV: decoder (dyuv.c)"""
import os,json,subprocess,numpy as np,collections,sys
pth=dict(l.split()[:2] for l in open(os.environ['TL']))
def load(o):
  R=[json.loads(l) for l in open(o+'/log.j') if l[0]=='{']; b=np.frombuffer(subprocess.run([os.environ['DYUV']],input=('\n'.join(r['file'] for r in R)+'\n').encode(),capture_output=True).stdout,np.uint8).reshape(len(R),-1); return R,b[:,0],b[:,1:].reshape(len(R),3,256,256).astype(float)
rows=[]
for q in(20,40,60,80):
  R,m,W=load(f'{os.environ["WORK"]}/tmp/zW{q}'); _,_,Z=load(f'{os.environ["WORK"]}/tmp/zZ{q}')
  enc=[]
  for l in open(f'{os.environ["WORK"]}/tmp/zW{q}/log.e'):
    if l.startswith('LRU'):
      f=l.split()[1:]
      if f[:3]==['0','0','0']: enc.append([])
      enc[-1].append(f)
  extra=len(enc)-len(R); enc=enc[extra:] if extra<len(R) else enc[1::2]
  if q==20: print('encodes',extra,len(R))
  for r,w,z,e in zip(R,W,Z,enc):
    src=np.fromfile(pth[r['id']],np.uint8).reshape(256,256,4).astype(float); a=src[...,3]>0; r_,g,b=[src[...,i] for i in range(3)]; Y=.299*r_+.587*g+.114*b; S=[Y,128+(b-Y)/1.772,128+(r_-Y)/1.402]
    for f in e:
      x,y,p,u=map(int,f[:4])
      if not u: continue
      s=np.s_[y-8 if y else 0:y+56 if y<192 else 256,x:x+64]; d=(((z[p]-S[p])[s]**2-(w[p]-S[p])[s]**2)*a[s]).sum()*float(f[5]); inn=np.s_[y+3:y+53,x+3:x+61]
      rows.append((r['id'].split('__')[0],q,p,float(f[4]),d,int(f[6]),(((z[p]-S[p])[s]**2)*a[s]).sum()*float(f[5])))
json.dump(rows,open('wz.json','w'))
def show(name,key):
  D=collections.defaultdict(list)
  for r in rows: D[key(r)].append(r)
  print(name); 
  for k in sorted(D): v=np.array([[r[3],r[4]] for r in D[k]]); print('  ',k,'units',len(v),'predicted %.0f realised %.0f ratio %.2f  units that lose %.0f%% (%.0f bytes)'%(v[:,0].sum(),v[:,1].sum(),v[:,1].sum()/v[:,0].sum(),100*(v[:,1]<0).mean(),v[:,1].clip(max=0).sum()))
show('plane,q',lambda r:(min(r[2],1),r[1])); show('luma by cdef',lambda r:('Y' if r[2]==0 else 'UV',r[5])); show('layer Y',lambda r:(r[0],min(r[2],1)))
show('predicted share of error, Y/UV',lambda r:(min(r[2],1),min(9,int(20*r[3]/max(r[6],1e-9)))))
