// WGSL encoders and decoders of every format in cpu-core.mjs, producing the
// same bytes and packed words as the CPU code. Integers only.
//
// Conventions: a batch holds W winters. Packed words (the in-memory form,
// packed-winter.js) are 3 u32 per cell at (w*CELLS + c)*3. A stored format's
// bytes are one segment per winter, starting at a 4-byte boundary; bytes
// are little-endian within u32 words, as a Uint8Array over the same buffer.
// Large dispatches are 2D: index = id.x + id.y * num_workgroups.x * size.

export const PRELUDE=`
const N:u32=111u;const CELLS:u32=12321u;
fn gidx(id:vec3<u32>,nw:vec3<u32>,size:u32)->u32{return id.x+id.y*nw.x*size;}
fn bswap(x:u32)->u32{return (x>>24u)|((x>>8u)&0xff00u)|((x<<8u)&0xff0000u)|(x<<24u);}
// field j (sequence order s0..s4, e4..e0) of a cell's packed words
fn fieldOf(w:vec3<u32>,j:u32)->u32{
  let bit=3u+9u*j;let wi=bit>>5u;let sh=bit&31u;
  var v=w[wi]>>sh;
  if(sh>23u&&wi<2u){v|=w[wi+1u]<<(32u-sh);}
  return v&511u;
}
fn packCell(f:array<u32,10>,q:u32)->vec3<u32>{
  var o=vec3<u32>(q,0u,0u);
  for(var j=0u;j<10u;j++){
    let bit=3u+9u*j;let wi=bit>>5u;let sh=bit&31u;
    o[wi]|=f[j]<<sh;
    if(sh>23u){o[wi+1u]|=f[j]>>(32u-sh);}
  }
  return o;
}
`

