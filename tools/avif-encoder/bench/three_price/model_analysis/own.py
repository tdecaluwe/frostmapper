# own.py BASE TP LAYERS: per tile: work share vs baseline at matched layer time, loss at layer-matched time, loss at the tile's own instructions
import json,sys,math,collections,bisect
info=json.load(open('fact/info.json')); K=.08
def load(f):
  d=collections.defaultdict(list)
  for r in map(json.loads,open(f)): d[(r['id'],r['q'])].append(r)
  return d
B,T=load(sys.argv[1]),load(sys.argv[2]); Ls=sys.argv[3].split(',')
def eq(r): return math.log(r['bytes'])-K*r['psnr']
def front(rs):
  p=sorted((math.log(r['ms']),eq(r)) for r in rs); o=[]
  for x,y in p:
    if not o or y<o[-1][1]: o.append((x,y))
  return o
def at(f,x):
  if x<=f[0][0]: return f[0][1]
  for a,b in zip(f,f[1:]):
    if x<=b[0]: return a[1]+(b[1]-a[1])*(x-a[0])/(b[0]-a[0])
  return f[-1][1]
for L in Ls:
  ids=sorted({i for i,q in B if info[i]['layer']==L and (i,q) in T}); qs=sorted({q for i,q in B})
  print('==',L,' columns: q | per baseline speed: work ratio TP/base at equal layer time, size loss there, loss at own work')
  for i in ids:
    for q in qs:
      row=[]
      sp=sorted({r['s'] for r in B[(i,q)]},reverse=True)
      for s in sp:
        tot=sum(r['ms'] for j in ids for r in B[(j,q)] if r['s']==s)
        ts=sorted({r['s'] for r in T[(i,q)]}); tt=[(sum(r['ms'] for j in ids for r in T[(j,q)] if r['s']==u),u) for u in ts]
        tt.sort(); 
        lo=max([t for t in tt if t[0]<=tot],default=tt[0]); hi=min([t for t in tt if t[0]>=tot],default=tt[-1])
        w=0 if hi[0]==lo[0] else (math.log(tot)-math.log(lo[0]))/(math.log(hi[0])-math.log(lo[0]))
        g=lambda u:next(r for r in T[(i,q)] if r['s']==u)
        b=next(r for r in B[(i,q)] if r['s']==s); a,c=g(lo[1]),g(hi[1])
        ms=math.exp((1-w)*math.log(a['ms'])+w*math.log(c['ms'])); e=(1-w)*eq(a)+w*eq(c)
        row.append('%4.2f %+5.1f %+5.1f'%(ms/b['ms'],100*(e-eq(b)),100*(e-at(front(B[(i,q)]),math.log(ms)))))
      print('%-32s %d | '%(i.split('__')[1][:32],q)+' | '.join(row))
