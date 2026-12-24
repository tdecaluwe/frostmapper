"""tiles_equal_work.py REF.jsonl BASE.jsonl CAND.jsonl .. [-l] [-w ir|ms]: size at equal quality of 256x256 tiles (rows from bq.py run),
weighted by bytes, against the work multiple of REF at speed 1. A cell: multiple, size against REF, and in brackets size against
BASE's curve at equal work (* / < = beyond its ends). -l: per layer (the id up to "__"). Each tile and quality has its own exchange rate
of bytes and dB, from REF's qualities at speed 1: REF needs speed 1 and at least three qualities."""
import json,math,sys,collections
K={15:.095,25:.09,30:.0875,40:.085,50:.081,60:.078,70:.075,75:.074,80:.073,85:.0715,90:.07,95:.068}
a=[x for x in sys.argv[1:] if x[0]!='-']; W='work'
if '-w' in sys.argv: W=sys.argv[sys.argv.index('-w')+1]; a.remove(W)
Q=[int(x[2:]) for x in sys.argv if x[:2]=='-q']
def load(ns):
  d={}
  for n in ns.split(','):
    for l in open(n):
      if l[0]=='{':
        r=json.loads(l)
        if not Q or r['q'] in Q: d[r['id'],r['q'],r['s']]=r
  return d
lay=lambda i:i.split('__')[0]
R={k[:2]:r for k,r in load(a[0]).items() if k[2]==1}
D=[(n,load(n)) for n in a[1:]]
# each tile's own exchange rate of bytes and PSNR, from the reference's qualities at speed 1: central difference
P=collections.defaultdict(list)
for (i,q,x),r in load(a[0]).items():
  if x==1: P[i].append((q,r['psnr'],math.log(r['bytes'])))
KT={}
for i,l in P.items():
  l.sort()
  for n,(q,p,b) in enumerate(l):
    a,c=l[max(0,n-1)],l[min(len(l)-1,n+1)]
    KT[i,q]=min(.3,max(.002,(c[2]-a[2])/(c[1]-a[1]))) if c[1]-a[1]>.3 else .002
have=set(R)
for n,d in D:
  ss={k[2] for k in d}; have&={k[:2] for k in d}
MAPS=sorted({lay(i) for i,q in have}-{'kodak'})
G=['maps','kartverket','kodak']+([l for l in MAPS if l!='kartverket'] if '-l' in sys.argv else [])
inn=lambda g,i:lay(i)!='kodak' if g=='maps' else lay(i)==g
qs=sorted({q for i,q in have})
def cell(d,s,g):   # mean over qualities of the log size ratio, bytes weighted inside; work ratio of sums
  L=[];w=w0=0
  for q in qs:
    b=b0=0
    for i,qq in have:
      if qq!=q or not inn(g,i): continue
      r,o=d.get((i,q,s)),R[i,q]
      if r is None: return None
      b+=r['bytes']*math.exp(-(KT.get((i,q),K[q]))*(r['psnr']-o['psnr'])); b0+=o['bytes']; w+=r.get(W,1); w0+=o[W]
    if not b0: return None
    L.append(math.log(b/b0))
  return w/w0,100*sum(L)/len(L)
base={g:sorted(c for s in {k[2] for k in D[0][1]} if (c:=cell(D[0][1],s,g))) for g in G}
def at(g,w):
  c=base[g]
  if w>=c[-1][0]: return min(x[1] for x in c),'*'
  if w<=c[0][0]: return c[0][1],'<'
  for p,n in zip(c,c[1:]):
    if p[0]<=w<=n[0]: return p[1]+(n[1]-p[1])*(math.log(w/p[0])/math.log(n[0]/p[0]) if n[0]>p[0] else 0),''
print('%-22s'%f'{len(have)} cells',*['%-23s'%g for g in G])
for n,d in D:
  for s in sorted({k[2] for k in d},key=lambda s:(cell(d,s,'maps') or (0,))[0]):
    o=[]
    for g in G:
      c=cell(d,s,g)
      if not c: o.append('%-23s'%'-'); continue
      b,m=at(g,c[0]); o.append('%5.2fx %+7.2f [%+5.2f%s]%s'%(c[0],c[1],c[1]-b,m,' ' if not m else ''))
    print('%-22s'%(n[:15]+' %g'%s),*o)