// ---- packed: the stored form is the words themselves -----------------------
export const COPY=PRELUDE+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> dst:array<u32>;
@group(0)@binding(2) var<uniform> P:vec4<u32>; // x: words
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,256u);if(i<P.x){dst[i]=src[i];}
}`

// ---- planar: 10 u16 planes, then quality bytes ------------------------------
const PLANAR_WORDS=64686 // 21*CELLS bytes, padded to 4
export const PLANAR_DECODE=PRELUDE+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> dst:array<u32>;
@group(0)@binding(2) var<uniform> P:vec4<u32>; // x: winters
fn rd(w:u32,off:u32)->u32{return src[w*${PLANAR_WORDS}u+(off>>2u)]>>((off&3u)*8u);}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let w=i/CELLS;let c=i%CELLS;var f:array<u32,10>;
  for(var j=0u;j<10u;j++){f[j]=rd(w,2u*(j*CELLS+c))&0xffffu;}
  let o=packCell(f,rd(w,20u*CELLS+c)&255u);
  dst[3u*i]=o.x;dst[3u*i+1u]=o.y;dst[3u*i+2u]=o.z;
}`
export const PLANAR_ENCODE=PRELUDE+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> dst:array<atomic<u32>>;
@group(0)@binding(2) var<uniform> P:vec4<u32>;
fn put(w:u32,off:u32,v:u32){atomicOr(&dst[w*${PLANAR_WORDS}u+(off>>2u)],v<<((off&3u)*8u));}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let w=i/CELLS;let c=i%CELLS;let p=vec3<u32>(src[3u*i],src[3u*i+1u],src[3u*i+2u]);
  for(var j=0u;j<10u;j++){put(w,2u*(j*CELLS+c),fieldOf(p,j));}
  put(w,20u*CELLS+c,p.x&7u);
}`
export const PLANAR_SEGMENT_BYTES=PLANAR_WORDS*4

// ---- enumerative: big-endian 64-bit ranks of the mirrored sequence ----------
const ENUM_WORDS=26183 // 8*CELLS + ceil(CELLS/2) bytes, padded to 4
export const ENUM_SEGMENT_BYTES=ENUM_WORDS*4
const ENUM_HEAD=PRELUDE+`
@group(0)@binding(1) var<storage,read> binom:array<vec2<u32>>; // (hi, lo) of C(n, k+1) at k*376+n
@group(0)@binding(3) var<uniform> P:vec4<u32>; // x: winters
`
export const ENUM_DECODE=ENUM_HEAD+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(2) var<storage,read_write> dst:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let w=i/CELLS;let c=i%CELLS;let at=w*${ENUM_WORDS}u;
  var hi=bswap(src[at+2u*c]);var lo=bswap(src[at+2u*c+1u]);
  let q=(src[at+2u*CELLS+(c>>3u)]>>(4u*(c&7u)))&15u;
  var f:array<u32,10>;var upper=376u;
  for(var j=9i;j>=0;j--){
    var low=u32(j);var high=upper-1u;let row=u32(j)*376u;
    while(low<high){
      let mid=(low+high+1u)>>1u;let b=binom[row+mid];
      if(b.x<hi||(b.x==hi&&b.y<=lo)){low=mid;}else{high=mid-1u;}
    }
    let b=binom[row+low];
    hi-=b.x+select(0u,1u,lo<b.y);lo-=b.y;
    f[9-j]=366u-(low-u32(j));upper=low;
  }
  let o=packCell(f,q);
  dst[3u*i]=o.x;dst[3u*i+1u]=o.y;dst[3u*i+2u]=o.z;
}`
export const ENUM_ENCODE=ENUM_HEAD+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(2) var<storage,read_write> dst:array<atomic<u32>>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let w=i/CELLS;let c=i%CELLS;let at=w*${ENUM_WORDS}u;
  let p=vec3<u32>(src[3u*i],src[3u*i+1u],src[3u*i+2u]);
  var hi=0u;var lo=0u;
  for(var j=0u;j<10u;j++){
    let b=binom[j*376u+366u-fieldOf(p,9u-j)+j];
    let l=lo+b.y;hi+=b.x+select(0u,1u,l<lo);lo=l;
  }
  atomicStore(&dst[at+2u*c],bswap(hi));atomicStore(&dst[at+2u*c+1u],bswap(lo));
  atomicOr(&dst[at+2u*CELLS+(c>>3u)],(p.x&7u)<<(4u*(c&7u)));
}`

// ---- blocks: per winter [B][offsets nb*nb][bit stream] ----------------------
// Segment bases (in words) per winter come from segs[w].
const BLOCK_HEAD=PRELUDE+`
@group(0)@binding(3) var<uniform> P:vec4<u32>; // x: winters, y: B, z: nb
`
export const BLOCK_DECODE=BLOCK_HEAD+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read> segs:array<u32>;
@group(0)@binding(2) var<storage,read_write> dst:array<u32>;
fn bits(w0:u32,pos:u32,k:u32)->u32{
  if(k==0u){return 0u;}
  let wi=w0+(pos>>5u);let sh=pos&31u;
  var v=src[wi]<<sh;
  if(sh>0u){v|=src[wi+1u]>>(32u-sh);}
  if(k==32u){return v;}
  return v>>(32u-k);
}
fn ones(w0:u32,pos:u32,len:u32)->u32{
  var n=0u;
  for(var off=0u;off<len;off+=32u){n+=countOneBits(bits(w0,pos+off,min(32u,len-off)));}
  return n;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let B=P.y;let NB=P.z;
  let w=i/CELLS;let c=i%CELLS;let x=c%N;let y=c/N;
  let bx=x/B;let by=y/B;let width=min(B,N-bx*B);let local=(y-by*B)*width+(x-bx*B);
  let count=width*min(B,N-by*B);let base=segs[w]+1u;let w0=base+NB*NB;
  var pos=src[base+by*NB+bx];var rank=local;var land=count;
  var f:array<u32,10>;var q=0u;var sea=false;
  if(bits(w0,pos,1u)==0u){
    pos+=1u;
    if(bits(w0,pos+local,1u)==0u){sea=true;}
    else{land=ones(w0,pos,count);rank=ones(w0,pos,local);pos+=B*B;}
  }else{pos+=1u;}
  if(!sea){
    if(bits(w0,pos,1u)==1u){q=bits(w0,pos+1u,3u);pos+=4u;}else{q=bits(w0,pos+1u+3u*rank,3u);pos+=1u+3u*land;}
    var data=pos+140u;var v=0u;
    for(var j=0u;j<10u;j++){
      let h=bits(w0,pos,14u);pos+=14u;
      let wd=h&15u;let xv=((h>>4u)&511u)+bits(w0,data+rank*wd,wd);
      data+=land*wd;
      v=select(xv,v+xv,(h>>13u)==1u);
      f[j]=v;
    }
  }
  let o=packCell(f,q);
  dst[3u*i]=o.x;dst[3u*i+1u]=o.y;dst[3u*i+2u]=o.z;
}`
// Encoding: (1) per block, its fields' mode/base/width and size in bits;
// (2) one thread lays out the winters and blocks (offsets, segment bases);
// (3) per block, its bits.
const BLOCK_CELLS=`
fn cellOf(bx:u32,by:u32,k:u32,B:u32)->u32{let width=min(B,N-bx*B);return (by*B+k/width)*N+bx*B+k%width;}
fn cellsIn(bx:u32,by:u32,B:u32)->u32{return min(B,N-bx*B)*min(B,N-by*B);}
fn widthOf(span:u32)->u32{if(span==0u){return 0u;}return 32u-countLeadingZeros(span);}
`
export const BLOCK_MEASURE=BLOCK_HEAD+BLOCK_CELLS+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> info:array<u32>; // per block: size, q info, 10 field words
fn cell(w:u32,c:u32)->vec3<u32>{let i=w*CELLS+c;return vec3<u32>(src[3u*i],src[3u*i+1u],src[3u*i+2u]);}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let B=P.y;let NB=P.z;let t=gidx(id,nw,64u);if(t>=P.x*NB*NB){return;}
  let w=t/(NB*NB);let b=t%(NB*NB);let bx=b%NB;let by=b/NB;let count=cellsIn(bx,by,B);
  var land=0u;var firstQ=0u;var uq=1u;
  var lo0:array<u32,10>;var hi0:array<u32,10>;var lo1:array<u32,10>;var hi1:array<u32,10>;
  for(var j=0u;j<10u;j++){lo0[j]=0xffffffffu;hi0[j]=0u;lo1[j]=0xffffffffu;hi1[j]=0u;}
  for(var k=0u;k<count;k++){
    let p=cell(w,cellOf(bx,by,k,B));let q=p.x&7u;
    if(q==0u){continue;}
    if(land==0u){firstQ=q;}else if(q!=firstQ){uq=0u;}
    land++;
    var prev=0u;
    for(var j=0u;j<10u;j++){
      let v=fieldOf(p,j);lo0[j]=min(lo0[j],v);hi0[j]=max(hi0[j],v);
      if(j>0u){let g=v-prev;lo1[j]=min(lo1[j],g);hi1[j]=max(hi1[j],g);}
      prev=v;
    }
  }
  let allLand=select(0u,1u,land==count);
  var size=1u+select(B*B,0u,allLand==1u)+1u+select(3u*land,3u,uq==1u)+140u;
  let at=t*12u;
  for(var j=0u;j<10u;j++){
    var mode=0u;var base=0u;var wd=0u;
    if(land>0u){
      base=lo0[j];wd=widthOf(hi0[j]-lo0[j]);
      if(j>0u){let w1=widthOf(hi1[j]-lo1[j]);if(w1<wd){mode=1u;base=lo1[j];wd=w1;}}
    }
    info[at+2u+j]=(mode<<13u)|(base<<4u)|wd;size+=land*wd;
  }
  info[at]=size;info[at+1u]=uq|(firstQ<<1u)|(allLand<<4u)|(land<<8u)|(count<<16u);
}`
export const BLOCK_LAYOUT=BLOCK_HEAD+`
@group(0)@binding(1) var<storage,read_write> info:array<u32>;
@group(0)@binding(2) var<storage,read_write> lay:array<u32>; // per winter: base word, bytes; then per block: bit offset
@compute @workgroup_size(1) fn main(){
  let NB=P.z;var base=0u;
  for(var w=0u;w<P.x;w++){
    var bitsSoFar=0u;
    for(var b=0u;b<NB*NB;b++){lay[2u*P.x+w*NB*NB+b]=bitsSoFar;bitsSoFar+=info[(w*NB*NB+b)*12u];}
    let words=max(1u,(bitsSoFar+31u)/32u);
    lay[2u*w]=base;lay[2u*w+1u]=4u*(1u+NB*NB+words);
    base+=1u+NB*NB+words;
  }
}`
export const BLOCK_WRITE=BLOCK_HEAD+BLOCK_CELLS+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> info:array<u32>;
@group(0)@binding(2) var<storage,read_write> lay:array<u32>;
@group(0)@binding(4) var<storage,read_write> dst:array<atomic<u32>>;
fn put(w0:u32,pos:u32,v:u32,k:u32){
  if(k==0u){return;}
  let wi=w0+(pos>>5u);let sh=pos&31u;
  if(sh+k<=32u){atomicOr(&dst[wi],v<<(32u-sh-k));}
  else{let over=sh+k-32u;atomicOr(&dst[wi],v>>over);atomicOr(&dst[wi+1u],v<<(32u-over));}
}
fn cell(w:u32,c:u32)->vec3<u32>{let i=w*CELLS+c;return vec3<u32>(src[3u*i],src[3u*i+1u],src[3u*i+2u]);}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let B=P.y;let NB=P.z;let t=gidx(id,nw,64u);if(t>=P.x*NB*NB){return;}
  let w=t/(NB*NB);let b=t%(NB*NB);let bx=b%NB;let by=b/NB;
  let base=lay[2u*w];let w0=base+1u+NB*NB;var pos=lay[2u*P.x+t];
  if(b==0u){atomicStore(&dst[base],B);}
  atomicStore(&dst[base+1u+b],pos);
  let qi=info[t*12u+1u];let uq=qi&1u;let firstQ=(qi>>1u)&7u;let allLand=(qi>>4u)&1u;let count=qi>>16u;
  put(w0,pos,allLand,1u);pos+=1u;
  if(allLand==0u){for(var k=0u;k<B*B;k++){
    var bit=0u;if(k<count&&(cell(w,cellOf(bx,by,k,B)).x&7u)>0u){bit=1u;}
    put(w0,pos,bit,1u);pos+=1u;
  }}
  put(w0,pos,uq,1u);pos+=1u;
  if(uq==1u){put(w0,pos,firstQ,3u);pos+=3u;}
  else{for(var k=0u;k<count;k++){let q=cell(w,cellOf(bx,by,k,B)).x&7u;if(q>0u){put(w0,pos,q,3u);pos+=3u;}}}
  for(var j=0u;j<10u;j++){put(w0,pos,info[t*12u+2u+j],14u);pos+=14u;}
  for(var j=0u;j<10u;j++){
    let h=info[t*12u+2u+j];let mode=h>>13u;let bs=(h>>4u)&511u;let wd=h&15u;
    if(wd==0u){continue;}
    for(var k=0u;k<count;k++){
      let p=cell(w,cellOf(bx,by,k,B));if((p.x&7u)==0u){continue;}
      var v=fieldOf(p,j);if(mode==1u){v-=fieldOf(p,j-1u);}
      put(w0,pos,v-bs,wd);pos+=wd;
    }
  }
}`

