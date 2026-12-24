"""lists.py IDS OUT DIR.. : 'id path' lines for bench_driver from a list of ids; DIRs hold <id>.rgba (256x256 RGBA)"""
import sys,os
out=open(sys.argv[2],'w'); missing=0
for i in open(sys.argv[1]).read().split():
  p=next((os.path.join(d,i+'.rgba') for d in sys.argv[3:] if os.path.exists(os.path.join(d,i+'.rgba'))),None)
  if p: out.write(f'{i} {os.path.abspath(p)}\n')
  else: missing+=1; print('missing',i,file=sys.stderr)
print('missing:',missing)
