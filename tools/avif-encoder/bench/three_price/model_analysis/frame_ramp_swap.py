import json,math,sys
K=0.08
L=lambda f:[json.loads(l) for l in open(f)]
base=L('op/sw_base_s.jsonl')
V=[('swA','A: base, ramps pinned'),('tp','TP'),('swB','B: TP, ramps follow')]
for tid in sorted({r['id'] for r in base}):
  ref=[r for r in base if r['id']==tid and r['s']==0.75][0]['psnr']
  req=lambda r: r['bytes']*math.exp(-K*(r['psnr']-ref))
  def curve(D):
    pts=sorted((r['ms'],req(r)) for r in D if r['id']==tid); h=[]
    for p in pts:
      if not h or p[1]<h[-1][1]: h.append(p)
    return h
  def at(h,t):
    if t<h[0][0]: return None
    for p0,p1 in zip(h,h[1:]):
      if p0[0]<=t<=p1[0]:
        w=(math.log(t)-math.log(p0[0]))/(math.log(p1[0])-math.log(p0[0])); return p0[1]+w*(p1[1]-p0[1])
    return h[-1][1]
  b=sorted([r for r in base if r['id']==tid],key=lambda r:-r['s'])
  print(tid.split('__')[1][:28],'q50: % equivalent bytes vs baseline at the baseline\'s CPU time')
  print('  baseline speed:        '+' '.join(f"{r['s']:>6}" for r in b))
  print('  ms:                    '+' '.join(f"{r['ms']:6.1f}" for r in b))
  for n,lab in V:
    h=curve(L(f'op/sw_{n}_s.jsonl'))
    vals=[at(h,r['ms']) for r in b]
    print(f'  {lab:22s} '+' '.join(f"{100*(v/req(r)-1):+6.1f}" if v else '     -' for v,r in zip(vals,b)))
  # same-speed raw comparison A vs base
  a={r['s']:r for r in L('op/sw_swA_s.jsonl') if r['id']==tid}
  print('  A vs base same speed:  '+' '.join(f"{100*(req(a[r['s']])/req(r)-1):+6.1f}" for r in b))
  print('  A ms:                  '+' '.join(f"{a[r['s']]['ms']:6.1f}" for r in b))
