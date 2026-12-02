// GLSL (WebGL2 fragment) and WGSL (WebGPU compute) sources. Integers only.
//
// GLSL: one fragment per chunk cell computes the cell's 20-winter
// statistics (as levels.js computeSummary / seasonStatistics) straight
// from the winters' stored form, one of three inputs:
//   packed      RGBA32UI array texture, the packed words (w0, w1, w2, -)
//   enumerative RGBA32UI array texture (rank hi, rank lo, quality, -)
//   block       R32UI texture of each winter's block stream, base offsets
// Output RGBA32I: state (1 season, 2 none, 3 undetermined), start, end,
// total (days summed over the window).

const GLSL_HEAD=`#version 300 es
precision highp float;precision highp int;
precision highp usampler2DArray;precision highp usampler2D;precision highp isampler2D;
uniform isampler2D calendar; // row 2w: start table of winter w, 2w+1: end table
uniform int level,years,required,leap;
out ivec4 result;
int S[20],E[20];
int kth(bool starts,int n,int k){
  for(int i=0;i<n;i++){
    int x=starts?S[i]:E[i],rank=0;
    for(int j=0;j<n;j++){int y=starts?S[j]:E[j];rank+=int(y<x||(y==x&&j<i));}
    if(rank==k)return x;
  }
  return 0;
}
void fields(int w,ivec2 cell,out int q,out int s,out int e);
void main(){
  ivec2 cell=ivec2(gl_FragCoord.xy);
  int n=0;
  for(int w=0;w<years;w++){
    int q,s,e;fields(w,cell,q,s,e);
    if(q<=level)continue;
    if(s==e){S[n]=365;E[n]=-1;}
    else{S[n]=texelFetch(calendar,ivec2(s,2*w),0).r;E[n]=texelFetch(calendar,ivec2(e,2*w+1),0).r;}
    n++;
  }
  int missing=years-n,upper=required-1,lower=years-required;
  int startLo=upper<missing?0:kth(true,n,upper-missing),startHi=upper<n?kth(true,n,upper):365;
  int endLo=lower<missing?-1:kth(false,n,lower-missing),endHi=lower<n?kth(false,n,lower):364;
  if(max(0,endHi-startLo+1)==0){result=ivec4(2,0,0,0);return;}
  if(startLo!=startHi||endLo!=endHi){result=ivec4(3,0,0,0);return;}
  int start=startLo,end=endLo;
  if(end<start){result=ivec4(2,0,0,0);return;}
  result=ivec4(1,start,end,years*(end-start+1)+(start<=180&&end>180?leap:0));
}
`
export const GLSL_VERTEX=`#version 300 es
void main(){vec2 p=vec2(gl_VertexID&1,gl_VertexID>>1)*4.0-1.0;gl_Position=vec4(p,0,1);}`

export const GLSL_PACKED=GLSL_HEAD+`
uniform usampler2DArray words;
uniform ivec2 startField,endField; // (word, shift)
uint pick(uvec4 t,int i){return i==0?t.x:i==1?t.y:t.z;}
int field(uvec4 t,ivec2 f){
  uint v=pick(t,f.x)>>uint(f.y);
  if(f.y>23)v|=pick(t,f.x+1)<<uint(32-f.y);
  return int(v&511u);
}
void fields(int w,ivec2 cell,out int q,out int s,out int e){
  uvec4 t=texelFetch(words,ivec3(cell,w),0);
  q=int(t.x&7u);s=field(t,startField);e=field(t,endField);
}`

export const GLSL_ENUMERATIVE=GLSL_HEAD+`
uniform usampler2DArray records;
uniform usampler2D binomials; // (hi, lo) of C(n, k+1) at (n, k)
const int TOP=376;
void fields(int w,ivec2 cell,out int q,out int s,out int e){
  uvec4 t=texelFetch(records,ivec3(cell,w),0);
  uint hi=t.x,lo=t.y;q=int(t.z);
  int upperB=TOP;s=0;e=0;
  for(int j=9;j>=level;j--){
    int low=j,high=upperB-1;
    while(low<high){
      int mid=(low+high+1)>>1;uvec2 c=texelFetch(binomials,ivec2(mid,j),0).xy;
      if(c.x<hi||(c.x==hi&&c.y<=lo))low=mid;else high=mid-1;
    }
    uvec2 c=texelFetch(binomials,ivec2(low,j),0).xy;
    hi-=c.x+uint(lo<c.y);lo-=c.y;
    if(j==9-level)s=366-(low-j); // the rank is of the mirrored sequence
    if(j==level)e=366-(low-j);
    upperB=low;
  }
}`

