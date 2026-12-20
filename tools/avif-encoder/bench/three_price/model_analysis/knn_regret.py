import sys, json
C='/home/user/fm/tools/avif-encoder/bench/three_price/calibrate.py'
sys.argv=[C,'fact/cal_all.jsonl','fact/f41_all.jsonl','/dev/null']
__file__=C
exec(compile(open(C).read().split('# ---- validation')[0],C,'exec'))
info=json.load(open('fact/info.json'))
PR=[3,1,0.3,0.1,0.03]
Ks=[int(k) for k in (sys.argv[1:] or ['0','5','10','20'])] if False else [0,3,5,10,20,40]
tot={k:collections.defaultdict(list) for k in Ks}
for q,(tiles,F,R,W,k) in data.items():
  P=F/F[:,:1]
  X=np.log1p(np.abs(P[:,1:])*1e-3)
  half=np.array([zlib.crc32(t.encode())&1 for t in tiles])
  for fold in (0,1):
    tr=np.nonzero(half!=fold)[0]; te=np.nonzero(half==fold)[0]
    m=fit(F[tr],R[tr],W[tr])
    D=np.array(m['dr']); DW=np.array(m['dw'])
    real=R[:,col]/R[:,[col[0]]]-1
    res=real-P@D.T                      # per-option residual (all tiles; only training used below)
    mu,sd=X[tr].mean(0),X[tr].std(0)+1e-9
    Z=(X-mu)/sd
    scale=np.median(R[:,col[0]]/W[:,col[0]])
    for kk in Ks:
      for i in te:
        corr=np.zeros(len(col))
        if kk:
          d=((Z[tr]-Z[i])**2).sum(1); nn=tr[np.argsort(d)[:kk]]
          corr=res[nn].mean(0)
        dr=P[i]@D.T+corr; dw=P[i]@DW.T
        r=max(F[i]@m['r0'],0); w=max(F[i]@m['w0'],0)
        for p in PR:
          mu_=p*scale; o=int(np.argmin(r*dr+mu_*w*dw))
          cost=R[i,col]+mu_*W[i,col]
          tot[kk][p].append(100*(cost[o]/cost.min()-1))
for kk in Ks: print(f'k={kk:3d} '+' '.join(f'{statistics.mean(tot[kk][p]):5.2f}' for p in PR)+f'  mean {statistics.mean(sum(tot[kk].values(),[])):5.3f}')
