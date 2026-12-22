import json,math,collections,statistics as st,sys
R=[json.loads(l) for l in open(sys.argv[1])]; ref=sys.argv[2]
D={(r['v'],r['id'],r['q']):r for r in R}; vs=sorted({r['v'] for r in R}-{ref}); K=sorted({(r['id'],r['q']) for r in R})
Ls=sorted({i.split('__')[0] for i,_ in K}); print('%-9s'%'','  total       work  worse>1%', ' '.join('%11s'%L[:11] for L in Ls))
for v in vs:
  e={k:100*(math.log(D[(v,)+k]['bytes']/D[(ref,)+k]['bytes'])-.1*(D[(v,)+k]['psnr']-D[(ref,)+k]['psnr'])) for k in K}
  w={k:100*math.log(D[(v,)+k]['work']/D[(ref,)+k]['work']) for k in K}
  bl=lambda d,L:st.mean(d[k] for k in K if k[0].startswith(L+'__'))
  print('%-9s %+6.2f%% %+6.1f%%   %3d/%d '%(v,st.mean(bl(e,L) for L in Ls),st.mean(bl(w,L) for L in Ls),sum(x>1 for x in e.values()),len(K)),' '.join('%+5.1f/%+4.0f%%'%(bl(e,L),bl(w,L)) for L in Ls))