export const GLSL_BLOCK=GLSL_HEAD+`
uniform usampler2D stream; // u32 words, 2048 per row
uniform int base[20];       // first word (offset table) of each winter
const int B=8,NB=14,N=111;
uint word(int i){return texelFetch(stream,ivec2(i&2047,i>>11),0).r;}
// popcount (bitCount is GLSL ES 3.10, WebGL2 has 3.00)
int bitCount(uint v){v=v-((v>>1)&0x55555555u);v=(v&0x33333333u)+((v>>2)&0x33333333u);return int((((v+(v>>4))&0x0F0F0F0Fu)*0x01010101u)>>24);}
// k (0..32) bits at bit position pos of the words from w0, most significant first
uint bits(int w0,int pos,int k){
  if(k==0)return 0u;
  int wi=w0+(pos>>5),sh=pos&31;
  uint v=word(wi)<<uint(sh);
  if(sh>0)v|=word(wi+1)>>uint(32-sh);
  return k==32?v:v>>uint(32-k);
}
void fields(int w,ivec2 cell,out int q,out int s,out int e){
  int bx=cell.x/B,by=cell.y/B,width=min(B,N-bx*B),local=(cell.y-by*B)*width+(cell.x-bx*B);
  int count=width*min(B,N-by*B),w0=base[w]+NB*NB,pos=int(word(base[w]+by*NB+bx)),rank=local,land=count;
  s=0;e=0;q=0;
  if(bits(w0,pos++,1)==0u){
    if(bits(w0,pos+local,1)==0u)return;
    uint m0=bits(w0,pos,32),m1=bits(w0,pos+32,32);
    land=bitCount(m0)+bitCount(m1);
    rank=local<32?bitCount(local==0?0u:m0>>uint(32-local)):bitCount(m0)+(local==32?0:bitCount(m1>>uint(64-local)));
    pos+=B*B;
  }
  if(bits(w0,pos++,1)==1u){q=int(bits(w0,pos,3));pos+=3;}else{q=int(bits(w0,pos+3*rank,3));pos+=3*land;}
  int data=pos+140,v=0;
  for(int j=0;j<=9-level;j++){
    uint h=bits(w0,pos,14);pos+=14;
    int wd=int(h&15u),x=int((h>>4)&511u)+int(bits(w0,data+rank*wd,wd));
    data+=land*wd;
    v=(h>>13)==1u?v+x:x;
    if(j==level)s=v;
  }
  e=v;
}`

// ---- WGSL: decode every cell of every winter back to packed words --------
const WGSL_PACK=`
fn pack(f:array<u32,10>,q:u32)->vec3<u32>{
  var o=vec3<u32>(q,0u,0u);
  for(var j=0u;j<10u;j++){
    let bit=3u+9u*j;let wi=bit>>5u;let sh=bit&31u;
    o[wi]|=f[j]<<sh;
    if(sh>23u){o[wi+1u]|=f[j]>>(32u-sh);}
  }
  return o;
}
`
export const WGSL_ENUMERATIVE=WGSL_PACK+`
@group(0) @binding(0) var<storage,read> records:array<u32>;   // per cell: hi, lo; quality nibbles after
@group(0) @binding(1) var<storage,read> binomials:array<vec2<u32>>; // [k*376+n]
@group(0) @binding(2) var<storage,read_write> out:array<u32>;
@group(0) @binding(3) var<uniform> dims:vec4<u32>; // cells per winter, winters, record words per winter
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3<u32>){
  let i=id.x;if(i>=dims.x*dims.y){return;}
  let w=i/dims.x;let c=i%dims.x;let at=w*dims.z;
  var hi=records[at+2u*c];var lo=records[at+2u*c+1u];
  let q=(records[at+2u*dims.x+(c>>3u)]>>(4u*(c&7u)))&15u;
  var f:array<u32,10>;var upper=376u;
  for(var j=9i;j>=0;j--){
    var low=u32(j);var high=upper-1u;let row=u32(j)*376u;
    while(low<high){
      let mid=(low+high+1u)>>1u;let b=binomials[row+mid];
      if(b.x<hi||(b.x==hi&&b.y<=lo)){low=mid;}else{high=mid-1u;}
    }
    let b=binomials[row+low];
    hi-=b.x+select(0u,1u,lo<b.y);lo-=b.y;
    f[9-j]=366u-(low-u32(j));upper=low; // mirrored sequence
  }
  let o=pack(f,q);
  out[3u*i]=o.x;out[3u*i+1u]=o.y;out[3u*i+2u]=o.z;
}`
export const WGSL_BLOCK=WGSL_PACK+`
@group(0) @binding(0) var<storage,read> stream:array<u32>;
@group(0) @binding(1) var<storage,read> bases:array<u32>;
@group(0) @binding(2) var<storage,read_write> out:array<u32>;
@group(0) @binding(3) var<uniform> dims:vec4<u32>;
const B=8u;const NB=14u;const N=111u;
fn bits(w0:u32,pos:u32,k:u32)->u32{
  if(k==0u){return 0u;}
  let wi=w0+(pos>>5u);let sh=pos&31u;
  var v=stream[wi]<<sh;
  if(sh>0u){v|=stream[wi+1u]>>(32u-sh);}
  if(k==32u){return v;}
  return v>>(32u-k);
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id:vec3<u32>){
  let i=id.x;if(i>=dims.x*dims.y){return;}
  let w=i/dims.x;let c=i%dims.x;let x=c%N;let y=c/N;
  let bx=x/B;let by=y/B;let width=min(B,N-bx*B);let local=(y-by*B)*width+(x-bx*B);
  let count=width*min(B,N-by*B);let w0=bases[w]+NB*NB;
  var pos=stream[bases[w]+by*NB+bx];var rank=local;var land=count;
  var f:array<u32,10>;var q=0u;
  var sea=false;
  if(bits(w0,pos,1u)==0u){
    pos+=1u;
    if(bits(w0,pos+local,1u)==0u){sea=true;}
    else{
      let m0=bits(w0,pos,32u);let m1=bits(w0,pos+32u,32u);
      land=countOneBits(m0)+countOneBits(m1);
      if(local<32u){rank=select(countOneBits(m0>>(32u-local)),0u,local==0u);}
      else{rank=countOneBits(m0)+select(countOneBits(m1>>(64u-local)),0u,local==32u);}
      pos+=B*B;
    }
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
  let o=pack(f,q);
  out[3u*i]=o.x;out[3u*i+1u]=o.y;out[3u*i+2u]=o.z;
}`
