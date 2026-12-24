import json,sys,collections
b=collections.defaultdict(float);D=collections.defaultdict(lambda:collections.defaultdict(float))
for f in sys.argv[1:]:
  for g,q,n,d in json.load(open(f)):
    b[g,q]+=n
    for k,v in d.items(): D[g,q][k]+=v
ks=['wiener Y','wiener UV','guided Y','guided UV','either Y','either UV']; print('%-12s'%'',*['%18s'%k for k in ks],' (q30/60/85)')
for g in ['maps','kartverket','kodak']+sorted({g for g,_ in b}-{'maps','kartverket','kodak'}): print('%-12s'%g,*['%18s'%'/'.join('%+.2f'%(100*D[g,q][k]/b[g,q]) for q in sorted({x for _,x in b})) for k in ks])
