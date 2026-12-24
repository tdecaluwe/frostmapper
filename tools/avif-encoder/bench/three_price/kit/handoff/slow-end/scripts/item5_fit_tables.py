"""fit_uv.py LOG.. > uv.tab"""
import sys,math
import numpy as np
D={'UVS':[],'UVT':[]}
for f in sys.argv[1:]:
  for l in open(f):
    p=l.split()
    if len(p)==8 and p[0] in D:
      try: v=[float(z) for z in p[1:]]
      except ValueError: continue
      if v[4]<1e5 and abs(v[5])<1e5: D[p[0]].append(v)
Q=lambda v,g:min(60,max(0,round(g*4*math.log2(max(v,1e-9)))))
R=lambda M,g:'{'+', '.join('{'+', '.join(str(Q(v,g)) for v in r)+'}' for r in M)+'}'
out=[]
for k,m in(('UVS',4),('UVT',8)):
  a=np.array(D[k]); s,q,c,d=a[:,:4].astype(int).T; by,sv,w=a[:,4],np.maximum(0,a[:,5]),a[:,6]
  z=lambda i,v:np.bincount(i,v,4*m).reshape(4,m)
  O,G,C=z(s*m+c,by),z(s*m+c,sv),z(s*m+c,np.ones(len(w))); Y=(G+1e-2*(G.sum(1,keepdims=True)/O.sum(1,keepdims=True)))/(O+1e-2+1e-9)
  print(k,len(a),'saved/offered 1/1000\n',np.round(1000*Y,1),'\nshare of trials\n',np.round(C/C.sum(1,keepdims=True),2),'\nsaved bytes per Mwork\n',np.round(1e6*G/np.maximum(z(s*m+c,w),1)),file=sys.stderr)
  if k=='UVS':
    U=[w[s==i].mean() for i in range(4)]; out+=['uv_screen_yield[4][4] = '+R(Y,-1),'uv_screen_units[4] = {'+', '.join(str(Q(v,1)) for v in U)+'}']
  else:
    W,N=z(s*m+d,w),z(s*m+d,np.ones(len(w))); U=(W+5*W.sum(1,keepdims=True)/N.sum(1,keepdims=True))/(N+5)
    out+=['uv_code_yield[4][8] = '+R(Y,-1),'uv_code_units[4][8] = '+R(U,1)]
print('// Quarter octaves, by size (4 to 32): the screen by how far another chroma mode beat DC; coding by the promise, the last two for a second mode\n// (close to the first, or not); its work by bits per pixel (fit_uv.py).')
print('static constexpr uint8_t '+',\n  '.join(out)+';')
