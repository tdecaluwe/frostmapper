# gap.py OURS.j[@s] AOM.. : libaom size against ours at equal PSNR, our curve over q, byte weighted (<0: libaom smaller)
import json,math,sys,collections
import numpy as np
def L(f):
  s=None
  if '@' in f: f,s=f.split('@')
  return [r for r in map(json.loads,(l for l in open(f) if l[0]=='{')) if s is None or r['s']==float(s)]
O=collections.defaultdict(list)
for r in L(sys.argv[1]): O[r['id']].append((r['psnr'],math.log(r['bytes'])))
lay=lambda i:i.split('__')[0]
G=['maps','kartverket','kodak','kv-grey','otm','ngi','ign','ign-slopes','bas','ch-relief','nve-steep','ign-ortho','swisstopo','ch-winter']
print('%-10s'%'',*['%9s'%g[:9] for g in G])
for n in sys.argv[2:]:
  R=L(n);T={}
  for r in R:
    c=sorted(O[r['id']]);x=[a for a,_ in c];y=list(np.maximum.accumulate([b for _,b in c]))
    if len(c)<2 or not x[0]<=r['psnr']<=x[-1]: continue
    T[r['id'],r['q']]=(r['bytes'],math.exp(np.interp(r['psnr'],x,y)))
  o=[]
  for g in G:
    v=[]
    for q in sorted({q for _,q in T}):
      a=[t for (i,qq),t in T.items() if qq==q and (lay(i)!='kodak' if g=='maps' else lay(i)==g)]
      if a: v.append(math.log(sum(t[0] for t in a)/sum(t[1] for t in a)))
    o.append('%+9.2f'%(100*np.mean(v)) if v else '        -')
  print('%-10s'%n.split('/')[-1][:10],*o,len(T),'of',len(R))