// ---- the reference arithmetic codec (arithmetic-interval-codec.js), bit for bit
// Its state is 52-bit integers held in doubles; where it multiplies or
// divides, JavaScript rounds the result to 53 significant bits (to nearest,
// ties to even) before Math.floor. These integer routines do exactly that:
//   fdiv(R, m, d) = floor(RNE(RNE(R*m) / d))        (binary steps, o = 1 tail)
//   gq(R, A, den) = floor(RNE(R * RNE(A / den)))    (closed-form tail)
// u64 values are vec2<u32>(low, high); 128-bit products array<u32,4>, low
// limb first. Records are 64 bits, big-endian bytes; a winter's segment is
// CELLS records, then one quality byte per cell.
const AC_WORDS=27723 // 9*CELLS bytes, padded to 4
export const AC_SEGMENT_BYTES=AC_WORDS*4
const U64=`
alias U64=vec2<u32>;
const ONE64=U64(1u,0u);const ZERO64=U64(0u,0u);
const HALF=U64(0u,0x80000u);const QUARTER=U64(0u,0x40000u);const THREE_QUARTERS=U64(0u,0xC0000u);const TOP=U64(0xFFFFFFFFu,0xFFFFFu);
fn add(a:U64,b:U64)->U64{let l=a.x+b.x;return U64(l,a.y+b.y+select(0u,1u,l<a.x));}
fn sub(a:U64,b:U64)->U64{return U64(a.x-b.x,a.y-b.y-select(0u,1u,a.x<b.x));}
fn lt(a:U64,b:U64)->bool{return a.y<b.y||(a.y==b.y&&a.x<b.x);}
fn ge(a:U64,b:U64)->bool{return !lt(a,b);}
fn eq(a:U64,b:U64)->bool{return a.x==b.x&&a.y==b.y;}
fn isZero(a:U64)->bool{return a.x==0u&&a.y==0u;}
fn shl(a:U64,s:u32)->U64{if(s==0u){return a;}if(s>=64u){return ZERO64;}if(s>=32u){return U64(0u,a.x<<(s-32u));}return U64(a.x<<s,(a.y<<s)|(a.x>>(32u-s)));}
fn shr(a:U64,s:u32)->U64{if(s==0u){return a;}if(s>=64u){return ZERO64;}if(s>=32u){return U64(a.y>>(s-32u),0u);}return U64((a.x>>s)|(a.y<<(32u-s)),a.y>>s);}
fn bitlen(a:U64)->u32{if(a.y!=0u){return 64u-countLeadingZeros(a.y);}return 32u-countLeadingZeros(a.x);}
fn bitAt(a:U64,i:u32)->u32{if(i>=32u){return (a.y>>(i-32u))&1u;}return (a.x>>i)&1u;}
// full 32x32 product
fn mul32(a:u32,b:u32)->U64{
  let al=a&0xffffu;let ah=a>>16u;let bl=b&0xffffu;let bh=b>>16u;
  let ll=al*bl;let lh=al*bh;let hl=ah*bl;let hh=ah*bh;
  let mid=lh+hl;let midCarry=select(0u,0x10000u,mid<lh);
  let lo=ll+(mid<<16u);
  return U64(lo,hh+(mid>>16u)+midCarry+select(0u,1u,lo<ll));
}
// a < 2^53, m < 2^10
fn mulSmall(a:U64,m:u32)->U64{let l=mul32(a.x,m);return U64(l.x,l.y+a.y*m);}
fn falling(t:u32,o:u32)->U64{var p=U64(t,0u);for(var j=1u;j<o;j++){p=mulSmall(p,t-j);}return p;}
// an integer rounded to 53 significant bits
fn rne53(a:U64)->U64{
  let L=bitlen(a);if(L<=53u){return a;}
  let k=L-53u;let kept=shl(shr(a,k),k);let rem=sub(a,kept);let half=shl(ONE64,k-1u);
  if(lt(half,rem)||(eq(rem,half)&&bitAt(a,k)==1u)){return add(kept,shl(ONE64,k));}
  return kept;
}
// a / d (d < 2^16): (quotient, remainder)
fn divSmall(a:U64,d:u32)->vec3<u32>{
  var r=0u;var digits=array<u32,4>(a.y>>16u,a.y&0xffffu,a.x>>16u,a.x&0xffffu);var q:array<u32,4>;
  for(var i=0u;i<4u;i++){let cur=(r<<16u)|digits[i];q[i]=cur/d;r=cur%d;}
  return vec3<u32>((q[2]<<16u)|q[3],(q[0]<<16u)|q[1],r);
}
fn fdiv(R:U64,m:u32,d:u32)->U64{
  if(m==0u){return ZERO64;}
  let qr=divSmall(rne53(mulSmall(R,m)),d);let Q=U64(qr.x,qr.y);let r=qr.z;
  if(isZero(Q)){return Q;}
  let f=53u-bitlen(Q);
  if(f+1u>=10u){return Q;}
  let lhs=(d-r)<<(f+1u);
  if(lhs<d||(lhs==d&&(f>=1u||(Q.x&1u)==1u))){return add(Q,ONE64);}
  return Q;
}
// 128-bit helpers (low limb first)
fn mul64(a:U64,b:U64)->array<u32,4>{
  var r=array<u32,4>(0u,0u,0u,0u);
  for(var i=0u;i<2u;i++){
    var carry=0u;
    for(var j=0u;j<2u;j++){
      let p=mul32(a[i],b[j]);
      let s1=r[i+j]+p.x;let c1=select(0u,1u,s1<p.x);
      let s2=s1+carry;let c2=select(0u,1u,s2<s1);
      r[i+j]=s2;carry=p.y+c1+c2;
    }
    r[i+2u]+=carry;
  }
  return r;
}
fn bitlen128(v:array<u32,4>)->u32{var a=v;for(var i=3i;i>=0;i--){if(a[i]!=0u){return u32(i)*32u+32u-countLeadingZeros(a[i]);}}return 0u;}
fn bit128(v:array<u32,4>,i:u32)->u32{var a=v;return (a[i>>5u]>>(i&31u))&1u;}
fn below128(v:array<u32,4>,i:u32)->bool{
  var a=v;
  for(var k=0u;k<4u;k++){
    let lo=k*32u;if(lo>=i){break;}
    let n=min(32u,i-lo);let m=select((1u<<n)-1u,0xffffffffu,n==32u);
    if((a[k]&m)!=0u){return true;}
  }
  return false;
}
fn shr128(v:array<u32,4>,s:u32)->U64{ // low 64 bits of v >> s
  var a=v;
  var out=ZERO64;
  for(var k=0u;k<2u;k++){
    let bit=s+32u*k;let wi=bit>>5u;let sh=bit&31u;
    var v=0u;if(wi<4u){v=a[wi]>>sh;if(sh>0u&&wi+1u<4u){v|=a[wi+1u]<<(32u-sh);}}
    out[k]=v;
  }
  return out;
}
fn gq(R:U64,A:U64,den:U64)->U64{
  if(isZero(A)){return ZERO64;}
  if(eq(A,den)){return R;}
  // A/den to 54 significant bits and a sticky bit, then to nearest 53
  var rem=A;var M=ZERO64;var E=0u;var n=0u;
  loop{
    rem=shl(rem,1u);E++;
    let bit=ge(rem,den);if(bit){rem=sub(rem,den);}
    if(n>0u||bit){M=add(shl(M,1u),U64(select(0u,1u,bit),0u));n++;if(n==54u){break;}}
  }
  var mant=shr(M,1u);var e=E-1u;
  if((M.x&1u)==1u&&(!isZero(rem)||(mant.x&1u)==1u)){mant=add(mant,ONE64);if(bitlen(mant)==54u){mant=shr(mant,1u);e-=1u;}}
  // R*mant to nearest 53 bits, times 2^-e, floored
  let p=mul64(R,mant);let L=bitlen128(p);
  var k=0u;if(L>53u){k=L-53u;}
  var T=shr128(p,k);
  if(k>0u&&bit128(p,k-1u)==1u&&(below128(p,k-1u)||(T.x&1u)==1u)){T=add(T,ONE64);}
  if(k>=e){return shl(T,k-e);}
  return shr(T,e-k);
}
`
const AC_HEAD=PRELUDE+U64+`
@group(0)@binding(2) var<storage,read> params:array<u32>; // per winter: days (boundaries), tail
@group(0)@binding(3) var<uniform> P:vec4<u32>; // x: winters
fn closedForm(o:u32,z:u32,tail:u32)->bool{return o<=tail&&(o==1u||z>24u*o);}
`
export const AC_ENCODE=AC_HEAD+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> dst:array<atomic<u32>>;
var<private> X:U64;var<private> bitIndex:u32;var<private> sticky:bool;
fn put(b:u32){
  if(bitIndex<64u){if(b==1u){let i=63u-bitIndex;if(i>=32u){X.y|=1u<<(i-32u);}else{X.x|=1u<<i;}}}
  else if(b==1u){sticky=true;}
  bitIndex++;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let w=i/CELLS;let c=i%CELLS;let days=params[2u*w];let tail=params[2u*w+1u];
  let p=vec3<u32>(src[3u*i],src[3u*i+1u],src[3u*i+2u]);
  X=ZERO64;bitIndex=0u;sticky=false;
  var lo=ZERO64;var hi=TOP;var pending=0u;var o=10u;var z=days-1u;var previous=0u;
  for(var e=0u;e<10u&&z>0u&&o>0u;e++){
    let date=fieldOf(p,e);let zeros=date-previous;previous=date;
    var steps=zeros+1u;let cf=closedForm(o,z,tail);
    if(cf){
      let base=lo;let R=add(sub(hi,lo),ONE64);let t=z+o;
      if(o==1u){lo=add(base,fdiv(R,z-zeros,z+1u));hi=sub(add(base,fdiv(R,z-zeros+1u,z+1u)),ONE64);}
      else{
        let den=falling(t,o);let upper=gq(R,falling(t-zeros,o),den);
        var lower=ZERO64;if(zeros!=z){lower=gq(R,falling(t-zeros-1u,o),den);}
        lo=add(base,lower);hi=sub(add(base,upper),ONE64);
      }
      o--;z-=zeros;steps=1u; // one renormalisation below
    }
    for(var j=0u;j<steps;j++){
      if(!cf){ // a binary step
        if(o==0u||z==0u){break;}
        let split=add(lo,fdiv(add(sub(hi,lo),ONE64),z,o+z));
        if(j<zeros){hi=sub(split,ONE64);z--;}else{lo=split;o--;}
      }
      loop{
        var b=0u;
        if(lt(hi,HALF)){b=0u;}
        else if(ge(lo,HALF)){b=1u;lo=sub(lo,HALF);hi=sub(hi,HALF);}
        else if(ge(lo,QUARTER)&&lt(hi,THREE_QUARTERS)){pending++;lo=sub(lo,QUARTER);hi=sub(hi,QUARTER);lo=shl(lo,1u);hi=add(shl(hi,1u),ONE64);continue;}
        else{break;}
        put(b);for(;pending>0u;pending--){put(1u-b);}
        lo=shl(lo,1u);hi=add(shl(hi,1u),ONE64);
      }
    }
  }
  let last=select(0u,1u,ge(lo,HALF));
  put(last);for(;pending>0u;pending--){put(1u-last);}
  let remaining=64u-bitIndex; // 0..51
  for(var b=50i;b>=51i-i32(remaining);b--){put(bitAt(lo,u32(b)));}
  if(!isZero(sub(lo,shl(shr(lo,51u-remaining),51u-remaining)))){sticky=true;}
  if(sticky){X=add(X,ONE64);}
  let at=w*${AC_WORDS}u;
  atomicStore(&dst[at+2u*c],bswap(X.y));atomicStore(&dst[at+2u*c+1u],bswap(X.x));
  atomicOr(&dst[at+2u*CELLS+(c>>2u)],(p.x&7u)<<(8u*(c&3u)));
}`
export const AC_DECODE=AC_HEAD+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read_write> dst:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let i=gidx(id,nw,64u);if(i>=P.x*CELLS){return;}
  let w=i/CELLS;let c=i%CELLS;let days=params[2u*w];let tail=params[2u*w+1u];let at=w*${AC_WORDS}u;
  let X=U64(bswap(src[at+2u*c+1u]),bswap(src[at+2u*c]));
  let q=(src[at+2u*CELLS+(c>>2u)]>>(8u*(c&3u)))&255u;
  var v=shr(X,12u);var bitIndex=52u;
  var lo=ZERO64;var hi=TOP;var o=10u;var z=days-1u;var position=0u;var j=0u;
  var f:array<u32,10>;
  loop{
    if(o==0u){break;}
    if(z==0u){for(;j<10u;j++){f[j]=position-j;position++;}break;}
    if(closedForm(o,z,tail)){
      let base=lo;let R=add(sub(hi,lo),ONE64);let t=z+o;var gap=0u;
      if(o==1u){
        // the smallest gap whose interval starts at or below v
        var a=0u;var b=z;
        while(a<b){let m=(a+b)>>1u;if(ge(v,add(base,fdiv(R,z-m,z+1u)))){b=m;}else{a=m+1u;}}
        gap=a;
        lo=add(base,fdiv(R,z-gap,z+1u));hi=sub(add(base,fdiv(R,z-gap+1u,z+1u)),ONE64);
      }else{
        // the largest gap whose upper boundary is above v
        let den=falling(t,o);var a=0u;var b=z;
        while(a<b){let m=(a+b+1u)>>1u;if(lt(v,add(base,gq(R,falling(t-m,o),den)))){a=m;}else{b=m-1u;}}
        gap=a;
        let upper=gq(R,falling(t-gap,o),den);var lower=ZERO64;if(gap!=z){lower=gq(R,falling(t-gap-1u,o),den);}
        lo=add(base,lower);hi=sub(add(base,upper),ONE64);
      }
      position+=gap;z-=gap;o--;f[j]=position-j;j++;position++;
      if(o==0u){break;}
    }else{
      let split=add(lo,fdiv(add(sub(hi,lo),ONE64),z,o+z));
      if(lt(v,split)){hi=sub(split,ONE64);z--;}else{lo=split;o--;f[j]=position-j;j++;}
      position++;
      if(o==0u){break;}
    }
    var r=0u;
    loop{
      if(lt(hi,HALF)){}
      else if(ge(lo,HALF)){lo=sub(lo,HALF);hi=sub(hi,HALF);v=sub(v,HALF);}
      else if(ge(lo,QUARTER)&&lt(hi,THREE_QUARTERS)){lo=sub(lo,QUARTER);hi=sub(hi,QUARTER);v=sub(v,QUARTER);}
      else{break;}
      lo=shl(lo,1u);hi=add(shl(hi,1u),ONE64);v=shl(v,1u);r++;
    }
    if(r>0u){v=add(v,shr(shl(X,bitIndex),64u-r));bitIndex+=r;}
  }
  let o2=packCell(f,q);
  dst[3u*i]=o2.x;dst[3u*i+1u]=o2.y;dst[3u*i+2u]=o2.z;
}`

