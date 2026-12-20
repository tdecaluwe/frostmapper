import json,math
K=0.08
L=lambda f:[r for r in (json.loads(l) for l in open(f)) if 'city' in r['id']]
base=L('op/sw_base_s.jsonl')
ref=[r for r in base if r['s']==0.75][0]['psnr']
req=lambda r: r['bytes']*math.exp(-K*(r['psnr']-ref))
def curve(D):
  pts=sorted((r['ms'],req(r)) for r in D); h=[]
  for p in pts:
    if not h or p[1]<h[-1][1]: h.append(p)
  return h
def at(h,t):
  if t<h[0][0]: return None
  for p0,p1 in zip(h,h[1:]):
    if p0[0]<=t<=p1[0]:
      w=(math.log(t)-math.log(p0[0]))/(math.log(p1[0])-math.log(p0[0])); return p0[1]+w*(p1[1]-p0[1])
  return h[-1][1]
b=sorted(base,key=lambda r:-r['s'])
print('city q50: % equivalent bytes vs baseline at the baseline\'s CPU time')
print('  baseline speed:                     '+' '.join(f"{r['s']:>6}" for r in b))
print('  ms:                                 '+' '.join(f"{r['ms']:6.1f}" for r in b))
for f,lab in (('op/sw_tp_s.jsonl','TP (its choices, its split gate)'),('op/rep_g_s.jsonl','TP choices, no split gate'),
              ('op/dec_rgate_s.jsonl','baseline choices, TP split gate'),('op/dec_rg_s.jsonl','baseline choices, no split gate')):
  h=curve(L(f)); print(f'  {lab:35s} '+' '.join(f"{100*(at(h,r['ms'])/req(r)-1):+6.1f}" if at(h,r['ms']) else '     -' for r in b))
print('  baseline-choice replay, no gate, same speed (ms, %):')
rg={r['s']:r for r in L('op/dec_rg_s.jsonl')}
print('                                      '+' '.join(f"{rg[r['s']]['ms']:6.1f}" if r['s'] in rg else '     -' for r in b))
print('                                      '+' '.join(f"{100*(req(rg[r['s']])/req(r)-1):+6.1f}" if r['s'] in rg else '     -' for r in b))
