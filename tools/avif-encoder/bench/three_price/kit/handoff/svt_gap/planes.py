import json,math,sys,numpy as np
sys.path.insert(0,'filmwt/tools/avif-encoder/bench/three_price/film'); import film
F=film.frames_of('clips/t16.txt'); C={}
def L(f,s):
  if (f,s) not in C:
    C[f,s]={}
    for r in map(json.loads,open(f'runs/{f}.jsonl')):
      if r['s']==s: C[f,s].setdefault(r['id'],[]).append(r)
  return C[f,s]
def at(rows,x,k):
  a,b=zip(*sorted((math.log(r['bytes']),r[k]) for r in rows)); return np.interp(x,a,b) if a[0]-.05<=x<=a[-1]+.05 else np.nan
for ref,c in (('svt','tip'),('svt_none','o_none'),('svt_d','o_d'),('svt_dc','o_dc'),('svt','f_all'),('svt','rw0l12'),('svt','r_uvm'),('svt','r_uvp'),('svt','tip')):
  R,T=L(ref,3),L(c,0); o=[]
  for pts in ((.03,.045,.06,.085),(.1,.14,.2,.28,.4)):
    D=[[at(T[i],math.log(b*w*h/8),k)-at(R[i],math.log(b*w*h/8),k) for k in ('psnr','y','u','v')] for i,_,w,h in F if i in T and i in R and len(T[i])>3 and i!='Noise_Ocean' for b in pts]; o.append(' '.join('%+.2f'%x for x in np.nanmean(D,0)))
  print('%-9s %-7s dB all y u v  .03-.085: %s   .1-.4: %s'%(ref,c,*o))