// ---- context model + adaptive binary range coder / rANS (context-codec.mjs) -
// One thread per strip of one winter: the strips are independent streams, so
// one strip per winter means one thread per winter. Each thread keeps its
// model (12-bit probability and count per context) in a scratch buffer.
// Encoding writes each strip to its own slot (rANS: first the decisions
// forwards, then the words backwards); a layout pass and a copy pass then
// pack the strips as the CPU does: [strip lengths][strips, each padded even].
export const CONTEXT_MODELS=16+56+350*26
export const RANS_DECISIONS_PER_CELL=128,SLOT_BYTES_PER_CELL=16
const CONTEXT_MODEL=`
const MODELS:u32=${CONTEXT_MODELS}u;const COPY:u32=0u;const QUALITY:u32=16u;const FIELD:u32=72u;const PER:u32=26u;
var<private> wbase:u32;var<private> mbase:u32;
fn cw(c:u32)->vec3<u32>{let i=(wbase+c)*3u;return vec3<u32>(pk[i],pk[i+1u],pk[i+2u]);}
fn qOf(c:u32)->u32{return pk[(wbase+c)*3u]&7u;}
fn same(a:u32,b:u32)->bool{return all(cw(a)==cw(b));}
fn neighbours(c:u32,top:u32)->array<i32,4>{
  let x=c%N;let y=c/N;let up=y>top;var nb=array<i32,4>(-1,-1,-1,-1);
  if(x>0u&&qOf(c-1u)>0u){nb[0]=i32(c-1u);}
  if(up&&qOf(c-N)>0u){nb[1]=i32(c-N);}
  if(x>0u&&up&&qOf(c-N-1u)>0u){nb[2]=i32(c-N-1u);}
  if(up&&x<N-1u&&qOf(c-N+1u)>0u){nb[3]=i32(c-N+1u);}
  return nb;
}
fn candidates(c:u32,top:u32)->array<i32,4>{
  let x=c%N;let y=c/N;let up=y>top;var nb=array<i32,4>(-1,-1,-1,-1);
  if(x>0u){nb[0]=i32(c-1u);}if(up){nb[1]=i32(c-N);}if(x>0u&&up){nb[2]=i32(c-N-1u);}if(up&&x<N-1u){nb[3]=i32(c-N+1u);}
  return nb;
}
fn copyContext(nb:array<i32,4>)->u32{
  var r=0u;
  if(nb[0]>=0&&nb[1]>=0&&same(u32(nb[0]),u32(nb[1]))){r+=1u;}
  if(nb[0]>=0&&nb[2]>=0&&same(u32(nb[0]),u32(nb[2]))){r+=2u;}
  return r;
}
fn fieldAt(n:i32,j:u32)->i32{if(n<0){return -1;}return i32(fieldOf(cw(u32(n)),j));}
fn med(a:i32,b:i32,c:i32)->i32{let mx=max(a,b);let mn=min(a,b);if(c>=mx){return mn;}if(c<=mn){return mx;}return a+b-c;}
fn bucket(r:i32)->i32{if(r==0){return 3;}if(r>0){if(r<2){return 4;}if(r<4){return 5;}return 6;}if(r>-2){return 2;}if(r>-4){return 1;}return 0;}
// (prediction, context) of field j given the lower bound and previous residual
fn predict(j:u32,lb:i32,prev:i32,nb:array<i32,4>)->vec2<i32>{
  var a=fieldAt(nb[0],j);var b=fieldAt(nb[1],j);var cc=fieldAt(nb[2],j);var d=fieldAt(nb[3],j);
  if(a<0){if(b>=0){a=b;}else if(d>=0){a=d;}else{a=lb;}}
  if(b<0){b=a;}if(cc<0){cc=b;}if(d<0){d=b;}
  var p=med(a,b,cc);if(p<lb){p=lb;}
  let grad=abs(a-cc)+abs(b-cc)+abs(b-d);
  var gb=4;if(grad==0){gb=0;}else if(grad<3){gb=1;}else if(grad<8){gb=2;}else if(grad<20){gb=3;}
  return vec2<i32>(p,(i32(j)*7+bucket(prev))*5+gb);
}
fn codedField(q:u32,k:u32)->u32{if(k<q){return k;}return 10u-2u*q+k;}
fn update(i:u32,bit:u32){
  let s=model[mbase+i];let p=s&0xffffu;let n=s>>16u;
  // adaptation shift by observations so far: 1, 2, 2, 3 ×4, 4 ×9, then 5
  var sh=5u;if(n==0u){sh=1u;}else if(n<3u){sh=2u;}else if(n<7u){sh=3u;}else if(n<16u){sh=4u;}
  var np:u32;if(bit==1u){np=max(31u,p-(p>>sh));}else{np=min(4065u,p+((4096u-p)>>sh));}
  model[mbase+i]=np|(min(n+1u,255u)<<16u);
}
fn prob(i:u32)->u32{return model[mbase+i]&0xffffu;}
fn initModel(){for(var i=0u;i<MODELS;i++){model[mbase+i]=2048u;}}
fn stripRows(k:u32,S:u32)->vec2<u32>{return vec2<u32>(k*N/S,(k+1u)*N/S);}
`
const RC_DECODER=`
var<private> range:u32;var<private> code:u32;var<private> ip:u32;
fn byteAt(i:u32)->u32{return (src[i>>2u]>>((i&3u)*8u))&255u;}
fn saveState(t:u32){st[8u*t]=range;st[8u*t+1u]=code;st[8u*t+2u]=ip;}
fn loadState(t:u32){range=st[8u*t];code=st[8u*t+1u];ip=st[8u*t+2u];}
fn coderInit(off:u32){range=0xFFFFFFFFu;code=(byteAt(off+1u)<<24u)|(byteAt(off+2u)<<16u)|(byteAt(off+3u)<<8u)|byteAt(off+4u);ip=off+5u;}
fn coderDecode(p0:u32)->u32{
  let bound=(range>>12u)*p0;var bit=0u;
  if(code<bound){range=bound;}else{code-=bound;range-=bound;bit=1u;}
  while(range<0x1000000u){range<<=8u;code=(code<<8u)|byteAt(ip);ip++;}
  return bit;
}`
const RANS_DECODER=`
var<private> x0:u32;var<private> x1:u32;var<private> hp:u32;var<private> parity:u32;
fn hwAt(h:u32)->u32{return (src[h>>1u]>>((h&1u)*16u))&0xffffu;}
fn saveState(t:u32){st[8u*t]=x0;st[8u*t+1u]=x1;st[8u*t+2u]=hp;st[8u*t+3u]=parity;}
fn loadState(t:u32){x0=st[8u*t];x1=st[8u*t+1u];hp=st[8u*t+2u];parity=st[8u*t+3u];}
fn coderInit(off:u32){let h=off>>1u;x0=(hwAt(h)<<16u)|hwAt(h+1u);x1=(hwAt(h+2u)<<16u)|hwAt(h+3u);hp=h+4u;parity=0u;}
fn coderDecode(p0:u32)->u32{
  var x=select(x0,x1,parity==1u);
  let s=x&4095u;let bit=select(0u,1u,s>=p0);
  x=select(p0,4096u-p0,bit==1u)*(x>>12u)+s-select(0u,p0,bit==1u);
  if(x<65536u){x=(x<<16u)|hwAt(hp);hp++;}
  if(parity==1u){x1=x;}else{x0=x;}
  parity^=1u;
  return bit;
}`
function contextDecode(rans){return PRELUDE+`
@group(0)@binding(0) var<storage,read> src:array<u32>;
@group(0)@binding(1) var<storage,read> segs:array<u32>;
@group(0)@binding(2) var<storage,read_write> pk:array<u32>;
@group(0)@binding(3) var<storage,read_write> model:array<u32>;
@group(0)@binding(4) var<uniform> P:vec4<u32>; // x: winters, y: strips
@group(0)@binding(5) var<storage,read_write> st:array<u32>; // coder state between chunks
@group(0)@binding(6) var<uniform> C:vec4<u32>; // x: chunk, y: rows per chunk
`+CONTEXT_MODEL+(rans?RANS_DECODER:RC_DECODER)+`
fn bitOf(i:u32)->u32{let b=coderDecode(prob(i));update(i,b);return b;}
fn residual(base:u32)->i32{
  if(bitOf(base)==1u){return 0;}
  let neg=bitOf(base+1u);var k=0u;
  while(k<12u&&bitOf(base+2u+min(k,11u))==1u){k++;}
  var m=1u;
  if(k>0u){m=(m<<1u)|bitOf(base+14u+min(k,11u));for(var i=i32(k)-2;i>=0;i--){m=(m<<1u)|coderDecode(2048u);}}
  return select(i32(m),-i32(m),neg==1u);
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let t=gidx(id,nw,64u);let S=P.y;if(t>=P.x*S){return;}
  let w=t/S;let k=t%S;let rows=stripRows(k,S);
  let r0=rows.x+C.x*C.y;if(r0>=rows.y){return;}let r1=min(rows.y,r0+C.y);
  wbase=w*CELLS;mbase=t*MODELS;
  if(C.x==0u){
    initModel();
    var off=segs[w]*4u+4u*S;for(var i=0u;i<k;i++){off+=src[segs[w]+i];}
    coderInit(off);
  }else{loadState(t);}
  for(var c=r0*N;c<r1*N;c++){
    let nb=neighbours(c,rows.x);var cand=candidates(c,rows.x);let cc=copyContext(nb)*4u;
    let o=(wbase+c)*3u;
    if(bitOf(COPY+cc)==1u){
      let hi=bitOf(COPY+cc+1u);let fromIdx=u32(cand[hi*2u+bitOf(COPY+cc+2u+hi)]);let s=cw(fromIdx);
      pk[o]=s.x;pk[o+1u]=s.y;pk[o+2u]=s.z;continue;
    }
    let x=c%N;var ql=6u;if(x>0u){ql=qOf(c-1u);}
    let qc=QUALITY+ql*8u;var node=1u;
    for(var b=0u;b<3u;b++){node=node*2u+bitOf(qc+node);}
    let q=node-8u;
    var f:array<u32,10>;var lb=0;var prev=0;
    for(var e=0u;e<2u*q;e++){
      let j=codedField(q,e);let pc=predict(j,lb,prev,nb);
      let r=residual(FIELD+u32(pc.y)*PER);let v=pc.x+r;
      f[j]=u32(v);prev=r;lb=v;
    }
    var fill=0u;if(q>0u){fill=f[q-1u];}
    for(var j=q;j<10u-q;j++){f[j]=fill;}
    let p=packCell(f,q);pk[o]=p.x;pk[o+1u]=p.y;pk[o+2u]=p.z;
  }
  saveState(t);
}`}
export const CONTEXT_DECODE_RC=contextDecode(false),CONTEXT_DECODE_RANS=contextDecode(true)

