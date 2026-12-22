# vs.py run NAME BIN [par]  -> encodes ext_tiles once into vs/NAME, scores; vs.py cmp REF CAND...
import json,math,os,subprocess,sys,collections,statistics as st
S='/tmp/claude-0/s/595657644601/scratchpad'; T='/home/user/fm/tools/avif-encoder/bench/three_price'
if sys.argv[1]=='run':
  n,b=sys.argv[2:4]; par=int(sys.argv[4]) if len(sys.argv)>4 else 4; w=f'{S}/vs/{n}'; os.makedirs(w+'/out',exist_ok=True)
  L=open(S+'/ext_tiles.txt').read().split('\n'); L=[l for l in L if l]; P=[]
  for i in range(par):
    open(f'{w}/p{i}','w').write('\n'.join(L[i::par])+'\n')
    P.append(subprocess.Popen([b,f'{w}/p{i}','40,60,80','1,0.9,0.8,0.7,0.5,0.3','1',w+'/out','100'],stdout=open(f'{w}/r{i}','w'),stderr=subprocess.DEVNULL))
  assert all(p.wait()==0 for p in P)
  open(w+'/raw.jsonl','w').write(''.join(open(f'{w}/r{i}').read() for i in range(par)))
  o=subprocess.run([sys.executable,T+'/score.py',w+'/raw.jsonl',S+'/latir/rgba'],capture_output=True,text=True,env=dict(os.environ,SCORE_PROCS=str(par)),check=True).stdout
  open(f'{S}/vs/{n}.jsonl','w').write(o)
  subprocess.run(['rm','-rf',w]); print('ok',n)
else:
  K={40:.085,60:.078,80:.075}
  import bisect
  OK={}
  def kk(i,q):
    if not os.environ.get('VSK'): return K[q]
    if (i,q) not in OK:
      lo,hi=[next((x for x in B[(i,z)] if x['s']==.65),None) for z in (q-10 if q>40 else 40,q+10)]
      d=hi['psnr']-lo['psnr']; s=math.log(hi['bytes']/lo['bytes'])/d if abs(d)>.05 else 0; OK[(i,q)]=min(max(s,K[q]/3),K[q]*3) if s>0 else K[q]
    return OK[(i,q)]
  D=lambda n:{(r['id'],r['q'],r['s']):r for r in map(json.loads,open(f'{S}/vs/{n}.jsonl'))}
  B=collections.defaultdict(list)
  for r in map(json.loads,open(S+'/ire_base/base_s.jsonl')): B[(r['id'],r['q'])].append(r)
  a=D(sys.argv[2])
  def curve(d):   # tile curve vs baseline: share of baseline points where the lower hull at the tile's own work is > 0.5 % worse
    c=collections.defaultdict(list)
    for (i,q,s),r in d.items(): c[(i,q)].append(r)
    lose=n=0; tot=[]; bl=collections.defaultdict(list)
    for k,b in B.items():
      if k not in c: continue
      ref=[x for x in b if x['s']==1.0][0]; eq=lambda r:math.log(r['bytes'])-kk(*k[:2])*(r['psnr']-ref['psnr'])
      p=sorted((math.log(r['work']),eq(r)) for r in c[k]); h=[]
      for q in p:
        if h and q[1]>=h[-1][1]: continue
        while len(h)>1 and (h[-1][1]-h[-2][1])*(q[0]-h[-2][0])>=(q[1]-h[-2][1])*(h[-1][0]-h[-2][0]): h.pop()
        h.append(q)
      for x in b:
        w=math.log(x['ms']/124.4*1e6)
        if w<h[0][0]-.02: continue   # below TP's range
        w=max(w,h[0][0]); v=h[-1][1]
        for u,z in zip(h,h[1:]):
          if u[0]<=w<=z[0]: v=u[1]+(z[1]-u[1])*(w-u[0])/(z[0]-u[0]); break
        d_=100*(v-eq(x)); n+=1; lose+=d_>.5; tot.append(d_); bl[k[0].split('__')[0]].append(d_)
    return 100*lose/n, st.mean(tot), {L:(round(st.mean(v),2),round(100*sum(x>.5 for x in v)/len(v))) for L,v in sorted(bl.items())}
  for n in sys.argv[2:]:
    l,m,bl=curve(D(n)); print('%-10s vs baseline at own work: losing %.1f%% mean %+.2f%%'%(n,l,m),' '.join('%s %+.1f/%d%%'%(L,*v) for L,v in bl.items()))
  for n in sys.argv[3:]:
    b=D(n); per=collections.defaultdict(list); sz=[];wk=[];ob=[]
    for k in a:
      s=100*(math.log(b[k]['bytes']/a[k]['bytes'])-kk(*k[:2])*(b[k]['psnr']-a[k]['psnr'])); w=100*math.log(b[k]['work']/a[k]['work'])
      sz.append(s);wk.append(w);ob.append(s+.1*w); per[k[0].split('__')[0]].append((s,w)); per['s%g'%k[2]].append((s,w))
    print('%s vs %s: size %+.2f%% work %+.1f%% objective %+.3f%%  worse>1%% %d better %d of %d'%(n,sys.argv[2],st.mean(sz),st.mean(wk),st.mean(ob),sum(x>1 for x in ob),sum(x<-1 for x in ob),len(ob)))
    print('   ',' '.join('%s %+.1f/%+.0f'%(L,st.mean(x[0] for x in v),st.mean(x[1] for x in v)) for L,v in sorted(per.items())))
