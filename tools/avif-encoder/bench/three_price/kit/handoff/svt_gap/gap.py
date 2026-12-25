"""gap.py RUNS LIST REF@S CAND@S..: size at equal psnr by the reference's bpp; bands; +- standard error"""
import json,math,sys,numpy as np
runs,lst,ref,*c=sys.argv[1:]; F=[l.split()[:3] for l in open(lst)]; C={}
def rows(f):
  if f not in C:
    C[f]={}
    for l in open(f'{runs}/{f}.jsonl'): r=json.loads(l); C[f].setdefault((r['id'],r['s']),{})[r['q']]=r
  return C[f]
sys.path.insert(0,'/home/user/w/filmwt/tools/avif-encoder/bench/three_price/film'); import film
def I(t,z):
  k=[]
  for x in z.T:
    while k and k[-1][1]>=x[1]: k.pop()
    k.append(x)
  k=np.array(k).T; return film.slope_interpolate(k[0],k[1],np.clip(t,k[0][0],k[0][-1]))
E=[(.02,.1),(.1,.2),(.2,.4),(.4,.8),(.1,.4)]
print('against',ref,' '.join('%6g-%-5g'%e for e in E))
for n in c:
  D=[[] for _ in E]; W=[]
  for i,_,d in F:
    w,h=map(int,d.split('x')); g=lambda n:(lambda f,s:rows(f).get((i,float(s)),{}))(*n.split('@')); a,b=g(ref),g(n)
    if len(a)<3 or len(b)<3: continue
    if len(a.keys()&b.keys())>=3 and ref.split('@')[0].startswith('svt')==n.split('@')[0].startswith('svt'): k=a.keys()&b.keys(); a={q:a[q] for q in k}; b={q:b[q] for q in k}
    p=lambda z:np.array(sorted((r['psnr'],math.log(r['bytes'])) for r in z.values())).T
    a,b=p(a),p(b); t=np.linspace(max(a[0][0],b[0][0]),min(a[0][-1],b[0][-1]),300); la=I(t,a); x=100*np.expm1(I(t,b)-la); bp=np.exp(la)*8/(w*h)
    for k,(lo,hi) in enumerate(E):
      m=(bp>=lo)&(bp<hi)
      if m.sum()>3: D[k].append(x[m].mean())
  print('%-22s'%n,' '.join('%+6.2f(%.2f)'%(np.mean(d),np.std(d)/len(d)**.5) if d else '     -      ' for d in D),len(D[4]))
