// Adaptive binary entropy coders with one interface: bit(index, bit) and
// raw(bit) to encode; bit(index) and raw() to decode. Probabilities are 12
// bits (chance of a 0), updated by a shift; both back ends use them alike.
export const PROB_BITS=12,ONE=1<<PROB_BITS,HALF_P=ONE>>1
export let SHIFT=5,RATES=[1,2,2,3,3,3,3,4,4,4,4,4,4,4,4,4]
export const setShift=s=>{SHIFT=s}
export const setRates=r=>{RATES=r}
// p: probabilities, n: observations so far (rate quickens early learning)
export function update(p,n,i,bit){const k=n[i],s=k<RATES.length?RATES[k]:SHIFT;if(k<255)n[i]=k+1;const q=p[i];p[i]=bit?Math.max(31,q-(q>>s)):Math.min(ONE-31,q+((ONE-q)>>s))}

// ---- LZMA-style range coder (carry via cache), u32 decoder -------------
export class RangeEncoder{
  constructor(models){this.p=new Uint16Array(models).fill(HALF_P);this.n=new Uint8Array(models);this.low=0;this.range=0xFFFFFFFF;this.cache=0;this.cacheSize=1;this.out=[]}
  shiftLow(){
    const low=this.low
    if(low<0xFF000000||low>=0x100000000){const carry=low>=0x100000000?1:0;let temp=this.cache;do{this.out.push((temp+carry)&0xFF);temp=0xFF}while(--this.cacheSize!==0);this.cache=Math.floor(low/0x1000000)&0xFF}
    this.cacheSize++;this.low=(low%0x1000000)*256
  }
  code(p0,bit){
    const bound=(this.range>>>PROB_BITS)*p0
    if(!bit)this.range=bound;else{this.low+=bound;this.range=(this.range-bound)>>>0}
    while(this.range<0x1000000){this.range=(this.range<<8)>>>0;this.shiftLow()}
  }
  bit(i,bit){const p=this.p[i];this.code(p,bit);update(this.p,this.n,i,bit)}
  raw(bit){this.code(HALF_P,bit)}
  finish(){for(let i=0;i<5;i++)this.shiftLow();return Uint8Array.from(this.out)}
}
export class RangeDecoder{
  constructor(models,bytes,offset=0){this.p=new Uint16Array(models).fill(HALF_P);this.n=new Uint8Array(models);this.b=bytes;this.i=offset+5;this.range=0xFFFFFFFF;this.code=((bytes[offset+1]<<24)|(bytes[offset+2]<<16)|(bytes[offset+3]<<8)|bytes[offset+4])>>>0}
  decode(p0){
    const bound=(this.range>>>PROB_BITS)*p0;let bit
    if(this.code<bound){this.range=bound;bit=0}else{this.code=(this.code-bound)>>>0;this.range=(this.range-bound)>>>0;bit=1}
    while(this.range<0x1000000){this.range=(this.range<<8)>>>0;this.code=((this.code<<8)|this.b[this.i++])>>>0}
    return bit
  }
  bit(i){const p=this.p[i],bit=this.decode(p);update(this.p,this.n,i,bit);return bit}
  raw(){return this.decode(HALF_P)}
}

// ---- Binary rANS, two interleaved states, 16-bit words -----------------
// The encoder runs the model forward, remembering each decision's
// probability, then codes them backwards (rANS is last in, first out).
const RANS_L=1<<16
export class RansEncoder{
  constructor(models){this.p=new Uint16Array(models).fill(HALF_P);this.n=new Uint8Array(models);this.ps=[];this.bits=[]}
  bit(i,bit){const p=this.p[i];this.ps.push(p);this.bits.push(bit);update(this.p,this.n,i,bit)}
  raw(bit){this.ps.push(HALF_P);this.bits.push(bit)}
  finish(){
    const words=[],x=[RANS_L,RANS_L]
    for(let k=this.ps.length-1;k>=0;k--){
      const s=k&1,p0=this.ps[k],bit=this.bits[k],freq=bit?ONE-p0:p0,start=bit?p0:0
      let v=x[s]
      if(v>=freq*(1<<20)){words.push(v&0xFFFF);v=Math.floor(v/65536)}
      x[s]=Math.floor(v/freq)*ONE+(v%freq)+start
    }
    words.push(x[1]&0xFFFF,x[1]>>>16,x[0]&0xFFFF,x[0]>>>16)
    words.reverse()
    return new Uint8Array(Uint16Array.from(words).buffer)
  }
}
export class RansDecoder{
  constructor(models,bytes,offset=0){
    this.p=new Uint16Array(models).fill(HALF_P);this.n=new Uint8Array(models);this.w=new Uint16Array(bytes.buffer,bytes.byteOffset+offset,(bytes.length-offset)>>>1)
    this.x0=this.w[0]*65536+this.w[1];this.x1=this.w[2]*65536+this.w[3];this.i=4;this.k=0
  }
  decode(p0){
    const odd=this.k++&1;let x=odd?this.x1:this.x0
    const s=x&(ONE-1),bit=s>=p0?1:0
    x=(bit?ONE-p0:p0)*(x>>>PROB_BITS)+s-(bit?p0:0)
    if(x<RANS_L)x=x*65536+this.w[this.i++]
    if(odd)this.x1=x;else this.x0=x
    return bit
  }
  bit(i){const p=this.p[i],bit=this.decode(p);update(this.p,this.n,i,bit);return bit}
  raw(){return this.decode(HALF_P)}
}