const ENCODE_HEAD=PRELUDE+`
@group(0)@binding(0) var<storage,read> pk:array<u32>;
@group(0)@binding(1) var<storage,read_write> model:array<u32>;
@group(0)@binding(2) var<storage,read_write> slot:array<u32>;
@group(0)@binding(4) var<storage,read_write> sinfo:array<u32>; // per thread: stream start (byte in slot), length, overflow
@group(0)@binding(5) var<uniform> P:vec4<u32>; // x: winters, y: strips, z: slot words per thread, w: decisions per thread
@group(0)@binding(8) var<storage,read_write> st:array<u32>; // coder state between chunks
@group(0)@binding(9) var<uniform> C:vec4<u32>; // x: chunk, y: rows per chunk, z: 1 to finish
`+CONTEXT_MODEL
const RC_ENCODER=`
var<private> low:u32;var<private> carry:u32;var<private> range:u32;var<private> cache:u32;var<private> cacheSize:u32;var<private> op:u32;var<private> sbase:u32;var<private> overflow:u32;
fn putByte(b:u32){
  if(op>=P.z*4u){overflow=1u;op++;return;}
  let i=sbase+op;slot[i>>2u]|=(b&255u)<<((i&3u)*8u);op++;
}
fn shiftLow(){
  if(low<0xFF000000u||carry==1u){
    var temp=cache;
    loop{putByte(temp+carry);temp=0xFFu;cacheSize--;if(cacheSize==0u){break;}}
    cache=(low>>24u)&0xFFu;
  }
  cacheSize++;low=(low&0xFFFFFFu)<<8u;carry=0u;
}
fn saveState(t:u32){st[8u*t]=low;st[8u*t+1u]=carry;st[8u*t+2u]=range;st[8u*t+3u]=cache;st[8u*t+4u]=cacheSize;st[8u*t+5u]=op;st[8u*t+6u]=overflow;}
fn loadState(t:u32){low=st[8u*t];carry=st[8u*t+1u];range=st[8u*t+2u];cache=st[8u*t+3u];cacheSize=st[8u*t+4u];op=st[8u*t+5u];overflow=st[8u*t+6u];sbase=t*P.z*4u;}
fn coderInit(t:u32){low=0u;carry=0u;range=0xFFFFFFFFu;cache=0u;cacheSize=1u;op=0u;sbase=t*P.z*4u;overflow=0u;}
fn coderEncode(p0:u32,bit:u32){
  let bound=(range>>12u)*p0;
  if(bit==0u){range=bound;}else{let l=low+bound;if(l<low){carry=1u;}low=l;range-=bound;}
  while(range<0x1000000u){range<<=8u;shiftLow();}
}
fn coderFinish(t:u32){
  for(var i=0u;i<5u;i++){shiftLow();}
  sinfo[4u*t]=0u;sinfo[4u*t+1u]=(op+1u)&0xFFFFFFFEu;sinfo[4u*t+2u]=overflow;
}`
const RANS_ENCODER=`
@group(0)@binding(3) var<storage,read_write> dec:array<u32>; // decisions as halfwords: p0 << 1 | bit
var<private> count:u32;var<private> dbase:u32;var<private> overflow:u32;
fn setHalf(h:u32,v:u32){let sh=(h&1u)*16u;slot[h>>1u]=(slot[h>>1u]&~(0xffffu<<sh))|(v<<sh);}
fn saveState(t:u32){st[8u*t]=count;st[8u*t+1u]=overflow;}
fn loadState(t:u32){count=st[8u*t];overflow=st[8u*t+1u];dbase=t*P.w;}
fn coderInit(t:u32){count=0u;dbase=t*P.w;overflow=0u;}
fn coderEncode(p0:u32,bit:u32){
  if(count>=P.w){overflow=1u;return;}
  let h=dbase+count;let sh=(h&1u)*16u;
  dec[h>>1u]=(dec[h>>1u]&~(0xffffu<<sh))|(((p0<<1u)|bit)<<sh);count++;
}
fn coderFinish(t:u32){
  let caph=P.z*2u;let base=t*caph;var x=array<u32,2>(65536u,65536u);var pushed=0u;
  for(var k=i32(count)-1;k>=0;k--){
    let h=dbase+u32(k);let d=(dec[h>>1u]>>((h&1u)*16u))&0xffffu;let p0=d>>1u;let bit=d&1u;
    let s=u32(k)&1u;let freq=select(p0,4096u-p0,bit==1u);let start=select(0u,p0,bit==1u);
    var v=x[s];
    if(v>=(freq<<20u)){if(pushed+4u<caph){setHalf(base+caph-1u-pushed,v&0xffffu);}else{overflow=1u;}pushed++;v>>=16u;}
    x[s]=(v/freq)*4096u+v%freq+start;
  }
  let first=caph-pushed-4u;
  setHalf(base+first,x[0]>>16u);setHalf(base+first+1u,x[0]&0xffffu);setHalf(base+first+2u,x[1]>>16u);setHalf(base+first+3u,x[1]&0xffffu);
  sinfo[4u*t]=2u*first;sinfo[4u*t+1u]=2u*(pushed+4u);sinfo[4u*t+2u]=overflow;
}`
function contextEncode(rans){return ENCODE_HEAD+(rans?RANS_ENCODER:RC_ENCODER)+`
fn bitOf(i:u32,b:u32){coderEncode(prob(i),b);update(i,b);}
fn residual(base:u32,r:i32){
  bitOf(base,select(0u,1u,r==0));if(r==0){return;}
  bitOf(base+1u,select(0u,1u,r<0));
  let m=u32(abs(r));let k=31u-countLeadingZeros(m);
  for(var i=0u;i<k;i++){bitOf(base+2u+min(i,11u),1u);}
  if(k<12u){bitOf(base+2u+min(k,11u),0u);}
  if(k>0u){bitOf(base+14u+min(k,11u),(m>>(k-1u))&1u);for(var i=i32(k)-2;i>=0;i--){coderEncode(2048u,(m>>u32(i))&1u);}}
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let t=gidx(id,nw,64u);let S=P.y;if(t>=P.x*S){return;}
  let w=t/S;let k=t%S;let rows=stripRows(k,S);
  if(C.z==1u){loadState(t);coderFinish(t);return;}
  let r0=rows.x+C.x*C.y;if(r0>=rows.y){return;}let r1=min(rows.y,r0+C.y);
  wbase=w*CELLS;mbase=t*MODELS;
  if(C.x==0u){initModel();coderInit(t);}else{loadState(t);}
  for(var c=r0*N;c<r1*N;c++){
    let nb=neighbours(c,rows.x);var cand=candidates(c,rows.x);let cc=copyContext(nb)*4u;
    var copy=-1;for(var i=0;i<4;i++){if(cand[i]>=0&&same(u32(cand[i]),c)){copy=i;break;}}
    bitOf(COPY+cc,select(0u,1u,copy>=0));
    if(copy>=0){let hi=u32(copy)>>1u;bitOf(COPY+cc+1u,hi);bitOf(COPY+cc+2u+hi,u32(copy)&1u);continue;}
    let x=c%N;var ql=6u;if(x>0u){ql=qOf(c-1u);}
    let qc=QUALITY+ql*8u;let q=qOf(c);var node=1u;
    for(var b=2i;b>=0;b--){let bit=(q>>u32(b))&1u;bitOf(qc+node,bit);node=node*2u+bit;}
    var lb=0;var prev=0;let p=cw(c);
    for(var e=0u;e<2u*q;e++){
      let j=codedField(q,e);let pc=predict(j,lb,prev,nb);
      let v=i32(fieldOf(p,j));let r=v-pc.x;
      residual(FIELD+u32(pc.y)*PER,r);prev=r;lb=v;
    }
  }
  saveState(t);
}`}
export const CONTEXT_ENCODE_RC=contextEncode(false),CONTEXT_ENCODE_RANS=contextEncode(true)
// Packs the strips: lengths, then each strip at its place (one thread lays
// out the winters, then one thread per halfword copies).
export const CONTEXT_LAYOUT=`
@group(0)@binding(4) var<storage,read_write> sinfo:array<u32>;
@group(0)@binding(5) var<uniform> P:vec4<u32>;
@group(0)@binding(6) var<storage,read_write> lay:array<u32>; // per winter: base word, bytes; per thread: destination byte
@group(0)@binding(7) var<storage,read_write> dst:array<atomic<u32>>;
@compute @workgroup_size(1) fn main(){
  let W=P.x;let S=P.y;var base=0u;
  for(var w=0u;w<W;w++){
    var pos=base*4u+4u*S;
    for(var k=0u;k<S;k++){let t=w*S+k;let len=sinfo[4u*t+1u];atomicStore(&dst[base+k],len);lay[2u*W+t]=pos;pos+=len;}
    lay[2u*w]=base;lay[2u*w+1u]=pos-base*4u;base=(pos+3u)/4u;
  }
}`
export const CONTEXT_COPY=PRELUDE+`
@group(0)@binding(2) var<storage,read_write> slot:array<u32>;
@group(0)@binding(4) var<storage,read_write> sinfo:array<u32>;
@group(0)@binding(5) var<uniform> P:vec4<u32>;
@group(0)@binding(6) var<storage,read_write> lay:array<u32>;
@group(0)@binding(7) var<storage,read_write> dst:array<atomic<u32>>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id:vec3<u32>,@builtin(num_workgroups) nw:vec3<u32>){
  let g=gidx(id,nw,256u);let caph=P.z*2u;let t=g/caph;let h=g%caph;
  if(t>=P.x*P.y||2u*h>=sinfo[4u*t+1u]){return;}
  let fromIdx=t*P.z*4u+sinfo[4u*t]+2u*h;let hw=(slot[fromIdx>>2u]>>((fromIdx&2u)*8u))&0xffffu;
  let to=lay[2u*P.x+t]+2u*h;atomicOr(&dst[to>>2u],hw<<((to&2u)*8u));
}`
