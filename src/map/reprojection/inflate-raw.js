// Synchronous raw DEFLATE decoder (RFC 1951), for data the browser's
// CompressionStream('deflate-raw') or zlib's deflateRaw wrote: band masks are
// planned synchronously while a tile is built, and DecompressionStream is
// async. Huffman codes of up to FAST bits are decoded by one table lookup,
// longer ones a bit at a time from the per-length counts (as in zlib's puff).
//
// inflateRaw(input, size) → Uint8Array of `size` bytes, the stream's output
// (which must be exactly `size` bytes long).

// Length codes 257…285 and distance codes 0…29: base values and extra bits.
const LBASE=new Uint16Array(30),LBITS=new Uint8Array(30),DBASE=new Uint16Array(30),DBITS=new Uint8Array(30)
function bases(bits,base,delta,first){
 for(let i=0;i<30;i++)bits[i]=i<delta?0:(i-delta)/delta|0
 for(let i=0,sum=first;i<30;i++){base[i]=sum;sum+=1<<bits[i]}
}
bases(LBITS,LBASE,4,3);bases(DBITS,DBASE,2,1)
LBITS[28]=0;LBASE[28]=258
// Order of the code length code lengths.
const CLORDER=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]

// A canonical Huffman code: the number of codes of each length, the symbols
// sorted by code, and per FAST-bit input (least significant bit first) its
// symbol << 4 | its code's length, or 0 where the code is longer.
const FAST=9
const tree=()=>({counts:new Uint16Array(16),symbols:new Uint16Array(288),table:new Uint16Array(1<<FAST)})
function build(t,lengths,offset,n){
 const offs=new Uint16Array(16),next=new Uint16Array(16)
 t.counts.fill(0);t.table.fill(0)
 for(let i=0;i<n;i++)t.counts[lengths[offset+i]]++
 t.counts[0]=0
 for(let i=0,sum=0;i<16;i++){offs[i]=sum;sum+=t.counts[i]}
 for(let len=1,code=0;len<16;len++){code=(code+t.counts[len-1])<<1;next[len]=code}
 for(let i=0;i<n;i++){
  const len=lengths[offset+i];if(!len)continue
  t.symbols[offs[len]++]=i
  const code=next[len]++
  if(len>FAST)continue
  let reversed=0;for(let k=0;k<len;k++)reversed|=(code>>k&1)<<(len-1-k)
  for(let k=reversed;k<1<<FAST;k+=1<<len)t.table[k]=i<<4|len
 }
}
const FIXED_L=tree(),FIXED_D=tree()
{
 const lengths=new Uint8Array(288)
 lengths.fill(8,0,144);lengths.fill(9,144,256);lengths.fill(7,256,280);lengths.fill(8,280,288)
 build(FIXED_L,lengths,0,288)
 build(FIXED_D,new Uint8Array(30).fill(5),0,30)
}
const LT=tree(),DT=tree(),CT=tree(),LENGTHS=new Uint8Array(288+32)

export function inflateRaw(input,size){
 const out=new Uint8Array(size),end=input.length
 // Bit buffer: `bits` bits in `tag`, least significant first. Reading past
 // the input reads zeros; whether any were used is checked at the end.
 let i=0,tag=0,bits=0,o=0
 const fill=()=>{while(bits<=24){if(i>end+4)throw Error('inflateRaw: input ends early');tag|=(i<end?input[i]:0)<<bits;i++;bits+=8}}
 const read=n=>{if(bits<n)fill();const v=tag&((1<<n)-1);tag>>>=n;bits-=n;return v}
 const decode=t=>{
  if(bits<15)fill()
  const entry=t.table[tag&((1<<FAST)-1)]
  if(entry){const len=entry&15;tag>>>=len;bits-=len;return entry>>4}
  // longer than FAST bits: canonical decoding, a bit at a time
  for(let len=1,code=0,first=0,index=0;len<16;len++){
   code|=tag&1;tag>>>=1;bits--
   const count=t.counts[len]
   if(code-count<first)return t.symbols[index+code-first]
   index+=count;first=(first+count)<<1;code<<=1
  }
  throw Error('inflateRaw: bad code')
 }
 let last=0
 while(!last){
  last=read(1)
  const type=read(2)
  if(type===0){
   // stored: byte-aligned LEN, NLEN, then LEN bytes (whole bytes buffered go back to the input)
   i-=bits>>3;tag=0;bits=0
   if(i+4>end)throw Error('inflateRaw: input ends early')
   const length=input[i]|input[i+1]<<8,check=input[i+2]|input[i+3]<<8;i+=4
   if((length^0xffff)!==check)throw Error('inflateRaw: bad stored block')
   if(i+length>end||o+length>size)throw Error('inflateRaw: stored block overruns')
   out.set(input.subarray(i,i+length),o);i+=length;o+=length
   continue
  }
  let lt=FIXED_L,dt=FIXED_D
  if(type===2){
   const hlit=read(5)+257,hdist=read(5)+1,hclen=read(4)+4
   LENGTHS.fill(0,0,19)
   for(let k=0;k<hclen;k++)LENGTHS[CLORDER[k]]=read(3)
   build(CT,LENGTHS,0,19)
   for(let n=0;n<hlit+hdist;){
    const sym=decode(CT)
    if(sym<16){LENGTHS[n++]=sym;continue}
    let value=0,repeat
    if(sym===16){if(!n)throw Error('inflateRaw: bad lengths');value=LENGTHS[n-1];repeat=3+read(2)}
    else if(sym===17)repeat=3+read(3)
    else repeat=11+read(7)
    if(n+repeat>hlit+hdist)throw Error('inflateRaw: bad lengths')
    LENGTHS.fill(value,n,n+repeat);n+=repeat
   }
   build(LT,LENGTHS,0,hlit);build(DT,LENGTHS,hlit,hdist)
   lt=LT;dt=DT
  }else if(type!==1)throw Error('inflateRaw: bad block type')
  for(;;){
   const sym=decode(lt)
   if(sym<256){if(o>=size)throw Error('inflateRaw: output overruns');out[o++]=sym;continue}
   if(sym===256)break
   const s=sym-257;if(s>28)throw Error('inflateRaw: bad length code')
   const length=read(LBITS[s])+LBASE[s],d=decode(dt);if(d>29)throw Error('inflateRaw: bad distance code')
   const distance=read(DBITS[d])+DBASE[d]
   if(distance>o||o+length>size)throw Error('inflateRaw: bad match')
   for(let k=0;k<length;k++,o++)out[o]=out[o-distance]
  }
 }
 if(i-(bits>>3)>end)throw Error('inflateRaw: input ends early')
 if(o!==size)throw Error(`inflateRaw: ${o} bytes, expected ${size}`)
 return out
}
