"""wv.py BASE.j CAND.j : per layer and quality at the SAME setting: size at equal PSNR (one slope of ln bytes per dB: photos .19, maps KM,
default .12), work, files changed. For looking around only; hand over cv.py and ms.py numbers."""
import json,sys,collections,math
L=lambda f:{(r['id'],r['q'],r['s']):r for r in map(json.loads,(l for l in open(f) if l[0]=='{'))}
A,B=L(sys.argv[1]),L(sys.argv[2]); import os
kk=lambda i,q:(.19 if i.startswith('kodak') else float(os.environ.get('KM','.12')))
S=sorted({k[2] for k in A},reverse=True); Q=sorted({k[1] for k in A}); D=collections.defaultdict(lambda:[0,0,0,0,0,0,0])
for k in A:
  if k not in B: continue
  a,b=A[k],B[k]; l=k[0].split('__')[0]
  for g in {l,'maps' if l!='kodak' else l}:
    d=D[g,k[1],k[2]]; d[0]+=a['bytes']; d[1]+=b['bytes']*math.exp(-kk(k[0],k[1])*(b['psnr']-a['psnr'])); d[2]+=a['work']; d[3]+=b['work']; d[4]+=1; d[5]+=(a['bytes'],a['psnr'])!=(b['bytes'],b['psnr'])
for s in S:
  print('setting',s,' size % at equal PSNR by q',Q,'| work % | files changed')
  for g in ['maps']+sorted({k[0] for k in D}-{'maps'}): print(f'{g:12}','/'.join('%+.2f'%(100*(D[g,q,s][1]/D[g,q,s][0]-1)) for q in Q),'|','/'.join('%+.1f'%(100*(D[g,q,s][3]/D[g,q,s][2]-1)) for q in Q),'|','/'.join('%d'%D[g,q,s][5] for q in Q),'of',D[g,Q[0],s][4])
