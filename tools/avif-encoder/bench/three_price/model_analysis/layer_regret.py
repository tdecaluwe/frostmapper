import sys, json
C='/home/user/fm/tools/avif-encoder/bench/three_price/calibrate.py'
sys.argv=[C,'fact/cal_all.jsonl','fact/f41_all.jsonl','/dev/null']
__file__=C
src=open(C).read().split('# ---- validation')[0]
exec(compile(src,C,'exec'))
info=json.load(open('fact/info.json'))
reg=collections.defaultdict(list); err=collections.defaultdict(list)
PR=[1,0.3,0.1,0.03]
for q,(tiles,F,R,W,k) in data.items():
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles])
  for fold in (0,1):
    m=fit(F[half!=fold],R[half!=fold],W[half!=fold])
    scale=np.median(R[:,col[0]]/W[:,col[0]])
    for i in np.nonzero(half==fold)[0]:
      L=info.get(tiles[i],{}).get('layer','?')
      p=F[i]/F[i,0]
      dr=np.array([m['dr'][o]@p for o in range(len(col))]); real=R[i,col]/R[i,col[0]]-1
      e=real-dr; err[L].append(e[1:]-e[1:].mean())   # per-option error after removing common mode
      for pz in PR:
        mu=pz*scale; c=col[choose(m,F[i],mu)]
        cost=R[i,col]+mu*W[i,col]
        reg[(L,pz)].append(100*((R[i,c]+mu*W[i,c])/cost.min()-1))
print('per-layer held-out regret % at prices',PR,'; relative per-option error rms (pts)')
for L in sorted(err):
  E=np.array(err[L]); print(f'{L:13s} n={len(E):4d} '+' '.join(f'{statistics.mean(reg[(L,p)]):5.2f}' for p in PR)+f'   rms {100*np.sqrt((E**2).mean()):5.2f}  layer-mean per option: '+' '.join(f'{100*v:+.1f}' for v in E.mean(0)))
print('options',options)
