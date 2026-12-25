// same_files.mjs LIST QS SETTINGS ROUNDS A.wasm B.wasm: same bytes? and time of B and of a control against A, all in random turns
import {readFileSync} from 'node:fs'; import {encode} from '../../../../quality_scale.mjs'
const [list,qs,ss,rounds,...F]=process.argv.slice(2); let k=0
const mod=f=>new WebAssembly.Instance(new WebAssembly.Module(Buffer.concat([readFileSync(f),Buffer.from([0,4,3,110,48,48+k++])])),{}).exports
const X=[F[0],F[0],...F.slice(1)].map(mod),J=[]
for(const s of ss.split(','))for(const q of qs.split(','))for(const l of readFileSync(list,'utf8').trim().split('\n')){const[id,p,d]=l.split(' '),[w,h]=(d??'256x256').split('x').map(Number);J.push({id,s:+s,q:+q,w,h,p:readFileSync(p).subarray(0,w*h*4),ms:X.map(()=>[])})}
let seed=1,bad=0;const rnd=n=>(seed=seed*48271%2147483647)%n
for(let r=-1;r<+rounds;++r)for(const j of J){const o=X.map((_,v)=>v),out=[];for(let i=o.length-1;i>0;--i){const m=rnd(i+1);[o[i],o[m]]=[o[m],o[i]]}
 for(const v of o){const x=X[v],a=x.fm_alloc(j.p.length);new Uint8Array(x.memory.buffer,a,j.p.length).set(j.p);x.fm_grey_mono(1);x.fm_effort(j.s,0);const t=process.hrtime.bigint(),n=encode(x,a,j.w,j.h,j.q,100,j.s),ms=Number(process.hrtime.bigint()-t)/1e6;out[v]=Buffer.from(new Uint8Array(x.memory.buffer,x.fm_result(),n));x.fm_dealloc(a);x.fm_release();if(r>=0)j.ms[v].push(ms)}
 if(r<0)for(let v=2;v<X.length;++v)if(!out[v].equals(out[0])){++bad;if(bad<6)console.log('DIFFERS',j.id,j.s,j.q,F[v-1],out[0].length,out[v].length)}}
const med=l=>Math.min(...l);if(+rounds)for(const s of new Set(J.map(j=>j.s))){const L=J.filter(j=>j.s===s),m=v=>100*(Math.exp(L.reduce((t,j)=>t+Math.log(med(j.ms[v])/med(j.ms[0])),0)/L.length)-1);console.log(`${s}: control ${m(1).toFixed(2)}`,...F.slice(1).map((f,i)=>`${f} ${m(i+2).toFixed(2)} %`))}
console.log(J.length,'encodes,',bad,'different')
